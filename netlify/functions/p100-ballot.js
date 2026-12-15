// p100-ballot.js — Netlify serverless function
// -------------------------------------------------------
// Powers the Project C 100 panel ballot:
//   projectc.com/100/panel/ballot/   (each panelist, behind their Panel HQ link)
//   projectc.com/100/panel/results/  (Liz only)
//
//   GET  ?k=KEY                 the panelist's ballot: candidates, recusals, saved state
//   GET  ?k=KEY&view=results    chair only: tallies, flags, one-home, write-ins
//   POST { k, action, ... }     save | submit | reopen | onehome_done
//
// Who's who: the panelist's personal key from the Panel HQ sheet (same link
// as Panel HQ). Their panelist_id is their email from that sheet, lowercased.
//
// Where the data lives:
//   Panel HQ sheet (read only): Panelists A:H, Settings (ballot_status)
//   Nominations sheet:
//     reads  "Ballot data" (by header name, never the Notes column on Sheet1)
//            "Recusals"    panelist_id, candidate_id
//     writes "Votes", "Write-ins", "One home" (appended on submit)
//   Netlify Blobs store p100-ballot, one JSON per panelist_id. This is the
//   source of truth; the Votes tab is the paper trail.
//
// Ballot opens for panelists when Settings ballot_status = "open" (the chair
// can always get in, to test). It goes read-only at P100_BALLOT_CLOSES_AT.
//
// Env vars: GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY (already set),
//           P100_BALLOT_CLOSES_AT (optional, defaults to Dec. 14, 11:59:59 p.m. ET)

const crypto = require('crypto');

const PANEL_SHEET = '1VB6Pgad_FufiksCE0hmTSCu2G1yQoXM70zC-Dh72-qg';
const NOM_SHEET = '1v5-19zPvTsigQLoigW-MfzAQN-C9TutkYD-JnYnajVY';
const BLOB_STORE = 'p100-ballot';
const CACHE_MS = 60 * 1000;
const DEFAULT_CLOSE = '2026-12-15T04:59:59Z';

const MAX_IN = 10;
const MIN_IN = 8;
// Small categories ask for at least half the candidates instead (Platform Pioneers, Dec. 6).
const minFor = (size) => Math.min(MIN_IN, Math.max(1, Math.floor(size / 2)));
const MAX_STARS = 2;
const MAX_WRITEINS = 2;
const FLAG_REASONS = [
  'Undisclosed sponsors or political money',
  'Misinformation',
  'Harassment',
  'Not actively publishing',
  'Not eligible',
  'Other',
];

const CATEGORY_ORDER = [
  'Reaching the Next Generation', 'Never Set Foot in a Newsroom', 'Bigger Without a Newsroom',
  'Local, Reinvented', 'The Beat Nobody Had', 'Creators Inside the Newsroom', 'Platform Pioneers',
  'Service Journalism', 'Democracy Messengers', 'On the Bubble',
];

// Card fields the panel may see. Anything else in the tab is ignored.
const CARD_FIELDS = [
  'name', 'work', 'one_liner', 'location', 'platforms', 'languages', 'background',
  'audience', 'audience_status', 'audience_verified', 'audience_as_of', 'funding',
  'flags_public', 'primary_link', 'top50_2025', 'last_published', 'beat',
  'example_1_title', 'example_1_link', 'example_2_title', 'example_2_link',
];

// Late extensions, set in Panel HQ Settings as one row:
//   extensions | email|Category name|2026-12-16T15:00:00Z; email|Category|until; ...
// Lets a judge vote in one category after the ballot closes, until that time.
function parseExtensions(raw) {
  const out = {};
  String(raw || '').split(/[;\n]/).forEach((part) => {
    const [pid, cat, until] = part.split('|').map((x) => (x || '').trim());
    const t = Date.parse(until);
    if (!pid || !cat || isNaN(t)) return;
    const id = pid.toLowerCase();
    (out[id] = out[id] || {})[cat] = t;
  });
  return out;
}
function activeExtensions(data, pid, now) {
  const mine = parseExtensions(data.settings.extensions)[pid] || {};
  const out = {};
  Object.entries(mine).forEach(([cat, t]) => { if (t > now && data.ballot.byCat[cat]) out[cat] = t; });
  return out;
}

function closesAt() {
  const t = Date.parse(process.env.P100_BALLOT_CLOSES_AT || DEFAULT_CLOSE);
  return isNaN(t) ? Date.parse(DEFAULT_CLOSE) : t;
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    },
    body: JSON.stringify(body),
  };
}

// —— Rate limiting on failed keys (per warm instance; a speed bump) ——
const misses = new Map();
function tooManyMisses(ip) {
  const r = misses.get(ip);
  return !!r && Date.now() - r.start < 600000 && r.count >= 12;
}
function recordMiss(ip) {
  const r = misses.get(ip);
  if (!r || Date.now() - r.start > 600000) misses.set(ip, { start: Date.now(), count: 1 });
  else r.count++;
}

// —— Google auth (service account, signed JWT; no extra packages) ——
let cachedToken = null;
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
async function googleToken() {
  if (cachedToken && cachedToken.exp - 60 > Date.now() / 1000) return cachedToken.token;
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  let key = process.env.GOOGLE_PRIVATE_KEY;
  if (!email || !key) throw new Error('Google service account env vars not set');
  key = key.replace(/\\n/g, '\n').replace(/^"|"$/g, '');
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const signature = crypto.createSign('RSA-SHA256').update(`${header}.${claim}`).sign(key);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claim}.${b64url(signature)}` }),
    signal: AbortSignal.timeout(5000),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.access_token) throw new Error(`Google token error ${res.status} ${d.error || ''}`);
  cachedToken = { token: d.access_token, exp: now + (d.expires_in || 3600) };
  return cachedToken.token;
}

async function batchGet(sheetId, ranges) {
  const token = await googleToken();
  const q = ranges.map((r) => 'ranges=' + encodeURIComponent(r)).join('&');
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchGet?${q}&valueRenderOption=FORMATTED_VALUE`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Sheets read ${res.status}`);
  const d = await res.json();
  return (d.valueRanges || []).map((v) => v.values || []);
}

async function appendRows(tab, rows) {
  if (!rows.length) return;
  const token = await googleToken();
  const range = encodeURIComponent(`'${tab}'!A1`);
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${NOM_SHEET}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: rows }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Sheets append ${tab} ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
}

// —— Read both sheets (cached) ——
const cell = (row, i) => (row[i] == null ? '' : String(row[i]).trim());
let cache = null;

function parsePanelists(rows) {
  return rows.map((r) => {
    const key = cell(r, 6);
    const email = cell(r, 3).toLowerCase();
    return {
      name: cell(r, 0),
      first: cell(r, 1) || cell(r, 0).split(' ')[0],
      id: email || ('p-' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 10)),
      status: cell(r, 4).toLowerCase(),
      role: cell(r, 5).toLowerCase() || 'panelist',
      key,
    };
  }).filter((p) => p.name && p.key);
}

function parseSettings(rows) {
  const out = {};
  rows.forEach((r) => { if (cell(r, 0)) out[cell(r, 0)] = cell(r, 1); });
  return out;
}

function splitList(s) {
  return String(s || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean);
}

// Ballot data: one row per candidate per category. Read by header name.
function parseBallot(rows) {
  const header = (rows[0] || []).map((h) => String(h).trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  const iId = col('candidate_id');
  const iCat = col('category');
  if (iId < 0 || iCat < 0) throw new Error('Ballot data is missing candidate_id or category');

  const categories = [];
  const byCat = {};
  const catsOf = {};
  const people = {};
  rows.slice(1).forEach((r) => {
    const id = cell(r, iId);
    const cat = cell(r, iCat);
    if (!id || !cat) return;
    if (!byCat[cat]) { byCat[cat] = []; categories.push(cat); }
    if (byCat[cat].includes(id)) return;
    byCat[cat].push(id);
    (catsOf[id] = catsOf[id] || []).push(cat);
    if (!people[id]) {
      const p = { id };
      CARD_FIELDS.forEach((f) => { const i = col(f); p[f] = i < 0 ? '' : cell(r, i); });
      p.top50 = /^(y|yes|true|x)$/i.test(p.top50_2025);
      delete p.top50_2025;
      people[id] = p;
    } else {
      // Same person in another category: fill any blank card field from this row.
      const p = people[id];
      CARD_FIELDS.forEach((f) => {
        if (f === 'top50_2025') return;
        const i = col(f);
        if (i >= 0 && !String(p[f] || '').trim() && cell(r, i)) p[f] = cell(r, i);
      });
    }
  });
  // Ballot order follows the category tabs, not row order in Ballot data.
  // A category not in this list goes at the end, in the order it first appears.
  const rank = (c) => { const i = CATEGORY_ORDER.indexOf(c); return i < 0 ? 100 + categories.indexOf(c) : i; };
  categories.sort((a, b) => rank(a) - rank(b));
  Object.keys(people).forEach((id) => { people[id].categories = catsOf[id].slice().sort((a, b) => rank(a) - rank(b)); });
  return { categories, byCat, people };
}

function parseRecusals(rows) {
  const out = {};
  rows.forEach((r) => {
    const pid = cell(r, 0).toLowerCase();
    const cid = cell(r, 1);
    if (pid && cid) (out[pid] = out[pid] || new Set()).add(cid);
  });
  return out;
}

// Assignments tab: panelist_id (email), category. A panelist with no rows is assigned everything.
function parseAssignments(rows, categories) {
  const out = {};
  const known = new Map(categories.map((c) => [c.toLowerCase(), c]));
  rows.forEach((r) => {
    const pid = cell(r, 0).toLowerCase();
    const cat = known.get(cell(r, 1).toLowerCase());
    if (pid && cat) (out[pid] = out[pid] || new Set()).add(cat);
  });
  return out;
}
const assignedTo = (data, pid) => data.assignments[pid] || new Set(data.ballot.categories);

async function readAll() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const [[panelists, settings], [ballot, recusals, assignments]] = await Promise.all([
    batchGet(PANEL_SHEET, ['Panelists!A2:H200', 'Settings!A2:B50']),
    batchGet(NOM_SHEET, ["'Ballot data'!A1:AZ1000", 'Recusals!A2:B1000', 'Assignments!A2:B500']).catch((err) => {
      // A missing Recusals or Assignments tab shouldn't take the ballot down.
      if (/Sheets read 400/.test(err.message)) return batchGet(NOM_SHEET, ["'Ballot data'!A1:AZ1000"]).then((v) => [v[0], [], []]);
      throw err;
    }),
  ]);
  const parsedBallot = parseBallot(ballot);
  const data = {
    panelists: parsePanelists(panelists),
    settings: parseSettings(settings),
    ballot: parsedBallot,
    recusals: parseRecusals(recusals),
    assignments: parseAssignments(assignments || [], parsedBallot.categories),
  };
  cache = { at: Date.now(), data };
  return data;
}

// —— Stable per-panelist shuffle ——
function seededOrder(ids, seed) {
  const h = crypto.createHash('sha256').update(seed).digest();
  let a = h.readUInt32LE(0);
  const rand = () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = ids.slice();
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

// —— State: what one panelist has done ——
//   { onehome: {cid: category|'either'}, onehome_done_at,
//     selfRecused: {cid: true}   (panelist recused themselves; applies in every category),
//     notes: {cid: text}, flags: {cid: {reason, note}},
//     cats: { [category]: { votes: {cid: 'in'|'maybe'}, stars: [cid],
//                           writeins: [{name, link, why}],
//                           status: 'submitted'|'reopened'|undefined,
//                           submitted: { at, in, stars, short } } } }
const str = (v, max) => String(v == null ? '' : v).replace(/\s+$/g, '').slice(0, max);

function sanitize(input, prev, ctx) {
  const { ballot, recused } = ctx;
  const out = { onehome: {}, notes: {}, flags: {}, selfRecused: {}, cats: {} };
  const s = input && typeof input === 'object' ? input : {};

  Object.keys(s.selfRecused || {}).forEach((cid) => {
    if (ballot.people[cid] && !recused.has(cid) && s.selfRecused[cid]) out.selfRecused[cid] = true;
  });
  const blocked = (cid) => recused.has(cid) || !!out.selfRecused[cid];

  Object.entries(s.onehome || {}).forEach(([cid, v]) => {
    const p = ballot.people[cid];
    if (p && p.categories.length > 1 && (v === 'either' || p.categories.includes(v))) out.onehome[cid] = v;
  });
  Object.entries(s.notes || {}).forEach(([cid, v]) => {
    if (ballot.people[cid] && String(v || '').trim()) out.notes[cid] = str(v, 2000);
  });
  Object.entries(s.flags || {}).forEach(([cid, v]) => {
    if (ballot.people[cid] && !blocked(cid) && v && FLAG_REASONS.includes(v.reason)) {
      out.flags[cid] = { reason: v.reason, note: str(v.note, 500) };
    }
  });
  ballot.categories.forEach((cat) => {
    const inCat = new Set(ballot.byCat[cat]);
    const pc = (prev && prev.cats && prev.cats[cat]) || {};
    // A submitted category is frozen until the panelist reopens it.
    const c = pc.status === 'submitted' ? pc : ((s.cats && s.cats[cat]) || {});
    const votes = {};
    let ins = 0;
    Object.entries(c.votes || {}).forEach(([cid, v]) => {
      if (!inCat.has(cid) || blocked(cid)) return;
      if (v === 'in' && ins < MAX_IN) { votes[cid] = 'in'; ins++; }
      else if (v === 'maybe' || v === 'in') votes[cid] = 'maybe';
    });
    const stars = [...new Set((c.stars || []).filter((cid) => votes[cid] === 'in'))].slice(0, MAX_STARS);
    const writeins = (c.writeins || []).slice(0, MAX_WRITEINS)
      .map((w) => ({ name: str(w && w.name, 120), link: str(w && w.link, 300), why: str(w && w.why, 300) }))
      .filter((w) => w.name.trim());
    const oc = { votes, stars, writeins };
    // Status and the submitted snapshot only change through submit/reopen.
    if (pc.status) oc.status = pc.status;
    if (pc.submitted) oc.submitted = pc.submitted;
    out.cats[cat] = oc;
  });
  if (prev && prev.onehome_done_at) out.onehome_done_at = prev.onehome_done_at;
  return out;
}

// —— Blobs ——
async function blobStore(event) {
  const { connectLambda, getStore } = require('@netlify/blobs');
  connectLambda(event);
  return getStore(BLOB_STORE);
}
const blobKey = (id) => crypto.createHash('sha256').update(id).digest('hex').slice(0, 32);

async function loadState(store, me) {
  const d = await store.get(blobKey(me.id), { type: 'json' });
  return d && d.state ? d.state : null;
}
async function saveState(store, me, state) {
  const now = new Date().toISOString();
  await store.setJSON(blobKey(me.id), { panelist_id: me.id, name: me.name, first: me.first, updated_at: now, state });
  return now;
}

// —— Results (chair only) ——
async function buildResults(store, data) {
  const { ballot, panelists, recusals } = data;
  const list = await store.list();
  const records = (await Promise.all(list.blobs.map((b) => store.get(b.key, { type: 'json' })))).filter(Boolean);
  const voters = panelists.filter((p) => p.status === 'yes' && p.role !== 'chair');

  const categories = ballot.categories.map((cat) => {
    const tally = {};
    ballot.byCat[cat].forEach((cid) => { tally[cid] = { id: cid, name: ballot.people[cid].name, work: ballot.people[cid].work, in: 0, stars: 0, maybe: 0, flags: [], notes: [], recused: 0, recusedBy: [] }; });
    const submittedBy = [];
    const reopenedBy = [];
    const writeins = [];
    records.forEach((rec) => {
      const st = rec.state || {};
      const c = (st.cats || {})[cat] || {};
      const selfRec = st.selfRecused || {};
      if (c.submitted) {
        (c.status === 'reopened' ? reopenedBy : submittedBy).push(rec.first || rec.name);
        (c.submitted.in || []).forEach((cid) => { if (tally[cid] && !selfRec[cid]) tally[cid].in++; });
        (c.submitted.stars || []).forEach((cid) => { if (tally[cid] && !selfRec[cid]) tally[cid].stars++; });
      }
      Object.keys(selfRec).forEach((cid) => { if (tally[cid]) { tally[cid].recused++; tally[cid].recusedBy.push(rec.first || rec.name); } });
      Object.entries(c.votes || {}).forEach(([cid, v]) => { if (v === 'maybe' && tally[cid]) tally[cid].maybe++; });
      (c.writeins || []).forEach((w) => writeins.push({ ...w, by: rec.first || rec.name }));
      Object.entries(st.flags || {}).forEach(([cid, f]) => { if (tally[cid]) tally[cid].flags.push({ ...f, by: rec.first || rec.name }); });
      Object.entries(st.notes || {}).forEach(([cid, n]) => { if (tally[cid]) tally[cid].notes.push({ note: n, by: rec.first || rec.name }); });
    });
    Object.entries(recusals).forEach(([pid, set]) => set.forEach((cid) => {
      if (!tally[cid]) return;
      tally[cid].recused++;
      const p = panelists.find((x) => x.id === pid);
      tally[cid].recusedBy.push((p ? p.first : pid) + ' (set by Liz)');
    }));
    const rows = Object.values(tally).sort((a, b) => b.in - a.in || b.stars - a.stars || a.name.localeCompare(b.name));
    // Rank with ties: everyone tied with the 10th place In count is "at the cutoff".
    const cutIn = rows.length >= MAX_IN ? rows[MAX_IN - 1].in : -1;
    let rank = 0;
    rows.forEach((r, i) => {
      if (i === 0 || r.in !== rows[i - 1].in) rank = i + 1;
      r.rank = rank;
      r.tie_at_cutoff = cutIn > 0 && r.in === cutIn && rows.filter((x) => x.in === cutIn).length > 1 && rows.findIndex((x) => x.in === cutIn) < MAX_IN && rows.map((x) => x.in).lastIndexOf(cutIn) >= MAX_IN;
      r.to_discussion = new Set(r.flags.map((f) => f.by)).size >= 2;
    });
    const assigned = voters.filter((p) => assignedTo(data, p.id).has(cat)).map((p) => p.first);
    return { name: cat, size: rows.length, submitted: submittedBy, reopened: reopenedBy, voters: voters.length, assigned, rows, writeins };
  });

  const onehome = Object.values(ballot.people).filter((p) => p.categories.length > 1).map((p) => {
    const counts = { either: 0 };
    p.categories.forEach((c) => { counts[c] = 0; });
    records.forEach((rec) => { const v = rec.state && rec.state.onehome && rec.state.onehome[p.id]; if (v && v in counts) counts[v]++; });
    return { id: p.id, name: p.name, categories: p.categories, counts };
  });

  const progress = voters.map((p) => {
    const rec = records.find((r) => r.panelist_id === p.id);
    const cats = rec && rec.state && rec.state.cats || {};
    const mine = assignedTo(data, p.id);
    const done = ballot.categories.filter((c) => cats[c] && cats[c].submitted && cats[c].status !== 'reopened');
    return {
      name: p.name,
      assigned: mine.size,
      submitted: done.filter((c) => mine.has(c)).length,
      extra: done.filter((c) => !mine.has(c)).length,
      last_active: rec ? rec.updated_at : null,
    };
  });

  return { categories, onehome, progress, total_categories: ballot.categories.length, closes_at: new Date(closesAt()).toISOString() };
}

// —— Votes tab rows for one submitted category ——
function voteRows(me, cat, state, ballot, at) {
  const c = state.cats[cat];
  return ballot.byCat[cat].map((cid) => {
    if (state.selfRecused && state.selfRecused[cid]) return [at, me.id, cat, cid, 'recused', 'n', '', '', state.notes[cid] || ''];
    const v = c.votes[cid] || '';
    const star = c.stars.includes(cid);
    const f = state.flags[cid];
    const note = state.notes[cid] || '';
    if (!v && !star && !f && !note) return null;
    return [at, me.id, cat, cid, v, star ? 'y' : 'n', f ? f.reason : '', f ? f.note : '', note];
  }).filter(Boolean);
}

// —— Handler ——
exports.handler = async (event) => {
  const ip = String((event.headers && (event.headers['x-nf-client-connection-ip'] || event.headers['x-forwarded-for'])) || 'unknown').split(',')[0].trim();
  if (tooManyMisses(ip)) return json(429, { error: 'too_many_tries' });

  let body = {};
  if (event.httpMethod === 'POST') {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
    try { body = JSON.parse(raw || '{}'); } catch (e) { return json(400, { error: 'bad_json' }); }
    if (raw.length > 200000) return json(413, { error: 'too_big' });
  } else if (event.httpMethod !== 'GET') {
    return json(405, { error: 'method_not_allowed' });
  }
  const q = event.queryStringParameters || {};
  const k = String(body.k || q.k || '').trim();
  if (k.length < 16 || k.length > 64 || !/^[A-Za-z0-9_-]+$/.test(k)) { recordMiss(ip); return json(404, { error: 'not_found' }); }

  let data;
  try { data = await readAll(); } catch (err) {
    console.error('p100-ballot: read failed', err && err.message);
    return json(503, { error: 'unavailable' });
  }

  const me = data.panelists.find((p) => p.key.length === k.length && crypto.timingSafeEqual(Buffer.from(p.key), Buffer.from(k)));
  if (!me || (me.status !== 'yes' && me.role !== 'chair')) { recordMiss(ip); return json(404, { error: 'not_found' }); }
  const isChair = me.role === 'chair';
  const closed = Date.now() > closesAt();
  const ext = closed && !isChair ? activeExtensions(data, me.id, Date.now()) : {};
  const extCats = Object.keys(ext);
  const isOpen = /^open$/i.test(data.settings.ballot_status || '') || closed;

  if (!isChair && !isOpen) return json(200, { not_open: true, me: { first: me.first } });

  const store = await blobStore(event);
  const { ballot } = data;
  const recused = data.recusals[me.id] || new Set();
  const ctx = { ballot, recused };

  // —— Results ——
  if (event.httpMethod === 'GET' && q.view === 'results') {
    if (!isChair) return json(404, { error: 'not_found' });
    return json(200, { me: { first: me.first }, results: await buildResults(store, data) });
  }

  // —— Read the ballot ——
  if (event.httpMethod === 'GET') {
    const raw = await loadState(store, me);
    const state = sanitize(raw, raw, ctx);
    const categories = ballot.categories.map((cat) => ({
      name: cat,
      order: seededOrder(ballot.byCat[cat], me.id + '|' + cat),
      min_in: minFor(ballot.byCat[cat].length),
      assigned: isChair ? true : assignedTo(data, me.id).has(cat),
    }));
    return json(200, {
      me: { first: me.first, name: me.name, role: me.role },
      closes_at: new Date(closesAt()).toISOString(),
      closed,
      open_cats: extCats,
      open_until: extCats.length ? new Date(Math.min(...Object.values(ext))).toISOString() : null,
      preview: isChair && !isOpen,
      rules: { max_in: MAX_IN, min_in: MIN_IN, max_stars: MAX_STARS, max_writeins: MAX_WRITEINS, flag_reasons: FLAG_REASONS },
      people: ballot.people,
      categories,
      recused: [...recused].filter((cid) => ballot.people[cid]),
      state,
    });
  }

  // —— Writes ——
  if (closed && !extCats.length) return json(423, { error: 'closed' });
  const prev = await loadState(store, me);
  const action = body.action;
  // After close, a judge with an extension can change only those categories.
  const late = (next) => {
    if (!closed) return next;
    const base = sanitize(prev, prev, ctx);
    extCats.forEach((cat) => { if (next.cats[cat]) base.cats[cat] = next.cats[cat]; });
    base.flags = next.flags; base.notes = next.notes;
    return base;
  };
  if (closed && ['submit', 'reopen'].includes(action) && !ext[String(body.category || '')]) return json(423, { error: 'closed' });
  if (closed && action === 'onehome_done') return json(423, { error: 'closed' });

  if (action === 'save') {
    const state = late(sanitize(body.state, prev, ctx));
    const saved_at = await saveState(store, me, state);
    return json(200, { ok: true, saved_at, state });
  }

  if (action === 'submit') {
    const cat = String(body.category || '');
    if (!ballot.byCat[cat]) return json(400, { error: 'unknown_category' });
    const state = late(sanitize(body.state || prev, prev, ctx));
    const c = state.cats[cat];
    const ins = Object.keys(c.votes).filter((cid) => c.votes[cid] === 'in');
    if (ins.length < 1) return json(400, { error: 'none_picked' });
    const minIn = minFor(ballot.byCat[cat].length);
    if (ins.length < minIn && !body.short) return json(400, { error: 'too_few', count: ins.length });
    const at = new Date().toISOString();
    c.status = 'submitted';
    c.submitted = { at, in: ins, stars: c.stars.slice(), short: ins.length < minIn };
    const saved_at = await saveState(store, me, state);
    let sheet = true;
    try {
      await appendRows('Votes', voteRows(me, cat, state, ballot, at));
      await appendRows('Write-ins', c.writeins.map((w) => [at, me.id, cat, w.name, w.link, w.why]));
    } catch (err) {
      sheet = false;
      console.error('p100-ballot: sheet append failed', err && err.message);
    }
    return json(200, { ok: true, saved_at, state, sheet });
  }

  if (action === 'reopen') {
    const cat = String(body.category || '');
    const state = sanitize(prev, prev, ctx);
    if (!state.cats[cat] || !state.cats[cat].submitted) return json(400, { error: 'not_submitted' });
    state.cats[cat].status = 'reopened';
    const saved_at = await saveState(store, me, state);
    return json(200, { ok: true, saved_at, state });
  }

  if (action === 'onehome_done') {
    const state = sanitize(body.state || prev, prev, ctx);
    const at = new Date().toISOString();
    state.onehome_done_at = at;
    const saved_at = await saveState(store, me, state);
    let sheet = true;
    try {
      await appendRows('One home', Object.entries(state.onehome).map(([cid, v]) => [at, me.id, cid, v]));
    } catch (err) {
      sheet = false;
      console.error('p100-ballot: one-home append failed', err && err.message);
    }
    return json(200, { ok: true, saved_at, state, sheet });
  }

  return json(400, { error: 'unknown_action' });
};

// Exposed for local tests only.
exports._test = { parseBallot, parsePanelists, parseRecusals, sanitize, seededOrder, voteRows, buildResults, FLAG_REASONS, _resetCache: () => { cache = null; }, parseAssignments, parseExtensions };

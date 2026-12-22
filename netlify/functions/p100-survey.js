// p100-survey.js — Netlify serverless function
// -------------------------------------------------------
// Powers the Project C 100 honoree survey:
//   projectc.com/100/survey/?k=KEY   (each honoree, from Liz's notification email)
//
//   GET  ?k=KEY                   the honoree's survey: who they are, prefill, saved answers
//   GET  ?k=KEY&photo=1           their own headshot (image)
//   GET  ?k=CHAIRKEY&view=tracker chair only: who has started, who has finished
//   GET  ?k=CHAIRKEY&photo=ID     chair only: any honoree's headshot
//   POST { k, action, ... }       save | photo | photo_remove | submit
//
// Who's who: each honoree has a personal key in the Honorees tab of the PRIVATE
// survey sheet. Pairs (two people, one entry) are two rows with the same
// candidate_id, so each person fills out their own survey.
// The chair is the Panel HQ chair (same key as the ballot results).
//
// Where the data lives:
//   Survey sheet (PRIVATE, Liz + the service account only; income and self-ID
//   land here, so never share it with the panel):
//     reads  "Honorees"   honoree_id, key, candidate_id, name, first, email,
//                         category, brand, status (blank/active/test = live; "off" = link dead)
//     writes "Responses"  one row per honoree, updated in place on each submit
//   Nominations sheet (read only): "Ballot data", for prefill by candidate_id
//   Netlify Blobs store p100-survey: answers (source of truth) and headshots.
//
// Answers can be changed until P100_SURVEY_CLOSES_AT (default Jan. 9, 11:59:59 p.m. ET).
// Honorees only ever see their own category. Never other honorees' names.
//
// Env vars: GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY (already set),
//           P100_SURVEY_CLOSES_AT (optional)

const crypto = require('crypto');

const SURVEY_SHEET = '1t5p-z4l-Dub4tt-Sv5qlz-fpCnYggRW5G7aLiWuJeKo';
const NOM_SHEET = '1v5-19zPvTsigQLoigW-MfzAQN-C9TutkYD-JnYnajVY';
const PANEL_SHEET = '1VB6Pgad_FufiksCE0hmTSCu2G1yQoXM70zC-Dh72-qg';
const BLOB_STORE = 'p100-survey';
const CACHE_MS = 60 * 1000;
const DEFAULT_CLOSE = '2027-01-10T04:59:59Z';
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;

const CATEGORIES = [
  ['Reaching the Next Generation', 'Creators bringing news to Gen Z and Gen Alpha, on the platforms where they already are.'],
  ['Never Set Foot in a Newsroom', 'Journalists who built their audiences without ever working on staff in a newsroom.'],
  ['Bigger Without a Newsroom', 'Journalists who left a newsroom and built something bigger on their own: a larger audience, more money than their staff job paid, or more impact.'],
  ['Local, Reinvented', 'Creators covering their cities and towns in new ways, often where local news has thinned out.'],
  ['The Beat Nobody Had', 'Creators who built a beat no newsroom was covering, for an audience nobody was serving.'],
  ['Creators Inside the Newsroom', 'Journalists bringing creator-style work, and a following of their own, inside news organizations.'],
  ['Platform Pioneers', "Creators inventing new ways to deliver information, on platforms and in formats news hasn't tried."],
  ['The Equippers', 'Creators who help people understand something deeply enough to act on it.'],
  ['Democracy Messengers', 'Creators helping their communities understand how democracy, politics and government actually work.'],
  ['On the Bubble', "Creators on the cusp. They've grown past solo work and are building media businesses of their own."],
];
const CAT_NAMES = CATEGORIES.map((c) => c[0]);

const PLATFORMS = ['TikTok', 'YouTube', 'Instagram', 'Substack', 'beehiiv', 'Ghost', 'Other newsletter', 'Podcast', 'X', 'Threads', 'Bluesky', 'LinkedIn', 'Facebook', 'Twitch', 'Website', 'Other'];
const REVENUE = [
  'Reader revenue (subscriptions, memberships, donations)', 'Sponsorships and brand deals',
  'Platform payouts (creator funds, revenue share)', 'Ads (programmatic)', 'Grants or philanthropy',
  'Speaking and events', 'Teaching, courses or consulting', 'Licensing or syndication',
  'Freelance work for other outlets', 'Books', 'Merch or products', 'Other',
];
const INCOME = ['Under $25,000', '$25,000 to $50,000', '$50,000 to $100,000', '$100,000 to $200,000', '$200,000 to $500,000', '$500,000 to $1 million', 'Over $1 million', 'Prefer not to say'];
const YESNO = ['Yes', 'No', 'Not sure', 'Prefer not to say'];
const GENDER = ['Woman', 'Man', 'Nonbinary', 'Prefer to self-describe', 'Prefer not to say'];
const RACE = ['Asian', 'Black or African American', 'Hispanic or Latino/a/e', 'Middle Eastern or North African', 'Native American or Alaska Native', 'Native Hawaiian or Pacific Islander', 'White', 'Prefer to self-describe', 'Prefer not to say'];
const LGBTQ = ['Yes', 'No', 'Prefer not to say'];
const AGE = ['Under 25', '25 to 34', '35 to 44', '45 to 54', '55 to 64', '65 or older', 'Prefer not to say'];
const OPTIONS = { platforms: PLATFORMS, revenue: REVENUE, income: INCOME, yesno: YESNO, gender: GENDER, race: RACE, lgbtq: LGBTQ, age: AGE };

// Responses tab, in this order. Keep the header row in the sheet the same.
const RESP_COLS = [
  'honoree_id', 'name_on_list', 'category', 'status', 'submitted_at', 'updated_at', 'embargo_ack_at',
  'brand', 'pronouns', 'location', 'primary_link', 'handles', 'followers_total', 'followers_as_of',
  'paying_subscribers', 'show_paying_on_list', 'year_launched', 'newsroom_background', 'newsroom_where',
  'solo_or_team', 'team_size', 'revenue_sources', 'revenue_primary', 'ethics_policy',
  'bio', 'audience', 'impact', 'new_year_goal', 'goal_quote_ok', 'headshot', 'headshot_permission', 'photo_credit', 'hires_photo_link',
  'pronunciation', 'contact_email', 'agent_contact', 'anything_else',
  'TOTALS ONLY >', 'income_band', 'liability_insurance', 'has_agent_or_manager',
  'gender', 'race_ethnicity', 'lgbtqia', 'age_range',
];

function closesAt() {
  const t = Date.parse(process.env.P100_SURVEY_CLOSES_AT || DEFAULT_CLOSE);
  return isNaN(t) ? Date.parse(DEFAULT_CLOSE) : t;
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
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
    iss: email, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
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
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Sheets read ${res.status}`);
  const d = await res.json();
  return (d.valueRanges || []).map((v) => v.values || []);
}

async function sheetsWrite(method, path, body) {
  const token = await googleToken();
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SURVEY_SHEET}/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Sheets write ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
}

// One row per honoree: update it in place if it's there, otherwise add it.
async function upsertResponse(row) {
  const [ids] = await batchGet(SURVEY_SHEET, ['Responses!A1:A1000']);
  const idx = ids.findIndex((r) => String(r[0] || '').trim() === row[0]);
  if (idx > 0) {
    const range = encodeURIComponent(`Responses!A${idx + 1}`);
    await sheetsWrite('PUT', `values/${range}?valueInputOption=RAW`, { values: [row] });
  } else {
    const range = encodeURIComponent('Responses!A1');
    await sheetsWrite('POST', `values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: [row] });
  }
}

// —— Read the sheets (cached) ——
const cell = (row, i) => (row[i] == null ? '' : String(row[i]).trim());
let cache = null;

function byHeader(rows) {
  const header = (rows[0] || []).map((h) => String(h).trim().toLowerCase());
  return rows.slice(1).map((r) => {
    const o = {};
    header.forEach((h, i) => { if (h) o[h] = cell(r, i); });
    return o;
  });
}

function parseHonorees(rows) {
  return byHeader(rows).map((h) => ({
    id: h.honoree_id || '',
    key: h.key || '',
    cid: h.candidate_id || '',
    name: h.name || '',
    first: h.first || (h.name || '').split(' ')[0],
    email: (h.email || '').toLowerCase(),
    category: CAT_NAMES.find((c) => c.toLowerCase() === (h.category || '').toLowerCase()) || h.category || '',
    brand: h.brand || '',
    status: (h.status || '').toLowerCase(),
  })).filter((h) => h.id && h.key && h.name && h.status !== 'off');
}

async function readAll() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const [[honorees], [ballot], [panelists]] = await Promise.all([
    batchGet(SURVEY_SHEET, ['Honorees!A1:Z500']),
    batchGet(NOM_SHEET, ["'Ballot data'!A1:AZ1000"]).catch(() => [[]]),
    batchGet(PANEL_SHEET, ['Panelists!A2:H200']),
  ]);
  const ballotRows = {};
  byHeader(ballot).forEach((r) => { if (r.candidate_id && !ballotRows[r.candidate_id]) ballotRows[r.candidate_id] = r; });
  const chairKeys = panelists.filter((r) => cell(r, 5).toLowerCase() === 'chair' && cell(r, 6)).map((r) => cell(r, 6));
  const data = { honorees: parseHonorees(honorees), ballot: ballotRows, chairKeys };
  cache = { at: Date.now(), data };
  return data;
}

// What we already know, from the ballot, so they confirm instead of starting blank.
function prefillFor(h, data) {
  const b = data.ballot[h.cid] || {};
  const plats = String(b.platforms || '').split(/[;,]/).map((x) => x.trim()).filter(Boolean);
  const norm = (p) => {
    const hit = PLATFORMS.find((x) => x.toLowerCase() === p.toLowerCase());
    if (hit) return hit;
    if (/newsletter/i.test(p)) return 'Other newsletter';
    if (/^x\b|twitter/i.test(p)) return 'X';
    return 'Other';
  };
  const handles = [];
  plats.forEach((p) => { const n = norm(p); if (!handles.some((x) => x.platform === n && n !== 'Other')) handles.push({ platform: n, url: '', followers: '' }); });
  if (b.primary_link) {
    const u = b.primary_link.toLowerCase();
    const guess = [['tiktok.com', 'TikTok'], ['youtube.com', 'YouTube'], ['instagram.com', 'Instagram'], ['substack.com', 'Substack'], ['beehiiv.com', 'beehiiv']].find(([d]) => u.includes(d));
    const target = (guess && handles.find((x) => x.platform === guess[1])) || (!guess && handles.find((x) => /newsletter|Website/.test(x.platform)));
    if (target) target.url = b.primary_link;
    else handles.unshift({ platform: guess ? guess[1] : 'Website', url: b.primary_link, followers: '' });
  }
  return {
    name_on_list: h.name,
    brand: h.brand || String(b.work || '').replace(/\s*\((YouTube|TikTok|Instagram|Substack|Podcast)\)\s*$/i, ''),
    location: b.location || '',
    primary_link: b.primary_link || '',
    handles: handles.slice(0, 8),
  };
}

// —— Answers ——
const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const longStr = (v, max) => String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max);
const pick = (v, list) => (list.includes(v) ? v : '');
const picks = (v, list) => (Array.isArray(v) ? [...new Set(v.filter((x) => list.includes(x)))] : []);
const num = (v) => {
  const n = String(v == null ? '' : v).replace(/[^0-9]/g, '');
  return n ? String(Math.min(Number(n), 9e9)) : '';
};
const url = (v) => {
  const s = str(v, 500);
  if (!s) return '';
  const withScheme = /^https?:\/\//i.test(s) ? s : (/^[\w-]+(\.[\w-]+)+/.test(s) ? 'https://' + s : '');
  return withScheme;
};
const email = (v) => { const s = str(v, 200).toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : ''; };
const monthNow = () => new Date().toISOString().slice(0, 7);

function sanitize(input, prev) {
  const s = input && typeof input === 'object' ? input : {};
  const p = prev || {};
  const out = {};
  out.embargo_ok = !!s.embargo_ok;
  out.embargo_at = out.embargo_ok ? (p.embargo_at || new Date().toISOString()) : '';

  out.name_on_list = str(s.name_on_list, 120);
  out.brand = str(s.brand, 160);
  out.pronouns = str(s.pronouns, 40);
  out.location = str(s.location, 120);
  out.primary_link = url(s.primary_link);
  const prevH = Array.isArray(p.handles) ? p.handles : [];
  out.handles = (Array.isArray(s.handles) ? s.handles : []).slice(0, 12).map((h) => {
    const platform = pick(h && h.platform, PLATFORMS);
    const link = url(h && h.url);
    const followers = num(h && h.followers);
    if (!platform && !link) return null;
    const old = prevH.find((x) => x.platform === platform && x.url === link);
    const as_of = followers ? (old && old.followers === followers && old.as_of ? old.as_of : monthNow()) : '';
    return { platform, url: link, followers, as_of };
  }).filter(Boolean);

  out.paying = num(s.paying);
  out.paying_public = !!s.paying_public && !!out.paying;
  const yr = num(s.launched);
  out.launched = yr && +yr >= 1990 && +yr <= new Date().getFullYear() ? yr : '';
  out.newsroom = pick(s.newsroom, ['Yes', 'No']);
  out.newsroom_where = out.newsroom === 'Yes' ? str(s.newsroom_where, 300) : '';
  out.team = pick(s.team, ['Solo', 'Team']);
  out.team_size = out.team === 'Team' ? num(s.team_size) : '';
  out.revenue = picks(s.revenue, REVENUE);
  out.revenue_primary = out.revenue.includes(s.revenue_primary) ? s.revenue_primary : '';
  out.ethics = pick(s.ethics, ['link', 'none']);
  out.ethics_url = out.ethics === 'link' ? url(s.ethics_url) : '';

  out.income = pick(s.income, INCOME);
  out.insurance = pick(s.insurance, YESNO);
  out.agent = pick(s.agent, YESNO);
  out.agent_contact = out.agent === 'Yes' ? str(s.agent_contact, 300) : '';
  out.gender = pick(s.gender, GENDER);
  out.gender_self = out.gender === 'Prefer to self-describe' ? str(s.gender_self, 80) : '';
  out.race = picks(s.race, RACE);
  out.race_self = out.race.includes('Prefer to self-describe') ? str(s.race_self, 120) : '';
  out.lgbtq = pick(s.lgbtq, LGBTQ);
  out.age = pick(s.age, AGE);

  out.bio = longStr(s.bio, 900);
  out.audience = longStr(s.audience, 900);
  out.impact = longStr(s.impact, 2000);
  out.goal = longStr(s.goal, 900);
  out.goal_quote_ok = !!s.goal_quote_ok;
  out.photo_ok = !!s.photo_ok;
  out.photo_credit = str(s.photo_credit, 120);
  out.photo_link = url(s.photo_link);
  out.pronunciation = str(s.pronunciation, 160);
  out.contact_email = email(s.contact_email);
  out.anything = longStr(s.anything, 3000);

  // photo and submitted_at are server-owned and live in their own blobs (see load()).
  return out;
}

// What still stops a submit. Kept short on purpose: everything else is optional.
function missing(a) {
  const m = [];
  if (!a.embargo_ok) m.push('embargo');
  if (!a.name_on_list) m.push('name_on_list');
  if (!a.handles.some((h) => h.url)) m.push('handles');
  if (!a.bio) m.push('bio');
  if (!a.photo && !a.photo_link) m.push('photo');
  if ((a.photo || a.photo_link) && !a.photo_ok) m.push('photo_ok');
  if (!a.contact_email) m.push('contact_email');
  return m;
}

function responseRow(h, a, status) {
  const handles = a.handles.map((x) => `${x.platform}: ${x.url || '(no link)'}${x.followers ? ` (${Number(x.followers).toLocaleString('en-US')}${x.as_of ? ', ' + x.as_of : ''})` : ''}`).join('\n');
  const total = a.handles.reduce((t, x) => t + (Number(x.followers) || 0), 0);
  const asOf = a.handles.map((x) => x.as_of).filter(Boolean).sort().pop() || '';
  const v = {
    honoree_id: h.id, name_on_list: a.name_on_list, category: h.category, status,
    submitted_at: a.submitted_at, updated_at: new Date().toISOString(), embargo_ack_at: a.embargo_at,
    brand: a.brand, pronouns: a.pronouns, location: a.location, primary_link: a.primary_link, handles,
    followers_total: total ? String(total) : '', followers_as_of: asOf,
    paying_subscribers: a.paying, show_paying_on_list: a.paying ? (a.paying_public ? 'yes' : 'no') : '',
    year_launched: a.launched, newsroom_background: a.newsroom, newsroom_where: a.newsroom_where,
    solo_or_team: a.team, team_size: a.team_size, revenue_sources: a.revenue.join('; '), revenue_primary: a.revenue_primary,
    ethics_policy: a.ethics === 'link' ? a.ethics_url : (a.ethics === 'none' ? 'none posted' : ''),
    bio: a.bio, audience: a.audience, impact: a.impact, new_year_goal: a.goal, goal_quote_ok: a.goal ? (a.goal_quote_ok ? 'yes' : 'no') : '', headshot: a.photo ? `uploaded ${a.photo.w && a.photo.h ? a.photo.w + 'x' + a.photo.h : ''}`.trim() : '',
    headshot_permission: a.photo_ok ? 'yes' : 'no', photo_credit: a.photo_credit, hires_photo_link: a.photo_link,
    pronunciation: a.pronunciation, contact_email: a.contact_email, agent_contact: a.agent_contact, anything_else: a.anything,
    'TOTALS ONLY >': '', income_band: a.income, liability_insurance: a.insurance, has_agent_or_manager: a.agent,
    gender: a.gender_self ? `${a.gender}: ${a.gender_self}` : a.gender,
    race_ethnicity: a.race.join('; ') + (a.race_self ? ` (${a.race_self})` : ''), lgbtqia: a.lgbtq, age_range: a.age,
  };
  return RESP_COLS.map((c) => (v[c] == null ? '' : String(v[c])));
}

// —— Blobs ——
// Three small blobs per honoree, so writes never clobber each other under the
// store's eventual consistency (a save that reads a stale record can't wipe a
// photo uploaded a second earlier, or a submit):
//   a-…  answers typed so far      p-…  the headshot itself
//   m-…  headshot details          s-…  submitted_at
async function blobStore(event) {
  const { connectLambda, getStore } = require('@netlify/blobs');
  connectLambda(event);
  return getStore(BLOB_STORE);
}
// Store reads can lag a write by up to a minute. So the photo upload hands the
// page a signed receipt, and a later save or submit that can't read the photo
// details yet takes the receipt as proof instead.
function sigFor(id, m) {
  const secret = String(process.env.GOOGLE_PRIVATE_KEY || 'p100');
  return crypto.createHmac('sha256', secret).update([id, m.at, m.bytes, m.w, m.h, m.type].join('|')).digest('hex').slice(0, 32);
}
function receipt(id, claimed) {
  if (!claimed || typeof claimed !== 'object' || typeof claimed.sig !== 'string') return null;
  const m = { at: String(claimed.at || ''), bytes: Number(claimed.bytes) || 0, w: Number(claimed.w) || 0, h: Number(claimed.h) || 0, type: String(claimed.type || '') };
  const good = sigFor(id, m);
  return claimed.sig.length === good.length && crypto.timingSafeEqual(Buffer.from(claimed.sig), Buffer.from(good)) ? Object.assign(m, { sig: good }) : null;
}
const keyFor = (prefix, id) => prefix + '-' + crypto.createHash('sha256').update(id).digest('hex').slice(0, 32);

async function load(store, id) {
  const [rec, meta, status] = await Promise.all([
    store.get(keyFor('a', id), { type: 'json' }),
    store.get(keyFor('m', id), { type: 'json' }),
    store.get(keyFor('s', id), { type: 'json' }),
  ]);
  if (!rec && !meta && !status) return null;
  const answers = Object.assign(sanitize(rec ? rec.answers : {}, rec ? rec.answers : null), {
    photo: meta && meta.at ? meta : null,
    submitted_at: status && status.submitted_at ? status.submitted_at : '',
  });
  if (rec && rec.answers && rec.answers.embargo_at) answers.embargo_at = rec.answers.embargo_at;
  return { answers, saved_at: rec ? rec.saved_at : (meta && meta.at) || null, started: !!rec };
}

function imageResponse(buf, type) {
  return {
    statusCode: 200,
    headers: { 'Content-Type': type || 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow' },
    body: Buffer.from(buf).toString('base64'),
    isBase64Encoded: true,
  };
}

function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return '';
}

function publicView(h, data, rec, closed) {
  const pair = data.honorees.filter((o) => o.cid && o.cid === h.cid && o.id !== h.id).map((o) => o.name);
  const cat = CATEGORIES.find((c) => c[0] === h.category);
  return {
    me: { first: h.first, name: h.name, category: h.category, category_blurb: cat ? cat[1] : '', brand: h.brand, pair_with: pair, test: h.status === 'test' },
    categories: CATEGORIES.map(([name, blurb]) => ({ name, blurb })),
    options: OPTIONS,
    prefill: prefillFor(h, data),
    answers: rec && rec.started ? rec.answers : (rec ? { photo: rec.answers.photo, submitted_at: rec.answers.submitted_at } : null),
    saved_at: rec ? rec.saved_at : null,
    closes_at: new Date(closesAt()).toISOString(),
    closed,
  };
}

exports.handler = async (event) => {
  const ip = String((event.headers && (event.headers['x-nf-client-connection-ip'] || event.headers['x-forwarded-for'])) || 'unknown').split(',')[0].trim();
  if (tooManyMisses(ip)) return json(429, { error: 'too_many_tries' });

  let body = {};
  if (event.httpMethod === 'POST') {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
    if (raw.length > 6500000) return json(413, { error: 'too_big' });
    try { body = JSON.parse(raw || '{}'); } catch (e) { return json(400, { error: 'bad_json' }); }
    if (raw.length > 200000 && body.action !== 'photo') return json(413, { error: 'too_big' });
  } else if (event.httpMethod !== 'GET') {
    return json(405, { error: 'method_not_allowed' });
  }
  const q = event.queryStringParameters || {};
  const k = String(body.k || q.k || '').trim();
  if (k.length < 16 || k.length > 64 || !/^[A-Za-z0-9_-]+$/.test(k)) { recordMiss(ip); return json(404, { error: 'not_found' }); }

  let data;
  try { data = await readAll(); } catch (err) {
    console.error('p100-survey: read failed', err && err.message);
    return json(503, { error: 'unavailable' });
  }
  const same = (a) => a.length === k.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(k));
  const isChair = data.chairKeys.some(same);
  const me = isChair ? null : data.honorees.find((h) => same(h.key));
  if (!isChair && !me) { recordMiss(ip); return json(404, { error: 'not_found' }); }

  const store = await blobStore(event);
  const closed = Date.now() > closesAt();

  // —— Chair views ——
  if (isChair) {
    if (event.httpMethod !== 'GET') return json(405, { error: 'method_not_allowed' });
    if (q.photo) {
      const h = data.honorees.find((x) => x.id === q.photo);
      if (!h) return json(404, { error: 'not_found' });
      const img = await store.get(keyFor('p', h.id), { type: 'arrayBuffer' });
      if (!img) return json(404, { error: 'no_photo' });
      const meta = await store.get(keyFor('m', h.id), { type: 'json' });
      return imageResponse(img, meta && meta.type);
    }
    if (q.view === 'tracker') {
      const rows = await Promise.all(data.honorees.map(async (h) => {
        const rec = await load(store, h.id);
        const a = rec && rec.answers;
        return {
          id: h.id, name: h.name, category: h.category, email: h.email, test: h.status === 'test',
          state: !a ? 'not started' : (a.submitted_at ? 'submitted' : 'in progress'),
          saved_at: rec ? rec.saved_at : null, submitted_at: a ? a.submitted_at || null : null,
          missing: a ? missing(a) : null,
        };
      }));
      return json(200, { honorees: rows, closes_at: new Date(closesAt()).toISOString() });
    }
    return json(200, { chair: true, note: 'Add &view=tracker to see who has started and finished.' });
  }

  if (event.httpMethod === 'GET') {
    if (q.photo) {
      const img = await store.get(keyFor('p', me.id), { type: 'arrayBuffer' });
      if (!img) return json(404, { error: 'no_photo' });
      const meta = await store.get(keyFor('m', me.id), { type: 'json' });
      return imageResponse(img, meta && meta.type);
    }
    return json(200, publicView(me, data, await load(store, me.id), closed));
  }

  if (closed) return json(423, { error: 'closed' });
  const action = String(body.action || '');
  const rec = await load(store, me.id);
  const prev = rec && rec.started ? rec.answers : null;
  const claimed = body.answers && typeof body.answers === 'object' ? body.answers : {};
  const known = {
    photo: (rec && rec.answers.photo) || (action !== 'photo_remove' ? receipt(me.id, claimed.photo) : null),
    submitted_at: rec ? rec.answers.submitted_at : '',
  };
  const reply = (answers, saved_at) => json(200, { ok: true, saved_at, answers, missing: missing(answers) });

  if (action === 'save') {
    const typed = sanitize(body.answers, prev);
    const saved_at = new Date().toISOString();
    await store.setJSON(keyFor('a', me.id), { id: me.id, saved_at, answers: typed });
    // A read can lag a write by a few seconds. Trust the page's word that a photo
    // or a submit happened, as long as it's no newer than ours: it only affects
    // the "what's missing" list, never what's stored.
    const answers = Object.assign({}, typed, known);
    // Already submitted: keep the sheet row current too, so Liz never reads stale answers.
    if (answers.submitted_at) {
      try { await upsertResponse(responseRow(me, answers, 'submitted (edited)')); } catch (err) { console.error('p100-survey: sheet update failed', err && err.message); }
    }
    return reply(answers, saved_at);
  }

  if (action === 'photo') {
    const m = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || ''));
    if (!m) return json(400, { error: 'bad_photo' });
    const buf = Buffer.from(m[2], 'base64');
    const type = sniffImage(buf);
    if (!type) return json(400, { error: 'bad_photo' });
    if (buf.length > MAX_PHOTO_BYTES) return json(413, { error: 'photo_too_big' });
    const meta = {
      at: new Date().toISOString(), bytes: buf.length, type,
      w: Math.max(0, Math.min(20000, Math.round(Number(body.w) || 0))),
      h: Math.max(0, Math.min(20000, Math.round(Number(body.h) || 0))),
    };
    meta.sig = sigFor(me.id, meta);
    await store.set(keyFor('p', me.id), buf);
    await store.setJSON(keyFor('m', me.id), meta);
    const answers = Object.assign(sanitize(prev || {}, prev), known, { photo: meta });
    if (answers.submitted_at) {
      try { await upsertResponse(responseRow(me, answers, 'submitted (edited)')); } catch (err) { console.error('p100-survey: sheet update failed', err && err.message); }
    }
    return reply(answers, meta.at);
  }

  if (action === 'photo_remove') {
    await store.delete(keyFor('p', me.id));
    await store.delete(keyFor('m', me.id));
    const answers = Object.assign(sanitize(prev || {}, prev), known, { photo: null });
    return reply(answers, new Date().toISOString());
  }

  if (action === 'submit') {
    const typed = sanitize(body.answers || prev, prev);
    const saved_at = new Date().toISOString();
    await store.setJSON(keyFor('a', me.id), { id: me.id, saved_at, answers: typed });
    const answers = Object.assign({}, typed, { photo: known.photo, submitted_at: known.submitted_at });
    const m = missing(answers);
    if (m.length) return json(400, { error: 'incomplete', missing: m, answers });
    const first = !answers.submitted_at;
    answers.submitted_at = answers.submitted_at || saved_at;
    try {
      await upsertResponse(responseRow(me, answers, first ? 'submitted' : 'submitted (edited)'));
    } catch (err) {
      console.error('p100-survey: sheet write failed', err && err.message);
      return json(503, { error: 'unavailable' });
    }
    await store.setJSON(keyFor('s', me.id), { submitted_at: answers.submitted_at, last_at: saved_at });
    return reply(answers, saved_at);
  }

  return json(400, { error: 'bad_action' });
};

// For tests only.
exports._test = { sanitize, missing, responseRow, prefillFor, RESP_COLS, _resetCache: () => { cache = null; } };

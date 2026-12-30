// rsvp.js — Netlify serverless function
// -------------------------------------------------------
// Invite-only RSVP system. First used for Covering Washington in the
// Creator Era (March 30, 2027). Powers:
//   rsvp.html        what guests see (personal link, student link,
//                    partner link, press credentials, lost link)
//   rsvp-admin.html  what Liz and the team see
// and the "Request an invitation" form on covering-washington.html.
//
// Data lives in the rsvp_* tables of the projectc-community Supabase
// project. Seats are claimed by two database functions (rsvp_claim_main,
// rsvp_claim_session) that lock rows, so the last seat can't be taken twice.
//
// URLS (see netlify.toml)
//   projectc.com/<path>/rsvp/<code>        a guest's personal page
//   projectc.com/<path>/rsvp/students      shared GW student link
//   projectc.com/<path>/rsvp/p/<code>      a partner block link
//   projectc.com/<path>/rsvp/press         press credential request
//   projectc.com/<path>/rsvp               "find my link"
//   projectc.com/<path>/rsvp/admin         the dashboard
//
// ENV VARS (all already exist for other functions)
//   SUPABASE_COMMUNITY_URL, SUPABASE_COMMUNITY_SECRET_KEY
//   MEMBERS_SESSION_SECRET, RESEND_API_KEY
//   RSVP_FROM_EMAIL (optional). Mail goes from the event inbox,
//   coveringwashington@projectc.com (projectc.com verified in Resend
//   Dec 13, 2026). Set this only to send from a different address.

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_COMMUNITY_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_COMMUNITY_SECRET_KEY;
const BASE_SECRET = process.env.MEMBERS_SESSION_SECRET;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.RSVP_FROM_EMAIL || 'Covering Washington <coveringwashington@projectc.com>';

const SITE = 'https://projectc.com';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_NOMINATIONS = 3;

const CATEGORIES = {
  creator: 'Creator journalist',
  newsroom: 'Newsroom or publisher',
  platform: 'Platform or funder',
  research: 'Researcher or academic',
  politics: 'Hill, campaign or comms',
  student: 'GW student',
  press: 'Press',
  other: 'Other',
};
const PLATFORMS = ['Substack', 'YouTube', 'TikTok', 'Podcast', 'Instagram', 'Other'];
const BEATS = ['Congress', 'White House', 'Elections and 2028', 'Policy', 'Other'];
const STATUSES = ['invited', 'yes', 'no', 'waitlist', 'offered', 'cancelled'];
const POOLS = ['speakers', 'staff', 'crew', 'students', 'guests'];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function json(statusCode, body) {
  return { statusCode, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }, body: JSON.stringify(body) };
}
function db() {
  return createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
}
function key() {
  return crypto.createHmac('sha256', BASE_SECRET).update('rsvp-v1').digest();
}
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signToken(payload) {
  const encoded = b64url(JSON.stringify(payload));
  return `${encoded}.${b64url(crypto.createHmac('sha256', key()).update(encoded).digest())}`;
}
function readToken(token) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const a = Buffer.from(sig);
  const b = Buffer.from(b64url(crypto.createHmac('sha256', key()).update(encoded).digest()));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    if (p.k !== 'rsvp-admin' || !p.e || !p.x || Date.now() > p.x) return null;
    return p;
  } catch (_) { return null; }
}
function hashCode(email, code) { return crypto.createHmac('sha256', key()).update(`${email}:${code}`).digest('hex'); }
function newCode() { return b64url(crypto.randomBytes(12)); }
function newCheckin() { return crypto.randomBytes(5).toString('hex').toUpperCase(); }
function cleanEmail(v) { return String(v || '').trim().toLowerCase().slice(0, 254); }
function isEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); }
function str(v, max) { return String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, max); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function firstName(name) { return String(name || '').trim().split(/\s+/)[0] || 'there'; }
function now() { return new Date().toISOString(); }
function linkFor(ev, g) { return `${SITE}/${ev.path}/rsvp/${g.code}`; }
function clientIp(event) {
  const h = event.headers || {};
  return String(h['x-nf-client-connection-ip'] || (h['x-forwarded-for'] || '').split(',')[0] || 'unknown').trim();
}
const hits = new Map();
function rateLimited(k, max, windowMs) {
  const t = Date.now();
  const r = hits.get(k);
  if (!r || t - r.t > windowMs) { hits.set(k, { t, n: 1 }); return false; }
  r.n += 1;
  return r.n > max;
}
function fmtET(iso, opts) {
  try { return new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', ...(opts || { dateStyle: 'long', timeStyle: 'short' }) }) + ' ET'; } catch (_) { return iso; }
}

// ---------------------------------------------------------------------------
// Email (Resend)
// ---------------------------------------------------------------------------
// If Resend refuses the event address (403/422, usually because the domain
// isn't verified yet), the same message goes out from the long-verified
// community@projectc.biz instead, so nothing bounces.
const FALLBACK_FROM = 'Covering Washington <community@projectc.biz>';
async function resendPost(path, payload) {
  const res = await fetch('https://api.resend.com' + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && !data.error, status: res.status, data };
}
async function sendEmail({ to, subject, html, text, replyTo, attachments }) {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY missing');
  const payload = { from: FROM_EMAIL, to: [to], reply_to: replyTo || 'coveringwashington@projectc.com', subject, html, text };
  if (attachments && attachments.length) payload.attachments = attachments;
  let r = await resendPost('/emails', payload);
  if (!r.ok && [403, 422].includes(r.status) && FROM_EMAIL !== FALLBACK_FROM) {
    console.warn('rsvp: sender refused, falling back', JSON.stringify(r.data.error || r.data));
    r = await resendPost('/emails', { ...payload, from: FALLBACK_FROM });
  }
  if (!r.ok) throw new Error('Resend: ' + JSON.stringify(r.data.error || r.data));
  return r.data;
}
async function sendBatch(list) {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY missing');
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100);
    const shape = (from) => chunk.map((m) => ({ from, to: [m.to], reply_to: m.replyTo || 'coveringwashington@projectc.com', subject: m.subject, html: m.html, text: m.text }));
    let r = await resendPost('/emails/batch', shape(FROM_EMAIL));
    if (!r.ok && [403, 422].includes(r.status) && FROM_EMAIL !== FALLBACK_FROM) {
      console.warn('rsvp: batch sender refused, falling back', JSON.stringify(r.data.error || r.data));
      r = await resendPost('/emails/batch', shape(FALLBACK_FROM));
    }
    if (!r.ok) throw new Error('Resend batch: ' + JSON.stringify(r.data.error || r.data));
    if (i + 100 < list.length) await new Promise((res) => setTimeout(res, 600));
  }
}
function shell(inner, ev) {
  const s = (ev && ev.settings) || {};
  const foot = ev
    ? `${esc(ev.name)} &middot; ${esc(s.dateLine || '')} &middot; ${esc(s.venue || '')}<br>Presented by Project C &middot; Hosted by GW&rsquo;s School of Media and Public Affairs`
    : 'Project C &middot; projectc.com';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;padding:0;background:#ffffff;">
<div style="max-width:560px;margin:0 auto;padding:32px 24px;font-family:Inter,-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#15171A;line-height:1.55;font-size:15px;">
  <div style="height:6px;background:linear-gradient(90deg,#00AEEF 0 20%,#EC008C 20% 40%,#FFE800 40% 60%,#15171A 60% 80%,#FE6B41 80% 100%);margin-bottom:24px;"></div>
  <div style="font-family:Anton,Impact,'Arial Narrow',sans-serif;font-size:26px;line-height:1;text-transform:uppercase;color:#003A5D;margin-bottom:22px;">Covering Washington<br><span style="font-family:Georgia,serif;font-style:italic;text-transform:none;color:#B74D2F;font-size:20px;">in the creator era</span></div>
  ${inner}
  <div style="border-top:2px solid #15171A;margin-top:32px;padding-top:12px;font-size:12px;color:#5b5d60;line-height:1.5;">${foot}</div>
</div></body></html>`;
}
function button(href, label) {
  return `<p style="margin:24px 0;"><a href="${esc(href)}" style="display:inline-block;background:#15171A;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;letter-spacing:0.05em;text-transform:uppercase;padding:14px 22px;border:2px solid #15171A;">${esc(label)}</a></p>`;
}
// Blank lines split paragraphs. A paragraph whose lines all start with "* " or
// "- " becomes a bulleted list.
function paras(text) {
  return String(text || '').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean).map((p) => {
    const lines = p.split('\n');
    if (lines.every((l) => /^\s*[*\-\u2022]\s+/.test(l))) {
      return `<ul style="margin:0 0 14px;padding-left:20px;">${lines.map((l) => `<li style="margin:0 0 6px;">${esc(l.replace(/^\s*[*\-\u2022]\s+/, ''))}</li>`).join('')}</ul>`;
    }
    return `<p style="margin:0 0 14px;">${esc(p).replace(/\n/g, '<br>')}</p>`;
  }).join('');
}
// {academy} becomes the Creator Academy paragraph (settings.academyBlurb) for
// guests marked as creators, and disappears for everyone else.
function fill(t, g, ev) {
  const blurb = String(((ev && ev.settings) || {}).academyBlurb || '').trim();
  const isCreator = g.category === 'creator' && blurb;
  return String(t || '')
    .replace(/\n*[ \t]*\{academy\}[ \t]*\n*/g, isCreator ? '\n\n' + blurb + '\n\n' : '\n\n')
    .replace(/\{first(?:_name)?\}/g, firstName(g.name)).replace(/\{name\}/g, g.name || '').replace(/\{link\}/g, linkFor(ev, g)).replace(/\{event\}/g, ev.name);
}
// {rsvp} in the body marks where the RSVP button goes; without it the button
// follows the message.
function linkEmail(ev, g, { subject, body, label, note }) {
  const s = ev.settings || {};
  const text = fill(body, g, ev);
  const link = linkFor(ev, g);
  const foot = note || "This link is just for you. Please don't forward it.";
  const parts = text.split(/[ \t]*\{rsvp\}[ \t]*/);
  const before = parts[0];
  const after = parts.slice(1).join('');
  return {
    to: g.email,
    replyTo: s.contactEmail,
    subject: fill(subject, g, ev),
    text: parts.length > 1
      ? `${before.trimEnd()}\n\n${label || 'RSVP'}: ${link}\n\n${after.trim()}\n\n${foot}`
      : `${text}\n\nYour personal link: ${link}\n\n${foot}`,
    html: shell(`${paras(before)}${button(link, label || 'RSVP')}${parts.length > 1 ? paras(after) : ''}<p style="margin:0;color:#5b5d60;font-size:13px;">${esc(foot)}</p>`, ev),
  };
}
function inviteEmail(ev, g, subject, body) {
  const s = ev.settings || {};
  return linkEmail(ev, g, { subject: subject || s.inviteSubject, body: body || s.inviteBody, label: s.inviteButton || 'RSVP', note: s.inviteNote });
}

// .ics calendar file for the confirmation email
function icsFor(ev, g, sessions) {
  const s = ev.settings || {};
  const times = (s.sessionTimes || {});
  let start = s.startsAt; let end = s.endsAt; let title = ev.name;
  if (g.pass === 'caucus_only') {
    const sel = sessions.find((x) => times[x.key]);
    if (sel) { start = times[sel.key].start; end = times[sel.key].end; title = `${ev.name}: ${sel.name}`; }
  }
  if (!start || !end) return null;
  const z = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const fold = (t) => String(t).replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Project C//RSVP//EN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${g.id}@projectc.com`,
    `DTSTAMP:${z(now())}`,
    `DTSTART:${z(start)}`,
    `DTEND:${z(end)}`,
    `SUMMARY:${fold(title)}`,
    `LOCATION:${fold([s.venue, s.venueLine].filter(Boolean).join(', '))}`,
    `DESCRIPTION:${fold(`Your RSVP: ${linkFor(ev, g)}`)}`,
    `URL:${linkFor(ev, g)}`,
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return Buffer.from(lines.join('\r\n')).toString('base64');
}

function sessionLines(sel) {
  return sel.map((x) => `${x.name}${x.status === 'waitlist' ? ' (waitlist)' : ''}${x.when_line ? ` · ${x.when_line}` : ''}`);
}
function confirmationEmail(ev, g, sel) {
  const s = ev.settings || {};
  const link = linkFor(ev, g);
  const isYes = g.status === 'yes';
  const isWait = g.status === 'waitlist';
  const what = g.pass === 'caucus_only' ? 'your caucus pass' : 'the main program';
  const lines = sessionLines(sel);
  const intro = isYes
    ? `You're confirmed for ${what} of ${ev.name} on ${s.dateLine}, at ${s.venue}${s.venueLine ? `, ${s.venueLine}` : ''}.`
    : `Thanks for saying yes. The room is full right now, so you're on the waitlist for ${what}. If a seat opens, we'll email you and hold it for ${s.offerHours || 48} hours.`;
  const record = 'A reminder that the main program is on the record and will be filmed. The caucuses run under the Chatham House Rule and are not recorded.';
  const text = [
    `Hi ${firstName(g.name)},`, '', intro, '',
    lines.length ? `Your sessions:\n${lines.map((l) => '  ' + l).join('\n')}\n` : '',
    isYes && s.provided ? s.provided + '\n' : '',
    record, `Code of conduct: ${s.conductUrl}`, '',
    `To change your sessions or cancel: ${link}`, '',
    `Questions? Reply to this email or write ${s.contactEmail}.`,
  ].join('\n');
  const html = shell(`
    <p style="margin:0 0 14px;">Hi ${esc(firstName(g.name))},</p>
    <div style="border:2px solid #15171A;padding:16px 18px;margin:0 0 18px;">
      <div style="font-size:11px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:${isYes ? '#0B6A8A' : '#B74D2F'};margin-bottom:8px;">${isYes ? "You're confirmed" : "You're on the waitlist"}</div>
      <p style="margin:0;">${esc(intro)}</p>
      ${lines.length ? `<div style="border-top:1px solid #ddd;margin-top:12px;padding-top:10px;font-size:14px;"><b>Your sessions</b><br>${lines.map(esc).join('<br>')}</div>` : ''}
    </div>
    ${isYes && s.provided ? `<p style="margin:0 0 14px;">${esc(s.provided)}</p>` : ''}
    <p style="margin:0 0 14px;">${esc(record)} <a href="${esc(s.conductUrl)}" style="color:#B74D2F;font-weight:700;">Read the code of conduct</a>.</p>
    ${button(link, 'Change or cancel')}
    ${isYes ? '<p style="margin:0;color:#5b5d60;font-size:13px;">A calendar file is attached.</p>' : ''}`, ev);
  const out = { to: g.email, replyTo: s.contactEmail, subject: isYes ? `You're confirmed: ${ev.name}, ${s.dateLine}` : `You're on the waitlist: ${ev.name}`, text, html };
  if (isYes) {
    const ics = icsFor(ev, g, sel);
    if (ics) out.attachments = [{ filename: 'covering-washington.ics', content: ics }];
  }
  return out;
}
function declineEmail(ev, g) {
  const s = ev.settings || {};
  const text = `Hi ${firstName(g.name)},\n\nThanks for letting us know you can't make it to ${ev.name}. We'll miss you.\n\n${g.opt_future ? "We'll send you the field report and news about future events.\n\n" : ''}If your plans change, your link still works: ${linkFor(ev, g)}`;
  return { to: g.email, replyTo: s.contactEmail, subject: `Thanks for letting us know: ${ev.name}`, text, html: shell(paras(text), ev) };
}
function offerEmail(ev, g, what, hours) {
  const s = ev.settings || {};
  const by = fmtET(new Date(Date.now() + hours * 3600000).toISOString(), { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return linkEmail(ev, g, {
    subject: `A seat opened up: ${what}`,
    body: `Hi {first},\n\nGood news. A spot opened up for ${what} at ${ev.name}, and it's yours if you want it.\n\nWe're holding it until ${by}. Open your page and confirm to keep it.`,
    label: 'Confirm my seat',
  });
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
async function eventById(supabase, id) {
  const { data } = await supabase.from('rsvp_events').select('*').eq('id', id).maybeSingle();
  return data;
}
async function eventByPath(supabase, path) {
  if (!path || !/^[a-z0-9-]{2,80}$/.test(path)) return null;
  const { data } = await supabase.from('rsvp_events').select('*').eq('path', path).maybeSingle();
  return data;
}
async function eventBySlug(supabase, slug) {
  const { data } = await supabase.from('rsvp_events').select('*').eq('slug', slug).maybeSingle();
  return data;
}
async function guestByCode(supabase, code) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(code)) return {};
  const { data: g } = await supabase.from('rsvp_guests').select('*').eq('code', code).maybeSingle();
  if (!g) return {};
  return { g, ev: await eventById(supabase, g.event_id) };
}
async function sessionsFor(supabase, eventId) {
  const { data } = await supabase.from('rsvp_sessions').select('*').eq('event_id', eventId).order('sort');
  return data || [];
}
async function selectionsFor(supabase, guestId) {
  const { data } = await supabase.from('rsvp_selections').select('*').eq('guest_id', guestId);
  return data || [];
}
async function sessionCounts(supabase, eventId) {
  const { data } = await supabase.from('rsvp_selections').select('session_id, status, rsvp_guests!inner(event_id, pass)').eq('rsvp_guests.event_id', eventId);
  const out = {};
  for (const r of data || []) {
    const o = out[r.session_id] || (out[r.session_id] = { taken: 0, pass: 0, waitlist: 0 });
    if (r.status === 'yes' || r.status === 'offered') { o.taken += 1; if (r.rsvp_guests.pass === 'caucus_only') o.pass += 1; }
    if (r.status === 'waitlist') o.waitlist += 1;
  }
  return out;
}
async function poolCounts(supabase, eventId) {
  const { data } = await supabase.from('rsvp_guests').select('pool_key, status, pass').eq('event_id', eventId);
  const out = { _total: 0 };
  for (const r of data || []) {
    const o = out[r.pool_key] || (out[r.pool_key] = { yes: 0, waitlist: 0, invited: 0, no: 0, cancelled: 0, offered: 0, caucusOnly: 0 });
    if (r.pass === 'caucus_only') { if (r.status === 'yes') o.caucusOnly += 1; continue; }
    o[r.status] = (o[r.status] || 0) + 1;
    if (r.status === 'yes' || r.status === 'offered') out._total += 1;
  }
  return out;
}
function sessionFull(s, c, pass) {
  if (s.cap == null) return false;
  const taken = (c && c.taken) || 0; const p = (c && c.pass) || 0;
  if (taken >= s.cap) return true;
  if (pass === 'caucus_only') return p >= (s.student_pass_cap || 0);
  return taken - p >= s.cap - (s.student_pass_cap || 0);
}
function sessionVisibleTo(s, g, category) {
  if (!s.enabled) return false;
  if (g.pass === 'caucus_only') return s.allow_student_pass;
  if (s.audience === 'creators' && (category || g.category) !== 'creator') return false;
  return true;
}
function publicEvent(ev) {
  const s = ev.settings || {};
  return {
    slug: ev.slug, path: ev.path, name: ev.name, open: ev.open,
    dateLine: s.dateLine, venue: s.venue, venueLine: s.venueLine, eventUrl: s.eventUrl,
    contactEmail: s.contactEmail, conductUrl: s.conductUrl, provided: s.provided,
    conductShort: s.conductShort, offerHours: s.offerHours || 48, studentDomain: s.studentDomain,
    startsAt: s.startsAt, endsAt: s.endsAt,
    categories: CATEGORIES, platforms: PLATFORMS, beats: BEATS, maxNominations: MAX_NOMINATIONS,
  };
}
function publicGuest(g, sel, nomCount) {
  return {
    name: g.name, email: g.email, title: g.title || '', organization: g.organization || '',
    category: g.category || '', platform: g.platform || '', platformLink: g.platform_link || '', beat: g.beat || '',
    status: g.status, pass: g.pass, source: g.source, pool: g.pool_key,
    accessibility: g.accessibility || '', mediaConsent: !!g.media_consent, conductAgreed: !!g.conduct_agreed_at,
    optNewsletter: g.opt_newsletter, optSmpa: g.opt_smpa, optFuture: g.opt_future,
    offerExpiresAt: g.status === 'offered' ? g.offer_expires_at : null,
    respondedAt: g.responded_at, checkinCode: g.status === 'yes' ? g.checkin_code : null,
    selections: sel, nominationsUsed: nomCount || 0,
  };
}
async function loadGuestView(supabase, ev, g) {
  const sessions = await sessionsFor(supabase, ev.id);
  const counts = await sessionCounts(supabase, ev.id);
  const mine = await selectionsFor(supabase, g.id);
  const { count } = await supabase.from('rsvp_nominations').select('id', { count: 'exact', head: true }).eq('nominated_by', g.id);
  const pc = await poolCounts(supabase, ev.id);
  const { data: pool } = await supabase.from('rsvp_pools').select('*').eq('event_id', ev.id).eq('key', g.pool_key).maybeSingle();
  const pcount = pc[g.pool_key] || {};
  const mainFull = !!pool && (((pcount.yes || 0) + (pcount.offered || 0)) >= pool.cap || pc._total >= ev.total_cap);
  const sel = mine.map((m) => {
    const s = sessions.find((x) => x.id === m.session_id) || {};
    return { key: s.key, name: s.name, when_line: s.when_line, status: m.status, offerExpiresAt: m.status === 'offered' ? m.offer_expires_at : null };
  });
  return {
    event: publicEvent(ev),
    guest: publicGuest(g, sel, count),
    mainFull,
    sessions: sessions.filter((s) => s.enabled).map((s) => ({
      key: s.key, name: s.name, kind: s.kind, group: s.pick_group, description: s.description,
      when: s.when_line, where: s.where_line, audience: s.audience, studentPass: s.allow_student_pass,
      needsConfirmation: s.needs_confirmation, chatham: s.chatham,
      cap: s.kind === 'caucus' ? null : s.cap,
      full: sessionFull(s, counts[s.id], g.pass),
    })),
  };
}

// Free seats go to the waitlist, oldest first. The next person gets an
// email and the seat is held for them (status "offered") for 48 hours.
async function promote(supabase, ev) {
  const hours = (ev.settings || {}).offerHours || 48;
  const until = new Date(Date.now() + hours * 3600000).toISOString();
  const sent = [];
  // main program, pool by pool
  const { data: pools } = await supabase.from('rsvp_pools').select('*').eq('event_id', ev.id);
  for (const pool of pools || []) {
    for (let guard = 0; guard < 50; guard += 1) {
      const pc = await poolCounts(supabase, ev.id);
      const p = pc[pool.key] || {};
      if ((p.yes || 0) + (p.offered || 0) >= pool.cap || pc._total >= ev.total_cap) break;
      const { data: next } = await supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).eq('pool_key', pool.key)
        .eq('pass', 'main').eq('status', 'waitlist').order('waitlisted_at', { ascending: true }).limit(1);
      if (!next || !next[0]) break;
      const g = next[0];
      await supabase.from('rsvp_guests').update({ status: 'offered', offer_expires_at: until, updated_at: now() }).eq('id', g.id);
      sent.push(offerEmail(ev, g, 'the main program', hours));
    }
  }
  // capped sessions
  const sessions = await sessionsFor(supabase, ev.id);
  for (const s of sessions.filter((x) => x.cap != null)) {
    for (let guard = 0; guard < 50; guard += 1) {
      const counts = await sessionCounts(supabase, ev.id);
      const c = counts[s.id] || { taken: 0, pass: 0 };
      if (c.taken >= s.cap) break;
      const { data: wait } = await supabase.from('rsvp_selections').select('*, rsvp_guests!inner(*)').eq('session_id', s.id).eq('status', 'waitlist').order('waitlisted_at', { ascending: true });
      const pick = (wait || []).find((w) => {
        const g = w.rsvp_guests;
        if (g.status !== 'yes' && g.pass === 'main') return false; // must hold a main seat first
        return !sessionFull(s, c, g.pass);
      });
      if (!pick) break;
      await supabase.from('rsvp_selections').update({ status: 'offered', offer_expires_at: until }).eq('guest_id', pick.guest_id).eq('session_id', s.id);
      sent.push(offerEmail(ev, pick.rsvp_guests, s.name, hours));
    }
  }
  for (const m of sent) { try { await sendEmail(m); } catch (e) { console.error('offer email', e.message); } }
  return sent.length;
}
// Offers nobody confirmed in time go back to the end of the waitlist.
async function expireOffers(supabase, ev) {
  const t = now();
  await supabase.from('rsvp_guests').update({ status: 'waitlist', waitlisted_at: t, offer_expires_at: null, updated_at: t })
    .eq('event_id', ev.id).eq('status', 'offered').lt('offer_expires_at', t);
  const { data: expired } = await supabase.from('rsvp_selections').select('guest_id, session_id, rsvp_guests!inner(event_id)')
    .eq('rsvp_guests.event_id', ev.id).eq('status', 'offered').lt('offer_expires_at', t);
  for (const r of expired || []) {
    await supabase.from('rsvp_selections').update({ status: 'waitlist', waitlisted_at: t, offer_expires_at: null }).eq('guest_id', r.guest_id).eq('session_id', r.session_id);
  }
}

// A guest picks sessions. Removed ones free their seat; new ones are claimed.
async function applySessions(supabase, ev, g, wantedKeys, category) {
  const sessions = await sessionsFor(supabase, ev.id);
  const current = await selectionsFor(supabase, g.id);
  const allowed = sessions.filter((s) => sessionVisibleTo(s, g, category));
  const wanted = [];
  const groups = new Set();
  for (const k of wantedKeys || []) {
    const s = allowed.find((x) => x.key === k);
    if (!s) continue;
    if (s.pick_group) { if (groups.has(s.pick_group)) continue; groups.add(s.pick_group); }
    wanted.push(s);
  }
  for (const c of current) {
    if (!wanted.some((w) => w.id === c.session_id)) {
      await supabase.from('rsvp_selections').delete().eq('guest_id', g.id).eq('session_id', c.session_id);
    }
  }
  // Someone waitlisted for the main day keeps their place in line for
  // sessions too, but can't hold a session seat until they have a main seat.
  const holdsMain = g.pass === 'caucus_only' || ['yes', 'offered'].includes(g.status);
  for (const s of wanted) {
    if (!holdsMain) {
      const had = current.find((c) => c.session_id === s.id);
      if (!had) await supabase.from('rsvp_selections').insert({ guest_id: g.id, session_id: s.id, status: 'waitlist', waitlisted_at: now() });
      continue;
    }
    const { error } = await supabase.rpc('rsvp_claim_session', { p_guest: g.id, p_session: s.id });
    if (error) throw error;
  }
}

async function addNominations(supabase, ev, g, list) {
  const { count } = await supabase.from('rsvp_nominations').select('id', { count: 'exact', head: true }).eq('nominated_by', g.id);
  const room = Math.max(0, MAX_NOMINATIONS - (count || 0));
  const rows = [];
  for (const n of (Array.isArray(list) ? list : []).slice(0, room)) {
    const name = str(n.name, 200);
    if (!name) continue;
    const email = cleanEmail(n.email);
    rows.push({ event_id: ev.id, kind: 'nomination', nominated_by: g.id, name, email: isEmail(email) ? email : null, org: str(n.org, 200) || null, reason: str(n.reason, 400) || null });
  }
  if (rows.length) await supabase.from('rsvp_nominations').insert(rows);
  return rows.length;
}

// ---------- Google Sheet log of queue approvals ----------
// Approved requests and nominations get a row on the "From the RSVP queue" tab
// of the Covering Washington invite list. Uses the site's Google service
// account (GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY, already set for
// the Project C 100). The sheet must be shared with that account as an editor.
// A failure here is logged and never blocks the approval itself.
const INVITE_SHEET_ID = '1VGg-5BaJwRzaXAApxgqhfO5DTQz2j1k3yp5kt8QtwLM';
const INVITE_SHEET_TAB = 'From the RSVP queue';
let sheetToken = null;
async function sheetsToken() {
  if (sheetToken && sheetToken.exp - 60 > Date.now() / 1000) return sheetToken.token;
  const nodeCrypto = require('crypto');
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  let key = process.env.GOOGLE_PRIVATE_KEY;
  if (!email || !key) throw new Error('Google service account env vars not set');
  key = key.replace(/\\n/g, '\n').replace(/^"|"$/g, '');
  const b64 = (v) => Buffer.from(v).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  const t = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64(JSON.stringify({ iss: email, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: 'https://oauth2.googleapis.com/token', iat: t, exp: t + 3600 }));
  const sig = nodeCrypto.createSign('RSA-SHA256').update(`${head}.${claim}`).sign(key);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64(sig)}` }),
    signal: AbortSignal.timeout(5000),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.access_token) throw new Error(`Google token error ${res.status}`);
  sheetToken = { token: d.access_token, exp: t + (d.expires_in || 3600) };
  return sheetToken.token;
}
async function logApprovalToSheet(values) {
  try {
    const token = await sheetsToken();
    const range = encodeURIComponent(`'${INVITE_SHEET_TAB}'!A1:K1`);
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${INVITE_SHEET_ID}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [values] }), signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) throw new Error(`Sheets append ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return true;
  } catch (e) {
    console.error('rsvp: sheet log failed', e.message);
    return false;
  }
}
function etDay(d) {
  return new Date(d || Date.now()).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });
}

// How a public invite request reached the page. Only known keys are kept, and a
// referrer loses its query string so no one's personal link details are stored.
function cleanCameFrom(v) {
  const src = v && typeof v === 'object' ? v : {};
  const out = {};
  for (const k of ['app', 'utm_source', 'utm_medium', 'utm_campaign']) {
    const s = typeof src[k] === 'string' ? str(src[k], 120) : '';
    if (s) out[k] = s;
  }
  try {
    const u = new URL(src.referrer);
    if (/^https?:$/.test(u.protocol)) out.referrer = (u.origin + u.pathname).slice(0, 300);
  } catch (_) { /* no referrer, or not a URL */ }
  return out;
}

async function createGuest(supabase, ev, row) {
  const email = cleanEmail(row.email);
  const { data: existing } = await supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).eq('email', email).maybeSingle();
  if (existing) return { guest: existing, existed: true };
  const insert = {
    event_id: ev.id, code: newCode(), checkin_code: newCheckin(), email,
    name: str(row.name, 200), title: str(row.title, 200) || null, organization: str(row.organization, 200) || null,
    category: CATEGORIES[row.category] ? row.category : null,
    pool_key: POOLS.includes(row.pool) ? row.pool : 'guests',
    pass: row.pass === 'caucus_only' ? 'caucus_only' : 'main',
    source: str(row.source, 30) || 'invite',
    wave: Number.isFinite(+row.wave) && row.wave !== '' && row.wave != null ? parseInt(row.wave, 10) : null,
    partner_code_id: row.partner_code_id || null,
    nominated_by: row.nominated_by || null,
    admin_notes: str(row.notes, 2000) || null,
  };
  const { data, error } = await supabase.from('rsvp_guests').insert(insert).select('*').single();
  if (error) throw error;
  return { guest: data, existed: false };
}

// ---------------------------------------------------------------------------
// QR code (check-in). GET ?qr=<checkin code> returns a PNG.
// ---------------------------------------------------------------------------
async function qrResponse(code) {
  if (!/^[A-F0-9]{6,20}$/.test(code)) return { statusCode: 404, body: '' };
  const QR = require('qrcode');
  const png = await QR.toBuffer(`PCRSVP:${code}`, { width: 360, margin: 2, color: { dark: '#15171A', light: '#FFFFFF' } });
  return { statusCode: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400' }, body: png.toString('base64'), isBase64Encoded: true };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  if (event.httpMethod === 'GET') {
    const q = event.queryStringParameters || {};
    if (q.qr) return qrResponse(String(q.qr));
    return json(405, { error: 'Method not allowed' });
  }
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !BASE_SECRET) {
    console.error('rsvp: missing env vars');
    return json(500, { error: 'RSVPs are not configured yet.' });
  }
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (_) { return json(400, { error: 'Could not read request.' }); }
  const ip = clientIp(event);
  if (rateLimited('ip:' + ip, 120, 60000)) return json(429, { error: 'Too many requests. Wait a minute and try again.' });

  const supabase = db();
  const action = String(body.action || '');

  try {
    // ======================= PUBLIC: no personal link =======================
    if (action === 'event_public') {
      const ev = await eventByPath(supabase, String(body.path || ''));
      if (!ev) return json(200, { ok: false, reason: 'not_found' });
      const out = { ok: true, event: publicEvent(ev) };
      if (body.partner) {
        const { data: pc } = await supabase.from('rsvp_partner_codes').select('*').eq('event_id', ev.id).eq('code', String(body.partner)).maybeSingle();
        if (!pc || !pc.active) return json(200, { ok: false, reason: 'partner_not_found', event: publicEvent(ev) });
        const { count } = await supabase.from('rsvp_guests').select('id', { count: 'exact', head: true }).eq('partner_code_id', pc.id).not('status', 'in', '(no,cancelled)');
        out.partner = { label: pc.label, left: Math.max(0, pc.cap - (count || 0)) };
      }
      if (body.students) {
        const sessions = await sessionsFor(supabase, ev.id);
        const counts = await sessionCounts(supabase, ev.id);
        const pc = await poolCounts(supabase, ev.id);
        const { data: pool } = await supabase.from('rsvp_pools').select('*').eq('event_id', ev.id).eq('key', 'students').maybeSingle();
        const used = pc.students ? (pc.students.yes || 0) + (pc.students.offered || 0) : 0;
        out.students = {
          mainLeft: pool ? Math.max(0, pool.cap - used) : 0,
          passSessions: sessions.filter((s) => s.enabled && s.allow_student_pass).map((s) => ({ key: s.key, name: s.name, when: s.when_line, full: sessionFull(s, counts[s.id], 'caucus_only') })),
        };
      }
      return json(200, out);
    }

    if (action === 'request_link') {
      const email = cleanEmail(body.email);
      if (!isEmail(email)) return json(200, { ok: false, reason: 'invalid_email' });
      if (rateLimited('link:' + email, 3, 600000)) return json(200, { ok: true });
      const ev = await eventByPath(supabase, String(body.path || ''));
      if (ev) {
        const { data: g } = await supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).eq('email', email).maybeSingle();
        if (g) await sendEmail(linkEmail(ev, g, { subject: 'Your RSVP link: {event}', body: 'Hi {first},\n\nHere is your personal RSVP link for {event}.', label: 'Open my RSVP' }));
      }
      return json(200, { ok: true });
    }

    // Shared GW student link: name + @gwu.edu email. We email a personal
    // link, which proves the address is real before a seat is claimed.
    if (action === 'student_start') {
      const ev = await eventByPath(supabase, String(body.path || ''));
      if (!ev || !ev.open) return json(200, { ok: false, reason: 'closed' });
      if (str(body.website, 100)) return json(200, { ok: true });
      const email = cleanEmail(body.email);
      const domain = ((ev.settings || {}).studentDomain || 'gwu.edu').toLowerCase();
      if (!isEmail(email)) return json(200, { ok: false, reason: 'invalid_email' });
      if (!email.endsWith('@' + domain)) return json(200, { ok: false, reason: 'not_student', domain });
      const name = str(body.name, 200);
      if (!name) return json(200, { ok: false, reason: 'name' });
      if (rateLimited('student:' + ip, 10, 600000)) return json(429, { error: 'Too many requests. Wait a few minutes and try again.' });
      const pass = body.pass === 'caucus_only' ? 'caucus_only' : 'main';
      const { guest, existed } = await createGuest(supabase, ev, { email, name, category: 'student', pool: 'students', pass, source: 'student' });
      if (existed && guest.pass !== pass && !['yes', 'offered', 'waitlist'].includes(guest.status)) {
        await supabase.from('rsvp_guests').update({ pass, updated_at: now() }).eq('id', guest.id);
      }
      await sendEmail(linkEmail(ev, guest, {
        subject: 'Your student RSVP link: {event}',
        body: "Hi {first},\n\nHere's your personal link to finish your RSVP for {event}. Seats for students go first come, first served, so don't wait long.",
        label: 'Finish my RSVP',
      }));
      return json(200, { ok: true });
    }

    // Partner block link: someone a partner invited claims one of the block's spots.
    if (action === 'partner_start') {
      const ev = await eventByPath(supabase, String(body.path || ''));
      if (!ev || !ev.open) return json(200, { ok: false, reason: 'closed' });
      if (str(body.website, 100)) return json(200, { ok: true });
      const { data: pc } = await supabase.from('rsvp_partner_codes').select('*').eq('event_id', ev.id).eq('code', String(body.partner || '')).maybeSingle();
      if (!pc || !pc.active) return json(200, { ok: false, reason: 'partner_not_found' });
      const email = cleanEmail(body.email);
      const name = str(body.name, 200);
      if (!isEmail(email)) return json(200, { ok: false, reason: 'invalid_email' });
      if (!name) return json(200, { ok: false, reason: 'name' });
      if (rateLimited('partner:' + ip, 10, 600000)) return json(429, { error: 'Too many requests. Wait a few minutes and try again.' });
      const { data: existing } = await supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).eq('email', email).maybeSingle();
      let guest = existing;
      if (!guest) {
        const { count } = await supabase.from('rsvp_guests').select('id', { count: 'exact', head: true }).eq('partner_code_id', pc.id).not('status', 'in', '(no,cancelled)');
        if ((count || 0) >= pc.cap) return json(200, { ok: false, reason: 'partner_full' });
        guest = (await createGuest(supabase, ev, { email, name, pool: pc.pool_key, source: 'partner', wave: pc.wave, partner_code_id: pc.id })).guest;
      }
      await sendEmail(linkEmail(ev, guest, {
        subject: "You're invited: {event}",
        body: `Hi {first},\n\n${pc.label} has saved you a seat at {event} on ${(ev.settings || {}).dateLine}. Use your personal link to RSVP and pick your sessions.`,
        label: 'RSVP',
      }));
      return json(200, { ok: true });
    }

    // "Request an invitation" on the public landing page, and press credentials.
    if (action === 'request_invite' || action === 'press_request') {
      const ev = await eventByPath(supabase, String(body.path || ''));
      if (!ev) return json(200, { ok: false, reason: 'not_found' });
      if (str(body.website, 100)) return json(200, { ok: true });
      if (Number(body.elapsed) > 0 && Number(body.elapsed) < 2500) return json(200, { ok: true });
      if (rateLimited('req:' + ip, 6, 600000)) return json(429, { error: 'Too many requests. Wait a few minutes and try again.' });
      const name = str(body.name, 200);
      const email = cleanEmail(body.email);
      if (!name) return json(200, { ok: false, reason: 'name' });
      if (!isEmail(email)) return json(200, { ok: false, reason: 'invalid_email' });
      const { data: dupe } = await supabase.from('rsvp_nominations').select('id').eq('event_id', ev.id).eq('email', email).in('kind', ['request', 'press']).limit(1);
      if (dupe && dupe.length) return json(200, { ok: true, already: true });
      const row = { event_id: ev.id, kind: action === 'press_request' ? 'press' : 'request', name, email, org: str(body.org, 200) || null, reason: str(body.reason, 600) || null };
      if (action === 'press_request') {
        row.org = str(body.outlet, 200) || null;
        row.press = { outlet: str(body.outlet, 200), assignment: str(body.assignment, 600), crew: Math.max(0, Math.min(20, parseInt(body.crew, 10) || 0)), title: str(body.title, 200) };
        if (!row.press.outlet) return json(200, { ok: false, reason: 'outlet' });
      } else {
        row.heard = str(body.heard, 300) || null;
        row.came_from = cleanCameFrom(body.cameFrom);
      }
      const { error: insErr } = await supabase.from('rsvp_nominations').insert(row);
      if (insErr) throw insErr; // never tell someone we got a request we didn't save
      return json(200, { ok: true });
    }

    // ===================== GUEST: personal link (code) =====================
    if (action.startsWith('guest_')) {
      const { g, ev } = await guestByCode(supabase, body.code);
      if (!g || !ev) return json(200, { ok: false, reason: 'not_found' });

      if (action === 'guest_load') {
        if (!g.opened_at) await supabase.from('rsvp_guests').update({ opened_at: now() }).eq('id', g.id);
        return json(200, { ok: true, ...(await loadGuestView(supabase, ev, g)) });
      }

      if (action === 'guest_submit') {
        if (!ev.open && g.status === 'invited') return json(200, { ok: false, reason: 'closed' });
        const f = body.fields || {};
        const answer = body.answer === 'no' ? 'no' : 'yes';
        const patch = { updated_at: now() };
        const nameV = str(f.name, 200); if (nameV) patch.name = nameV;
        patch.opt_newsletter = !!f.optNewsletter; patch.opt_smpa = !!f.optSmpa;
        let resultMain = null;

        if (answer === 'no') {
          patch.status = 'no'; patch.responded_at = now(); patch.opt_future = !!f.optFuture;
          patch.offer_expires_at = null;
          await supabase.from('rsvp_guests').update(patch).eq('id', g.id);
          await supabase.from('rsvp_selections').delete().eq('guest_id', g.id);
          await addNominations(supabase, ev, g, body.nominations);
          const fresh = { ...g, ...patch };
          try { await sendEmail(declineEmail(ev, fresh)); } catch (e) { console.error('decline email', e.message); }
          await promote(supabase, ev);
          return json(200, { ok: true, ...(await loadGuestView(supabase, ev, fresh)) });
        }

        // yes
        const category = g.source === 'student' ? 'student' : (CATEGORIES[f.category] ? f.category : null);
        const missing = [];
        if (!str(f.name, 200)) missing.push('name');
        if (g.pass === 'main') {
          if (!str(f.title, 200)) missing.push('title');
          if (!str(f.organization, 200)) missing.push('organization');
          if (!category) missing.push('category');
        }
        if (!f.mediaConsent) missing.push('mediaConsent');
        if (!f.conductAgreed) missing.push('conduct');
        const sessions = await sessionsFor(supabase, ev.id);
        const wanted = Array.isArray(body.sessions) ? body.sessions.map(String) : [];
        const caucuses = sessions.filter((s) => s.pick_group === 'caucus' && sessionVisibleTo(s, g, category));
        if (caucuses.length && !wanted.some((k) => caucuses.some((c) => c.key === k))) missing.push('caucus');
        if (missing.length) return json(200, { ok: false, reason: 'missing', missing });

        Object.assign(patch, {
          title: str(f.title, 200) || null, organization: str(f.organization, 200) || null, category,
          platform: category === 'creator' ? (PLATFORMS.includes(f.platform) ? f.platform : null) : null,
          platform_link: category === 'creator' ? (str(f.platformLink, 300) || null) : null,
          beat: BEATS.includes(f.beat) ? f.beat : null,
          accessibility: str(f.accessibility, 1000) || null,
          media_consent: true, conduct_agreed_at: g.conduct_agreed_at || now(), opt_future: false,
        });
        await supabase.from('rsvp_guests').update(patch).eq('id', g.id);
        const wasIn = ['yes', 'offered'].includes(g.status);

        if (g.pass === 'main') {
          if (g.status === 'offered') {
            await supabase.from('rsvp_guests').update({ status: 'yes', offer_expires_at: null, responded_at: now() }).eq('id', g.id);
            resultMain = 'yes';
          } else {
            const { data, error } = await supabase.rpc('rsvp_claim_main', { p_guest: g.id });
            if (error) throw error;
            resultMain = data;
          }
        } else {
          await supabase.from('rsvp_guests').update({ status: 'yes', responded_at: now() }).eq('id', g.id);
          resultMain = 'yes';
        }
        // Waitlisted for the main day: remember session choices, but as waitlist.
        await applySessions(supabase, ev, { ...g, ...patch, status: resultMain }, wanted, category);
        // Accepting an offered session seat
        await supabase.from('rsvp_selections').update({ status: 'yes', offer_expires_at: null }).eq('guest_id', g.id).eq('status', 'offered');
        if (g.pass === 'caucus_only') {
          const mine = await selectionsFor(supabase, g.id);
          if (!mine.some((m) => m.status === 'yes')) {
            await supabase.from('rsvp_guests').update({ status: 'waitlist', waitlisted_at: g.waitlisted_at || now() }).eq('id', g.id);
            resultMain = 'waitlist';
          }
        }
        await addNominations(supabase, ev, g, body.nominations);
        const { data: fresh } = await supabase.from('rsvp_guests').select('*').eq('id', g.id).single();
        const view = await loadGuestView(supabase, ev, fresh);
        if (!wasIn || body.resendConfirmation || g.status !== fresh.status) {
          const selFull = (await selectionsFor(supabase, g.id)).map((m) => ({ ...(sessions.find((s) => s.id === m.session_id) || {}), status: m.status }));
          try { await sendEmail(confirmationEmail(ev, fresh, selFull)); } catch (e) { console.error('confirm email', e.message); }
        }
        await promote(supabase, ev);
        return json(200, { ok: true, result: resultMain, ...view });
      }

      if (action === 'guest_cancel') {
        await supabase.from('rsvp_guests').update({ status: 'cancelled', offer_expires_at: null, updated_at: now(), responded_at: now() }).eq('id', g.id);
        await supabase.from('rsvp_selections').delete().eq('guest_id', g.id);
        await addNominations(supabase, ev, g, body.nominations);
        await promote(supabase, ev);
        const { data: fresh } = await supabase.from('rsvp_guests').select('*').eq('id', g.id).single();
        return json(200, { ok: true, ...(await loadGuestView(supabase, ev, fresh)) });
      }

      if (action === 'guest_nominate') {
        const n = await addNominations(supabase, ev, g, body.nominations);
        return json(200, { ok: true, added: n, ...(await loadGuestView(supabase, ev, g)) });
      }

      return json(400, { error: 'Unknown action.' });
    }

    // ============================== ADMIN ==============================
    if (action === 'admin_request_code') {
      const email = cleanEmail(body.email);
      if (!isEmail(email)) return json(200, { ok: false, reason: 'invalid_email' });
      if (rateLimited('code:' + email, 4, 600000)) return json(429, { error: 'Too many codes requested. Wait ten minutes.' });
      const { data: admin } = await supabase.from('rsvp_admins').select('*').eq('email', email).maybeSingle();
      if (!admin) return json(200, { ok: false, reason: 'not_admin' });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      await supabase.from('rsvp_login_codes').insert({ email, code_hash: hashCode(email, code), expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString() });
      await sendEmail({
        to: email, subject: `RSVP dashboard code: ${code}`,
        text: `Your RSVP dashboard code is ${code}. It works for 15 minutes.`,
        html: shell(`<p style="margin:0 0 16px;">Your RSVP dashboard code. It works for 15 minutes.</p><div style="font-family:Anton,Impact,sans-serif;font-size:44px;letter-spacing:10px;border:2px solid #15171A;padding:14px 18px;display:inline-block;">${code}</div>`),
      });
      return json(200, { ok: true });
    }
    if (action === 'admin_verify_code') {
      const email = cleanEmail(body.email);
      const code = String(body.code || '').replace(/\D/g, '');
      const { data: rows } = await supabase.from('rsvp_login_codes').select('*').eq('email', email).is('used_at', null).order('created_at', { ascending: false }).limit(1);
      const row = rows && rows[0];
      if (!row || Date.now() > Date.parse(row.expires_at) || row.attempts >= 5) return json(200, { ok: false, reason: 'expired' });
      if (row.code_hash !== hashCode(email, code)) {
        await supabase.from('rsvp_login_codes').update({ attempts: row.attempts + 1 }).eq('id', row.id);
        return json(200, { ok: false, reason: 'wrong' });
      }
      await supabase.from('rsvp_login_codes').update({ used_at: now() }).eq('id', row.id);
      return json(200, { ok: true, token: signToken({ k: 'rsvp-admin', e: email, x: Date.now() + SESSION_TTL_MS }) });
    }

    if (!action.startsWith('admin_')) return json(400, { error: 'Unknown action.' });
    const t = readToken(body.token);
    if (!t) return json(401, { error: 'expired' });
    const { data: admin } = await supabase.from('rsvp_admins').select('*').eq('email', t.e).maybeSingle();
    if (!admin) return json(401, { error: 'expired' });
    const full = admin.role === 'full';
    const ev = (await eventBySlug(supabase, String(body.event || 'covering-washington-2027')));
    if (!ev) return json(404, { error: 'Event not found.' });
    const needFull = () => (full ? null : json(403, { error: 'Your account can view and add notes. Ask Liz to make this change.' }));

    if (action === 'admin_overview') {
      await expireOffers(supabase, ev);
      const [{ data: guests }, { data: sel }, { data: noms }, { data: pools }, { data: codes }, sessions] = await Promise.all([
        supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).order('created_at', { ascending: false }),
        supabase.from('rsvp_selections').select('guest_id, session_id, status, rsvp_guests!inner(event_id)').eq('rsvp_guests.event_id', ev.id),
        supabase.from('rsvp_nominations').select('*').eq('event_id', ev.id).order('created_at', { ascending: false }),
        supabase.from('rsvp_pools').select('*').eq('event_id', ev.id).order('sort'),
        supabase.from('rsvp_partner_codes').select('*').eq('event_id', ev.id).order('created_at'),
        sessionsFor(supabase, ev.id),
      ]);
      // Speakers come from the Speaker Hub, read-only here.
      let speakers = [];
      const { data: sev } = await supabase.from('speaker_events').select('id').eq('slug', ev.slug).maybeSingle();
      if (sev) {
        const { data: sp } = await supabase.from('speakers').select('name, print_name, email, title, organization, role, status, created_at').eq('event_id', sev.id).eq('status', 'active');
        speakers = sp || [];
      }
      const skey = Object.fromEntries(sessions.map((s) => [s.id, s.key]));
      const byGuest = {};
      for (const r of sel || []) (byGuest[r.guest_id] = byGuest[r.guest_id] || []).push({ key: skey[r.session_id], status: r.status });
      const gname = Object.fromEntries((guests || []).map((g) => [g.id, g.name]));
      return json(200, {
        ok: true,
        me: { email: admin.email, name: admin.name, role: admin.role },
        event: { slug: ev.slug, path: ev.path, name: ev.name, totalCap: ev.total_cap, open: ev.open, settings: ev.settings },
        pools: pools || [],
        sessions,
        partnerCodes: codes || [],
        speakers,
        categories: CATEGORIES,
        guests: (guests || []).map((g) => ({
          id: g.id, code: g.code, link: linkFor(ev, g), email: g.email, name: g.name, title: g.title, organization: g.organization,
          category: g.category, platform: g.platform, platformLink: g.platform_link, beat: g.beat,
          pool: g.pool_key, pass: g.pass, source: g.source, wave: g.wave, partnerCodeId: g.partner_code_id,
          nominatedBy: g.nominated_by ? gname[g.nominated_by] || '' : '', status: g.status,
          accessibility: g.accessibility, mediaConsent: g.media_consent, optNewsletter: g.opt_newsletter, optSmpa: g.opt_smpa, optFuture: g.opt_future,
          invitedAt: g.invited_at, openedAt: g.opened_at, respondedAt: g.responded_at, offerExpiresAt: g.offer_expires_at,
          checkinCode: g.checkin_code, checkedInAt: g.checked_in_at, notes: g.admin_notes, updatedAt: g.updated_at, createdAt: g.created_at,
          sessions: byGuest[g.id] || [],
        })),
        nominations: (noms || []).map((n) => ({ ...n, nominatedByName: n.nominated_by ? gname[n.nominated_by] || '' : '' })),
      });
    }

    if (action === 'admin_add') {
      const block = needFull(); if (block) return block;
      const rows = Array.isArray(body.rows) ? body.rows.slice(0, 1000) : [];
      const added = []; const skipped = []; const sent = [];
      const sessions = await sessionsFor(supabase, ev.id);
      for (const r of rows) {
        const email = cleanEmail(r.email);
        if (!isEmail(email) || !str(r.name, 200)) { skipped.push({ email: r.email || '', reason: 'name or email missing' }); continue; }
        const { guest, existed } = await createGuest(supabase, ev, { ...r, email });
        if (existed) { skipped.push({ email, reason: 'already on the list' }); continue; }
        if (r.confirmed) {
          await supabase.from('rsvp_guests').update({ status: 'yes', responded_at: now(), media_consent: null }).eq('id', guest.id);
          for (const k of (Array.isArray(r.sessions) ? r.sessions : [])) {
            const s = sessions.find((x) => x.key === k);
            if (s) await supabase.rpc('rsvp_claim_session', { p_guest: guest.id, p_session: s.id });
          }
        }
        added.push(email);
        // "Email their invitation now": one-off sends, no wave number.
        if (body.sendNow && !r.confirmed && await inviteOne(guest.id)) sent.push(email);
      }
      return json(200, { ok: true, added: added.length, sent: sent.length, skipped });
    }

    if (action === 'admin_update') {
      const { data: g } = await supabase.from('rsvp_guests').select('*').eq('id', String(body.id || '')).eq('event_id', ev.id).maybeSingle();
      if (!g) return json(404, { error: 'Guest not found.' });
      const f = body.fields || {};
      const row = { updated_at: now() };
      if ('notes' in f) row.admin_notes = str(f.notes, 4000) || null;
      const onlyNotes = Object.keys(f).every((k) => k === 'notes');
      if (!onlyNotes) {
        const block = needFull(); if (block) return block;
        if ('name' in f) row.name = str(f.name, 200);
        if ('email' in f && isEmail(cleanEmail(f.email))) row.email = cleanEmail(f.email);
        if ('title' in f) row.title = str(f.title, 200) || null;
        if ('organization' in f) row.organization = str(f.organization, 200) || null;
        if ('category' in f) row.category = CATEGORIES[f.category] ? f.category : null;
        if ('pool' in f && POOLS.includes(f.pool)) row.pool_key = f.pool;
        if ('wave' in f) row.wave = f.wave === '' || f.wave == null ? null : parseInt(f.wave, 10);
        if ('status' in f && STATUSES.includes(f.status)) {
          row.status = f.status;
          if (f.status === 'waitlist') row.waitlisted_at = g.waitlisted_at || now();
          if (f.status !== 'offered') row.offer_expires_at = null;
          if (['no', 'cancelled'].includes(f.status)) await supabase.from('rsvp_selections').delete().eq('guest_id', g.id);
        }
        if ('checkedIn' in f) row.checked_in_at = f.checkedIn ? now() : null;
      }
      const { error } = await supabase.from('rsvp_guests').update(row).eq('id', g.id);
      if (error) throw error;
      if ('sessions' in f && full) await applySessions(supabase, ev, { ...g, ...row }, f.sessions, row.category || g.category);
      if (row.status && ['no', 'cancelled'].includes(row.status)) await promote(supabase, ev);
      return json(200, { ok: true });
    }

    // Sends one guest the current saved invitation (only people who haven't answered).
    async function inviteOne(guestId) {
      const { data: g } = await supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).eq('id', guestId).maybeSingle();
      if (!g || g.status !== 'invited') return false;
      await sendEmail(inviteEmail(ev, g));
      const stamp = now();
      await supabase.from('rsvp_guests').update({ invited_at: g.invited_at || stamp, updated_at: stamp }).eq('id', g.id);
      await supabase.from('rsvp_email_log').insert({ guest_id: g.id, kind: g.invited_at ? 'invite_resend' : 'invite' });
      return true;
    }

    if (action === 'admin_send' || action === 'admin_send_test' || action === 'admin_preview') {
      const block = needFull(); if (block) return block;
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const s = ev.settings || {};
      const subject = str(body.subject, 300) || s.inviteSubject;
      const msg = str(body.message, 6000) || s.inviteBody;
      if (action === 'admin_preview' || action === 'admin_send_test') {
        const sample = { id: '00000000', code: 'SAMPLE-LINK', name: admin.name || 'Liz Kelly Nelson', email: admin.email };
        const m = inviteEmail(ev, sample, subject, msg);
        const mc = inviteEmail(ev, { ...sample, category: 'creator' }, subject, msg);
        if (action === 'admin_preview') return json(200, { ok: true, subject: m.subject, html: m.html, text: m.text, creatorHtml: mc.html });
        // Two tests: what creators get (with the Academy paragraph) and what everyone else gets.
        await sendEmail({ ...mc, to: admin.email, subject: '[Test: creator version] ' + mc.subject });
        await sendEmail({ ...m, to: admin.email, subject: '[Test: everyone else] ' + m.subject });
        return json(200, { ok: true, sentTo: admin.email, versions: 2 });
      }
      if (!ids.length) return json(200, { ok: false, reason: 'none_selected' });
      const { data: list } = await supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).in('id', ids);
      const targets = (list || []).filter((g) => ['invited'].includes(g.status));
      await sendBatch(targets.map((g) => inviteEmail(ev, g, subject, msg)));
      const stamp = now();
      for (const g of targets) {
        await supabase.from('rsvp_guests').update({ invited_at: g.invited_at || stamp, updated_at: stamp }).eq('id', g.id);
        await supabase.from('rsvp_email_log').insert({ guest_id: g.id, kind: g.invited_at ? 'invite_resend' : 'invite' });
      }
      if (body.saveWording) {
        await supabase.from('rsvp_events').update({ settings: { ...s, inviteSubject: subject, inviteBody: msg } }).eq('id', ev.id);
      }
      return json(200, { ok: true, sent: targets.length, skipped: ids.length - targets.length });
    }

    if (action === 'admin_decide') {
      const block = needFull(); if (block) return block;
      const { data: n } = await supabase.from('rsvp_nominations').select('*').eq('id', String(body.id || '')).eq('event_id', ev.id).maybeSingle();
      if (!n) return json(404, { error: 'Not found.' });
      const status = ['approved', 'declined', 'hold', 'pending', 'duplicate'].includes(body.status) ? body.status : null;
      if (!status) return json(400, { error: 'Pick approve, decline or hold.' });
      const row = { status, note: str(body.note, 1000) || n.note, decided_by: admin.email, decided_at: now() };
      let newGuest = null;
      if (status === 'approved' && !n.guest_id) {
        const email = cleanEmail(body.email || n.email);
        if (!isEmail(email)) return json(200, { ok: false, reason: 'needs_email' });
        const { guest, existed } = await createGuest(supabase, ev, {
          email, name: n.name, organization: n.org, category: n.kind === 'press' ? 'press' : null,
          source: n.kind === 'nomination' ? 'nomination' : n.kind, wave: body.wave, nominated_by: n.nominated_by,
          notes: [n.reason, n.press ? `Press: ${n.press.outlet} · ${n.press.assignment} · crew of ${n.press.crew}` : ''].filter(Boolean).join('\n'),
        });
        row.guest_id = guest.id;
        if (!existed) newGuest = guest;
      }
      await supabase.from('rsvp_nominations').update(row).eq('id', n.id);
      // "Approve and invite now": send this one person their invitation right away.
      let sent = false;
      if (status === 'approved' && body.sendNow && row.guest_id) sent = await inviteOne(row.guest_id);
      // New people approved from the queue also get a row on the invite spreadsheet.
      if (newGuest) {
        let suggestedBy = '';
        if (n.nominated_by) {
          const { data: nb } = await supabase.from('rsvp_guests').select('name').eq('id', n.nominated_by).maybeSingle();
          suggestedBy = (nb && nb.name) || '';
        }
        const kindLabel = n.kind === 'request' ? 'Asked to come' : n.kind === 'press' ? 'Press request' : 'Nominated';
        await logApprovalToSheet([
          newGuest.name || n.name || '', n.org || '', newGuest.email, kindLabel, suggestedBy, n.reason || '',
          admin.email, etDay(), newGuest.wave != null ? newGuest.wave : (sent ? 'One-off' : ''),
          sent ? `Invited ${etDay()}` : `Approved for wave ${newGuest.wave != null ? newGuest.wave : '?'}`, row.note || '',
        ]);
      }
      return json(200, sent ? { ok: true, sent } : { ok: true });
    }

    // Delivery check: reads Resend's recent log for invitation emails and reports
    // anything that didn't land (bounced, complained, failed, suppressed, delayed).
    if (action === 'admin_delivery') {
      const block = needFull(); if (block) return block;
      const since = Date.parse(body.since || '2026-12-14T00:00:00Z');
      const counts = {}; const problems = []; let after = null; let pages = 0; let scanned = 0;
      while (pages < 20) {
        const url = 'https://api.resend.com/emails?limit=100' + (after ? '&after=' + encodeURIComponent(after) : '');
        const res = await fetch(url, { headers: { Authorization: `Bearer ${RESEND_API_KEY}` }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) return json(200, { ok: false, reason: 'resend_' + res.status, detail: (await res.text().catch(() => '')).slice(0, 300) });
        const d = await res.json();
        const list = d.data || [];
        pages += 1;
        let older = false;
        for (const e of list) {
          if (Date.parse(e.created_at) < since) { older = true; continue; }
          if (!/Covering Washington/i.test(e.subject || '') || /^\[Test/.test(e.subject || '')) continue;
          scanned += 1;
          const ev2 = e.last_event || 'unknown';
          counts[ev2] = (counts[ev2] || 0) + 1;
          if (!['delivered', 'opened', 'clicked', 'sent'].includes(ev2)) problems.push({ id: e.id, to: (e.to || []).join(', '), event: ev2, at: e.created_at, subject: e.subject });
        }
        if (older || !d.has_more || !list.length) break;
        after = list[list.length - 1].id;
      }
      return json(200, { ok: true, scanned, counts, problems });
    }

    if (action === 'admin_invite_one') {
      const block = needFull(); if (block) return block;
      const sent = await inviteOne(String(body.id || ''));
      if (!sent) return json(200, { ok: false, reason: 'not_sendable' });
      return json(200, { ok: true, sent });
    }

    if (action === 'admin_settings') {
      const block = needFull(); if (block) return block;
      const f = body.fields || {};
      if (f.pools) for (const p of f.pools) {
        const cap = parseInt(p.cap, 10);
        if (POOLS.includes(p.key) && cap >= 0) await supabase.from('rsvp_pools').update({ cap }).eq('event_id', ev.id).eq('key', p.key);
      }
      if (f.sessions) for (const s of f.sessions) {
        const row = {};
        if ('cap' in s) row.cap = s.cap === '' || s.cap == null ? null : Math.max(0, parseInt(s.cap, 10));
        if ('studentPassCap' in s) row.student_pass_cap = s.studentPassCap === '' || s.studentPassCap == null ? null : Math.max(0, parseInt(s.studentPassCap, 10));
        if ('enabled' in s) row.enabled = !!s.enabled;
        if ('whenLine' in s) row.when_line = str(s.whenLine, 200) || null;
        if ('whereLine' in s) row.where_line = str(s.whereLine, 200) || null;
        if ('description' in s) row.description = str(s.description, 600) || null;
        if (Object.keys(row).length) await supabase.from('rsvp_sessions').update(row).eq('event_id', ev.id).eq('key', String(s.key));
      }
      const evRow = {};
      if ('totalCap' in f) evRow.total_cap = Math.max(0, parseInt(f.totalCap, 10) || 0);
      if ('open' in f) evRow.open = !!f.open;
      if (Object.keys(evRow).length) await supabase.from('rsvp_events').update(evRow).eq('id', ev.id);
      await promote(supabase, ev);
      return json(200, { ok: true });
    }

    if (action === 'admin_partner') {
      const block = needFull(); if (block) return block;
      const p = body.partner || {};
      const label = str(p.label, 200);
      const cap = Math.max(0, parseInt(p.cap, 10) || 0);
      if (p.id) {
        const row = {};
        if (label) row.label = label;
        if ('cap' in p) row.cap = cap;
        if ('active' in p) row.active = !!p.active;
        if ('wave' in p) row.wave = p.wave === '' ? null : parseInt(p.wave, 10);
        await supabase.from('rsvp_partner_codes').update(row).eq('id', p.id).eq('event_id', ev.id);
      } else {
        if (!label) return json(200, { ok: false, reason: 'label' });
        const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'partner';
        const code = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
        await supabase.from('rsvp_partner_codes').insert({ event_id: ev.id, code, label, cap: cap || 5, wave: p.wave === '' || p.wave == null ? null : parseInt(p.wave, 10) });
      }
      return json(200, { ok: true });
    }

    if (action === 'admin_checkin') {
      const code = String(body.checkin || '').toUpperCase().replace(/^PCRSVP:/, '').replace(/[^A-F0-9]/g, '');
      const { data: g } = await supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).eq('checkin_code', code).maybeSingle();
      if (!g) return json(200, { ok: false, reason: 'not_found' });
      const already = !!g.checked_in_at;
      if (!already && g.status === 'yes') await supabase.from('rsvp_guests').update({ checked_in_at: now() }).eq('id', g.id);
      return json(200, { ok: true, already, guest: { name: g.name, organization: g.organization, category: g.category, status: g.status, pool: g.pool_key, pass: g.pass } });
    }

    return json(400, { error: 'Unknown action.' });
  } catch (err) {
    console.error('rsvp error', action, err && err.message);
    return json(500, { error: 'Something went wrong on our end. Please try again, or email coveringwashington@projectc.com.' });
  }
};

// Shared with rsvp-scheduled.js
exports._internal = { db, promote, expireOffers, sendEmail, shell, paras, button, linkFor, firstName, esc };

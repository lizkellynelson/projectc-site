// speaker-hub.js — Netlify serverless function
// ---------------------------------------------
// Powers the Speaker Hub: speaker-hub.html (what speakers see) and
// speaker-hub-admin.html (what Liz and Anna see). Data lives in the
// speaker_* tables of the projectc-community Supabase project; photos live
// in the private "speaker-photos" storage bucket.
//
// REUSING IT FOR ANOTHER EVENT
//   Add a row to speaker_events (slug, name, path, settings) and a version 1
//   row to speaker_releases. The URL pattern projectc.com/<path>/speakers/<code>
//   already works for any path (see netlify.toml), and the admin page has an
//   event switcher. Nothing in this file is specific to one event.
//
// HOW SPEAKERS GET IN
//   Each speaker row has a random `code`. Their personal link is
//   projectc.com/<event path>/speakers/<code>. The code is the key, so no
//   passwords. A speaker who loses the link can ask for it again by email
//   (action "request_link"), which only ever sends to the address on file.
//
// HOW ADMINS GET IN
//   Emails listed in speaker_admins sign in with a 6-digit code sent by email
//   (same pattern as the cohort hub). The page keeps a signed session token.
//
// ENV VARS (all already exist for other functions)
//   SUPABASE_COMMUNITY_URL, SUPABASE_COMMUNITY_SECRET_KEY
//   MEMBERS_SESSION_SECRET  (tokens are signed with a derived key)
//   RESEND_API_KEY
//   SPEAKER_FROM_EMAIL (optional; defaults to the verified community@projectc.biz)

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_COMMUNITY_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_COMMUNITY_SECRET_KEY;
const BASE_SECRET = process.env.MEMBERS_SESSION_SECRET;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const FROM_EMAIL = process.env.SPEAKER_FROM_EMAIL || 'Project C <community@projectc.biz>';

const SITE = 'https://projectc.com';
const BUCKET = 'speaker-photos';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const SHORT_BIO_MAX_WORDS = 50;
const MIN_PHOTO_SHORT_SIDE = 1500;

const SOCIAL_KEYS = ['x', 'bluesky', 'threads', 'instagram', 'tiktok', 'youtube', 'linkedin', 'newsletter', 'website'];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function json(statusCode, body) {
  return { statusCode, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', 'X-Robots-Tag': 'noindex' }, body: JSON.stringify(body) };
}
function db() {
  return createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
}
function key() {
  return crypto.createHmac('sha256', BASE_SECRET).update('speaker-hub-v1').digest();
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
    if (p.k !== 'admin' || !p.e || !p.x || Date.now() > p.x) return null;
    return p;
  } catch (_) { return null; }
}
function hashCode(email, code) {
  return crypto.createHmac('sha256', key()).update(`${email}:${code}`).digest('hex');
}
function newSpeakerCode() {
  return b64url(crypto.randomBytes(12)); // 16 url-safe characters
}
function cleanEmail(v) { return String(v || '').trim().toLowerCase().slice(0, 254); }
function isEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); }
function str(v, max) { return String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, max); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function firstName(name) { return String(name || '').trim().split(/\s+/)[0] || ''; }
function wordCount(s) { const t = String(s || '').trim(); return t ? t.split(/\s+/).length : 0; }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function linkFor(ev, sp) { return `${SITE}/${ev.path}/speakers/${sp.code}`; }
function isLocked(ev) { return !!ev.lock_at && Date.now() > Date.parse(ev.lock_at); }
function clientIp(event) {
  const h = event.headers || {};
  return String(h['x-nf-client-connection-ip'] || (h['x-forwarded-for'] || '').split(',')[0] || 'unknown').trim();
}

const hits = new Map();
function rateLimited(k, max, windowMs) {
  const now = Date.now();
  const r = hits.get(k);
  if (!r || now - r.t > windowMs) { hits.set(k, { t: now, n: 1 }); return false; }
  r.n += 1;
  return r.n > max;
}

// ---------------------------------------------------------------------------
// Email (Resend)
// ---------------------------------------------------------------------------
// Each event can name its own sender (settings.fromEmail). If Resend refuses it
// (usually because that domain isn't verified yet), we resend from FROM_EMAIL, so
// nothing bounces while DNS is being set up. Once the domain verifies, the event
// sender starts working with no code change.
function senderFor(ev) {
  const f = ev && ev.settings && ev.settings.fromEmail;
  return f && f.includes('@') ? f : FROM_EMAIL;
}
async function resendPost(path, payload) {
  const res = await fetch('https://api.resend.com' + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && !data.error, status: res.status, data };
}
async function sendEmail({ to, subject, html, text, replyTo, from }) {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY missing');
  const base = { to: [to], reply_to: replyTo || 'liz@projectc.com', subject, html, text };
  let r = await resendPost('/emails', { ...base, from: from || FROM_EMAIL });
  if (!r.ok && from && from !== FROM_EMAIL && [403, 422].includes(r.status)) {
    console.warn('speaker-hub: sender refused, falling back', from, JSON.stringify(r.data.error || r.data));
    r = await resendPost('/emails', { ...base, from: FROM_EMAIL });
  }
  if (!r.ok) throw new Error('Resend: ' + JSON.stringify(r.data.error || r.data));
  return r.data;
}
async function sendEmailBatch(list) {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY missing');
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100);
    const shape = (useFallback) => chunk.map((m) => ({ from: useFallback ? FROM_EMAIL : (m.from || FROM_EMAIL), to: [m.to], reply_to: m.replyTo || 'liz@projectc.com', subject: m.subject, html: m.html, text: m.text }));
    let r = await resendPost('/emails/batch', shape(false));
    if (!r.ok && chunk.some((m) => m.from && m.from !== FROM_EMAIL) && [403, 422].includes(r.status)) {
      console.warn('speaker-hub: batch sender refused, falling back', JSON.stringify(r.data.error || r.data));
      r = await resendPost('/emails/batch', shape(true));
    }
    if (!r.ok) throw new Error('Resend batch: ' + JSON.stringify(r.data.error || r.data));
    if (i + 100 < list.length) await new Promise((res) => setTimeout(res, 600));
  }
}
function emailShell(inner, ev) {
  const s = (ev && ev.settings) || {};
  const foot = ev ? `${esc(ev.name)} &middot; ${esc(s.dateLine || '')} &middot; Project C &times; GW SMPA` : 'Project C &middot; <a href="https://projectc.com" style="color:#B74D2F;">projectc.com</a>';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#ffffff;">
<div style="max-width:560px;margin:0 auto;padding:32px 24px;font-family:Inter,-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#15171A;line-height:1.55;font-size:15px;">
  <div style="height:6px;background:linear-gradient(90deg,#00AEEF 0 20%,#EC008C 20% 40%,#FFE800 40% 60%,#15171A 60% 80%,#FE6B41 80% 100%);margin-bottom:28px;"></div>
  ${inner}
  <div style="border-top:2px solid #15171A;margin-top:32px;padding-top:12px;font-size:12px;color:#5b5d60;">${foot}</div>
</div></body></html>`;
}
function button(href, label) {
  return `<p style="margin:24px 0;"><a href="${esc(href)}" style="display:inline-block;background:#15171A;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;letter-spacing:0.05em;text-transform:uppercase;padding:14px 22px;border:2px solid #15171A;">${esc(label)}</a></p>`;
}
function paras(text) {
  return String(text || '').split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
}
// {first} and {link} are filled in per speaker in invite and reminder messages.
function fillTemplate(t, sp, ev) {
  return String(t || '').replace(/\{first\}/g, firstName(sp.print_name || sp.name)).replace(/\{link\}/g, linkFor(ev, sp)).replace(/\{event\}/g, ev.name);
}
function outreachEmail(ev, sp, subject, message) {
  const body = fillTemplate(message, sp, ev);
  const link = linkFor(ev, sp);
  const withoutLink = body.replace(link, '').trim();
  return {
    to: sp.email,
    from: senderFor(ev),
    replyTo: (ev.settings || {}).contactEmail,
    subject: fillTemplate(subject, sp, ev),
    text: `${body.includes(link) ? body : body + '\n\nYour personal link: ' + link}`,
    html: emailShell(`${paras(withoutLink)}${button(link, 'Open your speaker page')}<p style="margin:0;color:#5b5d60;font-size:13px;">This link is just for you. Please don't forward it.</p>`, ev),
  };
}
function releaseConfirmEmail(ev, sp, release) {
  const s = ev.settings || {};
  const when = new Date(sp.release_signed_at).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'long', timeStyle: 'short' }) + ' ET';
  const text = `Hi ${firstName(sp.print_name || sp.name)},

Thanks for signing the speaker release for ${ev.name}. Here is a copy for your records.

----
${ev.name.toUpperCase()} · SPEAKER RELEASE (version ${release.version})

${release.body}

Signed: ${sp.release_signature}
Email: ${sp.email}
Date: ${when}
----

You can update your bio or photo any time using your speaker link: ${linkFor(ev, sp)}

Questions? Reply to this email or write ${s.contactEmail || 'liz@projectc.com'}.`;
  const html = emailShell(`
    <p style="margin:0 0 14px;">Hi ${esc(firstName(sp.print_name || sp.name))},</p>
    <p style="margin:0 0 20px;">Thanks for signing the speaker release for ${esc(ev.name)}. Here is a copy for your records.</p>
    <div style="border:2px solid #15171A;padding:18px 20px;margin:0 0 20px;">
      <div style="font-size:11px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#B74D2F;margin-bottom:10px;">Speaker release &middot; version ${release.version}</div>
      ${paras(release.body)}
      <table style="font-size:13px;border-top:1px solid #ddd;padding-top:10px;margin-top:6px;width:100%;">
        <tr><td style="color:#5b5d60;width:90px;padding:3px 0;">Signed</td><td style="font-family:Georgia,serif;font-style:italic;font-size:16px;">${esc(sp.release_signature)}</td></tr>
        <tr><td style="color:#5b5d60;padding:3px 0;">Email</td><td>${esc(sp.email)}</td></tr>
        <tr><td style="color:#5b5d60;padding:3px 0;">Date</td><td>${esc(when)}</td></tr>
      </table>
    </div>
    <p style="margin:0 0 14px;">You can update your bio or photo any time from your speaker page.</p>
    ${button(linkFor(ev, sp), 'Your speaker page')}`, ev);
  return { to: sp.email, from: senderFor(ev), replyTo: s.contactEmail, subject: `Your signed speaker release: ${ev.name}`, text, html };
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
async function currentRelease(supabase, eventId) {
  const { data } = await supabase.from('speaker_releases').select('*').eq('event_id', eventId).order('version', { ascending: false }).limit(1);
  return data && data[0];
}
async function loadBySpeakerCode(supabase, code) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(code)) return {};
  const { data: sp } = await supabase.from('speakers').select('*').eq('code', code).eq('status', 'active').maybeSingle();
  if (!sp) return {};
  const { data: ev } = await supabase.from('speaker_events').select('*').eq('id', sp.event_id).maybeSingle();
  return { sp, ev };
}
async function loadEvent(supabase, slug) {
  const { data } = await supabase.from('speaker_events').select('*').eq('slug', slug).maybeSingle();
  return data;
}
async function loadEventByPath(supabase, path) {
  if (!path) return null;
  const { data } = await supabase.from('speaker_events').select('*').eq('path', path).maybeSingle();
  return data;
}
async function signedUrl(supabase, path, seconds) {
  if (!path) return null;
  const { data } = await supabase.storage.from(BUCKET).createSignedUrl(path, seconds || 3600);
  return data ? data.signedUrl : null;
}
function cleanSocials(input) {
  const out = {};
  const src = input && typeof input === 'object' ? input : {};
  for (const k of SOCIAL_KEYS) {
    const v = str(src[k], 300);
    if (v) out[k] = v;
  }
  return out;
}
function profileComplete(sp, ev) {
  const askTravel = !!(ev && ev.settings && ev.settings.askTravel);
  return !!(str(sp.print_name, 200) && str(sp.title, 200) && str(sp.organization, 200) && str(sp.short_bio, 2000) && wordCount(sp.short_bio) <= SHORT_BIO_MAX_WORDS && (!askTravel || sp.travel));
}
function publicEvent(ev, release) {
  const s = ev.settings || {};
  return {
    slug: ev.slug, name: ev.name, path: ev.path, locked: isLocked(ev), lockAt: ev.lock_at,
    dateLine: s.dateLine, venue: s.venue, eventUrl: s.eventUrl, theme: s.theme,
    welcome: s.welcome, welcomeFrom: s.welcomeFrom, contactName: s.contactName, contactEmail: s.contactEmail,
    nextSteps: s.nextSteps,
    askTravel: !!s.askTravel, travelNote: s.travelNote || '',
    offerStipend: !!s.offerStipend, stipendLabel: s.stipendLabel || 'Yes, I\'d like the travel stipend', stipendNote: s.stipendNote || '',
    release: release ? { version: release.version, body: release.body } : null,
    shortBioMaxWords: SHORT_BIO_MAX_WORDS, minPhotoShortSide: MIN_PHOTO_SHORT_SIDE,
  };
}
function publicSpeaker(sp, photoUrl) {
  return {
    name: sp.name, email: sp.email, role: sp.role, sessions: sp.sessions || [],
    printName: sp.print_name || sp.name, title: sp.title || '', organization: sp.organization || '',
    shortBio: sp.short_bio || '', socials: sp.socials || {}, tagHandle: sp.tag_handle || '', notes: sp.notes || '',
    travel: sp.travel || '', travelFrom: sp.travel_from || '', travelStipend: !!sp.travel_stipend,
    photoUrl, photoW: sp.headshot_w, photoH: sp.headshot_h, photoAlt: sp.headshot_alt || '',
    profileDone: !!sp.profile_done_at, photoDone: !!sp.photo_done_at,
    releaseSigned: !!sp.release_signed_at, releaseSignedAt: sp.release_signed_at, releaseVersion: sp.release_version,
    releaseSignature: sp.release_signature, releaseQuestions: !!sp.release_questions_at && !sp.release_signed_at,
  };
}
function applyProfile(row, f) {
  if ('printName' in f) row.print_name = str(f.printName, 200);
  if ('title' in f) row.title = str(f.title, 200);
  if ('organization' in f) row.organization = str(f.organization, 200);
  if ('shortBio' in f) row.short_bio = str(f.shortBio, 2000);
  if ('socials' in f) row.socials = cleanSocials(f.socials);
  if ('tagHandle' in f) row.tag_handle = SOCIAL_KEYS.includes(f.tagHandle) ? f.tagHandle : null;
  if ('notes' in f) row.notes = str(f.notes, 2000);
  if ('photoAlt' in f) row.headshot_alt = str(f.photoAlt, 300);
  if ('travel' in f) row.travel = ['out_of_town', 'local'].includes(f.travel) ? f.travel : null;
  if ('travelFrom' in f) row.travel_from = str(f.travelFrom, 200) || null;
  if ('travelStipend' in f) row.travel_stipend = !!f.travelStipend;
  if (row.travel === 'local') { row.travel_from = null; row.travel_stipend = false; }
  return row;
}

// Photo upload, shared by speakers and admins. Files go straight from the
// browser to Supabase Storage with a one-time signed upload URL, so big
// headshots never pass through Netlify's 6MB request limit.
async function photoUploadUrl(supabase, ev, sp, type) {
  const ext = type === 'image/png' ? 'png' : type === 'image/jpeg' ? 'jpg' : null;
  if (!ext) return json(200, { ok: false, reason: 'bad_type' });
  const path = `${ev.slug}/${sp.id}/${Date.now()}.${ext}`;
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(path);
  if (error) throw error;
  return json(200, { ok: true, path, uploadUrl: data.signedUrl, token: data.token });
}
async function photoDone(supabase, ev, sp, body) {
  const path = String(body.path || '');
  if (!path.startsWith(`${ev.slug}/${sp.id}/`) || path.includes('..')) return json(200, { ok: false, reason: 'bad_path' });
  const folder = path.slice(0, path.lastIndexOf('/'));
  const { data: files } = await supabase.storage.from(BUCKET).list(folder);
  if (!(files || []).some((f) => `${folder}/${f.name}` === path)) return json(200, { ok: false, reason: 'not_uploaded' });
  const old = sp.headshot_path;
  const patch = {
    headshot_path: path,
    headshot_w: Math.max(0, Math.min(100000, parseInt(body.w, 10) || 0)) || null,
    headshot_h: Math.max(0, Math.min(100000, parseInt(body.h, 10) || 0)) || null,
    photo_done_at: sp.photo_done_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if ('alt' in body) patch.headshot_alt = str(body.alt, 300);
  const { data: updated, error } = await supabase.from('speakers').update(patch).eq('id', sp.id).select('*').single();
  if (error) throw error;
  if (old && old !== path) await supabase.storage.from(BUCKET).remove([old]).catch(() => {});
  return json(200, { ok: true, photoUrl: await signedUrl(supabase, path), speaker: publicSpeaker(updated, null) });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !BASE_SECRET) {
    console.error('speaker-hub: missing env vars');
    return json(500, { error: 'The speaker hub is not configured yet.' });
  }
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (_) { return json(400, { error: 'Could not read request.' }); }
  const ip = clientIp(event);
  if (rateLimited('ip:' + ip, 150, 60000)) return json(429, { error: 'Too many requests. Wait a minute and try again.' });

  const supabase = db();
  const action = String(body.action || '');

  try {
    // =================== SPEAKER ACTIONS (personal code) ===================
    if (action === 'request_link') {
      const email = cleanEmail(body.email);
      if (!isEmail(email)) return json(200, { ok: false, reason: 'invalid_email' });
      if (rateLimited('link:' + email, 3, 600000)) return json(200, { ok: true });
      const ev = await loadEvent(supabase, String(body.event || '')) || await loadEventByPath(supabase, String(body.path || ''));
      if (ev) {
        const { data: sp } = await supabase.from('speakers').select('*').eq('event_id', ev.id).eq('email', email).eq('status', 'active').maybeSingle();
        if (sp) {
          await sendEmail(outreachEmail(ev, sp, 'Your speaker link: {event}', 'Hi {first},\n\nHere is your personal link to the {event} speaker page.'));
        }
      }
      return json(200, { ok: true }); // same answer either way
    }

    // Name and date only, for the "find my link" screen.
    if (action === 'event_public') {
      const ev = await loadEventByPath(supabase, String(body.path || ''));
      if (!ev) return json(200, { ok: false, reason: 'not_found' });
      return json(200, { ok: true, event: publicEvent(ev, null) });
    }

    if (action.startsWith('speaker_')) {
      const { sp, ev } = await loadBySpeakerCode(supabase, body.code);
      if (!sp || !ev) return json(200, { ok: false, reason: 'not_found' });

      if (action === 'speaker_load') {
        if (!sp.first_opened_at) {
          await supabase.from('speakers').update({ first_opened_at: new Date().toISOString() }).eq('id', sp.id);
        }
        const release = await currentRelease(supabase, ev.id);
        return json(200, { ok: true, event: publicEvent(ev, release), speaker: publicSpeaker(sp, await signedUrl(supabase, sp.headshot_path)) });
      }

      if (action === 'speaker_save') {
        if (isLocked(ev)) return json(200, { ok: false, reason: 'locked' });
        const f = body.fields || {};
        if ('shortBio' in f && wordCount(f.shortBio) > SHORT_BIO_MAX_WORDS) return json(200, { ok: false, reason: 'bio_too_long' });
        const row = applyProfile({}, f);
        const merged = { ...sp, ...row };
        row.profile_done_at = profileComplete(merged, ev) ? (sp.profile_done_at || new Date().toISOString()) : null;
        row.updated_at = new Date().toISOString();
        if ('shortBio' in f && str(f.shortBio, 2000) !== (sp.short_bio || '')) row.bio_approved = false;
        const { data: updated, error } = await supabase.from('speakers').update(row).eq('id', sp.id).select('*').single();
        if (error) throw error;
        return json(200, { ok: true, speaker: publicSpeaker(updated, await signedUrl(supabase, updated.headshot_path)) });
      }

      if (action === 'speaker_photo_url') {
        if (isLocked(ev)) return json(200, { ok: false, reason: 'locked' });
        return photoUploadUrl(supabase, ev, sp, body.type);
      }

      if (action === 'speaker_photo_done') {
        if (isLocked(ev)) return json(200, { ok: false, reason: 'locked' });
        return photoDone(supabase, ev, sp, body);
      }

      if (action === 'speaker_sign') {
        if (sp.release_signed_at) return json(200, { ok: true, already: true, speaker: publicSpeaker(sp, await signedUrl(supabase, sp.headshot_path)) });
        const release = await currentRelease(supabase, ev.id);
        if (!release || Number(body.version) !== release.version) return json(200, { ok: false, reason: 'release_changed' });
        const signature = str(body.signature, 200);
        if (body.agree !== true || signature.length < 2) return json(200, { ok: false, reason: 'need_signature' });
        const patch = {
          release_signed_at: new Date().toISOString(),
          release_version: release.version,
          release_signature: signature,
          release_ip: ip.slice(0, 100),
          release_user_agent: str((event.headers || {})['user-agent'], 500),
          release_text_sha256: sha256(release.body),
          updated_at: new Date().toISOString(),
        };
        const { data: updated, error } = await supabase.from('speakers').update(patch).eq('id', sp.id).is('release_signed_at', null).select('*').single();
        if (error) throw error;
        let emailed = true;
        try { await sendEmail(releaseConfirmEmail(ev, updated, release)); } catch (e) { emailed = false; console.error('speaker-hub release email', e.message); }
        return json(200, { ok: true, emailed, speaker: publicSpeaker(updated, await signedUrl(supabase, updated.headshot_path)) });
      }

      if (action === 'speaker_release_questions') {
        const note = str(body.note, 2000);
        const { data: updated } = await supabase.from('speakers').update({ release_questions_at: new Date().toISOString(), release_questions_note: note || null, updated_at: new Date().toISOString() }).eq('id', sp.id).select('*').single();
        const s = ev.settings || {};
        const to = s.contactEmail || 'liz@projectc.com';
        try {
          await sendEmail({
            to, from: senderFor(ev), replyTo: sp.email,
            subject: `Release question from ${sp.print_name || sp.name} (${ev.name})`,
            text: `${sp.print_name || sp.name} <${sp.email}> has a question about the speaker release and hasn't signed yet.\n\n${note ? 'What they wrote:\n' + note : 'They didn\'t leave a note.'}\n\nReply to this email to reach them directly.`,
            html: emailShell(`<p style="margin:0 0 14px;"><b>${esc(sp.print_name || sp.name)}</b> (${esc(sp.email)}) has a question about the speaker release and hasn't signed yet.</p>${note ? `<div style="border-left:4px solid #FE6B41;padding:4px 0 4px 14px;margin:0 0 14px;">${paras(note)}</div>` : '<p style="color:#5b5d60;">They didn\'t leave a note.</p>'}<p style="margin:0;">Reply to this email to reach them directly.</p>`, ev),
          });
        } catch (e) { console.error('speaker-hub questions email', e.message); }
        return json(200, { ok: true, speaker: publicSpeaker(updated, await signedUrl(supabase, updated.headshot_path)) });
      }

      return json(400, { error: 'Unknown action.' });
    }

    // =================== ADMIN SIGN-IN ===================
    if (action === 'admin_request_code') {
      const email = cleanEmail(body.email);
      if (!isEmail(email)) return json(200, { ok: false, reason: 'invalid_email' });
      if (rateLimited('acode:' + email, 3, 60000)) return json(429, { error: 'Give it a minute before asking for another code.' });
      const { data: admin } = await supabase.from('speaker_admins').select('*').eq('email', email).maybeSingle();
      if (!admin) return json(200, { ok: false, reason: 'not_admin' });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      await supabase.from('speaker_login_codes').insert({ email, code_hash: hashCode(email, code), expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString() });
      await sendEmail({
        to: email, subject: `${code} is your Speaker Hub sign-in code`,
        text: `Your Speaker Hub admin code is ${code}. It works for 15 minutes.`,
        html: emailShell(`<p style="margin:0 0 16px;">Your Speaker Hub admin code. It works for 15 minutes.</p><div style="font-family:Anton,Impact,sans-serif;font-size:44px;letter-spacing:10px;border:2px solid #15171A;padding:14px 18px;display:inline-block;">${code}</div>`),
      });
      return json(200, { ok: true });
    }

    if (action === 'admin_verify_code') {
      const email = cleanEmail(body.email);
      const code = String(body.code || '').replace(/\D/g, '');
      if (!isEmail(email) || code.length !== 6) return json(200, { ok: false, reason: 'bad_code' });
      const { data: rows } = await supabase.from('speaker_login_codes').select('*').eq('email', email).is('used_at', null).order('created_at', { ascending: false }).limit(1);
      const row = rows && rows[0];
      if (!row || Date.now() > Date.parse(row.expires_at)) return json(200, { ok: false, reason: 'expired_code' });
      if (row.attempts >= MAX_CODE_ATTEMPTS) return json(200, { ok: false, reason: 'too_many' });
      const good = crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(hashCode(email, code)));
      if (!good) {
        await supabase.from('speaker_login_codes').update({ attempts: row.attempts + 1 }).eq('id', row.id);
        return json(200, { ok: false, reason: 'bad_code' });
      }
      await supabase.from('speaker_login_codes').update({ used_at: new Date().toISOString() }).eq('id', row.id);
      return json(200, { ok: true, token: signToken({ k: 'admin', e: email, x: Date.now() + SESSION_TTL_MS }) });
    }

    // =================== ADMIN ACTIONS (session token) ===================
    if (!action.startsWith('admin_')) return json(400, { error: 'Unknown action.' });
    const t = readToken(body.token);
    if (!t) return json(401, { error: 'expired' });
    const { data: admin } = await supabase.from('speaker_admins').select('*').eq('email', t.e).maybeSingle();
    if (!admin) return json(401, { error: 'expired' });

    const { data: events } = await supabase.from('speaker_events').select('*').order('created_at', { ascending: false });
    const ev = (events || []).find((e) => e.slug === body.event) || (events || [])[0];
    if (!ev) return json(200, { ok: false, reason: 'no_events' });

    async function speakerById(id) {
      const { data } = await supabase.from('speakers').select('*').eq('id', id).eq('event_id', ev.id).maybeSingle();
      return data;
    }

    if (action === 'admin_list') {
      const { data: speakers } = await supabase.from('speakers').select('*').eq('event_id', ev.id).order('name');
      const { data: releases } = await supabase.from('speaker_releases').select('*').eq('event_id', ev.id).order('version', { ascending: false });
      const paths = (speakers || []).map((s) => s.headshot_path).filter(Boolean);
      const urls = {};
      if (paths.length) {
        const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrls(paths, 3600);
        (signed || []).forEach((x) => { if (x.signedUrl) urls[x.path] = x.signedUrl; });
      }
      return json(200, {
        ok: true, me: { email: admin.email, name: admin.name },
        events: (events || []).map((e) => ({ slug: e.slug, name: e.name })),
        event: { ...ev, locked: isLocked(ev) },
        releases: releases || [],
        speakers: (speakers || []).map((s) => ({ ...s, link: linkFor(ev, s), photo_url: s.headshot_path ? urls[s.headshot_path] || null : null })),
      });
    }

    if (action === 'admin_add') {
      const rows = Array.isArray(body.rows) ? body.rows.slice(0, 300) : [];
      const added = []; const updated = []; const skipped = [];
      const { data: existing } = await supabase.from('speakers').select('id,email').eq('event_id', ev.id);
      const byEmail = new Map((existing || []).map((r) => [r.email, r.id]));
      for (const r of rows) {
        const email = cleanEmail(r.email);
        const name = str(r.name, 200);
        if (!isEmail(email) || !name) { skipped.push(r.email || r.name || '(blank)'); continue; }
        const sessions = r.session ? [{ title: str(r.session, 300), time: str(r.time, 100), role: str(r.role, 100) }] : undefined;
        if (byEmail.has(email)) {
          const patch = { name, updated_at: new Date().toISOString(), status: 'active' };
          if (r.role) patch.role = str(r.role, 100);
          if (sessions) patch.sessions = sessions;
          await supabase.from('speakers').update(patch).eq('id', byEmail.get(email));
          updated.push(email);
        } else {
          const ins = { event_id: ev.id, code: newSpeakerCode(), email, name, print_name: name, role: str(r.role, 100) || null, sessions: sessions || [] };
          if (r.title) ins.title = str(r.title, 200);
          if (r.organization) ins.organization = str(r.organization, 200);
          if (r.bio) ins.short_bio = str(r.bio, 2000);
          const { error } = await supabase.from('speakers').insert(ins);
          if (error) { skipped.push(email); continue; }
          byEmail.set(email, true);
          added.push(email);
        }
      }
      return json(200, { ok: true, added, updated, skipped });
    }

    if (action === 'admin_update') {
      const sp = await speakerById(body.id);
      if (!sp) return json(200, { ok: false, reason: 'not_found' });
      const f = body.fields || {};
      const row = applyProfile({}, f);
      if ('name' in f) row.name = str(f.name, 200) || sp.name;
      if ('email' in f) { const e = cleanEmail(f.email); if (isEmail(e)) row.email = e; }
      if ('role' in f) row.role = str(f.role, 100) || null;
      if ('sessions' in f && Array.isArray(f.sessions)) row.sessions = f.sessions.slice(0, 10).map((s) => ({ title: str(s.title, 300), time: str(s.time, 100), role: str(s.role, 100) })).filter((s) => s.title);
      if ('status' in f && ['active', 'removed'].includes(f.status)) row.status = f.status;
      if ('bioApproved' in f) row.bio_approved = !!f.bioApproved;
      if ('adminNotes' in f) row.admin_notes = str(f.adminNotes, 4000);
      if ('w9Received' in f) row.w9_received = !!f.w9Received;
      if ('clearQuestions' in f && f.clearQuestions) { row.release_questions_at = null; }
      const merged = { ...sp, ...row };
      row.profile_done_at = profileComplete(merged, ev) ? (sp.profile_done_at || new Date().toISOString()) : null;
      row.updated_at = new Date().toISOString();
      const { data: updated, error } = await supabase.from('speakers').update(row).eq('id', sp.id).select('*').single();
      if (error) return json(200, { ok: false, reason: error.code === '23505' ? 'duplicate_email' : 'save_failed' });
      return json(200, { ok: true, speaker: { ...updated, link: linkFor(ev, updated), photo_url: await signedUrl(supabase, updated.headshot_path) } });
    }

    if (action === 'admin_photo_url' || action === 'admin_photo_done') {
      const sp = await speakerById(body.id);
      if (!sp) return json(200, { ok: false, reason: 'not_found' });
      return action === 'admin_photo_url' ? photoUploadUrl(supabase, ev, sp, body.type) : photoDone(supabase, ev, sp, body);
    }

    if (action === 'admin_send' || action === 'admin_send_test') {
      const kind = body.kind === 'invite' ? 'invite' : 'reminder';
      const subject = str(body.subject, 300);
      const message = str(body.message, 8000);
      if (!subject || !message) return json(200, { ok: false, reason: 'empty' });
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 500) : [];
      const { data: list } = await supabase.from('speakers').select('*').eq('event_id', ev.id).eq('status', 'active').in('id', ids.length ? ids : ['00000000-0000-0000-0000-000000000000']);
      if (!list || !list.length) return json(200, { ok: false, reason: 'nobody' });
      if (action === 'admin_send_test') {
        const m = outreachEmail(ev, list[0], subject, message);
        await sendEmail({ ...m, to: admin.email, subject: '[Test] ' + m.subject });
        return json(200, { ok: true, sentTo: admin.email });
      }
      await sendEmailBatch(list.map((sp) => outreachEmail(ev, sp, subject, message)));
      const stamp = new Date().toISOString();
      const col = kind === 'invite' ? 'invited_at' : 'last_reminded_at';
      await supabase.from('speakers').update({ [col]: stamp }).in('id', list.map((s) => s.id));
      return json(200, { ok: true, sent: list.length });
    }

    if (action === 'admin_event_update') {
      const f = body.fields || {};
      const settings = { ...(ev.settings || {}) };
      for (const k of ['welcome', 'welcomeFrom', 'nextSteps', 'contactName', 'contactEmail', 'dateLine', 'venue', 'inviteSubject', 'inviteMessage', 'reminderSubject', 'reminderMessage', 'travelNote', 'stipendLabel', 'stipendNote', 'fromEmail']) {
        if (k in f) settings[k] = str(f[k], 8000);
      }
      const patch = { settings };
      if ('lockAt' in f) patch.lock_at = f.lockAt ? new Date(f.lockAt).toISOString() : null;
      const { error } = await supabase.from('speaker_events').update(patch).eq('id', ev.id);
      if (error) throw error;
      return json(200, { ok: true });
    }

    if (action === 'admin_release_new') {
      const text = str(body.body, 8000);
      if (text.length < 20) return json(200, { ok: false, reason: 'too_short' });
      const cur = await currentRelease(supabase, ev.id);
      if (cur && cur.body === text) return json(200, { ok: false, reason: 'unchanged' });
      const { error } = await supabase.from('speaker_releases').insert({ event_id: ev.id, version: (cur ? cur.version : 0) + 1, body: text });
      if (error) throw error;
      return json(200, { ok: true, version: (cur ? cur.version : 0) + 1 });
    }

    // Long-lived links (1 day) for the browser to fetch and zip every headshot.
    if (action === 'admin_photo_links') {
      const { data: speakers } = await supabase.from('speakers').select('id,name,print_name,headshot_path').eq('event_id', ev.id).eq('status', 'active').not('headshot_path', 'is', null);
      const paths = (speakers || []).map((s) => s.headshot_path);
      if (!paths.length) return json(200, { ok: true, files: [] });
      const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrls(paths, 86400);
      const urlByPath = new Map((signed || []).map((x) => [x.path, x.signedUrl]));
      return json(200, { ok: true, files: speakers.map((s) => ({ id: s.id, name: s.print_name || s.name, path: s.headshot_path, url: urlByPath.get(s.headshot_path) })) });
    }

    return json(400, { error: 'Unknown action.' });
  } catch (err) {
    console.error('speaker-hub error', action, err && err.message);
    return json(500, { error: 'Something went wrong on our end. Try again in a moment.' });
  }
};

module.exports.internals = { wordCount, profileComplete, publicEvent, cleanSocials, outreachEmail, releaseConfirmEmail, fillTemplate, linkFor };

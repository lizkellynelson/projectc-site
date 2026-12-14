// rsvp-scheduled.js — Netlify scheduled function (see netlify.toml)
// -------------------------------------------------------
// Runs every hour. For each open RSVP event:
//   1. Seats held for a waitlisted guest who didn't confirm in time go back
//      to the waitlist, and the next person in line gets the offer.
//   2. On the 10am Eastern run, sends the two reminder emails when their
//      day comes, but only if a full admin has switched them on and
//      written them (settings.reminders.twoWeek / dayBefore).
//      The day-before email carries the guest's check-in QR code.

const { _internal: R } = require('./rsvp');

function etDate(d) {
  return new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); // YYYY-MM-DD
}

exports.handler = async () => {
  const supabase = R.db();
  const { data: events } = await supabase.from('rsvp_events').select('*').eq('open', true);
  for (const ev of events || []) {
    try {
      await R.expireOffers(supabase, ev);
      await R.promote(supabase, ev);

      const hourET = parseInt(new Date().toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }), 10);
      if (hourET !== 10) continue;
      const s = ev.settings || {};
      if (!s.startsAt) continue;
      const today = etDate(Date.now());
      const start = new Date(s.startsAt).getTime();
      const due = [
        { kind: 'reminder_two_week', cfg: (s.reminders || {}).twoWeek, day: etDate(start - 14 * 86400000) },
        { kind: 'reminder_day_before', cfg: (s.reminders || {}).dayBefore, day: etDate(start - 86400000) },
      ].filter((r) => r.cfg && r.cfg.enabled && r.cfg.subject && r.cfg.body && r.day === today);
      if (!due.length) continue;

      const { data: guests } = await supabase.from('rsvp_guests').select('*').eq('event_id', ev.id).eq('status', 'yes');
      for (const r of due) {
        const { data: log } = await supabase.from('rsvp_email_log').select('guest_id').eq('kind', r.kind).in('guest_id', (guests || []).map((g) => g.id));
        const done = new Set((log || []).map((l) => l.guest_id));
        for (const g of guests || []) {
          if (done.has(g.id)) continue;
          const text = String(r.cfg.body).replace(/\{first\}/g, R.firstName(g.name));
          const qr = r.kind === 'reminder_day_before' && g.checkin_code
            ? `<div style="border:2px solid #15171A;padding:16px;text-align:center;margin:18px 0;"><div style="font-size:11px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;margin-bottom:8px;">Your check-in code</div><img src="https://projectc.com/.netlify/functions/rsvp?qr=${g.checkin_code}" width="200" height="200" alt="Check-in QR code ${g.checkin_code}"><div style="font-family:monospace;font-size:18px;letter-spacing:3px;margin-top:6px;">${g.checkin_code}</div></div>`
            : '';
          try {
            await R.sendEmail({
              to: g.email, replyTo: s.contactEmail, subject: r.cfg.subject,
              text: `${text}\n\n${g.checkin_code && r.kind === 'reminder_day_before' ? `Your check-in code: ${g.checkin_code}\n\n` : ''}Your RSVP: ${R.linkFor(ev, g)}`,
              html: R.shell(`${R.paras(text)}${qr}${R.button(R.linkFor(ev, g), 'My RSVP')}`, ev),
            });
            await supabase.from('rsvp_email_log').insert({ guest_id: g.id, kind: r.kind });
          } catch (e) { console.error('reminder', g.id, e.message); }
        }
      }
    } catch (e) {
      console.error('rsvp-scheduled', ev.slug, e.message);
    }
  }
  return { statusCode: 200, body: 'ok' };
};

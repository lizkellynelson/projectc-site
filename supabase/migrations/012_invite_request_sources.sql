-- 012: where Covering Washington invite requests come from.
-- Apply BEFORE deploying the matching rsvp.js, which writes these columns.
--   heard:     the optional "How did you hear about this?" answer
--   came_from: { referrer, app, utm_source, utm_medium, utm_campaign }, only the keys
--              we have. {} means tracked but no trail. NULL means the request
--              predates tracking (or is a nomination or press request).
alter table public.rsvp_nominations
  add column heard text,
  add column came_from jsonb;

// community-slack-action.js — Netlify serverless function
// -------------------------------------------------------
// Receives interactive payloads from Slack when Liz or Blair click
// the Approve / Reject buttons on an application notification card.
//
// Two interaction types arrive here:
//
//   1. block_actions — a button was clicked.
//        • approve_application → runs the full approval flow
//        • reject_application  → opens a modal asking for a reason
//
//   2. view_submission — the rejection-reason modal was submitted.
//        → runs the rejection flow with the chosen reason + optional note.
//
// The approval flow:
//   - Creates a Stripe subscription (paid tiers) or increments the cohort
//     seat count (cohort tier)
//   - Inserts a membership row in Supabase
//   - Sends a welcome email via Resend
//   - Updates the Slack message to replace the buttons with a status line
//   - Adds the member to the newsletter (beehiiv) and tags them
//     "project c member", which feeds the Project C Members segment
//
// The rejection flow:
//   - Updates the application row with reason + reviewer
//   - Sends a rejection email via Resend
//   - Cleans up the Stripe customer (paid tiers)
//   - Updates the Slack message similarly
//
// Security: every request is verified using Slack's signing secret to
// prevent spoofed payloads.

const crypto = require('crypto');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

// —— Env vars ——
const SLACK_BOT_TOKEN        = process.env.SLACK_BOT_TOKEN;
const SLACK_SIGNING_SECRET   = process.env.SLACK_SIGNING_SECRET;
const STRIPE_SECRET_KEY      = process.env.STRIPE_SECRET_KEY;
const SUPABASE_URL           = process.env.SUPABASE_COMMUNITY_URL;
const SUPABASE_SECRET_KEY    = process.env.SUPABASE_COMMUNITY_SECRET_KEY;
const RESEND_API_KEY         = process.env.RESEND_API_KEY;
const SLACK_COMMUNITY_INVITE_LINK = process.env.SLACK_COMMUNITY_INVITE_LINK;

// Newsletter (beehiiv). BEEHIIV_API_KEY is already set on Netlify for the
// other signup functions. The tag feeds the "Project C Members" segment
// (seg_85e6d809-0c66-49c1-94fe-7d21303f16e8).
const BEEHIIV_API_KEY  = process.env.BEEHIIV_API_KEY;
const BEEHIIV_SUBS_URL = 'https://api.beehiiv.com/v2/publications/pub_e067ba51-b52d-4f16-9459-58681134dfb6/subscriptions';
const MEMBER_TAG       = 'project c member';

// Stripe test-mode Price IDs — stored as a JSON env var so they can be
// swapped to live-mode IDs without a code change.
// Format: {"solo_monthly":"price_xxx","solo_yearly":"price_xxx",...}
const STRIPE_PRICE_MAP = JSON.parse(process.env.STRIPE_PRICE_MAP || '{}');

// —— Signature verification ——
function verifySlackSignature(body, timestamp, signature) {
  if (!SLACK_SIGNING_SECRET) return false;

  // Reject requests older than 5 minutes (replay protection)
  const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;
  if (parseInt(timestamp, 10) < fiveMinutesAgo) return false;

  const baseString = `v0:${timestamp}:${body}`;
  const computed =
    'v0=' +
    crypto
      .createHmac('sha256', SLACK_SIGNING_SECRET)
      .update(baseString, 'utf8')
      .digest('hex');

  return crypto.timingSafeEqual(
    Buffer.from(computed, 'utf8'),
    Buffer.from(signature, 'utf8')
  );
}

// —— Helpers ——
async function slackApi(method, body) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SLACK_BOT_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) console.error(`Slack ${method} error:`, data.error);
  return data;
}

async function sendEmail({ to, subject, html }) {
  const res = await resendFetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'Project C <community@projectc.com>',
      to: [to],
      subject,
      html,
    }),
  });
  const data = await res.json();
  if (data.error) console.error('Resend error:', data.error);
  return data;
}

// Put a newly approved member on the newsletter and in the member segment.
// Looks them up first and never re-subscribes someone who unsubscribed.
// Never throws: returns { newsletter, tagged } so the caller can report it.
//   newsletter: subscribed | already_subscribed | previously_unsubscribed | failed
async function addMemberToNewsletter(email) {
  const result = { newsletter: 'failed', tagged: false };
  if (!BEEHIIV_API_KEY) {
    console.error('Newsletter opt-in: BEEHIIV_API_KEY not set');
    return result;
  }
  const headers = {
    Authorization: `Bearer ${BEEHIIV_API_KEY}`,
    'Content-Type': 'application/json',
  };
  try {
    let sub = null;
    const look = await fetch(`${BEEHIIV_SUBS_URL}/by_email/${encodeURIComponent(email)}`, {
      headers,
      signal: AbortSignal.timeout(3000),
    });
    if (look.ok) {
      sub = (await look.json()).data || null;
    } else if (look.status !== 404) {
      console.warn('Newsletter opt-in: beehiiv lookup returned', look.status);
    }

    if (sub && sub.id) {
      result.newsletter =
        sub.status === 'inactive' ? 'previously_unsubscribed' : 'already_subscribed';
    } else {
      const res = await fetch(BEEHIIV_SUBS_URL, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(3000),
        body: JSON.stringify({
          email,
          reactivate_existing: false,
          send_welcome_email: false, // they already get the community welcome email
          utm_source: 'projectc.com',
          utm_medium: 'website',
          utm_campaign: 'community-membership',
        }),
      });
      if (!res.ok) {
        console.error('Newsletter opt-in: beehiiv create failed', res.status);
        return result;
      }
      sub = (await res.json()).data || null;
      if (!sub || !sub.id) return result;
      result.newsletter =
        sub.status === 'inactive' ? 'previously_unsubscribed' : 'subscribed';
    }

    const tag = await fetch(`${BEEHIIV_SUBS_URL}/${sub.id}/tags`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({ tags: [MEMBER_TAG] }),
    });
    result.tagged = tag.ok;
    if (!tag.ok) console.error('Newsletter opt-in: member tag failed', tag.status);
  } catch (err) {
    console.error('Newsletter opt-in error:', err && err.message);
  }
  return result;
}

function escapeSlackText(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function humanTierLabel(tier) {
  const map = {
    solo_monthly: 'Solo — Monthly ($39)',
    solo_yearly: 'Solo — Yearly ($399)',
    org_monthly: 'Organizational — Monthly ($59)',
    org_yearly: 'Organizational — Yearly ($650)',
    cohort: 'Cohort',
  };
  return map[tier] || tier;
}

// Build the updated Slack message blocks (buttons removed, status added)
function buildResolvedMessageBlocks(app, statusLine) {
  const fields = [
    { type: 'mrkdwn', text: `*Name*\n${escapeSlackText(app.name)}` },
    { type: 'mrkdwn', text: `*Email*\n${escapeSlackText(app.email)}` },
    { type: 'mrkdwn', text: `*Tier*\n${escapeSlackText(humanTierLabel(app.tier))}` },
    { type: 'mrkdwn', text: `*Work*\n<${app.work_url}|${escapeSlackText(app.work_url)}>` },
  ];
  if (app.promo_code) {
    fields.push({
      type: 'mrkdwn',
      text: `*Promo*\n${escapeSlackText(app.promo_code)} — ${escapeSlackText(app.promo_summary || 'discount')}`,
    });
  }

  return [
    {
      type: 'header',
      text: { type: 'plain_text', text: 'Community application', emoji: false },
    },
    {
      type: 'section',
      fields,
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*About*\n${escapeSlackText(
          app.about && app.about.length > 1200
            ? app.about.slice(0, 1200) + '…'
            : app.about || ''
        )}`,
      },
    },
    {
      type: 'context',
      elements: [
        { type: 'mrkdwn', text: statusLine },
      ],
    },
  ];
}

// —— Rejection modal ——
function buildRejectionModal(applicationId, messageTs, channelId) {
  return {
    type: 'modal',
    callback_id: 'reject_application_modal',
    title: { type: 'plain_text', text: 'Reject application' },
    submit: { type: 'plain_text', text: 'Send rejection' },
    close: { type: 'plain_text', text: 'Cancel' },
    private_metadata: JSON.stringify({ applicationId, messageTs, channelId }),
    blocks: [
      {
        type: 'input',
        block_id: 'reason_block',
        label: { type: 'plain_text', text: 'Reason' },
        element: {
          type: 'static_select',
          action_id: 'reason_select',
          placeholder: { type: 'plain_text', text: 'Choose a reason…' },
          options: [
            {
              text: { type: 'plain_text', text: "Not the right fit right now" },
              value: 'not_yet',
            },
            {
              text: { type: 'plain_text', text: "Doesn't match community profile" },
              value: 'wrong_profile',
            },
            {
              text: { type: 'plain_text', text: 'Other' },
              value: 'other',
            },
          ],
        },
      },
      {
        type: 'input',
        block_id: 'note_block',
        optional: true,
        label: { type: 'plain_text', text: 'Personal note to applicant (optional)' },
        element: {
          type: 'plain_text_input',
          action_id: 'custom_note',
          multiline: true,
          placeholder: {
            type: 'plain_text',
            text: 'Add a personal touch if you want…',
          },
        },
      },
    ],
  };
}

// —— Email templates ——
function buildWelcomeEmailHtml(name, tier, promoSummary) {
  const firstName = name.split(/\s+/)[0];
  const slackLine = SLACK_COMMUNITY_INVITE_LINK
    ? `<p><strong>Join the Slack:</strong> <a href="${SLACK_COMMUNITY_INVITE_LINK}">Click here to join the Project C Slack community</a>. This is where the magic happens — introductions, advice, creative jams, and real talk from people who get it.</p>`
    : '';

  // Billing line varies by path: cohort (free), promo (discount applied,
  // card on file renews at regular rate), or standard paid.
  let billingLine;
  if (tier === 'cohort') {
    billingLine = "Your cohort membership is fully covered — there's nothing to pay.";
  } else if (promoSummary) {
    billingLine = `Your promo code is applied: <strong>${promoSummary}</strong>. Your card stays securely on file and renews automatically at the regular rate once the discount runs out — we'll always email before anything changes.`;
  } else {
    billingLine = 'Your first billing cycle starts today.';
  }

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: Inter, -apple-system, sans-serif; color: #360A05; line-height: 1.6; max-width: 600px; margin: 0 auto; padding: 2rem;">
  <div style="background: linear-gradient(135deg, #FE6B41, #E09AC2); height: 4px; border-radius: 2px; margin-bottom: 2rem;"></div>
  <h1 style="font-family: Anton, Impact, sans-serif; font-size: 1.5rem; margin-bottom: 0.5rem;">Welcome to Project C, ${firstName}!</h1>
  <p>Great news — your application has been approved. You're in.</p>
  <p>Here's what you need to know to get started:</p>
  ${slackLine}
  <p><strong>Your membership:</strong> ${humanTierLabel(tier)}. ${billingLine}</p>
  <p><strong>The FrieNDA:</strong> A quick reminder that everything shared in Slack is off the record unless the original poster says otherwise. This is what makes Project C a safe space to be candid — please honor it.</p>
  <p>If you have any questions or just want to say hi, reply to this email or ping me in Slack. I'm so glad you're here.</p>
  <p style="margin-top: 2rem;">— Liz</p>
  <div style="background: linear-gradient(135deg, #FE6B41, #E09AC2); height: 4px; border-radius: 2px; margin-top: 2rem;"></div>
  <p style="font-size: 0.75rem; color: #666; margin-top: 1rem;">Project C · projectc.com</p>
</body>
</html>`.trim();
}

function buildRejectionEmailHtml(name, reason, customNote) {
  const firstName = name.split(/\s+/)[0];

  const reasonText = {
    not_yet:
      "After reviewing your application, we've decided it's not the right time for a match — but that could absolutely change down the road.",
    wrong_profile:
      "After reviewing your application, we didn't feel it was quite the right fit for what the community is focused on right now.",
    other:
      "After careful consideration, we're not able to offer membership at this time.",
  };

  const body = reasonText[reason] || reasonText.other;
  const noteBlock = customNote
    ? `<p>${customNote.replace(/\n/g, '<br>')}</p>`
    : '';

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: Inter, -apple-system, sans-serif; color: #360A05; line-height: 1.6; max-width: 600px; margin: 0 auto; padding: 2rem;">
  <div style="background: linear-gradient(135deg, #FE6B41, #E09AC2); height: 4px; border-radius: 2px; margin-bottom: 2rem;"></div>
  <h1 style="font-family: Anton, Impact, sans-serif; font-size: 1.5rem; margin-bottom: 0.5rem;">Hi ${firstName},</h1>
  <p>Thank you for applying to join the Project C community. We really appreciate you taking the time.</p>
  <p>${body}</p>
  ${noteBlock}
  <p>Your card was never charged, and we've removed your payment details from our system.</p>
  <p>If you'd like to reapply in the future, you're absolutely welcome to. And in the meantime, our newsletter is a great way to stay connected: <a href="https://newsletter.projectc.biz">newsletter.projectc.biz</a></p>
  <p style="margin-top: 2rem;">Warmly,<br>Liz</p>
  <div style="background: linear-gradient(135deg, #FE6B41, #E09AC2); height: 4px; border-radius: 2px; margin-top: 2rem;"></div>
  <p style="font-size: 0.75rem; color: #666; margin-top: 1rem;">Project C · projectc.com</p>
</body>
</html>`.trim();
}

// ======================================================================
// APPROVAL FLOW
// ======================================================================
async function handleApproval({
  applicationId,
  reviewerName,
  messageTs,
  channelId,
  supabase,
  stripe,
}) {
  // 1. Fetch the application
  const { data: app, error: fetchErr } = await supabase
    .from('applications')
    .select('*')
    .eq('id', applicationId)
    .single();

  if (fetchErr || !app) {
    console.error('Approval — application lookup failed:', fetchErr);
    await slackApi('chat.postMessage', {
      channel: channelId,
      thread_ts: messageTs,
      text: `Could not find application \`${applicationId}\`. It may have been deleted.`,
    });
    return;
  }

  if (app.status !== 'pending_review') {
    await slackApi('chat.postMessage', {
      channel: channelId,
      thread_ts: messageTs,
      text: `This application was already *${app.status}*. No action taken.`,
    });
    return;
  }

  // 2. Create Stripe subscription (paid tiers only)
  let stripeSubscriptionId = null;

  if (app.tier !== 'cohort' && app.stripe_customer_id) {
    const priceId = STRIPE_PRICE_MAP[app.tier];
    if (!priceId) {
      await slackApi('chat.postMessage', {
        channel: channelId,
        thread_ts: messageTs,
        text: `Could not approve: no Stripe price configured for tier "${app.tier}". Check the STRIPE_PRICE_MAP env var.`,
      });
      return;
    }

    try {
      const subParams = {
        customer: app.stripe_customer_id,
        items: [{ price: priceId }],
        default_payment_method: app.stripe_payment_method_id,
        metadata: {
          application_id: applicationId,
          source: 'community_approval',
        },
      };

      // If the applicant came in with a valid promo code, attach it as a
      // discount. Stripe handles the rest: a "100% off for 3 months" coupon
      // bills $0 for three cycles, then automatically charges the card on
      // file at the regular rate. A percentage coupon (e.g. 20% off)
      // discounts each covered invoice and then reverts. No card change.
      if (app.stripe_promotion_code_id) {
        subParams.discounts = [{ promotion_code: app.stripe_promotion_code_id }];
      }

      const subscription = await stripe.subscriptions.create(subParams);
      stripeSubscriptionId = subscription.id;
    } catch (err) {
      console.error('Approval — Stripe subscription failed:', err);
      await slackApi('chat.postMessage', {
        channel: channelId,
        thread_ts: messageTs,
        text: `Stripe subscription creation failed: ${err.message}\nApplication NOT approved. Fix the issue and try again.`,
      });
      return;
    }
  }

  // 2b. Increment cohort seat count (cohort tier only)
  // Not perfectly atomic, but fine for low-volume cohort approvals.
  // The seat_limit check already happens at application time, so
  // worst case is the count drifts by one — easy manual fix.
  if (app.tier === 'cohort' && app.cohort_id) {
    try {
      const { data: cohortNow } = await supabase
        .from('cohorts')
        .select('seats_used')
        .eq('id', app.cohort_id)
        .single();
      if (cohortNow) {
        await supabase
          .from('cohorts')
          .update({ seats_used: (cohortNow.seats_used || 0) + 1 })
          .eq('id', app.cohort_id);
      }
    } catch (err) {
      console.error('Cohort seat increment failed (non-fatal):', err);
    }
  }

  // 3. Update application row
  const { error: updateErr } = await supabase
    .from('applications')
    .update({
      status: 'approved',
      reviewed_by: reviewerName,
      reviewed_at: new Date().toISOString(),
    })
    .eq('id', applicationId);

  if (updateErr) {
    console.error('Approval — application update failed:', updateErr);
  }

  // 4. Create membership row
  const membershipRow = {
    application_id: applicationId,
    name: app.name,
    email: app.email,
    tier: app.tier,
    cohort_id: app.cohort_id || null,
    status: 'active',
    stripe_customer_id: app.stripe_customer_id || null,
    stripe_subscription_id: stripeSubscriptionId,
    promo_code: app.promo_code || null,
    promo_summary: app.promo_summary || null,
    membership_starts_at: new Date().toISOString(),
    membership_ends_at: null, // will be set for cohort tiers later
  };

  // For cohort members, set the end date from the cohort row
  if (app.tier === 'cohort' && app.cohort_id) {
    const { data: cohort } = await supabase
      .from('cohorts')
      .select('cohort_ends_at')
      .eq('id', app.cohort_id)
      .single();
    if (cohort) {
      membershipRow.membership_ends_at = cohort.cohort_ends_at;
    }
  }

  const { data: membership, error: membershipErr } = await supabase
    .from('memberships')
    .insert(membershipRow)
    .select('id')
    .single();

  if (membershipErr) {
    console.error('Approval — membership insert failed:', membershipErr);
  }

  // 5. Send welcome email
  try {
    await sendEmail({
      to: app.email,
      subject: 'Welcome to the Project C community!',
      html: buildWelcomeEmailHtml(app.name, app.tier, app.promo_summary),
    });

    // Mark welcome email as sent on the membership row
    if (membership) {
      await supabase
        .from('memberships')
        .update({ welcome_email_sent_at: new Date().toISOString() })
        .eq('id', membership.id);
    }
  } catch (err) {
    console.error('Approval — welcome email failed:', err);
  }

  // 6. Update Slack message — replace buttons with approval banner
  const statusLine = `*Approved* by ${reviewerName} · ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}${stripeSubscriptionId ? ` · Subscription \`${stripeSubscriptionId}\`` : ''}`;

  await slackApi('chat.update', {
    channel: channelId,
    ts: messageTs,
    text: `Application from ${app.name} approved by ${reviewerName}`,
    blocks: buildResolvedMessageBlocks(app, statusLine),
  });

  // 7. Newsletter + member segment. Last on purpose, so a slow or failed
  // beehiiv call can never hold up an approval. Only speaks up in the Slack
  // thread when someone needs to do something.
  const optIn = await addMemberToNewsletter(app.email);
  let optInNote = null;
  if (optIn.newsletter === 'failed') {
    optInNote = `Approved, but I couldn't add ${escapeSlackText(app.email)} to the newsletter. Please add them in beehiiv and tag them "${MEMBER_TAG}".`;
  } else if (optIn.newsletter === 'previously_unsubscribed') {
    optInNote = `${escapeSlackText(app.email)} unsubscribed from the newsletter in the past, so I left them off. If they want it, they can sign up again.`;
  } else if (!optIn.tagged) {
    optInNote = `${escapeSlackText(app.email)} is on the newsletter, but the "${MEMBER_TAG}" tag didn't go through. Please add it in beehiiv.`;
  }
  if (optInNote) {
    await slackApi('chat.postMessage', {
      channel: channelId,
      thread_ts: messageTs,
      text: optInNote,
    });
  }
}

// ======================================================================
// REJECTION FLOW
// ======================================================================
async function handleRejection({
  applicationId,
  reviewerName,
  messageTs,
  channelId,
  reason,
  customNote,
  supabase,
  stripe,
}) {
  // 1. Fetch the application
  const { data: app, error: fetchErr } = await supabase
    .from('applications')
    .select('*')
    .eq('id', applicationId)
    .single();

  if (fetchErr || !app) {
    console.error('Rejection — application lookup failed:', fetchErr);
    return;
  }

  if (app.status !== 'pending_review') {
    // Already handled — no double-processing
    return;
  }

  // 2. Update application row
  const { error: updateErr } = await supabase
    .from('applications')
    .update({
      status: 'rejected',
      reviewed_by: reviewerName,
      reviewed_at: new Date().toISOString(),
      rejection_reason: reason,
      review_notes: customNote || null,
    })
    .eq('id', applicationId);

  if (updateErr) {
    console.error('Rejection — application update failed:', updateErr);
  }

  // 3. Send rejection email
  try {
    await sendEmail({
      to: app.email,
      subject: 'Your Project C application',
      html: buildRejectionEmailHtml(app.name, reason, customNote),
    });
  } catch (err) {
    console.error('Rejection — email failed:', err);
  }

  // 4. Clean up Stripe customer (paid tiers only)
  if (app.stripe_customer_id) {
    try {
      // Detach the payment method so it's not left hanging
      if (app.stripe_payment_method_id) {
        await stripe.paymentMethods.detach(app.stripe_payment_method_id);
      }
      // Delete the customer — no subscription was ever created so this is safe
      await stripe.customers.del(app.stripe_customer_id);
    } catch (err) {
      // Non-fatal. Log and move on.
      console.error('Rejection — Stripe cleanup failed:', err);
    }
  }

  // 5. Update Slack message
  const reasonLabels = {
    not_yet: 'Not the right time',
    wrong_profile: "Doesn't match community profile",
    other: 'Other',
  };
  const statusLine = `*Rejected* by ${reviewerName} · ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} · ${reasonLabels[reason] || reason}`;

  await slackApi('chat.update', {
    channel: channelId,
    ts: messageTs,
    text: `Application from ${app.name} rejected by ${reviewerName}`,
    blocks: buildResolvedMessageBlocks(app, statusLine),
  });
}

// ======================================================================
// MAIN HANDLER
// ======================================================================
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method not allowed' };
  }

  // —— Verify Slack signature ——
  const timestamp = event.headers['x-slack-request-timestamp'];
  const signature = event.headers['x-slack-signature'];

  if (!verifySlackSignature(event.body, timestamp, signature)) {
    console.error('Slack signature verification failed');
    return { statusCode: 401, body: 'Invalid signature' };
  }

  // —— Parse the interaction payload ——
  // Slack sends form-encoded data with a `payload` field containing JSON.
  const params = new URLSearchParams(event.body);
  const payload = JSON.parse(params.get('payload'));

  const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
    auth: { persistSession: false },
  });
  const stripe = Stripe(STRIPE_SECRET_KEY);

  // ---------- BUTTON CLICKS ----------
  if (payload.type === 'block_actions') {
    const action = payload.actions[0];
    const applicationId = action.value;
    const reviewerName = payload.user.name || payload.user.username;
    const messageTs = payload.message.ts;
    const channelId = payload.channel.id;

    if (action.action_id === 'approve_application') {
      // Run approval asynchronously but within the same invocation.
      // Slack expects a 200 within 3 seconds. For long-running work we'd
      // use response_url, but Netlify functions can run up to 10s by
      // default — the Stripe + Supabase + email round-trips should fit.
      await handleApproval({
        applicationId,
        reviewerName,
        messageTs,
        channelId,
        supabase,
        stripe,
      });
      return { statusCode: 200, body: '' };
    }

    if (action.action_id === 'reject_application') {
      // Open the rejection reason modal
      await slackApi('views.open', {
        trigger_id: payload.trigger_id,
        view: buildRejectionModal(applicationId, messageTs, channelId),
      });
      return { statusCode: 200, body: '' };
    }
  }

  // ---------- MODAL SUBMISSION ----------
  if (payload.type === 'view_submission') {
    if (payload.view.callback_id === 'reject_application_modal') {
      const metadata = JSON.parse(payload.view.private_metadata);
      const { applicationId, messageTs, channelId } = metadata;
      const reviewerName = payload.user.name || payload.user.username;

      const reason =
        payload.view.state.values.reason_block.reason_select.selected_option
          ?.value || 'other';
      const customNote =
        payload.view.state.values.note_block?.custom_note?.value || '';

      await handleRejection({
        applicationId,
        reviewerName,
        messageTs,
        channelId,
        reason,
        customNote,
        supabase,
        stripe,
      });

      // Return empty response_action to close the modal
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response_action: 'clear' }),
      };
    }
  }

  // Unknown interaction type — acknowledge anyway
  return { statusCode: 200, body: '' };
};


// ---------------------------------------------------------------------------
// Sender fallback (Dec 2026). Mail goes from community@projectc.com. If Resend
// refuses that sender (403/422, e.g. a verification hiccup on projectc.com),
// the same email is retried once from the long-verified community@projectc.biz,
// so nothing is lost. Drop-in replacement for fetch() on Resend calls.
async function resendFetch(url, init) {
  let res = await fetch(url, init);
  const body = init && typeof init.body === 'string' ? init.body : '';
  if ([403, 422].includes(res.status) && body.includes('<community@projectc.com>')) {
    const detail = await res.clone().text().catch(() => '');
    console.warn('Resend refused community@projectc.com, retrying from community@projectc.biz', res.status, detail.slice(0, 300));
    res = await fetch(url, { ...init, body: body.split('<community@projectc.com>').join('<community@projectc.biz>') });
  }
  return res;
}

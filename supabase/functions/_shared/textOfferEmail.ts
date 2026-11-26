// ----------------------------------------------------------------------------
// THE ONE COPY of the text-offer email (#26): sender, subject, body and send
// settings, plus the send-or-undo step every sender shares (waitlist 27). Read
// by api/_textOffer.ts and api/signup.ts (Vercel, Node) and by the unsubscribe
// and text-offer-expiry edge functions (Deno), so it lives here, where the edge
// function bundler can reach it, and imports nothing: fetch, AbortController
// and setTimeout exist in both runtimes.
// ----------------------------------------------------------------------------

export const TEXT_OFFER_FROM = 'Curae <hello@loremcurae.com>';
export const TEXT_OFFER_CLAIM_URL = 'https://lorem-curae-waitlist.vercel.app/member';
export const TEXT_OFFER_SUBJECT = "A personal note from Ethan, you're in the first 100";

// The same image as FOUNDING_WELCOME_LOGO_URL (api/_emails/foundingWelcome.ts).
// Copied, not imported: this file must import nothing (see the top).
export const TEXT_OFFER_LOGO_URL = 'https://loremcurae.com/email/curae-email-logo.png';

// THE FOOTER IS THE FOUNDING WELCOME'S (api/_emails/foundingWelcome.ts, waitlist #28):
// "Curae · Unsubscribe · Privacy" in its type and colour. The unsubscribe link is the
// person's own: the confirm page with their unsubscribe_token. With no token it falls
// back to the same mailto address as api/request-magic-link.ts.
export const TEXT_OFFER_UNSUBSCRIBE_PAGE = 'https://loremcurae.com/unsubscribe';
export const TEXT_OFFER_UNSUBSCRIBE_FALLBACK = 'mailto:hello@loremcurae.com?subject=Unsubscribe';
export const TEXT_OFFER_PRIVACY_URL = 'https://loremcurae.com/privacy';

export function textOfferUnsubscribeUrl(unsubscribeToken: string | null | undefined): string {
  return unsubscribeToken
    ? `${TEXT_OFFER_UNSUBSCRIBE_PAGE}?token=${encodeURIComponent(unsubscribeToken)}`
    : TEXT_OFFER_UNSUBSCRIBE_FALLBACK;
}

// THE CLAIM LINK CARRIES THE OFFER CODE (waitlist 27, Ethan's 1a). The code is
// minted only by the database (mint_text_offer_code, migration
// 20261126033805_text_offer_codes.sql), 64 hex characters, and api/text-opt-in.ts
// accepts or declines by it alone, never by email.
export const TEXT_OFFER_CODE_RE = /^[0-9a-f]{64}$/;

export function textOfferClaimUrl(offerCode: string): string {
  return `${TEXT_OFFER_CLAIM_URL}?code=${encodeURIComponent(offerCode)}`;
}

// Bounded: a slow email service must not hang the page or action waiting on it.
export const TEXT_OFFER_SEND_TIMEOUT_MS = 8000;

// THE GREETING ARRIVES BUILT (#40). This file imports nothing, so it cannot call
// either runtime's greeting helper itself. `greeting` must be the output of
// greetingHtml (api/_greeting.ts in Node, ./greeting.ts in Deno): "Hi Maya,"
// with the name already HTML-escaped, or "Hi there,". Never pass a raw name.
//
// THE 100 IN THE EMAIL IS THE TEXT POOL, NOT THE FOUNDING CAP. They are unrelated and
// coincidentally equal since 2026-09-18, when the founding cap moved 1000 -> 100.
// This one is text_opt_in_config.slots_remaining: a mutable counter, decremented on
// accept, that cascades to the next person when someone declines. The founding cap is
// MAX_FOUNDING_MEMBERS (src/lib/foundingMembers.ts) and the founding_member_slots view.
// Do not merge them, and do not replace either number with the other constant.
// (These lines used to sit inside the template string and were sent in the
// email, issue 22. Keep comments out of the string below.)
//
// THE DESIGN IS THE FOUNDING WELCOME'S (waitlist 51, Ethan's 3a): its page colour,
// card, logo, Cormorant heading, DM Sans body, sign-off and footer, with a
// terracotta (#A35F42, the welcome's number colour) "Claim your spot" button.
// The words are the old plain email's; the heading is the first half of the
// subject. Cream on terracotta is about 4.7:1.
export function textOfferHtml(
  greeting: string,
  unsubscribeToken: string | null | undefined,
  offerCode: string,
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>A personal note from Ethan</title>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500&family=DM+Sans:wght@400;600&display=swap" rel="stylesheet">
</head>
<body style="margin:0;padding:0;background-color:#F0EEEA;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F0EEEA;">
<tr><td align="center" style="padding:32px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#FAF8F5;border:1px solid #E3E0DC;border-radius:16px;">

<tr><td align="center" style="padding:36px 32px 8px 32px;">
<img src="${TEXT_OFFER_LOGO_URL}" width="150" alt="Curae" style="display:block;width:150px;height:auto;border:0;">
</td></tr>

<tr><td align="center" style="padding:20px 40px 28px 40px;border-bottom:1px solid #E3E0DC;">
<p style="margin:0;font-family:'Cormorant Garamond',Georgia,'Times New Roman',serif;font-size:28px;line-height:1.2;font-weight:500;color:#0F0F0F;">A personal note from Ethan</p>
</td></tr>

<tr><td style="padding:28px 40px 0 40px;font-family:'DM Sans',Helvetica,Arial,sans-serif;font-size:16px;line-height:1.6;color:#0F0F0F;">
<p style="margin:0 0 16px 0;">${greeting}</p>
<p style="margin:0 0 16px 0;">You're one of our first 100 founding members on Curae.</p>
<p style="margin:0 0 24px 0;">I personally text the first 100. It's the fastest way to tell me what's working, what isn't, and what you want built next.</p>
</td></tr>

<tr><td align="center" style="padding:0 40px 24px 40px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0">
<tr><td align="center" style="border-radius:12px;background-color:#A35F42;">
<a href="${textOfferClaimUrl(offerCode)}" style="display:inline-block;padding:14px 32px;font-family:'DM Sans',Helvetica,Arial,sans-serif;font-size:16px;line-height:1.2;font-weight:600;color:#FAF8F5;text-decoration:none;border-radius:12px;">Claim your spot</a>
</td></tr>
</table>
</td></tr>

<tr><td style="padding:0 40px 36px 40px;font-family:'DM Sans',Helvetica,Arial,sans-serif;font-size:16px;line-height:1.6;color:#0F0F0F;">
<p style="margin:0 0 16px 0;">This offer expires in 48 hours. If you'd rather not, no worries. Just ignore this email.</p>
<p style="margin:0 0 4px 0;">Ethan Jones<br><span style="color:#6B635A;">Founder, Curae</span></p>
</td></tr>

</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
<tr><td align="center" style="padding:20px 12px 0 12px;font-family:'DM Sans',Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#6B635A;">
Curae · <a href="${textOfferUnsubscribeUrl(unsubscribeToken)}" style="color:#6B635A;text-decoration:underline;">Unsubscribe</a> · <a href="${TEXT_OFFER_PRIVACY_URL}" style="color:#6B635A;text-decoration:underline;">Privacy</a>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
}

export type TextOfferSendResult =
  | { ok: true }
  | { ok: false; status?: number; error: string };

// Sends the offer to one address. unsubscribeToken is that person's
// waitlist.unsubscribe_token for the footer link: required, so no caller can
// forget it (null sends the mailto fallback). offerCode is the code the
// database minted for this offer. Never throws: a non-OK answer, a network
// error or the timeout comes back as ok:false for the caller to log.
export async function sendTextOfferEmail(
  resendApiKey: string,
  to: string,
  greeting: string,
  unsubscribeToken: string | null,
  offerCode: string,
): Promise<TextOfferSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEXT_OFFER_SEND_TIMEOUT_MS);
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: TEXT_OFFER_FROM, to, subject: TEXT_OFFER_SUBJECT, html: textOfferHtml(greeting, unsubscribeToken, offerCode) }),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, error: await res.text().catch(() => '') };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

// ----------------------------------------------------------------------------
// SEND OR UNDO (waitlist 27, W9). Every offer is stamped and given a code by
// the database first (start_text_offer, claim_next_text_offer_coded,
// expire_next_text_offer). If the email then does not go out, undo_text_offer
// deletes that code and clears that stamp, guarded on the same code being
// unused and the offer unanswered, so the spot is free again and nobody holds
// an offer they never received.
// ----------------------------------------------------------------------------

// A database call, passed in so this file imports no client:
// (fn, args) => supabase.rpc(fn, args)
export type TextOfferRpc = (
  fn: string,
  args: Record<string, unknown>,
) => PromiseLike<{ data: unknown; error: { message: string } | null }>;

export interface ClaimedTextOffer {
  waitlist_id: string;
  email: string;
  first_name: string | null;
  unsubscribe_token: string | null;
  offer_code: string;
}

// One row from a claim function (an array or a single object), or null when
// it holds no complete offer (nobody was left to pass the spot to).
export function readClaimedOffer(data: unknown): ClaimedTextOffer | null {
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null | undefined;
  if (!row || typeof row !== 'object') return null;
  const { waitlist_id, email, first_name, unsubscribe_token, offer_code } = row;
  if (typeof waitlist_id !== 'string' || typeof email !== 'string' || email === '') return null;
  if (typeof offer_code !== 'string' || !TEXT_OFFER_CODE_RE.test(offer_code)) return null;
  return {
    waitlist_id,
    email,
    first_name: typeof first_name === 'string' ? first_name : null,
    unsubscribe_token: typeof unsubscribe_token === 'string' ? unsubscribe_token : null,
    offer_code,
  };
}

export type SendOrUndoResult =
  | { sent: true }
  | { sent: false; undone: boolean; error: string };

// greetingFor is the runtime's greetingHtml. Never throws.
export async function sendClaimedOfferOrUndo(
  rpc: TextOfferRpc,
  resendApiKey: string,
  offer: ClaimedTextOffer,
  greetingFor: (firstName: unknown) => string,
): Promise<SendOrUndoResult> {
  const sent = await sendTextOfferEmail(
    resendApiKey,
    offer.email,
    greetingFor(offer.first_name),
    offer.unsubscribe_token,
    offer.offer_code,
  );
  if (sent.ok) return { sent: true };

  console.error(JSON.stringify({ level: 'error', event: 'text_offer_email_failed', status: sent.status ?? null, error: sent.error }));
  let undone = false;
  try {
    const { data, error } = await rpc('undo_text_offer', { p_waitlist_id: offer.waitlist_id, p_code: offer.offer_code });
    if (error) {
      console.error(JSON.stringify({ level: 'error', event: 'text_offer_undo_failed', error: error.message }));
    } else {
      undone = data === true;
    }
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', event: 'text_offer_undo_failed', error: (err as Error).message }));
  }
  return { sent: false, undone, error: 'The offer email failed' };
}

// Passes the spot to the next eligible person after afterCreatedAt: claims
// them with a code, then sends or undoes. No-op if nobody is eligible. Never
// throws: a failed pass-on is logged and reported, and never fails the action
// that caused it.
export async function offerNextTextSpot(
  rpc: TextOfferRpc,
  resendApiKey: string,
  afterCreatedAt: string,
  greetingFor: (firstName: unknown) => string,
): Promise<{ offered: boolean; error?: string }> {
  let claimed: unknown;
  try {
    const { data, error } = await rpc('claim_next_text_offer_coded', { p_after: afterCreatedAt });
    if (error) {
      console.error(JSON.stringify({ level: 'error', event: 'text_offer_claim_failed', error: error.message }));
      return { offered: false, error: 'Could not pick the next person for the text offer' };
    }
    claimed = data;
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', event: 'text_offer_claim_failed', error: (err as Error).message }));
    return { offered: false, error: 'Could not pick the next person for the text offer' };
  }

  const offer = readClaimedOffer(claimed);
  if (!offer) return { offered: false };

  const result = await sendClaimedOfferOrUndo(rpc, resendApiKey, offer, greetingFor);
  if (!result.sent) {
    return { offered: false, error: 'The next person was picked but the offer email failed' };
  }
  return { offered: true };
}

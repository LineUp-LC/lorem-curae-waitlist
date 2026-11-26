import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@supabase/supabase-js';
import { passOnTextOffer } from './_textOffer.js';
import { TEXT_OFFER_CODE_RE } from '../supabase/functions/_shared/textOfferEmail.js';

// ----------------------------------------------------------------------------
// ACCEPT OR DECLINE A TEXT OFFER, BY ITS CODE ONLY (waitlist 27, Ethan's 1a)
//
// Body: { code, action: 'accept' | 'decline', phone_number? }. The code is the
// one in the offer email's link (/member?code=...), minted by the database.
// An email address is no longer read: anyone could send anyone's.
//
// answer_text_offer (migration 20261126033805_text_offer_codes.sql) checks the
// code, that it is unused, and that the offer is active and not expired, under
// the waitlist row lock, then accepts through accept_text_offer or declines
// through the old guarded decline write. A code works once.
//
// A wrong, used or expired code, or an offer that is no longer active
// (accepted, declined, unsubscribed, Removed), gets the SAME answer, 404
// offer-unavailable, and changes nothing. An expired offer is passed on by the
// hourly text-offer-expiry job, never from here.
// ----------------------------------------------------------------------------

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resendApiKey = process.env.RESEND_API_KEY;

  if (!supabaseUrl || !serviceRoleKey || !resendApiKey) {
    return res.status(500).json({ error: 'Server misconfiguration' });
  }

  const { code, phone_number, action } = req.body || {};

  if (action !== 'accept' && action !== 'decline') {
    return res.status(400).json({ error: 'action must be "accept" or "decline"' });
  }

  const offerCode = typeof code === 'string' ? code.trim().toLowerCase() : '';
  if (!TEXT_OFFER_CODE_RE.test(offerCode)) {
    return res.status(404).json({ error: 'offer-unavailable' });
  }

  let phone: string | null = null;
  if (action === 'accept') {
    const trimmedPhone = typeof phone_number === 'string' ? phone_number.trim() : '';
    if (!trimmedPhone) {
      return res.status(400).json({ error: 'phone_number is required' });
    }
    // Validate phone: digits, spaces, hyphens, parentheses, plus sign. 7 to 20 chars.
    if (!/^[\d\s\-()+.]{7,20}$/.test(trimmedPhone)) {
      return res.status(400).json({ error: 'invalid phone number format' });
    }
    phone = trimmedPhone;
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data, error } = await supabase.rpc('answer_text_offer', {
    p_code: offerCode,
    p_action: action,
    p_phone: phone,
  });
  if (error) {
    console.error(JSON.stringify({ level: 'error', event: 'text_offer_answer_failed', error: error.message }));
    return res.status(500).json({ error: 'server-error' });
  }

  const row = (Array.isArray(data) ? data[0] : data) as { outcome?: string; pass_on_after?: string | null } | null;
  switch (row?.outcome) {
    case 'accepted':
      return res.status(200).json({ success: true });
    case 'declined':
      // The spot was never consumed, so slots_remaining is untouched; it passes
      // to the next person. A failed pass-on is logged and never fails the decline.
      if (row.pass_on_after) {
        await passOnTextOffer(supabase, resendApiKey, row.pass_on_after);
      }
      return res.status(200).json({ success: true });
    case 'invalid':
      return res.status(404).json({ error: 'offer-unavailable' });
    case 'no_slots':
      return res.status(409).json({ error: 'no-slots-remaining' });
    default:
      // 'error' (outreach row unreadable), or an answer this code does not know.
      console.error(JSON.stringify({ level: 'error', event: 'text_offer_answer_refused', outcome: row?.outcome ?? null }));
      return res.status(500).json({ error: 'server-error' });
  }
}

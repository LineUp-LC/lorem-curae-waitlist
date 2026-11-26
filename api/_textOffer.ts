import type { SupabaseClient } from '@supabase/supabase-js';
import { offerNextTextSpot, type TextOfferRpc } from '../supabase/functions/_shared/textOfferEmail.js';
import { greetingHtml } from './_greeting.js';

// ----------------------------------------------------------------------------
// Passing the text-offer spot to the next person. Moved here from
// api/text-opt-in.ts so the admin "move to Removed" action can use it too
// (decision 5a, tracked in #26).
//
// The next person is picked, stamped AND given an offer code by
// claim_next_text_offer_coded (migration 20261126033805_text_offer_codes.sql),
// which also leaves Removed people out. If their email does not go out, the
// offer is undone (waitlist 27). The claim, the send and the undo have ONE
// copy, offerNextTextSpot in supabase/functions/_shared/textOfferEmail.ts,
// shared with the unsubscribe and text-offer-expiry edge functions.
// ----------------------------------------------------------------------------

// Never throws: a failed pass-on is logged and reported, and never fails the
// action that caused it.
//
// Cascade intentionally has no upper position bound. The accept flow checks
// slots_remaining > 0, so at most 100 people can ever accept regardless of how
// far the cascade travels.
export async function passOnTextOffer(
  supabase: SupabaseClient,
  resendApiKey: string,
  afterCreatedAt: string,
): Promise<{ offered: boolean; error?: string }> {
  const rpc: TextOfferRpc = (fn, args) => supabase.rpc(fn, args);
  return offerNextTextSpot(rpc, resendApiKey, afterCreatedAt, greetingHtml);
}

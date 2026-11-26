// ============================================================================
// TEXT OFFER EXPIRY: Supabase Edge Function (waitlist 35 item 5b, Ethan's 2a)
// ============================================================================
// Called every hour at minute 23 by the pg_cron job 'text-offer-expiry-hourly'
// (migration 20261126033805_text_offer_codes.sql), through pg_net, with the
// Vault secret service_role_key as the Bearer, the same way the live
// verify-product-nightly-sweep job calls its function. Any other caller gets
// 401: this function refuses a Bearer that is not the service-role key.
//
// Each run calls expire_next_text_offer up to MAX_PER_RUN times. Every call
// takes ONE offer past its 48 hours with no answer, marks it expired (the way a
// late accept always has: text_opt_in_declined = true, and the code's used_for
// = 'expired'), and claims the next person with a fresh code in the same
// transaction, as a decline does. This function then emails that person, and
// undoes their offer if the email does not go out (waitlist 27), so the spot is
// free again. SQL cannot send email, which is why this step lives here.
//
// No RESEND_API_KEY means nothing is expired: an expiry claims the next person,
// and a claim with no way to email them would strand them.
// ============================================================================

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.7.1';
import { readClaimedOffer, sendClaimedOfferOrUndo } from '../_shared/textOfferEmail.ts';
import { greetingHtml } from '../_shared/greeting.ts';

// Each send is bounded at 8 s, so a run stays well under pg_net's 60 s wait.
const MAX_PER_RUN = 5;

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const resendApiKey = Deno.env.get('RESEND_API_KEY') ?? '';
  if (!supabaseUrl || !serviceRoleKey) return json({ error: 'Service unavailable' }, 500);

  // Machine-only: the caller must present the service-role key as Bearer.
  const token = req.headers.get('Authorization')?.replace('Bearer ', '');
  if (!token || token !== serviceRoleKey) return json({ error: 'Authentication required' }, 401);

  if (!resendApiKey) {
    console.error(JSON.stringify({ level: 'error', event: 'text_offer_expiry_skipped', reason: 'missing RESEND_API_KEY' }));
    return json({ error: 'Missing RESEND_API_KEY' }, 500);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  // deno-lint-ignore no-explicit-any
  const rpc = (fn: string, args: Record<string, unknown>) => supabase.rpc(fn, args) as any;

  let expired = 0;
  let offered = 0;
  let failed = 0;
  let undone = 0;

  for (let i = 0; i < MAX_PER_RUN; i++) {
    const { data, error } = await supabase.rpc('expire_next_text_offer');
    if (error) {
      console.error(JSON.stringify({ level: 'error', event: 'text_offer_expire_failed', error: error.message }));
      return json({ error: 'expire failed', expired, offered, failed, undone }, 500);
    }
    const row = (Array.isArray(data) ? data[0] : data) as { expired_waitlist_id?: string | null } | null;
    if (!row?.expired_waitlist_id) break;
    expired++;

    // Nobody left to pass the spot to: the expiry still counts.
    const offer = readClaimedOffer(row);
    if (!offer) continue;

    const result = await sendClaimedOfferOrUndo(rpc, resendApiKey, offer, greetingHtml);
    if (result.sent) {
      offered++;
    } else {
      failed++;
      if (result.undone) undone++;
    }
  }

  console.log(JSON.stringify({ level: 'info', event: 'text_offer_expiry_run', expired, offered, failed, undone }));
  return json({ expired, offered, failed, undone });
});

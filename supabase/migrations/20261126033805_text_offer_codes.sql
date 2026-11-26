-- ============================================================================
-- NOT APPLIED: Ethan applies through the connector.
-- ============================================================================
-- TEXT OFFERS: A PRIVATE CODE PER OFFER, UNDO ON A FAILED EMAIL, AND AN HOURLY
-- EXPIRY THAT PASSES UNANSWERED OFFERS ON
--   waitlist issue 27 (accept and decline trusted the email alone; a failed
--   offer email kept the spot), issue 35 item 5b (offers nobody answers in
--   48 hours were never passed on). Ethan picked 1a (a private code in the
--   link) and 2a (an hourly check), Nov 25 2026.
--
-- PART 1. public.text_offer_codes (server only)
--   One row per offered person: the SHA-256 (hex) of their offer code, never
--   the code itself. The code is 32 random bytes (256 bits) from pgcrypto,
--   minted ONLY in mint_text_offer_code below, returned once to the server that
--   emails it, and put in the email's "Claim your spot" link
--   (/member?code=<64 hex>).
--   - A separate table, not a waitlist column: waitlist's SELECT policy "Users
--     can view their own waitlist entry" lets a person read every column of
--     their own row (the same reason waitlist_outreach is separate).
--   - No admin route reads it (api/admin.ts selects named waitlist columns and
--     never this table).
--   - used_at / used_for: a code works once. accepted, declined or expired.
--
-- PART 2. Functions (all service role only, revoked from anon and
--   authenticated BY NAME)
--   text_offer_code_hash(text)            hex SHA-256 of a code
--   mint_text_offer_code(uuid)            new code for one person, hash stored
--   start_text_offer(uuid)                api/signup.ts: stamps the offer ONLY if
--                                         this person was never offered, then
--                                         mints the code; NULL when not stamped
--   claim_next_text_offer_coded(timestamptz)
--                                         the pass-on: claim_next_text_offer's
--                                         pick and stamp, plus a code, and the
--                                         name and unsubscribe token the email
--                                         needs (no second read by email)
--   undo_text_offer(uuid, text)           a failed offer email: deletes that
--                                         code and clears the offer stamp, only
--                                         while that same code is unused and the
--                                         offer unanswered, so the spot is free
--   answer_text_offer(text, text, text)   api/text-opt-in.ts: accept or decline
--                                         BY CODE ONLY. A wrong, used or expired
--                                         code, or an offer that is no longer
--                                         active, answers 'invalid' and changes
--                                         nothing. Accept goes through the
--                                         applied accept_text_offer.
--   expire_next_text_offer()              SECURITY DEFINER. The hourly check:
--                                         takes ONE offer past its 48 hours with
--                                         no answer, marks it expired the way a
--                                         late accept always has
--                                         (text_opt_in_declined = true, plus the
--                                         code's used_for = 'expired'), and
--                                         claims the next person in the same
--                                         transaction, as a decline does. Returns
--                                         no row when nothing is due.
--   claim_next_text_offer (applied) is left in place for the API and edge
--   function code deployed before this change; the new code does not call it.
--
-- PART 3. pg_cron job 'text-offer-expiry-hourly' at minute 23 of every hour:
--   pg_net POSTs to the text-offer-expiry Edge Function. It authenticates the
--   same way the live verify-product-nightly-sweep job does: the Bearer is the
--   Vault secret 'service_role_key', the URL comes from Vault 'project_url'
--   (both present, checked 2026-11-25). No key is written here or in code. The
--   function refuses any other Bearer, and it is the one that sends the email
--   (SQL cannot), up to 5 expiries per run.
--
-- EVERY UPDATE AND DELETE HAS A WHERE (safeupdate, decision log 58.3).
--
-- ACCESS (RLS): text_offer_codes turns RLS on with no policies.
--   | role          | read     | change   | add      | delete   |
--   | anon          | no rows  | no rows  | no rows  | no rows  |
--   | authenticated | no rows  | no rows  | no rows  | no rows  |
--   | service role  | all rows | all rows | all rows | all rows |
--   Grants are revoked from anon and authenticated as well, so both gates are
--   closed.
--
-- DEPLOY ORDER: apply this first, then deploy api/signup.ts,
--   api/text-opt-in.ts, api/_textOffer.ts (Vercel) and the unsubscribe and
--   text-offer-expiry Edge Functions. Until text-offer-expiry is deployed the
--   hourly call gets a 404 and changes nothing.
--
-- FIRST RUN: 14 offers sent Apr 17 to Aug 6 2026 are unanswered and long past
--   48 hours (measured 2026-11-25). The first runs after deploy expire them, 5
--   per hour, and each one passes the spot to the next person signed up after
--   them who was never offered, which can email up to 7 people who signed up
--   without getting an offer.
--
-- ROLLBACK (one transaction; codes already emailed stop working):
--   BEGIN;
--   SELECT cron.unschedule('text-offer-expiry-hourly');
--   DROP FUNCTION IF EXISTS public.expire_next_text_offer();
--   DROP FUNCTION IF EXISTS public.answer_text_offer(text, text, text);
--   DROP FUNCTION IF EXISTS public.undo_text_offer(uuid, text);
--   DROP FUNCTION IF EXISTS public.claim_next_text_offer_coded(timestamptz);
--   DROP FUNCTION IF EXISTS public.start_text_offer(uuid);
--   DROP FUNCTION IF EXISTS public.mint_text_offer_code(uuid);
--   DROP FUNCTION IF EXISTS public.text_offer_code_hash(text);
--   DROP TABLE IF EXISTS public.text_offer_codes;
--   COMMIT;
--   Roll back the API and Edge Function code first (or together): the new code
--   answers 500 on accept and decline when these functions are missing.
--   What it cannot undo: offers the hourly job expired keep
--   text_opt_in_declined = true, and the people it passed spots to keep their
--   offer stamps.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- PART 1: the codes table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.text_offer_codes (
    waitlist_id  UUID        PRIMARY KEY
                             REFERENCES public.waitlist(id) ON DELETE CASCADE,
    code_hash    TEXT        NOT NULL UNIQUE
                             CHECK (code_hash ~ '^[0-9a-f]{64}$'),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    used_at      TIMESTAMPTZ NULL,
    used_for     TEXT        NULL
                             CHECK (used_for IN ('accepted', 'declined', 'expired')),
    CHECK ((used_at IS NULL) = (used_for IS NULL))
);

COMMENT ON TABLE public.text_offer_codes IS
  'Text-offer claim codes, hashed (waitlist 27). Service role only: RLS on, no policies. Never add to an admin column list.';

ALTER TABLE public.text_offer_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.text_offer_codes FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.text_offer_codes TO service_role;

-- ----------------------------------------------------------------------------
-- PART 2: functions
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.text_offer_code_hash(p_code text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT encode(sha256(convert_to(p_code, 'UTF8')), 'hex');
$$;
REVOKE ALL ON FUNCTION public.text_offer_code_hash(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.text_offer_code_hash(text) TO service_role;

-- The ONE place a code is made. Replaces any earlier code for the person.
CREATE OR REPLACE FUNCTION public.mint_text_offer_code(p_waitlist_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_code text := encode(extensions.gen_random_bytes(32), 'hex');
BEGIN
  DELETE FROM public.text_offer_codes WHERE waitlist_id = p_waitlist_id;
  INSERT INTO public.text_offer_codes (waitlist_id, code_hash)
  VALUES (p_waitlist_id, public.text_offer_code_hash(v_code));
  RETURN v_code;
END;
$$;
REVOKE ALL ON FUNCTION public.mint_text_offer_code(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mint_text_offer_code(uuid) TO service_role;

-- Signup's offer. Stamps only a person who was never offered, has not opted in
-- or declined, and is neither unsubscribed nor Removed (the same filter as the
-- pass-on). Returns the code, or NULL when nothing was stamped.
CREATE OR REPLACE FUNCTION public.start_text_offer(p_waitlist_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_rows integer;
BEGIN
  UPDATE public.waitlist w
     SET text_opt_in_offer_sent_at = now(),
         text_opt_in_expires_at    = now() + interval '48 hours'
   WHERE w.id = p_waitlist_id
     AND w.text_opt_in_offer_sent_at IS NULL
     AND w.text_opt_in = false
     AND w.text_opt_in_declined = false
     AND w.unsubscribed_at IS NULL
     AND NOT EXISTS (
           SELECT 1 FROM public.waitlist_outreach o
            WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN NULL;
  END IF;
  RETURN public.mint_text_offer_code(p_waitlist_id);
END;
$$;
REVOKE ALL ON FUNCTION public.start_text_offer(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_text_offer(uuid) TO service_role;

-- The pass-on with a code. Same pick as claim_next_text_offer (applied).
CREATE OR REPLACE FUNCTION public.claim_next_text_offer_coded(p_after timestamptz)
RETURNS TABLE (waitlist_id uuid, email text, first_name text, unsubscribe_token uuid, offer_code text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_id uuid;
BEGIN
  SELECT w.id INTO v_id
    FROM public.waitlist w
   WHERE w.created_at > p_after
     AND w.text_opt_in = false
     AND w.text_opt_in_declined = false
     AND w.unsubscribed_at IS NULL
     AND w.text_opt_in_offer_sent_at IS NULL
     AND NOT EXISTS (
           SELECT 1 FROM public.waitlist_outreach o
            WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed')
   ORDER BY w.created_at ASC
   LIMIT 1
   FOR UPDATE OF w SKIP LOCKED;
  IF v_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.waitlist w
     SET text_opt_in_offer_sent_at = now(),
         text_opt_in_expires_at    = now() + interval '48 hours'
   WHERE w.id = v_id;

  RETURN QUERY
    SELECT w.id, w.email, w.first_name, w.unsubscribe_token, public.mint_text_offer_code(v_id)
      FROM public.waitlist w
     WHERE w.id = v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_next_text_offer_coded(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_text_offer_coded(timestamptz) TO service_role;

-- A failed offer email. Only the attempt that minted this code can undo it,
-- and only while the code is unused and the offer unanswered. Returns true
-- when the offer stamp was cleared.
CREATE OR REPLACE FUNCTION public.undo_text_offer(p_waitlist_id uuid, p_code text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_rows integer;
BEGIN
  -- Lock order everywhere: the waitlist row first, then its code row.
  PERFORM 1 FROM public.waitlist WHERE id = p_waitlist_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  DELETE FROM public.text_offer_codes
   WHERE waitlist_id = p_waitlist_id
     AND code_hash = public.text_offer_code_hash(p_code)
     AND used_at IS NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN false;
  END IF;

  UPDATE public.waitlist
     SET text_opt_in_offer_sent_at = NULL,
         text_opt_in_expires_at    = NULL
   WHERE id = p_waitlist_id
     AND text_opt_in = false
     AND text_opt_in_declined = false
     AND text_opt_in_offer_sent_at IS NOT NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;
REVOKE ALL ON FUNCTION public.undo_text_offer(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.undo_text_offer(uuid, text) TO service_role;

-- Accept or decline by code. outcome:
--   accepted | declined | invalid | no_slots | error
-- pass_on_after is set only on 'declined' (the caller passes the spot on).
-- 'invalid' covers a malformed, unknown, used or expired code and an offer
-- that is no longer active (accepted, declined, unsubscribed, Removed); it
-- changes nothing. 'error' means the outreach row could not be read (fail
-- closed, as accept_text_offer does).
CREATE OR REPLACE FUNCTION public.answer_text_offer(p_code text, p_action text, p_phone text)
RETURNS TABLE (outcome text, pass_on_after timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_hash   text;
  v_id     uuid;
  v_row    public.waitlist%ROWTYPE;
  v_used   timestamptz;
  v_status text;
  v_accept text;
  v_rows   integer;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('accept', 'decline') THEN
    RAISE EXCEPTION 'action must be accept or decline, got %', p_action USING ERRCODE = '22023';
  END IF;

  IF p_code IS NULL OR p_code !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz;
    RETURN;
  END IF;
  v_hash := public.text_offer_code_hash(p_code);

  SELECT c.waitlist_id INTO v_id FROM public.text_offer_codes c WHERE c.code_hash = v_hash;
  IF v_id IS NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- Lock order: waitlist row, then code row, then (in accept_text_offer) the
  -- outreach row.
  SELECT * INTO v_row FROM public.waitlist WHERE id = v_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT c.used_at INTO v_used
    FROM public.text_offer_codes c
   WHERE c.waitlist_id = v_id AND c.code_hash = v_hash
     FOR UPDATE;
  IF NOT FOUND OR v_used IS NOT NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- Active and not expired.
  IF v_row.text_opt_in
     OR v_row.text_opt_in_declined
     OR v_row.text_opt_in_offer_sent_at IS NULL
     OR v_row.text_opt_in_expires_at IS NULL
     OR v_row.text_opt_in_expires_at <= now()
     OR v_row.unsubscribed_at IS NOT NULL THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT o.outreach_status INTO v_status
    FROM public.waitlist_outreach o
   WHERE o.waitlist_id = v_id
     FOR SHARE;
  IF v_status IS NULL THEN
    RETURN QUERY SELECT 'error'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF v_status = 'removed' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF p_action = 'accept' THEN
    v_accept := public.accept_text_offer(v_id, p_phone);
    IF v_accept = 'accepted' THEN
      UPDATE public.text_offer_codes
         SET used_at = now(), used_for = 'accepted'
       WHERE waitlist_id = v_id AND code_hash = v_hash;
      RETURN QUERY SELECT 'accepted'::text, NULL::timestamptz;
    ELSIF v_accept = 'no_slots' THEN
      -- The code stays unused: nothing was taken.
      RETURN QUERY SELECT 'no_slots'::text, NULL::timestamptz;
    ELSIF v_accept = 'outreach_unreadable' THEN
      RETURN QUERY SELECT 'error'::text, NULL::timestamptz;
    ELSE
      RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz;
    END IF;
    RETURN;
  END IF;

  -- Decline: the same guarded write the old decline path used.
  UPDATE public.waitlist
     SET text_opt_in_declined = true
   WHERE id = v_id
     AND text_opt_in = false
     AND text_opt_in_declined = false
     AND text_opt_in_offer_sent_at IS NOT NULL;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::timestamptz;
    RETURN;
  END IF;
  UPDATE public.text_offer_codes
     SET used_at = now(), used_for = 'declined'
   WHERE waitlist_id = v_id AND code_hash = v_hash;
  RETURN QUERY SELECT 'declined'::text, v_row.created_at;
END;
$$;
REVOKE ALL ON FUNCTION public.answer_text_offer(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.answer_text_offer(text, text, text) TO service_role;

-- The hourly check, one offer per call. The Edge Function calls it in a loop
-- (at most 5 times a run) and emails the person each call claimed.
-- expired_waitlist_id is set when an offer was expired; the other columns are
-- NULL when nobody was left to pass the spot to.
CREATE OR REPLACE FUNCTION public.expire_next_text_offer()
RETURNS TABLE (expired_waitlist_id uuid, waitlist_id uuid, email text, first_name text,
               unsubscribe_token uuid, offer_code text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_id      uuid;
  v_created timestamptz;
BEGIN
  SELECT w.id, w.created_at INTO v_id, v_created
    FROM public.waitlist w
   WHERE w.text_opt_in_offer_sent_at IS NOT NULL
     AND w.text_opt_in = false
     AND w.text_opt_in_declined = false
     AND w.text_opt_in_expires_at <= now()
   ORDER BY w.text_opt_in_expires_at ASC, w.created_at ASC
   LIMIT 1
   FOR UPDATE OF w SKIP LOCKED;
  IF v_id IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.waitlist
     SET text_opt_in_declined = true
   WHERE id = v_id
     AND text_opt_in = false
     AND text_opt_in_declined = false;

  UPDATE public.text_offer_codes
     SET used_at = now(), used_for = 'expired'
   WHERE waitlist_id = v_id
     AND used_at IS NULL;

  RETURN QUERY
    SELECT v_id, n.waitlist_id, n.email, n.first_name, n.unsubscribe_token, n.offer_code
      FROM (SELECT 1) AS one
      LEFT JOIN LATERAL public.claim_next_text_offer_coded(v_created) AS n ON true;
END;
$$;
REVOKE ALL ON FUNCTION public.expire_next_text_offer() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_next_text_offer() TO service_role;

-- ----------------------------------------------------------------------------
-- PART 3: the hourly job (cron.schedule replaces a job of the same name)
-- ----------------------------------------------------------------------------
SELECT cron.schedule(
  'text-offer-expiry-hourly',
  '23 * * * *',
  $cron$
  SELECT net.http_post(
    url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'project_url')
           || '/functions/v1/text-offer-expiry',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $cron$
);

COMMIT;

-- ============================================================================
-- CHECKS (read-only; run after applying)
-- ============================================================================
-- 1. Table: RLS on, 0 policies, ACL postgres + service_role only:
--   select c.relrowsecurity,
--          (select count(*) from pg_policies where tablename = 'text_offer_codes'),
--          array_to_string(c.relacl, ' | ')
--     from pg_class c where c.relname = 'text_offer_codes';
-- 2. Functions: no anon or authenticated in proacl, expire is definer:
--   select proname, prosecdef, proacl from pg_proc
--    where proname in ('text_offer_code_hash', 'mint_text_offer_code',
--                      'start_text_offer', 'claim_next_text_offer_coded',
--                      'undo_text_offer', 'answer_text_offer',
--                      'expire_next_text_offer');
-- 3. The job is scheduled and active (expect '23 * * * *', true):
--   select jobname, schedule, active from cron.job
--    where jobname = 'text-offer-expiry-hourly';
-- 4. A wrong code changes nothing (expect invalid; this is read-only in effect,
--    it locks nothing because no code matches):
--   select * from public.answer_text_offer(repeat('0', 64), 'decline', null);
-- 5. After the function is deployed and one run has passed (minute 23):
--   select status_code, left(content::text, 200)
--     from net._http_response order by created desc limit 3;
--   select count(*) filter (where used_for = 'expired') expired_codes,
--          (select count(*) from waitlist
--            where text_opt_in_offer_sent_at is not null and not text_opt_in
--              and not text_opt_in_declined and text_opt_in_expires_at <= now()) still_due
--     from text_offer_codes;

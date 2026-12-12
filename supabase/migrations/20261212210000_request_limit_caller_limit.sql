-- ============================================================================
-- 20261212210000_request_limit_caller_limit.sql
-- Fix round of the fresh review of PR 66 (channel links), item 3: taps get their
-- own, higher limit per address (TAP_LIMIT_PER_WINDOW = 300 in api/_channels.ts)
-- while signups and magic links keep 5 per email and 30 per address.
--
-- TARGET: production fskvzrobcfokezumadbb (the waitlist's database).
-- WRITTEN, NOT APPLIED. Applied only after Ethan's "apply", one migration per call.
-- APPLY THIS BEFORE DEPLOYING THE CODE. Before it, api/go.ts's three-argument call
-- finds no function, the limiter fails open (taps are still saved, no limit) and
-- logs one request_limit_unavailable line per tap. Signups and magic links send
-- two arguments and work either way.
--
-- WHAT CHANGES: public.hit_request_limit gains an optional third argument,
-- p_limit integer DEFAULT NULL. NULL (every existing caller) = the same limits as
-- before (email 5, ip 30). A number from 1 to 1000 = that limit for this key.
-- The window (10 minutes), the cleanup, the counting and the table are unchanged.
-- The old two-argument function is dropped in the same transaction (a second
-- overload with a default would make two-argument calls ambiguous); the
-- replacement answers every two-argument call exactly as the old one did.
-- SECURITY DEFINER as before; REVOKE from PUBLIC, anon and authenticated by name,
-- EXECUTE to service_role only (as the old function).
--
-- ACCESS: no table, policy or RLS change. Who can call the function:
--   | role          | call hit_request_limit |
--   | anon          | no                     |
--   | authenticated | no                     |
--   | service role  | yes                    |
--
-- ROLLBACK (one transaction; restores the old two-argument function exactly):
--   BEGIN;
--   DROP FUNCTION IF EXISTS public.hit_request_limit(text, text, integer);
--   -- then re-run the CREATE FUNCTION, REVOKE and GRANT for
--   -- public.hit_request_limit(text, text) from
--   -- 20261126013622_waitlist_scale_safety.sql, PART 2.
--   COMMIT;
--   NOTIFY pgrst, 'reload schema';
--   Roll back the code first or together: with the old function back, api/go.ts's
--   three-argument call fails open (no tap limit, one log line per tap).
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.hit_request_limit(text, text);

-- Returns true when this request is allowed (the hit is counted either way).
CREATE FUNCTION public.hit_request_limit(p_kind text, p_key_hash text, p_limit integer DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit  integer;
  v_window timestamptz;
  v_hits   integer;
BEGIN
  v_limit := CASE p_kind WHEN 'email' THEN 5 WHEN 'ip' THEN 30 END;
  IF v_limit IS NULL THEN
    RAISE EXCEPTION 'unknown request limit kind %', p_kind USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NOT NULL THEN
    IF p_limit < 1 OR p_limit > 1000 THEN
      RAISE EXCEPTION 'request limit % out of range 1..1000', p_limit USING ERRCODE = '22023';
    END IF;
    v_limit := p_limit;
  END IF;

  -- Fixed 10-minute window (600 seconds).
  v_window := to_timestamp(floor(extract(epoch FROM now()) / 600) * 600);

  -- Old rows go first. WHERE is required (safeupdate).
  DELETE FROM public.request_limit_hits
   WHERE window_start < now() - interval '1 hour';

  -- Count and read back in one locked step. The DO UPDATE carries a WHERE too,
  -- so no UPDATE in this function is ever without one.
  INSERT INTO public.request_limit_hits AS h (kind, key_hash, window_start, hits)
  VALUES (p_kind, p_key_hash, v_window, 1)
  ON CONFLICT (kind, key_hash, window_start)
  DO UPDATE SET hits = h.hits + 1
          WHERE h.kind = EXCLUDED.kind
            AND h.key_hash = EXCLUDED.key_hash
            AND h.window_start = EXCLUDED.window_start
  RETURNING h.hits INTO v_hits;

  RETURN v_hits <= v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.hit_request_limit(text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hit_request_limit(text, text, integer) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- VERIFY (read-only; run after applying)
-- ============================================================================
-- 1. One function, three arguments, definer rights, service role only:
--   SELECT p.oid::regprocedure, p.prosecdef, p.proacl
--     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public' AND p.proname = 'hit_request_limit';
--   (expect one row: hit_request_limit(text,text,integer), true, only postgres and service_role)

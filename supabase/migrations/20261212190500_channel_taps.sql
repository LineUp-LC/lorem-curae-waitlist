-- ============================================================================
-- 20261212190500_channel_taps.sql
-- Tracker card: "give each channel its own loremcurae.com link that counts the
-- tap and carries the channel through to the waitlist signup".
--
-- TARGET: production fskvzrobcfokezumadbb (the waitlist's database).
-- WRITTEN, NOT APPLIED. HQ applies it after Ethan's "apply", one migration per
-- call, never at the same time as another migration (PR 932's backstop).
-- APPLY THIS BEFORE DEPLOYING THE CODE: once deployed, api/signup.ts writes
-- waitlist.channel on every signup, and a missing column would fail signups.
--
-- PART 1. public.channel_taps: one row per tap on /go/<channel>. Holds only the
--   channel, the creator short name (creators links only) and the time. No
--   address, phone type, email or cookie. Written by api/go.ts (service role).
-- PART 2. public.waitlist.channel: the channel a signup came through, or NULL
--   when it came through no link. Written by api/signup.ts (service role).
--
-- The six allowed values are a SYNC PAIR with CHANNELS in api/_channels.ts
-- (plus 'unknown'); tests/channelLinks.test.ts reads both CHECKs from this file
-- and fails if they drift. The creator rule is CREATOR_NAME_RE there.
--
-- ACCESS (RLS), public.channel_taps: RLS on, NO policies; grants revoked from
-- anon and authenticated, so both gates are closed.
--   | role          | read     | change   | add      | delete   |
--   | anon          | no rows  | no rows  | no rows  | no rows  |
--   | authenticated | no rows  | no rows  | no rows  | no rows  |
--   | service role  | all rows | all rows | all rows | all rows |
--
-- ACCESS (RLS), public.waitlist: UNCHANGED by this file (no policy, grant or
-- RLS change; one new nullable column). Policies as read on curae-test on
-- 2026-12-12 (production's could not be read from this session; run VERIFY 4
-- before applying and stop if it differs):
--   "Service role can manage waitlist"  FOR ALL TO service_role USING true WITH CHECK true
--   "Users can view their own waitlist entry" FOR SELECT TO public USING (email = auth.email())
--   | role          | read                          | change  | add     | delete  |
--   | anon          | no rows (no email to match)   | no rows | no rows | no rows |
--   | authenticated | only their own row (by email) | no rows | no rows | no rows |
--   | service role  | all rows                      | all rows| all rows| all rows|
--   So a signed-in person can now also read their own row's channel value.
--   waitlist_not_removed (w.*, fixed at creation) does NOT get the new column;
--   left as is on purpose (deferred issue, see the PR).
--
-- ROLLBACK (one transaction; deletes only what this file added):
--   BEGIN;
--   ALTER TABLE public.waitlist DROP CONSTRAINT IF EXISTS waitlist_channel_check;
--   ALTER TABLE public.waitlist DROP COLUMN IF EXISTS channel;
--   DROP TABLE IF EXISTS public.channel_taps;
--   COMMIT;
--   NOTIFY pgrst, 'reload schema';
--   Roll back the code FIRST (or together): with the column gone, a deployed
--   api/signup.ts would fail every signup. api/go.ts only logs and forwards.
--   Rolling back loses every saved tap and every signup's channel.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- PART 1: the taps
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.channel_taps (
    id        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    channel   TEXT        NOT NULL
              CONSTRAINT channel_taps_channel_check
              CHECK (channel IN ('tiktok', 'instagram', 'reddit', 'producthunt', 'creators', 'unknown')),
    creator   TEXT        NULL
              CONSTRAINT channel_taps_creator_check
              CHECK (creator IS NULL OR (channel = 'creators' AND creator ~ '^[a-z0-9-]{1,30}$')),
    tapped_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS channel_taps_channel_tapped_at_idx
    ON public.channel_taps (channel, tapped_at);

COMMENT ON TABLE public.channel_taps IS
  'One row per tap on loremcurae.com/go/<channel> (api/go.ts). Channel, creator short name, time only: no address, phone type, email or cookie. Service role only: RLS on, no policies.';

ALTER TABLE public.channel_taps ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.channel_taps FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.channel_taps TO service_role;

-- ----------------------------------------------------------------------------
-- PART 2: the signup's channel
-- ----------------------------------------------------------------------------
ALTER TABLE public.waitlist
    ADD COLUMN IF NOT EXISTS channel TEXT NULL
    CONSTRAINT waitlist_channel_check
    CHECK (channel IS NULL OR channel IN ('tiktok', 'instagram', 'reddit', 'producthunt', 'creators', 'unknown'));

COMMENT ON COLUMN public.waitlist.channel IS
  'Channel link the signup came through (api/_channels.ts list, or unknown). NULL = no link. Written by api/signup.ts.';

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- VERIFY (read-only; run after applying)
-- ============================================================================
-- 1. RLS on, no policies on channel_taps (expect rls = true, 0 policies):
--   SELECT relrowsecurity AS rls FROM pg_class WHERE oid = 'public.channel_taps'::regclass;
--   SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'channel_taps';
-- 2. Grants (expect only postgres and service_role):
--   SELECT relacl FROM pg_class WHERE oid = 'public.channel_taps'::regclass;
-- 3. The column and both CHECKs exist:
--   SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
--    WHERE conname IN ('channel_taps_channel_check', 'channel_taps_creator_check', 'waitlist_channel_check');
-- 4. (BEFORE applying) production's waitlist policies match the access table above:
--   SELECT policyname, roles, cmd, qual, with_check FROM pg_policies
--    WHERE schemaname = 'public' AND tablename = 'waitlist';

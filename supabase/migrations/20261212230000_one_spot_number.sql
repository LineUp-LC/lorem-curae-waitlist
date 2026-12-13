-- ============================================================================
-- APPLIED to production Dec 12 2026 by HQ after Ethan's 'apply', recorded as
-- version 20261213000318 (founding_500_one_number); VERIFY 1-10 read back.
--
-- BEFORE APPLYING, HQ MUST RE-READ THE LIVE DEFINITION OF EVERY OBJECT THIS FILE
-- REPLACES and run the PRE-APPLY CHECK below. The definitions here were written
-- from the repo's migration files, not read from production (the build session's
-- database connector points at another project). Every row of the check must say
-- MATCH; a DIFFERENT row means production has a change this file would undo:
-- stop and bring it back to the build thread.
--   Functions replaced: assign_founding_number(), sync_founding_number() (dropped),
--     assign_waitlist_position() (emptied), mark_waitlist_removed(uuid),
--     undo_waitlist_removed(uuid, text, integer)
--   Triggers replaced: trg_sync_founding_number (dropped); every trigger on
--     public.waitlist and public.waitlist_outreach is listed by the check
--   Views replaced: founding_member_slots, waitlist_not_removed
-- ============================================================================
--
-- ONE SPOT NUMBER, FOUNDING CAP 500 (cards "Founding member spots stop at 100..."
-- and "When someone leaves or is removed from the waitlist...", Dec 12 2026).
--
-- ETHAN'S RULES:
--   "spots just fill up when people join if they leave or get remove the spot
--    opens and ... the people above move dwn to make up for the perosn that left"
--   "the rgular spots and founding member spots are essentially the same thing"
--   "max founding members will be 500 ... people will still be bale to sign up for
--    waitlist after 500 they just wont be founding members"
-- ANSWERS (Dec 12 2026): unsubscribing counts as leaving (it already marks the
-- person Removed); creators join the same line and count toward the 500, the
-- creator badge stays separate; a re-added person goes to the END of the line;
-- the admin founding checkbox becomes read-only; the counter retires, its table
-- stays one release.
--
-- THE ONE RULE (waitlist_spot_plan(), the only place it is written):
--   People still on the list (no outreach row marked 'removed') are numbered by
--   line order: line_joined_at, then id. waitlist_position = 1..N with no gaps.
--   founding_number = the same number for the first founding_member_cap() (500),
--   NULL after. is_founding_member = founding_number is not NULL.
--   Removed people get NULL for both and is_founding_member = false.
--   line_joined_at is the signup moment, and is set again to the moment a
--   Removed person is put back, so a re-add goes to the end of the line.
--   Nobody's number ever goes UP: a signup and a re-add join at the end, and a
--   removal or delete moves only the people after it down by one. So nobody
--   holding #1..#500 is ever pushed out of founding.
--
-- WHO APPLIES THE RULE (every path that changes who is on the list):
--   signup insert       trg_assign_founding_number (BEFORE INSERT, row): gives the
--                       new person the next number under the lock, so the signup
--                       API's RETURNING gets the final number; then
--                       trg_renumber_after_insert (statement) re-checks.
--   delete (one, bulk)  trg_renumber_after_delete (statement).
--   removed on / off    trg_outreach_spot_change (waitlist_outreach, row): covers
--                       mark_waitlist_removed (admin and unsubscribe),
--                       undo_waitlist_removed, and any direct status write.
--   founding on / off   no longer a choice: trg_guard_spot_numbers refuses a
--                       direct write to waitlist_position, founding_number,
--                       is_founding_member or line_joined_at (FC002).
--
-- LOCKING. Everything runs under pg_advisory_xact_lock(hashtext(
-- 'waitlist_founding_cap')), the lock signup and undo already used. The lock is
-- always taken BEFORE any waitlist row lock: statement-level BEFORE triggers take
-- it on waitlist DELETE and on waitlist_outreach INSERT / UPDATE OF
-- outreach_status / DELETE, and mark_waitlist_removed and undo_waitlist_removed
-- take it first. Without that order, two removals at once could deadlock.
--
-- NO GAP OR DUPLICATE, EVEN MID-CHANGE. The unique index on founding_number is
-- checked row by row, so moving everyone down by one in a single UPDATE would
-- collide. renumber_waitlist() first clears the numbers of every row that will
-- change, then writes the new ones (two steps, one transaction). A unique index
-- on waitlist_position is added with the same protection.
--
-- THE COUNTER (founding_number_counter) is no longer read or written. It only
-- ever counted up, so it cannot follow people moving down. The table stays one
-- release so the rollback below can use it; drop it in a later migration.
--
-- THE CAP 500 IS A SYNC PAIR with MAX_FOUNDING_MEMBERS (src/lib/foundingMembers.ts).
-- It is written once on this side, in founding_member_cap(); the renumber rule
-- and the founding_member_slots view call it. tests/foundingCap.test.ts fails if
-- the two differ. The text-offer pool (text_opt_in_config, also 100) is separate
-- and is not changed.
--
-- LIVE DATA BEFORE (HQ read, Dec 12 2026): 19 people on the list numbered 1..19
-- for both, 1 removed with neither, counter 19, 0 creators. Backups:
-- public.backfill_spot_20261212, public.backfill_numbers_20261212b.
-- EXPECTED AFTER: the same 19 numbers (line_joined_at starts as created_at, the
-- order the Dec 12 fix used); the PRE-APPLY DRY RUN below lists anyone whose
-- number would change, and should return no rows.
--
-- FOLDS IN waitlist #65: waitlist_not_removed is recreated, so its w.* picks up
-- every column added since it was made (line_joined_at included).
--
-- ============================================================================
-- PRE-APPLY CHECK (read-only; run BEFORE applying)
-- a) Function bodies. Every row must say MATCH. The expected values are the md5
--    of each body as this repo's migration files define it (line endings
--    removed), printed by `node tests/sql/runLocal.mjs --md5`.
--   WITH live AS (
--     SELECT p.oid::regprocedure::text AS object,
--            md5(replace(p.prosrc, chr(13), '')) AS live_md5
--       FROM pg_proc p
--      WHERE p.pronamespace = 'public'::regnamespace
--        AND p.proname IN ('assign_founding_number', 'sync_founding_number',
--                          'assign_waitlist_position', 'mark_waitlist_removed',
--                          'undo_waitlist_removed')
--   ), expected(object, want_md5) AS (VALUES
--     ('assign_founding_number()',                 '6d7fc0f3a0473fcf2199793115c8c8cc'),
--     ('sync_founding_number()',                   '79124d2d86879763d16193d2948534b6'),
--     ('assign_waitlist_position()',               '57b299fd945ebbe09b3d0235fa313164'),
--     ('mark_waitlist_removed(uuid)',              '83fc80c80165dfd986a0803fc4cbdb60'),
--     ('undo_waitlist_removed(uuid,text,integer)', 'f2da94cafc2365245610f46e1df0b211')
--   )
--   SELECT e.object,
--          CASE WHEN l.live_md5 = e.want_md5 THEN 'MATCH'
--               WHEN l.live_md5 IS NULL THEN 'MISSING'
--               ELSE 'DIFFERENT' END AS result
--     FROM expected e LEFT JOIN live l USING (object)
--   UNION ALL
--   SELECT l.object, 'NOT EXPECTED (a second version of this function)'
--     FROM live l WHERE l.object NOT IN (SELECT object FROM expected)
--   ORDER BY 1;
--
-- b) Views (compare by eye; the printed text varies by PostgreSQL version, so no
--    md5). founding_member_slots should count is_founding_member and not Removed
--    with 100 (20261125024242 section 5); waitlist_not_removed should be w.* of
--    rows with no 'removed' outreach row (20261126013622).
--   SELECT c.relname, pg_get_viewdef(c.oid), c.reloptions
--     FROM pg_class c
--    WHERE c.relnamespace = 'public'::regnamespace
--      AND c.relname IN ('founding_member_slots', 'waitlist_not_removed');
--
-- c) Triggers on the two tables.
--   SELECT c.relname, t.tgname, p.proname, pg_get_triggerdef(t.oid)
--     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
--     JOIN pg_proc p ON p.oid = t.tgfoid
--    WHERE c.relname IN ('waitlist', 'waitlist_outreach') AND NOT t.tgisinternal
--   ORDER BY 1, 2;
--   Expected on waitlist: trg_assign_founding_number, trg_sync_founding_number,
--   trg_waitlist_outreach_row, one BEFORE INSERT trigger running
--   assign_waitlist_position() (its name is not in the repo; this file empties
--   that function rather than guess the name), and any wave or updated_at
--   triggers. If any trigger's function reads or writes waitlist_position,
--   founding_number or is_founding_member besides the ones named here, stop.
--   Expected on waitlist_outreach: trigger_waitlist_outreach_updated_at.
--
-- d) Column types (expect integer, integer; NOT NULL either way is fine):
--   SELECT attname, format_type(atttypid, atttypmod), attnotnull FROM pg_attribute
--    WHERE attrelid = 'public.waitlist'::regclass
--      AND attname IN ('waitlist_position', 'founding_number');
--
-- PRE-APPLY DRY RUN (read-only; whose numbers or founder flag would change).
-- Expect at most one row: the Removed person, if they still have
-- is_founding_member = true (it turns off; they keep no number either way).
-- Any other row: stop and bring it back to the build thread.
--   WITH s AS (
--     SELECT w.id, w.email, w.waitlist_position, w.founding_number, w.is_founding_member,
--            EXISTS (SELECT 1 FROM waitlist_outreach o
--                     WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed') AS removed,
--            w.created_at
--       FROM waitlist w
--   ), r AS (
--     SELECT s.*, CASE WHEN removed THEN NULL ELSE
--              row_number() OVER (PARTITION BY removed ORDER BY created_at, id) END AS want
--       FROM s
--   )
--   SELECT id, removed, waitlist_position, founding_number, is_founding_member, want,
--          CASE WHEN want <= 500 THEN want END AS want_founding
--     FROM r
--    WHERE waitlist_position IS DISTINCT FROM want
--       OR founding_number IS DISTINCT FROM (CASE WHEN want <= 500 THEN want END)
--       OR is_founding_member IS DISTINCT FROM COALESCE(want <= 500, false);
--
-- ============================================================================
-- ACCESS TABLE (rule 27). No row-level security policy is created, changed or
-- dropped, and RLS is not turned on or off for any table.
--   public.founding_member_slots (view, owner rights, unchanged ACL):
--     anon            read: the three totals only (no waitlist row); change/add/delete: no rows
--     authenticated   read: the three totals only; change/add/delete: no rows
--     service role    read: the three totals; change/add/delete: no rows (a view of an aggregate)
--   public.waitlist_not_removed (view, security_invoker, recreated):
--     anon            no rows (no grant)
--     authenticated   no rows (no grant)
--     service role    reads every waitlist row that is not Removed; change/add/delete: no rows
--   public.waitlist: grants and policies unchanged. New column line_joined_at
--     follows the table's existing column access. Its number columns
--     (waitlist_position, founding_number, is_founding_member, line_joined_at)
--     can no longer be written directly by any role: trg_guard_spot_numbers
--     refuses (FC002).
--   Functions (EXECUTE):
--     founding_member_cap()        anon, authenticated, service role (a constant;
--                                  the public counter view calls it as the reader)
--     waitlist_spot_plan()         service role only
--     renumber_waitlist()          service role only (SECURITY DEFINER)
--     take_spot_lock()             trigger, no direct caller
--     assign_founding_number(), assign_waitlist_position(), guard_spot_numbers(),
--     renumber_after_change(), outreach_spot_change(): trigger functions, no caller
--     mark_waitlist_removed(uuid), undo_waitlist_removed(uuid,text,integer):
--                                  service role only (unchanged)
--
-- ============================================================================
-- ROLLBACK (run as one transaction). Puts back the Dec 12 functions, triggers and
-- views exactly as the repo's migration files define them. Numbers are left as
-- they stand: they are valid under the old rules too (founders numbered with no
-- repeats, Removed people with none), and the counter is set to the highest
-- number so the old signup trigger carries on from there. Only valid while fewer
-- than 100 people are on the list (the old cap); past that, ask the build thread.
--
--   BEGIN;
--   DROP TRIGGER IF EXISTS trg_guard_spot_numbers        ON public.waitlist;
--   DROP TRIGGER IF EXISTS trg_spot_lock_before_delete   ON public.waitlist;
--   DROP TRIGGER IF EXISTS trg_renumber_after_delete     ON public.waitlist;
--   DROP TRIGGER IF EXISTS trg_renumber_after_insert     ON public.waitlist;
--   DROP TRIGGER IF EXISTS trg_spot_lock_before_outreach ON public.waitlist_outreach;
--   DROP TRIGGER IF EXISTS trg_outreach_spot_change      ON public.waitlist_outreach;
--   DROP FUNCTION IF EXISTS public.guard_spot_numbers();
--   DROP FUNCTION IF EXISTS public.renumber_after_change();
--   DROP FUNCTION IF EXISTS public.outreach_spot_change();
--   DROP FUNCTION IF EXISTS public.take_spot_lock();
--   DROP FUNCTION IF EXISTS public.renumber_waitlist();
--   DROP FUNCTION IF EXISTS public.waitlist_spot_plan();
--   DROP INDEX IF EXISTS public.waitlist_position_key;
--
--   UPDATE public.founding_number_counter
--      SET last_number = (SELECT COALESCE(max(founding_number), 0) FROM public.waitlist)
--    WHERE only_row;
--   COMMENT ON TABLE public.founding_number_counter IS NULL;
--
--   -- assign_waitlist_position (20260916_decouple_founding_slots_from_price_lock.sql)
--   CREATE OR REPLACE FUNCTION public.assign_waitlist_position()
--   RETURNS trigger
--   LANGUAGE plpgsql
--   SECURITY DEFINER
--   AS $function$
--   DECLARE
--     next_position integer;
--   BEGIN
--     SELECT COALESCE(MAX(waitlist_position), 0) + 1
--     INTO next_position
--     FROM public.waitlist;
--
--     NEW.waitlist_position := next_position;
--     -- price_locked no longer auto-set here (was: next_position <= 1000).
--     -- Column default (false) applies to new rows until a rate is decided.
--
--     RETURN NEW;
--   END;
--   $function$;
--   ALTER FUNCTION public.assign_waitlist_position() RESET search_path;
--
--   -- assign_founding_number (20261125025824_founding_counter_where.sql)
--   CREATE OR REPLACE FUNCTION public.assign_founding_number()
--   RETURNS trigger
--   LANGUAGE plpgsql
--   SECURITY DEFINER
--   SET search_path TO 'public'
--   AS $function$
--   DECLARE
--     v_count bigint;
--   BEGIN
--     -- The creator pool is separate and is not numbered here.
--     IF COALESCE(NEW.is_creator, false) OR COALESCE(NEW.is_founding_member_creator, false) THEN
--       NEW.is_founding_member := false;
--       NEW.founding_number    := NULL;
--       RETURN NEW;
--     END IF;
--
--     PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));
--
--     SELECT count(*) INTO v_count
--       FROM public.waitlist w
--      WHERE w.is_founding_member = true
--        AND NOT EXISTS (
--              SELECT 1 FROM public.waitlist_outreach o
--               WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed');
--
--     IF v_count < 100 THEN  -- SYNC PAIR: MAX_FOUNDING_MEMBERS
--       NEW.is_founding_member := true;
--       UPDATE public.founding_number_counter
--          SET last_number = last_number + 1
--        WHERE only_row
--        RETURNING last_number INTO NEW.founding_number;
--     ELSE
--       NEW.is_founding_member := false;
--       NEW.founding_number    := NULL;
--       IF NEW.wave_number IS NULL THEN
--         NEW.wave_number := 1;
--         NEW.status      := 'active';
--       END IF;
--     END IF;
--
--     RETURN NEW;
--   END;
--   $function$;
--
--   -- sync_founding_number (20261125042640_founding_cap_on_switch.sql) and its trigger
--   CREATE OR REPLACE FUNCTION public.sync_founding_number()
--   RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
--   AS $function$
--   DECLARE
--     v_count   bigint;
--     v_removed boolean;
--   BEGIN
--     IF NEW.is_founding_member IS DISTINCT FROM OLD.is_founding_member THEN
--       IF COALESCE(NEW.is_founding_member, false) THEN
--         PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));
--         SELECT EXISTS (SELECT 1 FROM public.waitlist_outreach o
--                         WHERE o.waitlist_id = NEW.id AND o.outreach_status = 'removed')
--           INTO v_removed;
--         IF NOT v_removed THEN
--           SELECT count(*) INTO v_count
--             FROM public.waitlist w
--            WHERE w.is_founding_member = true
--              AND w.id <> NEW.id
--              AND NOT EXISTS (SELECT 1 FROM public.waitlist_outreach o
--                               WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed');
--           IF v_count >= 100 THEN  -- SYNC PAIR: MAX_FOUNDING_MEMBERS
--             RAISE EXCEPTION 'founding spots are full' USING ERRCODE = 'FC001';
--           END IF;
--         END IF;
--         IF OLD.founding_number IS NULL THEN
--           UPDATE public.founding_number_counter
--              SET last_number = last_number + 1
--            WHERE only_row
--            RETURNING last_number INTO NEW.founding_number;
--         ELSE
--           NEW.founding_number := OLD.founding_number;
--         END IF;
--       ELSE
--         NEW.founding_number := NULL;
--       END IF;
--     ELSE
--       NEW.founding_number := OLD.founding_number;
--     END IF;
--     RETURN NEW;
--   END;
--   $function$;
--   REVOKE ALL ON FUNCTION public.sync_founding_number() FROM PUBLIC, anon, authenticated;
--   CREATE TRIGGER trg_sync_founding_number
--     BEFORE UPDATE ON public.waitlist
--     FOR EACH ROW EXECUTE FUNCTION public.sync_founding_number();
--
--   -- mark_waitlist_removed (20261124194749_add_waitlist_outreach.sql). Keeps its grants.
--   CREATE OR REPLACE FUNCTION public.mark_waitlist_removed(p_waitlist_id uuid)
--   RETURNS TABLE (was_already_removed boolean, pass_on_after timestamptz)
--   LANGUAGE plpgsql
--   SECURITY INVOKER
--   SET search_path = public
--   AS $$
--   DECLARE
--     v_status   text;
--     v_pass_on  timestamptz;
--   BEGIN
--     PERFORM 1 FROM public.waitlist WHERE id = p_waitlist_id FOR UPDATE;
--     IF NOT FOUND THEN
--       RAISE EXCEPTION 'waitlist row % not found', p_waitlist_id USING ERRCODE = 'P0002';
--     END IF;
--
--     INSERT INTO public.waitlist_outreach (waitlist_id) VALUES (p_waitlist_id)
--     ON CONFLICT (waitlist_id) DO NOTHING;
--
--     SELECT o.outreach_status INTO v_status
--       FROM public.waitlist_outreach o
--      WHERE o.waitlist_id = p_waitlist_id
--        FOR UPDATE;
--
--     IF v_status <> 'removed' THEN
--       UPDATE public.waitlist_outreach
--          SET outreach_status = 'removed',
--              removed_at      = now()
--        WHERE waitlist_id = p_waitlist_id;
--     END IF;
--
--     v_pass_on := public.release_text_spot(p_waitlist_id);
--
--     RETURN QUERY SELECT (v_status = 'removed'), v_pass_on;
--   END;
--   $$;
--
--   -- undo_waitlist_removed (20261125024242_founding_number.sql section 6). Keeps its grants.
--   CREATE OR REPLACE FUNCTION public.undo_waitlist_removed(p_waitlist_id uuid, p_new_status text, p_founding_cap integer)
--    RETURNS TABLE(founding_kept boolean)
--    LANGUAGE plpgsql
--    SET search_path TO 'public'
--   AS $function$
--   DECLARE
--     v_status   text;
--     v_founding boolean;
--     v_count    bigint;
--     v_kept     boolean := true;
--   BEGIN
--     IF p_new_status IS NULL OR p_new_status NOT IN ('not_sent', 'sent', 'replied', 'quiet') THEN
--       RAISE EXCEPTION 'undo needs a status other than removed, got %', p_new_status USING ERRCODE = '22023';
--     END IF;
--
--     IF p_founding_cap IS NULL OR p_founding_cap <= 0 THEN
--       RAISE EXCEPTION 'undo needs a positive founding cap, got %', p_founding_cap USING ERRCODE = '22023';
--     END IF;
--
--     -- Row lock FIRST, then the cap lock (changed from the live order, found in
--     -- review): the admin founding switch holds the row lock when its trigger asks
--     -- for the cap lock, so the same order here means the two can never deadlock.
--     SELECT w.is_founding_member INTO v_founding
--       FROM public.waitlist w
--      WHERE w.id = p_waitlist_id
--        FOR UPDATE;
--     IF NOT FOUND THEN
--       RAISE EXCEPTION 'waitlist row % not found', p_waitlist_id USING ERRCODE = 'P0002';
--     END IF;
--
--     PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));
--
--     SELECT o.outreach_status INTO v_status
--       FROM public.waitlist_outreach o
--      WHERE o.waitlist_id = p_waitlist_id
--        FOR UPDATE;
--     IF NOT FOUND THEN
--       RAISE EXCEPTION 'no outreach row for %', p_waitlist_id USING ERRCODE = 'P0002';
--     END IF;
--     IF v_status <> 'removed' THEN
--       RAISE EXCEPTION 'signup % is not removed', p_waitlist_id USING ERRCODE = '55000';
--     END IF;
--
--     IF COALESCE(v_founding, false) THEN
--       SELECT count(*) INTO v_count
--         FROM public.waitlist w
--        WHERE w.is_founding_member = true
--          AND NOT EXISTS (
--                SELECT 1 FROM public.waitlist_outreach o
--                 WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed');
--       IF v_count >= p_founding_cap THEN
--         UPDATE public.waitlist
--            SET is_founding_member = false,
--                price_locked       = false,
--                founding_number    = NULL
--          WHERE id = p_waitlist_id;
--         v_kept := false;
--       END IF;
--     END IF;
--
--     UPDATE public.waitlist_outreach
--        SET outreach_status    = p_new_status,
--            removed_cleared_at = now()
--      WHERE waitlist_id = p_waitlist_id;
--
--     RETURN QUERY SELECT v_kept;
--   END;
--   $function$;
--
--   -- founding_member_slots (20261125024242 section 5, the 100 cap)
--   CREATE OR REPLACE VIEW public.founding_member_slots AS
--     SELECT
--       count(*) FILTER (WHERE w.is_founding_member AND NOT r.is_removed)        AS slots_used,
--       100 - count(*) FILTER (WHERE w.is_founding_member AND NOT r.is_removed)  AS slots_remaining,
--       count(*) FILTER (WHERE w.is_founding_member AND NOT r.is_removed) < 100  AS slots_available
--     FROM waitlist w
--     CROSS JOIN LATERAL (
--       SELECT EXISTS (
--         SELECT 1 FROM waitlist_outreach o
--          WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed'
--       ) AS is_removed
--     ) r;
--   DROP FUNCTION IF EXISTS public.founding_member_cap();
--
--   -- waitlist_not_removed without the new column (20261126013622)
--   DROP VIEW IF EXISTS public.waitlist_not_removed;
--   ALTER TABLE public.waitlist DROP COLUMN IF EXISTS line_joined_at;
--   CREATE VIEW public.waitlist_not_removed
--   WITH (security_invoker = true) AS
--     SELECT w.*
--       FROM public.waitlist w
--      WHERE NOT EXISTS (
--              SELECT 1 FROM public.waitlist_outreach o
--               WHERE o.waitlist_id = w.id
--                 AND o.outreach_status = 'removed');
--   COMMENT ON VIEW public.waitlist_not_removed IS
--     'Waitlist rows that are not Removed (waitlist issue 32). Service role only. w.* is fixed at creation: recreate after adding a waitlist column.';
--   REVOKE ALL ON public.waitlist_not_removed FROM PUBLIC, anon, authenticated;
--   GRANT SELECT ON public.waitlist_not_removed TO service_role;
--   COMMIT;
--
-- waitlist_position stays nullable (Removed people have none). The code on
-- feature/founding-500-one-number reads waitlist_position for the member page
-- and the "your spot today" email; roll the deploy back with this.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. The cap, written once on this side
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.founding_member_cap()
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT 500  -- SYNC PAIR: MAX_FOUNDING_MEMBERS (src/lib/foundingMembers.ts)
$function$;
REVOKE ALL ON FUNCTION public.founding_member_cap() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.founding_member_cap() TO anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 2. Line order column; removed people have no position
-- ----------------------------------------------------------------------------
ALTER TABLE public.waitlist ADD COLUMN IF NOT EXISTS line_joined_at timestamptz;
UPDATE public.waitlist SET line_joined_at = created_at WHERE line_joined_at IS NULL;
ALTER TABLE public.waitlist ALTER COLUMN line_joined_at SET DEFAULT now();
ALTER TABLE public.waitlist ALTER COLUMN line_joined_at SET NOT NULL;
ALTER TABLE public.waitlist ALTER COLUMN waitlist_position DROP NOT NULL;

COMMENT ON COLUMN public.waitlist.line_joined_at IS
  'Line order for spot numbers: the signup moment, set again when a Removed person is put back (end of the line). Written only by the spot-number triggers.';

-- ----------------------------------------------------------------------------
-- 3. THE RULE: one function says what everyone's numbers should be
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.waitlist_spot_plan()
RETURNS TABLE (id uuid, spot integer, founding integer, is_founder boolean)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $function$
  SELECT r.id,
         r.spot,
         CASE WHEN r.spot <= public.founding_member_cap() THEN r.spot END,
         COALESCE(r.spot <= public.founding_member_cap(), false)
    FROM (
      SELECT w.id,
             CASE WHEN rm.is_removed THEN NULL
                  ELSE (row_number() OVER (PARTITION BY rm.is_removed
                                           ORDER BY w.line_joined_at, w.id))::integer
             END AS spot
        FROM public.waitlist w
        CROSS JOIN LATERAL (
          SELECT EXISTS (
            SELECT 1 FROM public.waitlist_outreach o
             WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed'
          ) AS is_removed
        ) rm
    ) r
$function$;
REVOKE ALL ON FUNCTION public.waitlist_spot_plan() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.waitlist_spot_plan() TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Apply the rule: two steps so the unique indexes never see a duplicate
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.renumber_waitlist()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_changed integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));
  PERFORM set_config('curae.spot_renumber', 'on', true);

  -- Step 1: clear the numbers of every row whose numbers will change.
  UPDATE public.waitlist w
     SET waitlist_position = NULL,
         founding_number   = NULL
    FROM public.waitlist_spot_plan() p
   WHERE p.id = w.id
     AND (w.waitlist_position IS DISTINCT FROM p.spot
          OR w.founding_number IS DISTINCT FROM p.founding)
     AND (w.waitlist_position IS NOT NULL OR w.founding_number IS NOT NULL);

  -- Step 2: write the numbers the rule gives.
  UPDATE public.waitlist w
     SET waitlist_position  = p.spot,
         founding_number    = p.founding,
         is_founding_member = p.is_founder
    FROM public.waitlist_spot_plan() p
   WHERE p.id = w.id
     AND (w.waitlist_position IS DISTINCT FROM p.spot
          OR w.founding_number IS DISTINCT FROM p.founding
          OR w.is_founding_member IS DISTINCT FROM p.is_founder);
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  PERFORM set_config('curae.spot_renumber', '', true);
  RETURN v_changed;
END;
$function$;
REVOKE ALL ON FUNCTION public.renumber_waitlist() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.renumber_waitlist() TO service_role;

-- ----------------------------------------------------------------------------
-- 5. Nothing else writes the numbers
-- ----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_sync_founding_number ON public.waitlist;
DROP FUNCTION IF EXISTS public.sync_founding_number();

CREATE OR REPLACE FUNCTION public.guard_spot_numbers()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF current_setting('curae.spot_renumber', true) IS DISTINCT FROM 'on'
     AND (NEW.waitlist_position  IS DISTINCT FROM OLD.waitlist_position
       OR NEW.founding_number    IS DISTINCT FROM OLD.founding_number
       OR NEW.is_founding_member IS DISTINCT FROM OLD.is_founding_member
       OR NEW.line_joined_at     IS DISTINCT FROM OLD.line_joined_at) THEN
    RAISE EXCEPTION 'spot and founding numbers are set by the list order, not written directly'
      USING ERRCODE = 'FC002';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_spot_numbers() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_spot_numbers ON public.waitlist;
CREATE TRIGGER trg_guard_spot_numbers
  BEFORE UPDATE ON public.waitlist
  FOR EACH ROW EXECUTE FUNCTION public.guard_spot_numbers();

-- ----------------------------------------------------------------------------
-- 6. Signup: the new person joins the end of the line, under the lock
--
-- Same trigger name as before, so it still fires before trg_assign_wave
-- (alphabetical), and a non-founder still gets wave 1 / active as before.
-- Creators are no longer skipped: they join the same line (Ethan, Dec 12).
-- line_joined_at is clock_timestamp() AFTER the lock, so line order is lock
-- order and the number given here is the final one.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assign_founding_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_spot integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));

  SELECT count(*) + 1 INTO v_spot
    FROM public.waitlist w
   WHERE NOT EXISTS (
           SELECT 1 FROM public.waitlist_outreach o
            WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed');

  NEW.line_joined_at    := clock_timestamp();
  NEW.waitlist_position := v_spot;
  IF v_spot <= public.founding_member_cap() THEN
    NEW.is_founding_member := true;
    NEW.founding_number    := v_spot;
  ELSE
    NEW.is_founding_member := false;
    NEW.founding_number    := NULL;
    IF NEW.wave_number IS NULL THEN
      NEW.wave_number := 1;
      NEW.status      := 'active';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.assign_founding_number() FROM PUBLIC, anon, authenticated;

-- The old MAX + 1 position maker. Its trigger's name is not in the repo, so the
-- function is emptied rather than the trigger guessed at: whichever order it
-- fires in, it no longer touches waitlist_position. Drop both next release.
CREATE OR REPLACE FUNCTION public.assign_waitlist_position()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  -- Retired Dec 2026: assign_founding_number() gives the position (one rule).
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.assign_waitlist_position() FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 7. Every other change to the list renumbers
-- ----------------------------------------------------------------------------
-- Lock first, before any row of the statement is locked (deadlock order).
CREATE OR REPLACE FUNCTION public.take_spot_lock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.take_spot_lock() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.renumber_after_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  PERFORM public.renumber_waitlist();
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.renumber_after_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_spot_lock_before_delete ON public.waitlist;
CREATE TRIGGER trg_spot_lock_before_delete
  BEFORE DELETE ON public.waitlist
  FOR EACH STATEMENT EXECUTE FUNCTION public.take_spot_lock();

DROP TRIGGER IF EXISTS trg_renumber_after_delete ON public.waitlist;
CREATE TRIGGER trg_renumber_after_delete
  AFTER DELETE ON public.waitlist
  FOR EACH STATEMENT EXECUTE FUNCTION public.renumber_after_change();

DROP TRIGGER IF EXISTS trg_renumber_after_insert ON public.waitlist;
CREATE TRIGGER trg_renumber_after_insert
  AFTER INSERT ON public.waitlist
  FOR EACH STATEMENT EXECUTE FUNCTION public.renumber_after_change();

-- Removed on or off (mark_waitlist_removed, undo_waitlist_removed, unsubscribe,
-- or any direct status write). A person put back goes to the end of the line.
CREATE OR REPLACE FUNCTION public.outreach_spot_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_was_removed boolean := TG_OP IN ('UPDATE', 'DELETE') AND OLD.outreach_status = 'removed';
  v_is_removed  boolean := TG_OP IN ('INSERT', 'UPDATE') AND NEW.outreach_status = 'removed';
BEGIN
  IF v_was_removed = v_is_removed THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));

  IF v_was_removed AND NOT v_is_removed THEN
    PERFORM set_config('curae.spot_renumber', 'on', true);
    UPDATE public.waitlist
       SET line_joined_at = clock_timestamp()
     WHERE id = COALESCE(NEW.waitlist_id, OLD.waitlist_id);
    PERFORM set_config('curae.spot_renumber', '', true);
  END IF;

  PERFORM public.renumber_waitlist();
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.outreach_spot_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_spot_lock_before_outreach ON public.waitlist_outreach;
CREATE TRIGGER trg_spot_lock_before_outreach
  BEFORE INSERT OR UPDATE OF outreach_status OR DELETE ON public.waitlist_outreach
  FOR EACH STATEMENT EXECUTE FUNCTION public.take_spot_lock();

DROP TRIGGER IF EXISTS trg_outreach_spot_change ON public.waitlist_outreach;
CREATE TRIGGER trg_outreach_spot_change
  AFTER INSERT OR UPDATE OF outreach_status OR DELETE ON public.waitlist_outreach
  FOR EACH ROW EXECUTE FUNCTION public.outreach_spot_change();

-- ----------------------------------------------------------------------------
-- 8. Remove and undo: the lock first, then the row (same order as everything else)
--
-- mark_waitlist_removed: identical to 20261124194749 except the first line.
-- undo_waitlist_removed: the person goes to the end of the line (the outreach
-- trigger does it); founding_kept says whether they came back with a founding
-- number. p_founding_cap is kept so the deployed admin API keeps working, and is
-- no longer used: the cap is founding_member_cap(). As before, someone who comes
-- back without founding loses the locked price (C1).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.mark_waitlist_removed(p_waitlist_id uuid)
RETURNS TABLE (was_already_removed boolean, pass_on_after timestamptz)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_status   text;
  v_pass_on  timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));

  PERFORM 1 FROM public.waitlist WHERE id = p_waitlist_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'waitlist row % not found', p_waitlist_id USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.waitlist_outreach (waitlist_id) VALUES (p_waitlist_id)
  ON CONFLICT (waitlist_id) DO NOTHING;

  SELECT o.outreach_status INTO v_status
    FROM public.waitlist_outreach o
   WHERE o.waitlist_id = p_waitlist_id
     FOR UPDATE;

  IF v_status <> 'removed' THEN
    UPDATE public.waitlist_outreach
       SET outreach_status = 'removed',
           removed_at      = now()
     WHERE waitlist_id = p_waitlist_id;
  END IF;

  v_pass_on := public.release_text_spot(p_waitlist_id);

  RETURN QUERY SELECT (v_status = 'removed'), v_pass_on;
END;
$$;
REVOKE ALL ON FUNCTION public.mark_waitlist_removed(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_waitlist_removed(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.undo_waitlist_removed(p_waitlist_id uuid, p_new_status text, p_founding_cap integer)
 RETURNS TABLE(founding_kept boolean)
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_status  text;
  v_founder boolean;
BEGIN
  IF p_new_status IS NULL OR p_new_status NOT IN ('not_sent', 'sent', 'replied', 'quiet') THEN
    RAISE EXCEPTION 'undo needs a status other than removed, got %', p_new_status USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('waitlist_founding_cap'));

  PERFORM 1 FROM public.waitlist w WHERE w.id = p_waitlist_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'waitlist row % not found', p_waitlist_id USING ERRCODE = 'P0002';
  END IF;

  SELECT o.outreach_status INTO v_status
    FROM public.waitlist_outreach o
   WHERE o.waitlist_id = p_waitlist_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no outreach row for %', p_waitlist_id USING ERRCODE = 'P0002';
  END IF;
  IF v_status <> 'removed' THEN
    RAISE EXCEPTION 'signup % is not removed', p_waitlist_id USING ERRCODE = '55000';
  END IF;

  -- The outreach trigger puts them at the end of the line and renumbers.
  UPDATE public.waitlist_outreach
     SET outreach_status    = p_new_status,
         removed_cleared_at = now()
   WHERE waitlist_id = p_waitlist_id;

  SELECT w.is_founding_member INTO v_founder
    FROM public.waitlist w WHERE w.id = p_waitlist_id;

  IF NOT COALESCE(v_founder, false) THEN
    UPDATE public.waitlist SET price_locked = false
     WHERE id = p_waitlist_id AND price_locked;
  END IF;

  RETURN QUERY SELECT COALESCE(v_founder, false);
END;
$function$;
REVOKE ALL ON FUNCTION public.undo_waitlist_removed(uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.undo_waitlist_removed(uuid, text, integer) TO service_role;

-- ----------------------------------------------------------------------------
-- 9. Number everyone now, then make duplicates impossible
-- ----------------------------------------------------------------------------
SELECT public.renumber_waitlist();

CREATE UNIQUE INDEX IF NOT EXISTS waitlist_position_key
  ON public.waitlist (waitlist_position);

-- ----------------------------------------------------------------------------
-- 10. Views
--
-- founding_member_slots: same columns, names, order and types (bigint, bigint,
-- boolean); CREATE OR REPLACE keeps the owner, owner-rights behaviour and ACL,
-- so the public counter keeps working. It exposes only the three totals.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.founding_member_slots AS
  SELECT
    count(*) FILTER (WHERE w.is_founding_member)                                          AS slots_used,
    public.founding_member_cap() - count(*) FILTER (WHERE w.is_founding_member)            AS slots_remaining,
    count(*) FILTER (WHERE w.is_founding_member) < public.founding_member_cap()            AS slots_available
  FROM public.waitlist w;

-- waitlist #65: recreated so w.* has every current column.
DROP VIEW IF EXISTS public.waitlist_not_removed;
CREATE VIEW public.waitlist_not_removed
WITH (security_invoker = true) AS
  SELECT w.*
    FROM public.waitlist w
   WHERE NOT EXISTS (
           SELECT 1 FROM public.waitlist_outreach o
            WHERE o.waitlist_id = w.id
              AND o.outreach_status = 'removed');
COMMENT ON VIEW public.waitlist_not_removed IS
  'Waitlist rows that are not Removed (waitlist issue 32). Service role only. w.* is fixed at creation: recreate after adding a waitlist column.';
REVOKE ALL ON public.waitlist_not_removed FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.waitlist_not_removed TO service_role;

COMMENT ON TABLE public.founding_number_counter IS
  'Retired Dec 2026 (one spot number): no longer read or written. Kept one release for the rollback.';

COMMIT;

-- ============================================================================
-- VERIFY (read-only; run after applying)
-- 1. The rule holds (expect 0 rows): anyone whose stored numbers differ from it.
--   SELECT w.id, w.waitlist_position, w.founding_number, w.is_founding_member, p.*
--     FROM waitlist w JOIN waitlist_spot_plan() p ON p.id = w.id
--    WHERE w.waitlist_position IS DISTINCT FROM p.spot
--       OR w.founding_number IS DISTINCT FROM p.founding
--       OR w.is_founding_member IS DISTINCT FROM p.is_founder;
-- 2. No gap, no duplicate (expect n, 1, n, n, true):
--   SELECT count(*), min(waitlist_position), max(waitlist_position),
--          count(DISTINCT waitlist_position),
--          bool_and(founding_number = waitlist_position OR waitlist_position > founding_member_cap())
--     FROM waitlist WHERE waitlist_position IS NOT NULL;
-- 3. Removed people have neither (expect 0):
--   SELECT count(*) FROM waitlist w JOIN waitlist_outreach o ON o.waitlist_id = w.id
--    WHERE o.outreach_status = 'removed'
--      AND (w.waitlist_position IS NOT NULL OR w.founding_number IS NOT NULL OR w.is_founding_member);
-- 4. Same numbers as the Dec 12 backup for people still on the list (expect 0 rows):
--   SELECT w.id, b.founding_number AS was, w.founding_number AS now
--     FROM waitlist w JOIN backfill_numbers_20261212b b ON b.id = w.id
--    WHERE w.waitlist_position IS NOT NULL
--      AND w.founding_number IS DISTINCT FROM b.founding_number;
-- 5. Cap and counter (expect 500; 19, 481, true with today's data):
--   SELECT founding_member_cap();
--   SELECT * FROM founding_member_slots;
-- 6. Public counter still readable, still owner rights (expect true, true, true):
--   SELECT has_table_privilege('anon', 'public.founding_member_slots', 'SELECT'),
--          has_function_privilege('anon', 'public.founding_member_cap()', 'EXECUTE'),
--          (SELECT reloptions IS NULL FROM pg_class WHERE relname = 'founding_member_slots');
-- 7. New functions closed to the public (expect false x6):
--   SELECT has_function_privilege('anon', 'public.renumber_waitlist()', 'EXECUTE'),
--          has_function_privilege('authenticated', 'public.renumber_waitlist()', 'EXECUTE'),
--          has_function_privilege('anon', 'public.waitlist_spot_plan()', 'EXECUTE'),
--          has_function_privilege('authenticated', 'public.waitlist_spot_plan()', 'EXECUTE'),
--          has_function_privilege('anon', 'public.outreach_spot_change()', 'EXECUTE'),
--          has_function_privilege('anon', 'public.assign_founding_number()', 'EXECUTE');
-- 8. waitlist_not_removed has every waitlist column and is invoker-rights
--    (expect true, {security_invoker=true}):
--   SELECT (SELECT count(*) FROM information_schema.columns
--            WHERE table_schema = 'public' AND table_name = 'waitlist_not_removed')
--        = (SELECT count(*) FROM information_schema.columns
--            WHERE table_schema = 'public' AND table_name = 'waitlist'),
--          (SELECT reloptions FROM pg_class WHERE relname = 'waitlist_not_removed');
-- 9. Triggers now on the two tables (expect the new six plus the unchanged ones,
--    and no trg_sync_founding_number): the trigger query from the PRE-APPLY CHECK.
-- 10. The member page reads its own waitlist_position, as it already reads
--    founding_number (expect true, true; run this BEFORE deploying the code: if
--    the first is false, the member page's read would fail, so do not deploy):
--   SELECT has_column_privilege('authenticated', 'public.waitlist', 'waitlist_position', 'SELECT'),
--          has_column_privilege('authenticated', 'public.waitlist', 'founding_number', 'SELECT');
-- ============================================================================

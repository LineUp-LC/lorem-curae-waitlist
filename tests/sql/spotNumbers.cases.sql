-- LOCAL STAND-IN ONLY. Never run against a Supabase project (it truncates the
-- waitlist). Run by tests/sql/runLocal.mjs on a throwaway PostgreSQL after
-- schemaStub.sql, the repo's migrations, liveLikeSeed.sql and
-- 20261212230000_one_spot_number.sql. Each case prints "PASS: <name>"; the first
-- failure raises "FAIL: <name>" and stops the run (psql ON_ERROR_STOP).

CREATE SCHEMA t;

CREATE FUNCTION t.ok(p_cond boolean, p_name text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_cond IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: %', p_name;
  END IF;
  RAISE NOTICE 'PASS: %', p_name;
END;
$$;

CREATE FUNCTION t.reset() RETURNS void LANGUAGE sql AS $$
  TRUNCATE public.waitlist CASCADE;
$$;

CREATE FUNCTION t.signup(p_email text, p_creator boolean DEFAULT false)
RETURNS public.waitlist LANGUAGE sql AS $$
  INSERT INTO public.waitlist (email, is_creator, is_founding_member_creator)
  VALUES (p_email, p_creator, p_creator)
  RETURNING *;
$$;

CREATE FUNCTION t.row(p_email text) RETURNS public.waitlist LANGUAGE sql AS $$
  SELECT * FROM public.waitlist WHERE email = p_email;
$$;

CREATE FUNCTION t.many(p_from integer, p_to integer) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  FOR i IN p_from..p_to LOOP
    PERFORM t.signup(format('p%s@test.invalid', i));
  END LOOP;
END;
$$;

-- The rule, written again here on purpose (independent of waitlist_spot_plan),
-- so a mistake in the migration's copy cannot also pass its own check.
CREATE FUNCTION t.rule_holds() RETURNS boolean LANGUAGE sql AS $$
  WITH s AS (
    SELECT w.*,
           EXISTS (SELECT 1 FROM public.waitlist_outreach o
                    WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed') AS removed
      FROM public.waitlist w
  ), want AS (
    SELECT s.*,
           CASE WHEN removed THEN NULL
                ELSE row_number() OVER (PARTITION BY removed ORDER BY line_joined_at, id) END AS w_spot
      FROM s
  )
  SELECT COALESCE(bool_and(
           waitlist_position IS NOT DISTINCT FROM w_spot
       AND founding_number   IS NOT DISTINCT FROM (CASE WHEN w_spot <= 500 THEN w_spot END)
       AND is_founding_member IS NOT DISTINCT FROM COALESCE(w_spot <= 500, false)), true)
    FROM want;
$$;

-- anon needs these to run its one check below.
GRANT USAGE ON SCHEMA t TO anon;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA t TO anon;

-- ---------------------------------------------------------------------------
-- The migration itself, on the Dec 12 live shape
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM t.ok((SELECT count(*) FROM public.waitlist w JOIN public.seed_before b USING (id)
                 WHERE b.email <> 'seed13@test.invalid'
                   AND (w.waitlist_position <> b.waitlist_position
                        OR w.founding_number IS DISTINCT FROM b.founding_number)) = 0,
               'migration keeps the 19 live numbers 1..19 unchanged');
  PERFORM t.ok((SELECT waitlist_position IS NULL AND founding_number IS NULL AND NOT is_founding_member
                  FROM public.waitlist WHERE email = 'seed13@test.invalid'),
               'migration: the removed person has neither number and no founder flag');
  PERFORM t.ok(t.rule_holds(), 'migration: the rule holds for every row');
  PERFORM t.ok((SELECT slots_used = 19 AND slots_remaining = 481 AND slots_available
                  FROM public.founding_member_slots), 'migration: the public counter reads 19 used, 481 left');
  PERFORM t.ok(public.founding_member_cap() = 500, 'the database cap is 500');
END $$;

-- ---------------------------------------------------------------------------
-- Signups
-- ---------------------------------------------------------------------------
DO $$
DECLARE r public.waitlist;
BEGIN
  PERFORM t.reset();
  r := t.signup('a@test.invalid');
  PERFORM t.ok(r.waitlist_position = 1 AND r.founding_number = 1 AND r.is_founding_member,
               'first signup is spot 1 and founding 1, returned by the insert itself');
  PERFORM t.signup('b@test.invalid');
  r := t.signup('c@test.invalid');
  PERFORM t.ok(r.waitlist_position = 3 AND r.founding_number = 3, 'third signup is 3 and 3');
  PERFORM t.ok(t.rule_holds(), 'signups: the rule holds');
END $$;

DO $$
DECLARE r public.waitlist;
BEGIN
  PERFORM t.reset();
  r := t.signup('creator@test.invalid', true);
  PERFORM t.ok(r.waitlist_position = 1 AND r.founding_number = 1 AND r.is_founding_member
               AND r.is_founding_member_creator, 'a creator joins the same line and keeps the creator badge');
END $$;

DO $$
DECLARE r public.waitlist;
BEGIN
  PERFORM t.reset();
  INSERT INTO public.waitlist (email, waitlist_position, founding_number, is_founding_member, line_joined_at)
  VALUES ('liar@test.invalid', 77, 77, false, '2000-01-01')
  RETURNING * INTO r;
  PERFORM t.ok(r.waitlist_position = 1 AND r.founding_number = 1 AND r.is_founding_member
               AND r.line_joined_at > '2026-01-01', 'numbers sent with a signup are ignored');
END $$;

DO $$
DECLARE r public.waitlist;
BEGIN
  PERFORM t.reset();
  PERFORM t.signup('a@test.invalid');
  BEGIN
    PERFORM t.signup('a@test.invalid');
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  r := t.signup('b@test.invalid');
  PERFORM t.ok(r.waitlist_position = 2 AND r.founding_number = 2, 'a failed duplicate signup leaves no gap');
END $$;

-- ---------------------------------------------------------------------------
-- The 500th and 501st signups
-- ---------------------------------------------------------------------------
DO $$
DECLARE r public.waitlist;
BEGIN
  PERFORM t.reset();
  PERFORM t.many(1, 499);
  r := t.signup('p500@test.invalid');
  PERFORM t.ok(r.waitlist_position = 500 AND r.founding_number = 500 AND r.is_founding_member,
               'the 500th signup is founding 500');
  PERFORM t.ok((SELECT slots_used = 500 AND slots_remaining = 0 AND NOT slots_available
                  FROM public.founding_member_slots), 'at 500 the counter reads full');
  r := t.signup('p501@test.invalid');
  PERFORM t.ok(r.waitlist_position = 501 AND r.founding_number IS NULL AND NOT r.is_founding_member,
               'the 501st signup gets spot 501 and no founding number');
  PERFORM t.ok(r.wave_number = 1 AND r.status = 'active', 'the 501st signup gets wave 1, active, as before');
  PERFORM t.ok(t.rule_holds(), '501 people: the rule holds');
END $$;

-- ---------------------------------------------------------------------------
-- Removing someone in the middle (the state above: 501 people)
-- ---------------------------------------------------------------------------
DO $$
DECLARE r public.waitlist;
BEGIN
  PERFORM public.mark_waitlist_removed((t.row('p10@test.invalid')).id);
  r := t.row('p10@test.invalid');
  PERFORM t.ok(r.waitlist_position IS NULL AND r.founding_number IS NULL AND NOT r.is_founding_member,
               'removing #10 clears both their numbers');
  PERFORM t.ok((t.row('p11@test.invalid')).waitlist_position = 10
               AND (t.row('p11@test.invalid')).founding_number = 10, 'the person behind #10 moves down to 10');
  PERFORM t.ok((t.row('p9@test.invalid')).waitlist_position = 9, 'the person ahead of #10 keeps 9');
  r := t.row('p501@test.invalid');
  PERFORM t.ok(r.waitlist_position = 500 AND r.founding_number = 500 AND r.is_founding_member,
               'the 501st moves to 500 and becomes a founding member');
  PERFORM t.ok(t.rule_holds(), 'after a removal: the rule holds, no gap');
END $$;

-- ---------------------------------------------------------------------------
-- Re-adding a removed person goes to the end of the line
-- ---------------------------------------------------------------------------
DO $$
DECLARE k boolean; r public.waitlist;
BEGIN
  UPDATE public.waitlist SET price_locked = true WHERE email = 'p10@test.invalid';
  SELECT founding_kept INTO k
    FROM public.undo_waitlist_removed((t.row('p10@test.invalid')).id, 'not_sent', 100);
  r := t.row('p10@test.invalid');
  PERFORM t.ok(r.waitlist_position = 501 AND r.founding_number IS NULL AND NOT r.is_founding_member,
               're-added #10 goes to the end (501), with 500 full no founding number');
  PERFORM t.ok(k = false, 'undo says founding was not kept');
  PERFORM t.ok(NOT r.price_locked, 'coming back without founding drops the locked price, as before');
  PERFORM t.ok((SELECT count(*) FROM public.waitlist WHERE founding_number BETWEEN 1 AND 500) = 500
               AND (t.row('p501@test.invalid')).founding_number = 500,
               'nobody holding 1..500 is pushed out by a re-add');
  PERFORM t.ok(t.rule_holds(), 're-add: the rule holds');
END $$;

DO $$
DECLARE k boolean; r public.waitlist;
BEGIN
  PERFORM t.reset();
  PERFORM t.many(1, 3);
  PERFORM public.mark_waitlist_removed((t.row('p1@test.invalid')).id);
  SELECT founding_kept INTO k
    FROM public.undo_waitlist_removed((t.row('p1@test.invalid')).id, 'sent', 100);
  r := t.row('p1@test.invalid');
  PERFORM t.ok(r.waitlist_position = 3 AND r.founding_number = 3 AND k,
               're-added #1 goes to the end (3) and is still founding while under 500');
  PERFORM t.ok((t.row('p2@test.invalid')).waitlist_position = 1, 'the old #2 is now #1');
END $$;

-- ---------------------------------------------------------------------------
-- Deletes, one and many
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM t.reset();
  PERFORM t.many(1, 6);
  DELETE FROM public.waitlist WHERE email = 'p2@test.invalid';
  PERFORM t.ok((t.row('p3@test.invalid')).waitlist_position = 2, 'one delete: the next person moves down');
  DELETE FROM public.waitlist WHERE email IN ('p1@test.invalid', 'p5@test.invalid');
  PERFORM t.ok((SELECT array_agg(waitlist_position ORDER BY waitlist_position) FROM public.waitlist) = ARRAY[1,2,3],
               'bulk delete of two: 1..3, no gap');
  PERFORM t.ok(t.rule_holds(), 'deletes: the rule holds');
END $$;

-- ---------------------------------------------------------------------------
-- Unsubscribe (unsubscribed_at, then the Removed step) and a direct status write
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM t.reset();
  PERFORM t.many(1, 3);
  UPDATE public.waitlist SET unsubscribed_at = now() WHERE email = 'p1@test.invalid';
  PERFORM public.mark_waitlist_removed((t.row('p1@test.invalid')).id);
  PERFORM t.ok((t.row('p1@test.invalid')).waitlist_position IS NULL
               AND (t.row('p2@test.invalid')).waitlist_position = 1, 'unsubscribing counts as leaving');
  UPDATE public.waitlist_outreach SET outreach_status = 'removed'
   WHERE waitlist_id = (t.row('p2@test.invalid')).id;
  PERFORM t.ok((t.row('p3@test.invalid')).waitlist_position = 1, 'a direct status write to removed also renumbers');
  PERFORM t.ok(t.rule_holds(), 'unsubscribe: the rule holds');
END $$;

-- ---------------------------------------------------------------------------
-- Nothing writes a number directly (the admin founding checkbox is read-only)
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_code text;
BEGIN
  PERFORM t.reset();
  PERFORM t.many(1, 2);
  FOREACH v_code IN ARRAY ARRAY['is_founding_member', 'founding_number', 'waitlist_position', 'line_joined_at'] LOOP
    BEGIN
      EXECUTE format('UPDATE public.waitlist SET %I = %s WHERE email = %L', v_code,
        CASE v_code WHEN 'is_founding_member' THEN 'false' WHEN 'line_joined_at' THEN 'now()' ELSE '9' END,
        'p1@test.invalid');
      RAISE EXCEPTION 'FAIL: a direct write to % was allowed', v_code;
    EXCEPTION WHEN SQLSTATE 'FC002' THEN
      RAISE NOTICE 'PASS: a direct write to % is refused (FC002)', v_code;
    END;
  END LOOP;
  UPDATE public.waitlist SET first_name = 'Maya', is_founding_member = true WHERE email = 'p1@test.invalid';
  PERFORM t.ok((t.row('p1@test.invalid')).first_name = 'Maya', 'other columns still save, with the number fields unchanged');
END $$;

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM t.ok(has_table_privilege('anon', 'public.founding_member_slots', 'SELECT'),
               'anon can still read the public counter');
  PERFORM t.ok(NOT has_function_privilege('anon', 'public.renumber_waitlist()', 'EXECUTE')
               AND NOT has_function_privilege('authenticated', 'public.renumber_waitlist()', 'EXECUTE')
               AND NOT has_function_privilege('anon', 'public.waitlist_spot_plan()', 'EXECUTE'),
               'anon and authenticated cannot run the renumber or read the plan');
  PERFORM t.ok(NOT has_table_privilege('anon', 'public.waitlist_not_removed', 'SELECT'),
               'anon cannot read waitlist_not_removed');
  PERFORM t.ok((SELECT reloptions FROM pg_class WHERE relname = 'waitlist_not_removed')::text = '{security_invoker=true}',
               'waitlist_not_removed is invoker rights');
  PERFORM t.ok((SELECT count(*) FROM information_schema.columns WHERE table_name = 'waitlist_not_removed')
             = (SELECT count(*) FROM information_schema.columns WHERE table_name = 'waitlist'),
               'waitlist_not_removed has every waitlist column (#65)');
END $$;

SET ROLE anon;
DO $$
BEGIN
  PERFORM t.ok((SELECT slots_remaining FROM public.founding_member_slots) IS NOT NULL,
               'as anon, the counter query returns a number');
END $$;
RESET ROLE;

-- Leave an empty table for the two-signups-at-once script.
SELECT t.reset();

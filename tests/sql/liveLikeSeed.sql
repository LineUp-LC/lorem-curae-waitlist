-- LOCAL STAND-IN ONLY. Run by tests/sql/runLocal.mjs after the OLD migrations and
-- before the new one: the shape HQ read from production on Dec 12 2026.
-- 20 signups; the 13th is Removed and has neither number; the other 19 are
-- numbered 1..19 for both spot and founding number; the counter is 19.

INSERT INTO public.waitlist (email, created_at)
SELECT format('seed%s@test.invalid', g), timestamptz '2026-01-01 00:00 UTC' + make_interval(days => g)
  FROM generate_series(1, 20) g;

SELECT public.mark_waitlist_removed(id)
  FROM public.waitlist WHERE email = 'seed13@test.invalid';

-- The Dec 12 data fix (HQ), done with triggers off as HQ had to.
ALTER TABLE public.waitlist DISABLE TRIGGER USER;
UPDATE public.waitlist SET founding_number = NULL;
UPDATE public.waitlist SET waitlist_position = -waitlist_position;
UPDATE public.waitlist w
   SET waitlist_position = n.rn, founding_number = n.rn, is_founding_member = true
  FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS rn
          FROM public.waitlist WHERE email <> 'seed13@test.invalid') n
 WHERE w.id = n.id;
-- The removed person keeps the badge but has no founding number; their old
-- position stays as a negative stand-in (the stub column is NOT NULL).
UPDATE public.waitlist SET founding_number = NULL WHERE email = 'seed13@test.invalid';
ALTER TABLE public.waitlist ENABLE TRIGGER USER;
UPDATE public.founding_number_counter SET last_number = 19 WHERE only_row;

CREATE TABLE public.seed_before AS
SELECT id, email, waitlist_position, founding_number FROM public.waitlist;

-- Live's counter grant (the stub's view was made without it).
GRANT SELECT ON public.founding_member_slots TO anon, authenticated;

-- LOCAL STAND-IN ONLY. Never run against a Supabase project.
--
-- The waitlist table was made in the dashboard, so no migration in this repo
-- creates it. This stub gives a throwaway local PostgreSQL the columns the repo's
-- migrations and api code use, so tests/sql/runLocal.mjs can apply the real
-- migration files on top and run tests/sql/spotNumbers.cases.sql.
-- waitlist_position is NOT NULL here on purpose: the new migration must cope
-- with either.

CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;

CREATE TABLE public.waitlist (
  id                         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email                      text        NOT NULL UNIQUE,
  first_name                 text,
  segment                    text,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz,
  wave_number                integer,
  creator_wave_number        integer,
  status                     text        DEFAULT 'pending',
  wants_beta                 boolean     DEFAULT false,
  wants_tester_access        boolean     DEFAULT false,
  is_tester                  boolean     DEFAULT false,
  is_creator                 boolean     DEFAULT false,
  is_founding_member         boolean     DEFAULT false,
  is_founding_member_creator boolean     DEFAULT false,
  price_locked               boolean     DEFAULT false,
  waitlist_position          integer     NOT NULL,
  has_access                 boolean     DEFAULT false,
  unsubscribed_at            timestamptz,
  unsubscribe_token          uuid        DEFAULT gen_random_uuid(),
  phone_number               text,
  text_opt_in                boolean     NOT NULL DEFAULT false,
  text_opt_in_declined       boolean     NOT NULL DEFAULT false,
  text_opt_in_offer_sent_at  timestamptz,
  text_opt_in_expires_at     timestamptz
);
ALTER TABLE public.waitlist ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.waitlist TO service_role;

CREATE TABLE public.text_opt_in_config (
  id              integer PRIMARY KEY,
  slots_remaining integer NOT NULL
);
INSERT INTO public.text_opt_in_config (id, slots_remaining) VALUES (1, 100);

CREATE FUNCTION public.update_waitlist_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- The live name of the position trigger is not in the repo; this stand-in name
-- sorts AFTER trg_assign_founding_number, the order that would overwrite the new
-- position if assign_waitlist_position() were not emptied.
CREATE FUNCTION public.assign_waitlist_position() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_set_waitlist_position
  BEFORE INSERT ON public.waitlist
  FOR EACH ROW EXECUTE FUNCTION public.assign_waitlist_position();

// The founding-member cap. ONE definition, because there were two.
//
// Before 2026-09-18 this number lived as a local `MAX_FOUNDING_MEMBERS` in BOTH
// `api/signup.ts` (1000, and enforcing) and `api/admin.ts` (50, and dead -- declared,
// never read), while `admin/waitlist-analytics` and `admin/user/EditUserPanel` each
// hardcoded "1,000" in a display string and `pages/member` said "first 100". Four
// numbers for one cap. Two constants with the same name and different values is how
// that happens, so there is now one, and the surfaces that DISPLAY the cap import the
// same value the signup path ENFORCES -- a displayed cap cannot drift from the
// enforced one if it is the enforced one.
//
// NOT THE SAME NUMBER as the text-opt-in pool. `text_opt_in_config.slots_remaining` is a
// separate, mutable counter for the personal-text offer (100). The two were both 100
// until Dec 12 2026. They are unrelated pools and must not be merged. See the comments at
// `api/text-opt-in.ts`, `api/signup.ts` and `pages/member/page.tsx`.
//
// THE DATABASE HOLDS THIS NUMBER TOO, once: public.founding_member_cap() (migration
// 20261212230000_one_spot_number.sql). The spot-number rule and the public counter view
// (founding_member_slots) both call it. A database function cannot import a TypeScript
// constant, so the two are a SYNC PAIR, and tests/foundingCap.test.ts fails when they
// differ. Change both in the same commit.
//
// 500 since Dec 12 2026 (Ethan: "max founding members will be 500 ... people will still be
// able to sign up for waitlist after 500 they just wont be founding members"). Founding
// number and spot are the same number for the first 500 (one rule, in the database).
export const MAX_FOUNDING_MEMBERS = 500;

// The creator pool is SEPARATE from the general pool and is counted against its own
// column (`is_founding_member_creator`). It is not a subset of MAX_FOUNDING_MEMBERS.
//
// It had the same defect its sibling had: api/signup.ts ENFORCED 25 while the admin
// page DISPLAYED 20, so the dashboard reported a cap the signup path did not use.
// Founder decision 2026-09-18: 25 is the number, and the display follows the
// enforcement rather than the other way round -- nobody had been turned away at 20,
// so no signup outcome changes, only what the admin page claims.
export const MAX_FOUNDING_MEMBER_CREATORS = 25;

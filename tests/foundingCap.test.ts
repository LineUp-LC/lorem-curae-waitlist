// One spot number, founding cap 500 (Dec 12 2026). Code-side checks only: this
// never touches a database. The database rule itself is checked by
// tests/sql/spotNumbers.cases.sql (node tests/sql/runLocal.mjs, needs PostgreSQL).
// Run: npx jiti tests/foundingCap.test.ts
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_FOUNDING_MEMBERS } from '../src/lib/foundingMembers.ts';
import { foundingPositionBlock } from '../api/_emails/foundingWelcome.ts';
import { spotTodayLine } from '../api/_emails/spotToday.ts';

let passes = 0;
let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passes += 1; return; }
  failures += 1;
  process.stdout.write(`FAIL: ${name}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}\n`);
}

const root = join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const migrationsDir = join(root, 'supabase', 'migrations');
const migrations = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();

// Code text only: the migrations' rollback and pre-apply blocks are comments.
const stripSqlComments = (s: string) => s.split(/\r?\n/).filter((l) => !l.trimStart().startsWith('--')).join('\n');

// ---------------------------------------------------------------------------
// 1. The SYNC PAIR: the code cap equals the database cap
// ---------------------------------------------------------------------------
const CAP_FN = /CREATE OR REPLACE FUNCTION public\.founding_member_cap\(\)[\s\S]*?AS \$function\$\s*SELECT\s+(\d+)/;
const capDefs = migrations
  .map((f) => ({ f, m: stripSqlComments(readFileSync(join(migrationsDir, f), 'utf8')).match(CAP_FN) }))
  .filter((x) => x.m);
check('a migration defines founding_member_cap()', capDefs.length > 0);
const latestCap = capDefs[capDefs.length - 1];
const dbCap = latestCap ? Number(latestCap.m![1]) : NaN;
check(`database cap (${latestCap?.f}) equals MAX_FOUNDING_MEMBERS`, dbCap === MAX_FOUNDING_MEMBERS,
  { dbCap, MAX_FOUNDING_MEMBERS });
check('the cap is 500 (Ethan, Dec 12 2026)', MAX_FOUNDING_MEMBERS === 500, MAX_FOUNDING_MEMBERS);

// Nothing on the database side keeps its own copy of the number after the cap
// function exists: the rule and the counter view call it.
if (latestCap) {
  const later = migrations.slice(migrations.indexOf(latestCap.f));
  for (const f of later) {
    const code = stripSqlComments(readFileSync(join(migrationsDir, f), 'utf8'));
    const view = code.match(/CREATE OR REPLACE VIEW public\.founding_member_slots AS[\s\S]*?;/);
    if (view) {
      check(`${f}: founding_member_slots reads founding_member_cap()`, view[0].includes('public.founding_member_cap()'));
      check(`${f}: founding_member_slots has no number of its own`, !/\b(100|500|1000)\b/.test(view[0]), view[0]);
    }
    for (const fn of ['waitlist_spot_plan', 'assign_founding_number']) {
      const body = code.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(\\)[\\s\\S]*?\\$function\\$;`));
      if (body) {
        check(`${f}: ${fn} reads founding_member_cap()`, body[0].includes('public.founding_member_cap()'));
        check(`${f}: ${fn} has no cap of its own`, !/\b(100|500|1000)\b/.test(body[0]), fn);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Nothing in the code keeps its own copy of a number
// ---------------------------------------------------------------------------
const member = read('src/pages/member/page.tsx');
check('member page: "first N founding members" comes from the constant',
  member.includes('first {MAX_FOUNDING_MEMBERS} founding members') && !/first \d+ founding members/.test(member));
check('member page: the spot shown is the stored waitlist_position',
  member.includes('waitlist_position') && member.includes('#{data.spot}'));

const magic = read('api/request-magic-link.ts');
check('signup email: no count of earlier rows for the spot line',
  !/\.lt\(\s*'created_at'/.test(magic) && magic.includes('spotTodayLine(waitlist?.waitlist_position)'));
check('signup email: reads waitlist_position', /select\('[^']*\bwaitlist_position\b/.test(magic));

const admin = read('api/admin.ts');
const updatable = admin.match(/const UPDATABLE_USER_COLUMNS = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? '';
check('admin API: is_founding_member is not editable', updatable.length > 0 && !/'is_founding_member'/.test(updatable), updatable);
check('admin API: founding_number and waitlist_position are not editable',
  !/'founding_number'|'waitlist_position'/.test(updatable));
check('admin API: the old cap-full code is gone', !admin.includes("'FC001'"));

const adminPage = read('src/pages/admin/user/page.tsx');
const toggle = adminPage.match(/<Toggle\s+label="Founding member"[\s\S]*?\/>/)?.[0] ?? '';
check('admin page: the founding switch is read-only', toggle.includes('disabled') && !toggle.includes('onChange'), toggle);
check('admin page: the form never sends is_founding_member', !/is_founding_member:\s*(result\.)?user\.is_founding_member,/.test(adminPage));

for (const f of ['src/pages/admin/waitlist-analytics/page.tsx', 'api/admin.ts']) {
  check(`${f}: the cap shown comes from MAX_FOUNDING_MEMBERS`, read(f).includes('MAX_FOUNDING_MEMBERS'));
}

// ---------------------------------------------------------------------------
// 3. The email lines say "today" and print only a real number
// ---------------------------------------------------------------------------
check('founding email: #7 is "your founding number today"',
  foundingPositionBlock(7).includes('>#7</p>') && foundingPositionBlock(7).includes('is your founding number today'));
for (const bad of [null, 0, -3, 2.5, Number.NaN]) {
  const out = foundingPositionBlock(bad as number | null);
  check(`founding email: ${String(bad)} prints no number`, !out.includes('>#') && out.includes('among the first'), out);
}
check('spot email: 512 prints "Your spot today: #512"', spotTodayLine(512) === '<p>Your spot today: <strong>#512</strong> on the list.</p>');
for (const bad of [null, undefined, 0, -1, 1.5, Number.NaN]) {
  check(`spot email: ${String(bad)} prints nothing`, spotTodayLine(bad as number | null | undefined) === '');
}

process.stdout.write(`foundingCap: ${passes} passed, ${failures} failed\n`);
if (failures > 0) process.exit(1);

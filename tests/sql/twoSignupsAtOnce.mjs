// TWO SIGNUPS AT ONCE, against a TEST COPY of the waitlist database only.
//
// Proves the spot-number lock: signups that arrive together get different,
// gap-free numbers, and the first one in line gets the lower number.
// It inserts rows with @test.invalid emails, checks them, then deletes them
// (the delete renumbers, as any delete does). Never run it on production.
//
//   node tests/sql/twoSignupsAtOnce.mjs --test-copy --psql "<path to psql>" "<connection string>"
//
// The connection string's user must be able to insert into and delete from
// public.waitlist (the service role or the database owner on the test copy).
// Exits non-zero on any failure or when it cannot start.

import { spawn, execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const psqlIdx = args.indexOf('--psql');
const psql = psqlIdx >= 0 ? args[psqlIdx + 1] : 'psql';
const url = args.filter((a, i) => !a.startsWith('--') && i !== psqlIdx + 1)[0];

if (!args.includes('--test-copy') || !url) {
  console.error('Refusing to run: pass --test-copy and a connection string for a TEST COPY of the database.');
  process.exit(2);
}

const stamp = Date.now().toString(36);
const failures = [];
const check = (cond, name) => {
  if (cond) console.log(`PASS: ${name}`);
  else { console.log(`FAIL: ${name}`); failures.push(name); }
};

function sql(text) {
  return execFileSync(psql, [url, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', text], { encoding: 'utf8' }).trim();
}

function sqlAsync(text) {
  return new Promise((resolve, reject) => {
    const p = spawn(psql, [url, '-X', '-At', '-v', 'ON_ERROR_STOP=1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `psql exited ${code}`))));
    p.stdin.end(text);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RULE_HOLDS = `
  WITH s AS (
    SELECT w.*, EXISTS (SELECT 1 FROM public.waitlist_outreach o
                         WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed') AS removed
      FROM public.waitlist w
  ), want AS (
    SELECT s.*, CASE WHEN removed THEN NULL
                     ELSE row_number() OVER (PARTITION BY removed ORDER BY line_joined_at, id) END AS w_spot
      FROM s
  )
  SELECT COALESCE(bool_and(waitlist_position IS NOT DISTINCT FROM w_spot
     AND founding_number IS NOT DISTINCT FROM (CASE WHEN w_spot <= public.founding_member_cap() THEN w_spot END)), true)
    FROM want;`;

const emails = [];
try {
  const before = Number(sql(`SELECT count(*) FROM public.waitlist w WHERE NOT EXISTS (
    SELECT 1 FROM public.waitlist_outreach o WHERE o.waitlist_id = w.id AND o.outreach_status = 'removed');`));

  // 1. A holds the lock (inside a slow transaction); B arrives while A is still open.
  const a = `race-a-${stamp}@test.invalid`;
  const b = `race-b-${stamp}@test.invalid`;
  emails.push(a, b);
  const slow = sqlAsync(`BEGIN;
INSERT INTO public.waitlist (email) VALUES ('${a}') RETURNING waitlist_position;
SELECT pg_sleep(2);
COMMIT;`);
  await sleep(600);
  const t0 = Date.now();
  const fast = sqlAsync(`INSERT INTO public.waitlist (email) VALUES ('${b}') RETURNING waitlist_position;`);
  const [outA, outB] = await Promise.all([slow, fast]);
  const waited = Date.now() - t0;
  const posA = Number(outA.split('\n').find((l) => /^\d+$/.test(l)));
  const posB = Number(outB.split('\n').find((l) => /^\d+$/.test(l)));
  check(posA === before + 1, `the first signup gets ${before + 1} (got ${posA})`);
  check(posB === before + 2, `the second signup, arriving mid-transaction, gets ${before + 2} (got ${posB})`);
  check(waited >= 1000, `the second signup waited for the first one's lock (${waited} ms)`);

  // 2. Ten signups at the same moment.
  const ten = Array.from({ length: 10 }, (_, i) => `race-${i}-${stamp}@test.invalid`);
  emails.push(...ten);
  const outs = await Promise.all(ten.map((e) =>
    sqlAsync(`INSERT INTO public.waitlist (email) VALUES ('${e}') RETURNING waitlist_position;`)));
  const got = outs.map((o) => Number(o.split('\n').find((l) => /^\d+$/.test(l)))).sort((x, y) => x - y);
  const want = Array.from({ length: 10 }, (_, i) => before + 3 + i);
  check(JSON.stringify(got) === JSON.stringify(want), `ten at once get ${want[0]}..${want[9]}, each once (got ${got.join(',')})`);

  check(sql(RULE_HOLDS) === 't', 'the rule holds for every row afterwards');
  const dup = sql(`SELECT count(*) - count(DISTINCT waitlist_position) FROM public.waitlist WHERE waitlist_position IS NOT NULL;`);
  check(dup === '0', 'no two people share a spot');
} catch (e) {
  console.log(`FAIL: could not run: ${e.message}`);
  failures.push('run');
} finally {
  if (emails.length > 0) {
    try {
      sql(`DELETE FROM public.waitlist WHERE email IN (${emails.map((e) => `'${e}'`).join(',')});`);
      console.log(`Cleaned up ${emails.length} test rows.`);
    } catch (e) {
      console.log(`FAIL: cleanup failed, delete rows like 'race-%-${stamp}@test.invalid' by hand: ${e.message}`);
      failures.push('cleanup');
    }
  }
}

if (failures.length > 0) {
  console.log(`${failures.length} failed.`);
  process.exit(1);
}
console.log('All two-signups-at-once checks passed.');

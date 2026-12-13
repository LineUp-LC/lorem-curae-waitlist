// Runs the spot-number database cases on a THROWAWAY local PostgreSQL.
// It never connects to Supabase. Needs PostgreSQL's own tools (initdb, pg_ctl,
// psql); set PG_BIN to their folder (default: PostgreSQL 17 on Windows).
//
//   node tests/sql/runLocal.mjs            run everything
//   node tests/sql/runLocal.mjs --md5      also print the md5 values the
//                                          migration's PRE-APPLY CHECK expects
//
// Steps: make a new cluster in a temp folder, apply schemaStub.sql, the repo's
// waitlist migrations in order, liveLikeSeed.sql, the new migration, then
// spotNumbers.cases.sql and twoSignupsAtOnce.mjs. Exits non-zero when anything
// fails or the database cannot start. The temp folder is left in the OS temp
// directory (its path is printed).

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const BIN = process.env.PG_BIN || 'C:/Program Files/PostgreSQL/17/bin';
const exe = (name) => join(BIN, process.platform === 'win32' ? `${name}.exe` : name);

const MIGRATIONS = [
  '20260916_decouple_founding_slots_from_price_lock.sql',
  '20261124194749_add_waitlist_outreach.sql',
  '20261124202256_text_offer_accept.sql',
  '20261125024242_founding_number.sql',
  '20261125025824_founding_counter_where.sql',
  '20261125042640_founding_cap_on_switch.sql',
  '20261126013622_waitlist_scale_safety.sql',
];
const NEW_MIGRATION = '20261212230000_one_spot_number.sql';

const MD5_QUERY = `
SELECT 'function ' || p.oid::regprocedure::text || ' ' || md5(replace(p.prosrc, chr(13), ''))
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace
   AND p.proname IN ('assign_founding_number', 'sync_founding_number', 'assign_waitlist_position',
                     'mark_waitlist_removed', 'undo_waitlist_removed')
UNION ALL
SELECT 'view ' || c.relname || ' ' || md5(pg_get_viewdef(c.oid))
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace
   AND c.relname IN ('founding_member_slots', 'waitlist_not_removed')
ORDER BY 1;`;

for (const tool of ['initdb', 'pg_ctl', 'psql']) {
  if (!existsSync(exe(tool))) {
    console.error(`Cannot start: ${exe(tool)} not found. Set PG_BIN to PostgreSQL's bin folder.`);
    process.exit(2);
  }
}

const dataDir = mkdtempSync(join(tmpdir(), 'curae-spot-pg-'));
const port = String(55000 + Math.floor(Math.random() * 900));
const url = `postgresql://postgres@127.0.0.1:${port}/postgres`;
console.log(`Throwaway cluster: ${dataDir} on port ${port}`);

let failed = false;
let started = false;
let passCount = 0;

function psqlFile(file) {
  const r = spawnSync(exe('psql'), [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', file], { encoding: 'utf8' });
  const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/);
  for (const l of lines) {
    const m = l.match(/(PASS|FAIL): .*/);
    if (m) {
      console.log(`  ${m[0]}`);
      if (m[1] === 'PASS') passCount += 1;
    }
  }
  if (r.status !== 0) {
    console.error(lines.filter((l) => /ERROR|FATAL|FAIL/.test(l)).join('\n'));
    throw new Error(`${file} failed (psql exit ${r.status})`);
  }
}

try {
  execFileSync(exe('initdb'), ['-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '-D', dataDir], { stdio: 'ignore' });
  execFileSync(exe('pg_ctl'), ['-D', dataDir, '-l', join(dataDir, 'server.log'), '-w',
    '-o', `-p ${port} -c listen_addresses=127.0.0.1`, 'start'], { stdio: 'ignore' });
  started = true;

  console.log('Applying the stand-in schema and the old migrations...');
  psqlFile(join(here, 'schemaStub.sql'));
  for (const m of MIGRATIONS) psqlFile(join(root, 'supabase', 'migrations', m));

  if (process.argv.includes('--md5')) {
    console.log('Expected md5 values for the PRE-APPLY CHECK (built from the repo):');
    console.log(execFileSync(exe('psql'), [url, '-X', '-At', '-c', MD5_QUERY], { encoding: 'utf8' }));
  }

  console.log('Seeding the Dec 12 live shape, then applying the new migration...');
  psqlFile(join(here, 'liveLikeSeed.sql'));
  psqlFile(join(root, 'supabase', 'migrations', NEW_MIGRATION));

  console.log('Database cases:');
  psqlFile(join(here, 'spotNumbers.cases.sql'));

  console.log('Two signups at once:');
  const r = spawnSync(process.execPath, [join(here, 'twoSignupsAtOnce.mjs'), '--test-copy', '--psql', exe('psql'), url],
    { encoding: 'utf8' });
  for (const l of r.stdout.split(/\r?\n/)) {
    if (/^(PASS|FAIL):/.test(l)) {
      console.log(`  ${l}`);
      if (l.startsWith('PASS')) passCount += 1;
    }
  }
  if (r.status !== 0) throw new Error(`twoSignupsAtOnce failed (exit ${r.status})\n${r.stderr}`);
} catch (e) {
  failed = true;
  console.error(`FAILED: ${e.message}`);
} finally {
  if (started) {
    spawnSync(exe('pg_ctl'), ['-D', dataDir, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' });
  }
}

console.log(failed ? `Stopped after ${passCount} passing checks.` : `All ${passCount} database checks passed.`);
process.exit(failed ? 1 : 0);

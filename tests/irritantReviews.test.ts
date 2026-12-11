// Curae app issue 925: the allergen review page's pure helpers.
// Run: npx jiti tests/irritantReviews.test.ts
import {
  readReviews,
  readReview,
  safeSourceUrl,
  decisionOutcome,
  decisionError,
  sourceDateLabel,
  groupLabel,
  tierLabel,
  reasonLabel,
  checkFailedLabel,
  quoteCheckLabel,
  readChange,
  readChanges,
  undoOutcome,
  readSearch,
  readSearches,
  searchOutcomeLabel,
  NOTHING_USABLE_OUTCOMES,
  SHOWN_SEARCH_OUTCOMES,
  isServiceDown,
  SEARCH_COLUMNS,
} from '../src/lib/irritantReviews.ts';

let failed = 0;
let passed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; return; }
  failed++;
  console.log(`FAIL ${name}`, detail ?? '');
}

const good = {
  id: 'r1',
  sort_key: 'linalool',
  display_name: 'Linalool',
  reason: 'move_down',
  current_group: 'irritant',
  proposed_group: 'not_irritant',
  evidence_kind: 'study',
  source: 'A 2024 patch test study',
  source_url: 'https://contactderm.org/x',
  source_date: '2024-03-01',
  source_date_precision: 'year',
  sources: [{ group: 'irritant', source: 'Study A', url: 'https://example.org/a' }, { source: 'Bad link', url: 'javascript:alert(1)' }, 7, {}],
  status: 'pending',
  created_at: '2026-12-10T10:00:00Z',
  decided_at: null,
};

// 1. A good row reads whole.
const r = readReview(good);
check('1 good row reads', !!r && r.displayName === 'Linalool' && r.proposedGroup === 'not_irritant' && r.currentGroup === 'irritant', r);
check('1 an allergen group is off the list now (allergens are personal only)', readReview({ ...good, current_group: 'allergen' })?.currentGroup === null);
check('1 an allergen proposal drops the row', readReview({ ...good, proposed_group: 'allergen' }) === null);
check('1 sources keep the usable items only', !!r && r.sources.length === 2, r?.sources);
check('1 a source keeps its group', !!r && r.sources[0].group === 'irritant' && r.sources[1].group === null, r?.sources);

// 2. A javascript: or data: link is never a link.
check('2 javascript link dropped', safeSourceUrl('javascript:alert(1)') === null);
check('2 data link dropped', safeSourceUrl('data:text/html,hi') === null);
check('2 bare word dropped', safeSourceUrl('contactderm') === null);
check('2 https kept', safeSourceUrl('https://eur-lex.europa.eu/eli/reg/2009/1223/oj') === 'https://eur-lex.europa.eu/eli/reg/2009/1223/oj');
check('2 bad link in sources is text only', !!r && r.sources[1].url === null && r.sources[1].title === 'Bad link', r?.sources);
check('2 bad source_url dropped', readReview({ ...good, source_url: 'javascript:x' })?.sourceUrl === null);

// 3. Required fields: a row missing one is dropped and counted.
for (const k of ['id', 'reason', 'proposed_group', 'evidence_kind', 'status', 'source', 'created_at']) {
  const bad = { ...good, [k]: undefined };
  check(`3 missing ${k} drops the row`, readReview(bad) === null);
}
check('3 off-list group drops the row', readReview({ ...good, proposed_group: 'safe' }) === null);
check('3 display name falls back to the key', readReview({ ...good, display_name: '' })?.displayName === 'linalool');
const mixed = readReviews([good, { id: 'x' }, null], null);
check('3 dropped rows are counted', mixed.kind === 'loaded' && mixed.reviews.length === 1 && mixed.dropped === 2, mixed);

// 4. A failed read is never an empty list.
check('4 error is failed', readReviews(null, { message: 'permission denied' }).kind === 'failed');
check('4 non-array is failed', readReviews({}, null).kind === 'failed');
check('4 empty array is a real empty', (() => { const e = readReviews([], null); return e.kind === 'loaded' && e.reviews.length === 0 && e.dropped === 0; })());

// 5. Every answer the database function can give has its own words.
const answers = ['approved', 'declined', 'stale', 'not_pending', 'no_row'];
const msgs = new Set(answers.map((a) => decisionOutcome(a, true).message));
check('5 each answer has its own message', msgs.size === answers.length, [...msgs]);
check('5 only approved and declined are ok', answers.filter((a) => decisionOutcome(a, true).ok).join() === 'approved,declined');
check('5 an unknown answer is not ok', decisionOutcome('weird', true).ok === false && decisionOutcome(null, false).ok === false);
check('5 refused call says admin only', decisionError({ code: '42501', message: 'x' }) === 'Only admin accounts can decide reviews.');
check('5 other errors keep their message', decisionError({ code: 'PGRST', message: 'boom' }) === 'boom');

// 6. Labels.
check('6 a year-only date shows the year', sourceDateLabel('2024-01-01', 'year') === '2024');
check('6 a full date shows the day', sourceDateLabel('2024-03-05', 'day') === '2024-03-05');
check('6 no date shows nothing', sourceDateLabel(null, null) === null);
check('6 no current group says not checked', groupLabel(null) === 'Not checked');
check('6 not irritant has its words', groupLabel('not_irritant') === 'Not irritant');

// 8. The two Caution reasons need their line, and a waiting Caution its failed check.
const waiting = { ...good, reason: 'caution_waiting', proposed_group: 'irritant', current_group: 'irritant', reason_line: 'Irritates in peels above 10 percent.', check_failed: 'official_rating', current_tier: 'safe' };
const w = readReview(waiting);
check('8 a waiting Caution reads whole', !!w && w.checkFailed === 'official_rating' && w.currentTier === 'safe' && w.reasonLine === 'Irritates in peels above 10 percent.', w);
check('8 a waiting Caution without its check drops', readReview({ ...waiting, check_failed: null }) === null);
check('8 a waiting Caution without its line drops', readReview({ ...waiting, reason_line: '' }) === null);
check('8 weak evidence without its line drops', readReview({ ...waiting, reason: 'weak_evidence', check_failed: null, reason_line: null }) === null);
check('8 weak evidence with its line reads', readReview({ ...waiting, reason: 'weak_evidence', check_failed: null, evidence_kind: 'abstract' })?.evidenceKind === 'abstract');
const CHECKS = ['quote_not_found', 'one_source', 'conflict', 'official_rating', 'existing_rule', 'undone_before'];
const QUOTE_CHECKS = ['no_quote', 'stitched', 'no_answer', 'too_big', 'not_text', 'no_text', 'pdf_unreadable', 'pdf_too_long', 'not_found', 'not_checked'];
check('8 every failed check has its own words', new Set(CHECKS.map((c) => checkFailedLabel(c as never))).size === CHECKS.length && CHECKS.every((c) => !!checkFailedLabel(c as never)));
check('8 the old url check is gone', readReview({ ...waiting, check_failed: 'url_not_checked' }) === null);
check('8 each reason has its own label', new Set(['move_down', 'conflict', 'weak_evidence', 'caution_waiting'].map((x) => reasonLabel(x as never))).size === 4);

// 9. Automatic changes and Undo.
const change = { id: 'c1', token: 'glycolic acid', display_name: 'Glycolic acid', from_tier: null, to_tier: 'caution', source: 'CIR assessment of glycolic acid', source_url: 'https://www.cir-safety.org/x', source_date: '2023-01-01', reason_line: 'Irritates at peel strengths.', applied_by: 'research', status: 'applied', created_at: '2026-12-11T03:00:00Z', undone_at: null };
const c = readChange(change);
check('9 a change reads whole', !!c && c.displayName === 'Glycolic acid' && c.fromTier === null && c.status === 'applied', c);
check('9 a change without its line drops', readChange({ ...change, reason_line: '' }) === null);
check('9 a change without its source drops', readChange({ ...change, source: '' }) === null);
check('9 an off-list change status drops', readChange({ ...change, status: 'live' }) === null);
check('9 no earlier rating says so', tierLabel(null) === 'No rating');
const cr = readChanges([change, {}], null);
check('9 dropped changes are counted', cr.kind === 'loaded' && cr.changes.length === 1 && cr.dropped === 1, cr);
check('9 a failed change read is failed, not empty', readChanges(null, { message: 'x' }).kind === 'failed');
check('9 undone is ok', undoOutcome('undone').ok === true);
check('9 not_applied and unknown are not ok', undoOutcome('not_applied').ok === false && undoOutcome(7).ok === false);
const caution = ['official_rating', 'existing_rule', 'bad_answer'];
check('9 a refused Caution approval is not ok', caution.every((a) => decisionOutcome(a, true).ok === false));

// 10. The quote check (Ethan, Dec 11 2026): the quote and what the check found are shown.
const QUOTE = 'Urea at 10 percent caused mild irritation in some subjects.';
const quoted = readReview({ ...waiting, check_failed: 'quote_not_found', quote: QUOTE, quote_check: 'not_found' });
check('10 a quote failure reads with its quote and its check', !!quoted && quoted.quote === QUOTE && quoted.quoteCheck === 'not_found' && quoted.checkFailed === 'quote_not_found', quoted);
check('10 a quote failure without what the check found drops', readReview({ ...waiting, check_failed: 'quote_not_found', quote: QUOTE, quote_check: null }) === null);
check('10 an off-list quote check reads as none', readReview({ ...waiting, quote_check: 'maybe' })?.quoteCheck === null);
check('10 one source and conflict read', readReview({ ...waiting, check_failed: 'one_source' })?.checkFailed === 'one_source' && readReview({ ...waiting, check_failed: 'conflict' })?.checkFailed === 'conflict');
check('10 weak evidence can carry a quote failure', readReview({ ...waiting, reason: 'weak_evidence', check_failed: 'quote_not_found', quote_check: 'no_text' })?.quoteCheck === 'no_text');
check('10 every quote check has its own words', new Set(QUOTE_CHECKS.map((q) => quoteCheckLabel(q as never))).size === QUOTE_CHECKS.length && QUOTE_CHECKS.every((q) => !!quoteCheckLabel(q as never)));
check('10 no quote check says nothing', quoteCheckLabel(null) === null);
check('10 a source keeps its quote', readReview({ ...good, sources: [{ source: 'A', url: 'https://a.org/x', group: 'irritant', quote: QUOTE }] })?.sources[0].quote === QUOTE);
const changeQ = readChange({ ...change, quote: QUOTE, evidence: [{ group: 'irritant', kind: 'review', url: 'https://www.cir-safety.org/x', quote: QUOTE }, { group: 'irritant', kind: 'study', source: 'Study B', url: 'javascript:x', quote: 'q' }] });
const changeS = readChange({ ...change, evidence: [{ group: 'irritant', kind: 'review', source: 'CIR', url: 'https://www.cir-safety.org/x', quote: 'irritation' }, { group: 'irritant', kind: 'other', source: 'ACDS', url: 'https://www.contactderm.org/a', quote: 'irritant', role: 'support' }] });
check('round 4: a describe-only source reads as support, the deciding one does not',
  changeS !== null && changeS.evidence.length === 2 && changeS.evidence[0].support === false && changeS.evidence[1].support === true, changeS?.evidence);
check('10 a change keeps its quote and evidence', !!changeQ && changeQ.quote === QUOTE && changeQ.evidence.length === 2 && changeQ.evidence[0].quote === QUOTE, changeQ);
check('10 a bad evidence link is text only', changeQ?.evidence[1].url === null, changeQ?.evidence);
check('10 a change with no evidence reads an empty list', readChange(change)?.evidence.length === 0);

// 11. "Searched, nothing usable" (round 3): every run that found nothing, with what it searched and why.
const search = {
  id: 's1',
  display_name: 'Shea butter',
  official_name: 'Butyrospermum Parkii (Shea) Butter',
  searched_names: ['Butyrospermum Parkii (Shea) Butter', 'Shea butter', '', 7],
  outcome: 'no_sort',
  why: 'The model named 1 source: inkeedecoder.com (other) is not a kind of source that can decide.',
  created_at: '2026-12-11T09:00:00Z',
};
const rs = readSearch(search);
check('11 a search row reads', rs?.displayName === 'Shea butter' && rs?.officialName === 'Butyrospermum Parkii (Shea) Butter', rs);
check('11 only real searched names are kept', JSON.stringify(rs?.searchedNames) === '["Butyrospermum Parkii (Shea) Butter","Shea butter"]', rs?.searchedNames);
check('11 why is kept', rs?.why.startsWith('The model named 1 source'));
check('11 a sorted run is not an empty search', readSearch({ ...search, outcome: 'sorted' }) === null);
check('11 a held run is not an empty search', readSearch({ ...search, outcome: 'held' }) === null);
check('11 a row with no name drops', readSearch({ ...search, display_name: '' }) === null);
check('11 no official name reads as null', readSearch({ ...search, official_name: null })?.officialName === null);
check('11 a failed read is never an empty list', readSearches(null, { message: 'denied' }).kind === 'failed');
check('11 a non-array is a failure', readSearches('x', null).kind === 'failed');
const ss = readSearches([search, { bad: true }], null);
check('11 bad rows are counted as dropped', ss.kind === 'loaded' && ss.searches.length === 1 && ss.dropped === 1, ss);
for (const o of NOTHING_USABLE_OUTCOMES) check(`11 ${o} has a label`, searchOutcomeLabel(o).length > 0);
check('11 no official name says when it retries (quarterly, round 6)', /tries again in 3 months/.test(searchOutcomeLabel('no_official_name')));
// Round 5: a service outage is shown, marked, with the time and the service's own answer.
const down = readSearch({ ...search, outcome: 'unavailable', why: 'Search service (Serper) refused every search: HTTP 400: {"message":"Not enough credits"}' });
check('12 an outage row reads', down !== null && isServiceDown(down) && down.createdAt === '2026-12-11T09:00:00Z', down);
check('12 it keeps the service\'s own answer', down?.why.includes('HTTP 400') === true, down?.why);
check('12 it says no try was counted', /no try was counted/.test(searchOutcomeLabel('unavailable')));
check('12 a nothing-found row is not marked Service down', rs !== null && !isServiceDown(rs));
check('12 the page reads outage rows too', SHOWN_SEARCH_OUTCOMES.includes('unavailable') && NOTHING_USABLE_OUTCOMES.every((o) => SHOWN_SEARCH_OUTCOMES.includes(o)));
for (const o of SHOWN_SEARCH_OUTCOMES) check(`12 ${o} has a label`, searchOutcomeLabel(o).length > 0);
check('11 the columns read', SEARCH_COLUMNS.includes('searched_names') && SEARCH_COLUMNS.includes('official_name') && SEARCH_COLUMNS.includes('why'));

// 13. Round 6 follow-up: a below-bar run is shown with what it found; every row reads its detail.
const PM = 'https://pubmed.ncbi.nlm.nih.gov/18498456/';
const below = readSearch({
  ...search, outcome: 'below_bar', why: 'Below the Not irritant bar: strength not covered, one study only.',
  details: [
    { type: 'search', source: 'pubmed', results: 4, kept: [PM], ai_overview: false },
    { type: 'sent', url: PM, mentions_irritation: true },
    { type: 'sent', url: 'https://www.cir-safety.org/x', mentions_irritation: false },
    { type: 'model_answer', named: 1, on_a_page_we_sent: 1 },
    { type: 'model', url: PM, kind: 'study', group: 'not_irritant', strength: '20% cream', why: 'does not cover the strengths used in skincare' },
  ],
});
check('13 a below-bar row reads', below?.outcome === 'below_bar', below);
check('13 it says it is still not checked and when it retries', /fall short of the Not irritant bar/.test(searchOutcomeLabel('below_bar')) && /3 months/.test(searchOutcomeLabel('below_bar')));
check('13 what was found is listed with its strength and why', below?.found.length === 1 && below.found[0].url === PM && below.found[0].strength === '20% cream' && below.found[0].why.includes('strengths used') && below.found[0].group === 'not_irritant', below?.found);
check('13 pages sent are counted', below?.sentCount === 2, below?.sentCount);
check('13 an old row with no detail: sent count unknown, never zero', rs !== null && rs.sentCount === null && rs.found.length === 0, rs);
check('13 the page reads the detail column', SEARCH_COLUMNS.includes('details'));
check('13 below_bar is in the list the page shows', (NOTHING_USABLE_OUTCOMES as readonly string[]).includes('below_bar'));

// 7. The SQL contract the page relies on (column names and the function's answers) matches the app migration
// when it is reachable on this laptop. Skipped, and said so, when the app repo is not next to this one.
import { existsSync, readFileSync } from 'node:fs';
const MIG = 'C:/Users/Ethan/lorem-curae-app/supabase/migrations/20261210200100_irritant_sort.sql';
const ALT = process.env.CURAE_ALLERGEN_MIGRATION;
const migPath = ALT && existsSync(ALT) ? ALT : existsSync(MIG) ? MIG : null;
if (migPath) {
  const sql = readFileSync(migPath, 'utf8');
  for (const col of ['display_name', 'reason', 'current_group', 'proposed_group', 'evidence_kind', 'source_url', 'source_date_precision', 'sources', 'decided_at', 'reason_line', 'check_failed', 'current_tier', 'from_tier', 'applied_by', 'undone_at', 'quote', 'quote_check', 'evidence']) {
    check(`7 migration has column ${col}`, new RegExp(`\\n\\s+${col}\\s`).test(sql));
  }
  for (const a of [...answers, ...caution, 'undone', 'not_applied']) check(`7 migration can return ${a}`, sql.includes(`'${a}'`));
  check('7 the decision function checks is_admin', /resolve_irritant_sort_review[\s\S]{0,600}if not public\.is_admin\(\)/.test(sql));
  check('7 the undo function checks is_admin', /undo_research_tier_change[\s\S]{0,600}if not public\.is_admin\(\)/.test(sql));
  check('7 no allergen group in the migration', !/'allergen'/.test(sql));
  for (const v of [...CHECKS, ...QUOTE_CHECKS]) check(`7 migration allows ${v}`, sql.includes(`'${v}'`));
  check('7 the old url check is gone from the migration', !sql.includes("'url_not_checked'"));
  check('7 migration has the searches table', sql.includes('create table if not exists public.irritant_sort_searches'));
  for (const col of ['official_name', 'searched_names', 'outcome', 'why']) check(`7 searches has ${col}`, new RegExp(`\\n\\s+${col}\\s`).test(sql));
  for (const o of NOTHING_USABLE_OUTCOMES) check(`7 migration allows outcome ${o}`, sql.includes(`'${o}'`));
  check('7 the searches table is admin-read', /irritant_sort_searches_admin_read[\s\S]{0,200}public\.is_admin\(\)/.test(sql));
} else {
  console.log('SKIP 7: app migration not found (set CURAE_ALLERGEN_MIGRATION to its path)');
}

console.log(failed === 0 ? `ALL PASS (${passed})` : `${failed} FAILED, ${passed} passed`);
if (failed) process.exit(1);

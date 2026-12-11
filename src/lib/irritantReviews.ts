// ----------------------------------------------------------------------------
// Irritant sort reviews (Curae app issue 925, review page design B)
// ----------------------------------------------------------------------------
// An allergen is personal only (Ethan, spec change locked 2026-12-10): research
// sorts an ingredient for everyone as Irritant or Not irritant, and an Irritant
// result moves it to Caution at once when every check passes. What waits here:
//   - a move DOWN (Irritant to Not irritant), or sources that disagree;
//   - weak evidence (one case report, an abstract, a source calling reactions
//     rare, EWG) calling it an irritant: nothing changed;
//   - an Irritant whose automatic Caution failed a check (check_failed): its
//     quote was not on its page (quote_check says why), one study only, a
//     source saying Not irritant, an official rating, a hand-vetted row, or an
//     earlier Undo.
// The Automatic tab lists every automatic Caution (research_tier_changes) with
// Undo. The page reads both tables straight from the browser with the signed-in
// session: row-level security lets only an admin_users member see any row, and
// Approve / Decline / Undo go through resolve_irritant_sort_review and
// undo_research_tier_change, which check is_admin() themselves on every call.
// Nothing here is trusted for access; the database decides.
// ----------------------------------------------------------------------------

export const REVIEW_COLUMNS =
  'id, sort_key, display_name, reason, current_group, proposed_group, evidence_kind, source, source_url, ' +
  'source_date, source_date_precision, sources, reason_line, quote, quote_check, check_failed, current_tier, status, ' +
  'created_at, decided_at';

export const CHANGE_COLUMNS =
  'id, token, display_name, from_tier, to_tier, source, source_url, source_date, reason_line, quote, evidence, ' +
  'applied_by, status, created_at, undone_at';

export type SortGroup = 'irritant' | 'not_irritant';
export type ReviewStatus = 'pending' | 'approved' | 'declined' | 'stale';
export type ReviewReason = 'move_down' | 'conflict' | 'weak_evidence' | 'caution_waiting';
export type EvidenceKind = 'regulator' | 'review' | 'study' | 'case_report' | 'abstract' | 'other';
export type CheckFailed =
  | 'quote_not_found'
  | 'one_source'
  | 'conflict'
  | 'official_rating'
  | 'existing_rule'
  | 'undone_before';
// What the quote check found on the source page (ingredient-research quoteCheck.ts).
export type QuoteCheck =
  | 'no_quote'
  | 'stitched'
  | 'no_answer'
  | 'too_big'
  | 'not_text'
  | 'no_text'
  | 'pdf_unreadable'
  | 'pdf_too_long'
  | 'not_found'
  | 'not_checked';
export type Tier = 'safe' | 'caution' | 'avoid';

export interface ReviewSource {
  title: string;
  url: string | null;
  /** The group this one source supports, when it says. */
  group: SortGroup | null;
  /** The exact sentence quoted from it, when research gave one. */
  quote: string | null;
  /** A describe-only source (contactderm.org, round 4): shown as support, never what decided it. */
  support: boolean;
}

export interface IrritantReview {
  id: string;
  displayName: string;
  reason: ReviewReason;
  currentGroup: SortGroup | null;
  proposedGroup: SortGroup;
  evidenceKind: EvidenceKind;
  source: string;
  sourceUrl: string | null;
  sourceDate: string | null;
  sourceDatePrecision: 'day' | 'year' | null;
  sources: ReviewSource[];
  /** Why it irritates (how it is used, strength); on the two Caution reasons. */
  reasonLine: string | null;
  /** The exact sentence research quoted from the cited source. */
  quote: string | null;
  /** What the quote check found; null when it was not checked. */
  quoteCheck: QuoteCheck | null;
  checkFailed: CheckFailed | null;
  currentTier: Tier | null;
  status: ReviewStatus;
  createdAt: string;
  decidedAt: string | null;
}

export interface TierChange {
  id: string;
  displayName: string;
  fromTier: Tier | null;
  source: string;
  sourceUrl: string | null;
  sourceDate: string | null;
  reasonLine: string;
  quote: string | null;
  /** The quote-checked sources the change was decided on. */
  evidence: ReviewSource[];
  appliedBy: 'research' | 'founder_review';
  status: 'applied' | 'undone' | 'removed_by_review';
  createdAt: string;
  undoneAt: string | null;
}

export type ReviewsRead =
  | { kind: 'loaded'; reviews: IrritantReview[]; dropped: number }
  | { kind: 'failed'; message: string };

export type ChangesRead =
  | { kind: 'loaded'; changes: TierChange[]; dropped: number }
  | { kind: 'failed'; message: string };

const GROUPS: readonly string[] = ['irritant', 'not_irritant'];
const STATUSES: readonly string[] = ['pending', 'approved', 'declined', 'stale'];
const REASONS: readonly string[] = ['move_down', 'conflict', 'weak_evidence', 'caution_waiting'];
const KINDS: readonly string[] = ['regulator', 'review', 'study', 'case_report', 'abstract', 'other'];
const CHECKS: readonly string[] = ['quote_not_found', 'one_source', 'conflict', 'official_rating', 'existing_rule', 'undone_before'];
const QUOTE_CHECKS: readonly string[] = [
  'no_quote',
  'stitched',
  'no_answer',
  'too_big',
  'not_text',
  'no_text',
  'pdf_unreadable',
  'pdf_too_long',
  'not_found',
  'not_checked',
];
const TIERS: readonly string[] = ['safe', 'caution', 'avoid'];
const CHANGE_STATUSES: readonly string[] = ['applied', 'undone', 'removed_by_review'];

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

function oneOf<T extends string>(v: unknown, list: readonly string[]): T | null {
  return typeof v === 'string' && list.includes(v) ? (v as T) : null;
}

// A link that came from research output is only ever rendered as http(s).
// Anything else (javascript:, data:, a bare word) is shown as text, never a link.
export function safeSourceUrl(url: unknown): string | null {
  const s = str(url);
  if (!s) return null;
  try {
    const u = new URL(s.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function readSources(v: unknown): ReviewSource[] {
  if (!Array.isArray(v)) return [];
  const out: ReviewSource[] = [];
  for (const s of v) {
    if (!s || typeof s !== 'object') continue;
    const r = s as Record<string, unknown>;
    const title = str(r.title) ?? str(r.source) ?? str(r.name);
    const url = safeSourceUrl(r.url);
    if (!title && !url) continue;
    out.push({ title: title ?? url ?? '', url, group: oneOf<SortGroup>(r.group, GROUPS), quote: str(r.quote), support: r.role === 'support' });
  }
  return out;
}

// One row from the database -> a review, or null when a required field is
// missing or off the list. Dropped rows are counted so the page can say so
// instead of looking complete.
export function readReview(row: unknown): IrritantReview | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const id = str(r.id);
  const displayName = str(r.display_name) ?? str(r.sort_key);
  const reason = oneOf<ReviewReason>(r.reason, REASONS);
  const proposed = oneOf<SortGroup>(r.proposed_group, GROUPS);
  const kind = oneOf<EvidenceKind>(r.evidence_kind, KINDS);
  const status = oneOf<ReviewStatus>(r.status, STATUSES);
  const source = str(r.source);
  const createdAt = str(r.created_at);
  if (!id || !displayName || !reason || !proposed || !kind || !status || !source || !createdAt) return null;
  const checkFailed = oneOf<CheckFailed>(r.check_failed, CHECKS);
  // A Caution item without its check, or either Caution reason without its line, is not shown as complete.
  if (reason === 'caution_waiting' && !checkFailed) return null;
  const quoteCheck = oneOf<QuoteCheck>(r.quote_check, QUOTE_CHECKS);
  // A quote failure without what the check found is not shown as complete.
  if (checkFailed === 'quote_not_found' && !quoteCheck) return null;
  if ((reason === 'caution_waiting' || reason === 'weak_evidence') && !str(r.reason_line)) return null;
  return {
    id,
    displayName,
    reason,
    currentGroup: oneOf<SortGroup>(r.current_group, GROUPS),
    proposedGroup: proposed,
    evidenceKind: kind,
    source,
    sourceUrl: safeSourceUrl(r.source_url),
    sourceDate: str(r.source_date),
    sourceDatePrecision: r.source_date_precision === 'day' || r.source_date_precision === 'year' ? r.source_date_precision : null,
    sources: readSources(r.sources),
    reasonLine: str(r.reason_line),
    quote: str(r.quote),
    quoteCheck,
    checkFailed,
    currentTier: oneOf<Tier>(r.current_tier, TIERS),
    status,
    createdAt,
    decidedAt: str(r.decided_at),
  };
}

// A failed read is never an empty list: the page shows an error, not
// "Nothing waiting".
export function readReviews(data: unknown, error: { message?: string } | null): ReviewsRead {
  if (error) return { kind: 'failed', message: error.message || 'Could not load reviews' };
  if (!Array.isArray(data)) return { kind: 'failed', message: 'Could not load reviews' };
  const reviews: IrritantReview[] = [];
  for (const row of data) {
    const r = readReview(row);
    if (r) reviews.push(r);
  }
  return { kind: 'loaded', reviews, dropped: data.length - reviews.length };
}

export function readChange(row: unknown): TierChange | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const id = str(r.id);
  const displayName = str(r.display_name) ?? str(r.token);
  const source = str(r.source);
  const reasonLine = str(r.reason_line);
  const appliedBy = r.applied_by === 'research' || r.applied_by === 'founder_review' ? r.applied_by : null;
  const status = oneOf<TierChange['status']>(r.status, CHANGE_STATUSES);
  const createdAt = str(r.created_at);
  if (!id || !displayName || !source || !reasonLine || !appliedBy || !status || !createdAt) return null;
  return {
    id,
    displayName,
    fromTier: oneOf<Tier>(r.from_tier, TIERS),
    source,
    sourceUrl: safeSourceUrl(r.source_url),
    sourceDate: str(r.source_date),
    reasonLine,
    quote: str(r.quote),
    evidence: readSources(r.evidence),
    appliedBy,
    status,
    createdAt,
    undoneAt: str(r.undone_at),
  };
}

export function readChanges(data: unknown, error: { message?: string } | null): ChangesRead {
  if (error) return { kind: 'failed', message: error.message || 'Could not load automatic changes' };
  if (!Array.isArray(data)) return { kind: 'failed', message: 'Could not load automatic changes' };
  const changes: TierChange[] = [];
  for (const row of data) {
    const c = readChange(row);
    if (c) changes.push(c);
  }
  return { kind: 'loaded', changes, dropped: data.length - changes.length };
}

// "Searched, nothing usable" (Ethan, Dec 11 2026, round 3): one row per research run that found nothing that
// counted, with the official name and every name it searched, and why. Read from irritant_sort_searches; shown
// outside Waiting, nothing to decide.
export const SEARCH_COLUMNS =
  'id, display_name, official_name, searched_names, outcome, why, details, created_at';
export const NOTHING_USABLE_OUTCOMES = [
  'no_sort',
  // Round 6 follow-up: sources were found but fell short of the Not irritant bar. Still a try; shown with what was found.
  'below_bar',
  'no_results',
  'no_allowed_sources',
  'unparseable',
  'no_verifiable_sources',
  'no_official_name',
] as const;
// Round 5: a run that stopped because a service we use (search, name lookup, the model) failed. It counts no try,
// and is shown in the same list, marked "Service down", with the time and the service's own answer (`why`).
export const SHOWN_SEARCH_OUTCOMES = [...NOTHING_USABLE_OUTCOMES, 'unavailable'] as const;
export type NothingUsableOutcome = (typeof SHOWN_SEARCH_OUTCOMES)[number];

export function isServiceDown(s: { outcome: NothingUsableOutcome }): boolean {
  return s.outcome === 'unavailable';
}

/** A source the model named, as the run recorded it (details type 'model'), with why it did or did not count. */
export interface FoundSource {
  url: string;
  group: SortGroup | null;
  kind: string;
  strength: string;
  why: string;
}

export interface EmptySearch {
  id: string;
  displayName: string;
  officialName: string | null;
  searchedNames: string[];
  outcome: NothingUsableOutcome;
  why: string;
  createdAt: string;
  /** What the run found (round 6 follow-up): the sources the model named, and how many pages it was sent. */
  found: FoundSource[];
  sentCount: number | null;
}

function readFound(details: unknown): { found: FoundSource[]; sentCount: number | null } {
  if (!Array.isArray(details)) return { found: [], sentCount: null };
  const found: FoundSource[] = [];
  let sent = 0;
  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    const e = d as Record<string, unknown>;
    if (e.type === 'sent') sent += 1;
    const url = str(e.url);
    if (e.type !== 'model' || !url) continue;
    found.push({ url, group: oneOf<SortGroup>(e.group, GROUPS), kind: str(e.kind) ?? 'other', strength: str(e.strength) ?? '', why: str(e.why) ?? '' });
  }
  // Rows written before the detail existed carry no 'sent' entries: unknown, never zero.
  const hasSearches = details.some((d) => d && typeof d === 'object' && (d as { type?: unknown }).type === 'search');
  return { found, sentCount: hasSearches ? sent : null };
}

export type SearchesRead =
  | { kind: 'loaded'; searches: EmptySearch[]; dropped: number }
  | { kind: 'failed'; message: string };

export function readSearch(row: unknown): EmptySearch | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const id = str(r.id);
  const displayName = str(r.display_name);
  const outcome = oneOf<NothingUsableOutcome>(r.outcome, SHOWN_SEARCH_OUTCOMES);
  const createdAt = str(r.created_at);
  if (!id || !displayName || !outcome || !createdAt) return null;
  const names = Array.isArray(r.searched_names)
    ? r.searched_names.filter((n): n is string => typeof n === 'string' && n.trim() !== '')
    : [];
  return {
    id,
    displayName,
    officialName: str(r.official_name),
    searchedNames: names,
    outcome,
    why: typeof r.why === 'string' ? r.why.trim() : '',
    createdAt,
    ...readFound(r.details),
  };
}

// A failed read is an error on the page, never "No empty searches".
export function readSearches(data: unknown, error: { message?: string } | null): SearchesRead {
  if (error) return { kind: 'failed', message: error.message || 'Could not load searches' };
  if (!Array.isArray(data)) return { kind: 'failed', message: 'Could not load searches' };
  const searches: EmptySearch[] = [];
  for (const row of data) {
    const s = readSearch(row);
    if (s) searches.push(s);
  }
  return { kind: 'loaded', searches, dropped: data.length - searches.length };
}

export function searchOutcomeLabel(o: NothingUsableOutcome): string {
  switch (o) {
    case 'no_sort':
      return 'Nothing in the results could sort it.';
    case 'no_results':
      return 'The searches found nothing.';
    case 'no_allowed_sources':
      return 'Nothing came from an approved source.';
    case 'unparseable':
      return 'The answer could not be read.';
    case 'no_verifiable_sources':
      return 'No source could be confirmed.';
    case 'below_bar':
      return 'Sources were found, but they fall short of the Not irritant bar. It stays Not checked and tries again in 3 months.';
    case 'no_official_name':
      return 'No official name was found, so nothing was searched. It tries again in 3 months.';
    case 'unavailable':
      return 'Service down: a service research uses did not answer, so no try was counted.';
  }
}

export const GROUP_LABEL: Record<SortGroup, string> = {
  irritant: 'Irritant',
  not_irritant: 'Not irritant',
};

export function groupLabel(g: SortGroup | null): string {
  return g ? GROUP_LABEL[g] : 'Not checked';
}

export function tierLabel(t: Tier | null): string {
  if (t === 'safe') return 'Safe';
  if (t === 'caution') return 'Caution';
  if (t === 'avoid') return 'Avoid';
  return 'No rating';
}

export function reasonLabel(r: ReviewReason): string {
  switch (r) {
    case 'move_down':
      return 'Would move down';
    case 'conflict':
      return 'Sources disagree';
    case 'weak_evidence':
      return 'Weak evidence only';
    case 'caution_waiting':
      return 'Caution waiting';
  }
}

export function checkFailedLabel(c: CheckFailed | null): string | null {
  switch (c) {
    case 'quote_not_found':
      return 'The sentence research quoted could not be found on its source page.';
    case 'one_source':
      return 'Only one study backs it, with no review or regulator to confirm it.';
    case 'conflict':
      return 'Another source that can decide says it is not an irritant.';
    case 'official_rating':
      return 'An official list already sets its rating, so research never overrides it.';
    case 'existing_rule':
      return 'A hand-vetted rating already exists for this exact name.';
    case 'undone_before':
      return 'You undid an automatic Caution for it before.';
    default:
      return null;
  }
}

export function quoteCheckLabel(q: QuoteCheck | null): string | null {
  switch (q) {
    case 'no_quote':
      return 'Research gave no usable quote.';
    case 'stitched':
      return 'The quote was pieced together with "...".';
    case 'no_answer':
      return 'The source page did not load.';
    case 'too_big':
      return 'The source page was over the size limit.';
    case 'not_text':
      return 'The source was not a web page or a PDF.';
    case 'no_text':
      return 'The PDF has no text in it (a scanned image).';
    case 'pdf_unreadable':
      return 'The PDF could not be opened.';
    case 'pdf_too_long':
      return 'The PDF was too long to read in time.';
    case 'not_found':
      return 'The quote is not on the page.';
    case 'not_checked':
      return 'More sources came back than are checked in one run.';
    default:
      return null;
  }
}

export function evidenceLabel(k: EvidenceKind): string {
  switch (k) {
    case 'regulator':
      return 'Regulator';
    case 'review':
      return 'Review';
    case 'study':
      return 'Study';
    case 'case_report':
      return 'Case report';
    case 'abstract':
      return 'Abstract';
    case 'other':
      return 'Other';
  }
}

export function sourceDateLabel(date: string | null, precision: 'day' | 'year' | null): string | null {
  if (!date) return null;
  return precision === 'year' ? date.slice(0, 4) : date;
}

// What each answer from resolve_irritant_sort_review means, in plain words.
export type DecisionOutcome = { ok: boolean; message: string };

export function decisionOutcome(result: unknown, approve: boolean): DecisionOutcome {
  switch (result) {
    case 'approved':
      return { ok: true, message: 'Approved. The change is live.' };
    case 'declined':
      return { ok: true, message: 'Declined. Nothing changed.' };
    case 'stale':
      return { ok: false, message: 'The sort changed after this review was filed, so it was not applied. It is now marked stale.' };
    case 'not_pending':
      return { ok: false, message: 'This review was already decided. Refresh to see its result.' };
    case 'no_row':
      return { ok: false, message: 'The ingredient row is gone, so nothing was applied.' };
    case 'official_rating':
      return { ok: false, message: 'An official list sets this rating, so Caution was not applied. It stays waiting.' };
    case 'existing_rule':
      return { ok: false, message: 'A hand-vetted rating exists for this exact name, so Caution was not applied. It stays waiting.' };
    case 'bad_answer':
    case 'bad_name':
      return { ok: false, message: 'This item is missing its source or name, so nothing was applied.' };
    default:
      return { ok: false, message: approve ? 'Approve did not go through.' : 'Decline did not go through.' };
  }
}

export function undoOutcome(result: unknown): DecisionOutcome {
  if (result === 'undone') return { ok: true, message: 'Undone. The rating is back to what it was, and research will not apply it again by itself.' };
  if (result === 'not_applied') return { ok: false, message: 'This change was already undone or removed. Refresh to see it.' };
  return { ok: false, message: 'Undo did not go through.' };
}

// A refused call (not an admin) arrives as a database error with code 42501.
export function decisionError(error: { code?: string; message?: string }): string {
  if (error.code === '42501') return 'Only admin accounts can decide reviews.';
  return error.message || 'The decision did not go through.';
}

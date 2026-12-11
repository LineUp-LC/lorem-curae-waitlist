import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../../../lib/supabase';
import { Modal, Button, Badge } from '../components/ui';
import {
  REVIEW_COLUMNS,
  CHANGE_COLUMNS,
  SEARCH_COLUMNS,
  SHOWN_SEARCH_OUTCOMES,
  isServiceDown,
  readReviews,
  readChanges,
  readSearches,
  searchOutcomeLabel,
  type SearchesRead,
  decisionOutcome,
  undoOutcome,
  decisionError,
  groupLabel,
  tierLabel,
  reasonLabel,
  checkFailedLabel,
  quoteCheckLabel,
  evidenceLabel,
  sourceDateLabel,
  type IrritantReview,
  type TierChange,
  type ReviewsRead,
  type ChangesRead,
  type DecisionOutcome,
} from '../../../lib/irritantReviews';

// ============================================================================
// Irritant reviews (App side). Design B: a compact list; a tapped row opens a
// sheet with the source, its link and the actions.
//   Waiting:   what waits for Ethan (Approve / Decline).
//   Automatic: every automatic Caution, with Undo.
//   Decided:   reviews already decided.
// Access: row-level security shows rows to admin accounts only, and every
// action runs through a database function that checks is_admin().
// ============================================================================

type Tab = 'pending' | 'automatic' | 'decided';

const TAB_LABEL: Record<Tab, string> = { pending: 'Waiting', automatic: 'Automatic', decided: 'Decided' };

function formatDate(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const STATUS_VARIANT = {
  pending: 'warning',
  approved: 'success',
  declined: 'default',
  stale: 'info',
} as const;

const CHANGE_VARIANT = {
  applied: 'success',
  undone: 'default',
  removed_by_review: 'info',
} as const;

const CHANGE_STATUS_LABEL = { applied: 'live', undone: 'undone', removed_by_review: 'removed' } as const;

function summary(r: IrritantReview): string {
  if (r.reason === 'caution_waiting') return `Irritant, ${tierLabel(r.currentTier)} to Caution · ${reasonLabel(r.reason)}`;
  return `${groupLabel(r.currentGroup)} to ${groupLabel(r.proposedGroup)} · ${reasonLabel(r.reason)}`;
}

function SourceLink({ url }: { url: string | null }) {
  return url ? (
    <a href={url} target="_blank" rel="noopener noreferrer" className="text-forest-700 dark:text-forest-400 underline underline-offset-2">
      {url}
    </a>
  ) : (
    <span className="text-sage-500">No usable link</span>
  );
}

export default function IrritantReviewsPage() {
  const [tab, setTab] = useState<Tab>('pending');
  const [read, setRead] = useState<ReviewsRead | null>(null);
  const [changes, setChanges] = useState<ChangesRead | null>(null);
  const [searches, setSearches] = useState<SearchesRead | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<IrritantReview | null>(null);
  const [openChange, setOpenChange] = useState<TierChange | null>(null);
  const [deciding, setDeciding] = useState<'approve' | 'decline' | 'undo' | null>(null);
  const [outcome, setOutcome] = useState<DecisionOutcome | null>(null);

  const load = useCallback(async (which: Tab) => {
    setLoading(true);
    if (which === 'automatic') {
      const { data, error } = await supabase
        .from('research_tier_changes')
        .select(CHANGE_COLUMNS)
        .order('created_at', { ascending: false })
        .limit(200);
      setChanges(readChanges(data, error));
    } else {
      const q = supabase.from('irritant_sort_reviews').select(REVIEW_COLUMNS);
      const { data, error } =
        which === 'pending'
          ? await q.eq('status', 'pending').order('created_at', { ascending: true }).limit(200)
          : await q.neq('status', 'pending').order('decided_at', { ascending: false }).limit(100);
      setRead(readReviews(data, error));
      if (which === 'pending') {
        // The quiet list under Waiting: recent research runs that found nothing usable (round 3), and runs a
        // service outage stopped (round 5, marked Service down).
        const s = await supabase
          .from('irritant_sort_searches')
          .select(SEARCH_COLUMNS)
          .in('outcome', [...SHOWN_SEARCH_OUTCOMES])
          .order('created_at', { ascending: false })
          .limit(50);
        setSearches(readSearches(s.data, s.error));
      }
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load(tab);
  }, [tab, load]);

  const decide = async (review: IrritantReview, approve: boolean) => {
    setDeciding(approve ? 'approve' : 'decline');
    setOutcome(null);
    const { data, error } = await supabase.rpc('resolve_irritant_sort_review', {
      p_review_id: review.id,
      p_approve: approve,
    });
    setDeciding(null);
    if (error) {
      setOutcome({ ok: false, message: decisionError(error) });
      return;
    }
    setOutcome(decisionOutcome(data, approve));
    void load(tab);
  };

  const undo = async (change: TierChange) => {
    setDeciding('undo');
    setOutcome(null);
    const { data, error } = await supabase.rpc('undo_research_tier_change', { p_change_id: change.id });
    setDeciding(null);
    if (error) {
      setOutcome({ ok: false, message: decisionError(error) });
      return;
    }
    setOutcome(undoOutcome(data));
    void load(tab);
  };

  const closeSheet = () => {
    if (deciding) return;
    setOpen(null);
    setOpenChange(null);
    setOutcome(null);
  };

  const current = tab === 'automatic' ? changes : read;
  const reviews = read?.kind === 'loaded' ? read.reviews : [];
  const changeRows = changes?.kind === 'loaded' ? changes.changes : [];
  const empty = tab === 'automatic' ? changeRows.length === 0 : reviews.length === 0;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold text-sage-900 dark:text-sage-50">Irritant reviews</h1>
          <p className="mt-1 text-sage-500 dark:text-sage-400">
            Research sorts each ingredient for everyone as Irritant or Not irritant. An Irritant moves to Caution by itself when every check passes; anything else waits here.
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={() => void load(tab)} loading={loading}>
          Refresh
        </Button>
      </div>

      <div className="flex gap-2" role="tablist">
        {(['pending', 'automatic', 'decided'] as Tab[]).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`px-3 py-1.5 text-sm font-medium rounded-lg transition-colors ${
              tab === t
                ? 'bg-forest-50 text-forest-700 dark:bg-forest-900/30 dark:text-forest-400'
                : 'text-sage-600 hover:bg-sage-50 dark:text-sage-300 dark:hover:bg-sage-700/50'
            }`}
          >
            {TAB_LABEL[t]}
          </button>
        ))}
      </div>

      {current?.kind === 'failed' && (
        <div className="bg-coral-50 border border-coral-100 rounded-lg p-4 text-coral-700 text-sm">
          Could not load: {current.message}. This is not the same as nothing waiting.
        </div>
      )}
      {current?.kind === 'loaded' && current.dropped > 0 && (
        <div className="bg-amber-50 border border-amber-100 rounded-lg p-3 text-amber-700 text-sm">
          {current.dropped} {current.dropped === 1 ? 'row' : 'rows'} could not be read and {current.dropped === 1 ? 'is' : 'are'} not shown.
        </div>
      )}

      <div className="bg-white dark:bg-sage-800 rounded-xl border border-sage-100 dark:border-sage-700 overflow-hidden">
        {loading && !current ? (
          <div className="p-8 flex justify-center">
            <div className="w-6 h-6 border-2 border-sage-300 border-t-sage-600 rounded-full animate-spin" />
          </div>
        ) : current?.kind === 'loaded' && empty ? (
          <div className="p-8 text-center text-sage-500 text-sm">
            {tab === 'pending' ? 'Nothing waiting for you.' : tab === 'automatic' ? 'No automatic changes yet.' : 'No decided reviews yet.'}
          </div>
        ) : tab === 'automatic' ? (
          <ul className="divide-y divide-sage-100 dark:divide-sage-700">
            {changeRows.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => { setOutcome(null); setOpenChange(c); }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-sage-50 dark:hover:bg-sage-700/50 transition-colors"
                >
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-sage-800 dark:text-sage-100 truncate">{c.displayName}</p>
                    <p className="text-xs text-sage-500 dark:text-sage-400 truncate">
                      {tierLabel(c.fromTier)} to Caution · {formatDate(c.createdAt)}
                    </p>
                  </div>
                  <Badge variant={CHANGE_VARIANT[c.status]} size="sm">{CHANGE_STATUS_LABEL[c.status]}</Badge>
                  <svg className="w-4 h-4 text-sage-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="divide-y divide-sage-100 dark:divide-sage-700">
            {reviews.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => { setOutcome(null); setOpen(r); }}
                  className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-sage-50 dark:hover:bg-sage-700/50 transition-colors"
                >
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-sage-800 dark:text-sage-100 truncate">{r.displayName}</p>
                    <p className="text-xs text-sage-500 dark:text-sage-400 truncate">{summary(r)}</p>
                  </div>
                  {tab === 'decided' ? (
                    <Badge variant={STATUS_VARIANT[r.status]} size="sm">{r.status}</Badge>
                  ) : (
                    <span className="text-xs text-sage-400 whitespace-nowrap">{formatDate(r.createdAt)}</span>
                  )}
                  <svg className="w-4 h-4 text-sage-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {tab === 'pending' && searches && (
        <section aria-labelledby="empty-searches" className="space-y-2">
          <h2 id="empty-searches" className="text-sm font-medium text-sage-600 dark:text-sage-300">
            Searched, nothing usable
          </h2>
          <p className="text-xs text-sage-500 dark:text-sage-400">
            Research runs that found nothing that counts, and runs a service outage stopped (marked Service down, with the service's own answer; no try counted). Below the bar means sources were found but fell short of the Not irritant bar; what was found is listed under it. Nothing to decide here; each name stays Not checked and is retried every 3 months, up to 3 tries.
          </p>
          {searches.kind === 'failed' ? (
            <p className="text-xs text-coral-700">Could not load: {searches.message}. This is not the same as none.</p>
          ) : searches.searches.length === 0 ? (
            <p className="text-xs text-sage-500">No empty searches.</p>
          ) : (
            <ul className="divide-y divide-sage-100 dark:divide-sage-700 rounded-xl border border-sage-100 dark:border-sage-700">
              {searches.searches.map((s) => (
                <li key={s.id} className="px-4 py-2.5 text-xs text-sage-600 dark:text-sage-300 space-y-0.5">
                  <p className="flex justify-between gap-3">
                    <span className="font-medium text-sage-700 dark:text-sage-200">
                      {isServiceDown(s) && <span className="text-amber-700 dark:text-amber-400">Service down: </span>}
                      {s.displayName}
                      {s.officialName && s.officialName.toLowerCase() !== s.displayName.toLowerCase() ? ` (${s.officialName})` : ''}
                    </span>
                    <span className="text-sage-400 whitespace-nowrap">{formatDate(s.createdAt)}</span>
                  </p>
                  <p>Searched: {s.searchedNames.length ? s.searchedNames.join(' | ') : 'nothing'}</p>
                  <p>{searchOutcomeLabel(s.outcome)}{s.why && s.why !== s.outcome ? ` ${s.why}` : ''}</p>
                  {s.sentCount !== null && (
                    <p className="text-sage-500 dark:text-sage-400">
                      Pages sent to the model: {s.sentCount}. Sources it named: {s.found.length}.
                    </p>
                  )}
                  {s.found.length > 0 && (
                    <ul className="pl-3 space-y-0.5">
                      {s.found.map((f) => (
                        <li key={f.url}>
                          <a href={f.url} target="_blank" rel="noreferrer" className="underline break-all">{f.url}</a>
                          {` (${f.kind.replace('_', ' ')}, ${groupLabel(f.group)}${f.strength ? `, ${f.strength}` : ''})`}
                          {f.why ? `: ${f.why}` : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
          {searches.kind === 'loaded' && searches.dropped > 0 && (
            <p className="text-xs text-amber-700">{searches.dropped} could not be read and are not shown.</p>
          )}
        </section>
      )}

      <Modal
        isOpen={open !== null}
        onClose={closeSheet}
        title={open?.displayName}
        description={open ? summary(open) : undefined}
        size="lg"
        footer={
          open && open.status === 'pending' && !outcome?.ok ? (
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => void decide(open, false)} loading={deciding === 'decline'} disabled={deciding !== null}>
                Decline
              </Button>
              <Button variant="primary" onClick={() => void decide(open, true)} loading={deciding === 'approve'} disabled={deciding !== null}>
                Approve
              </Button>
            </div>
          ) : (
            <div className="flex justify-end">
              <Button variant="secondary" onClick={closeSheet}>Close</Button>
            </div>
          )
        }
      >
        {open && (
          <div className="space-y-4 text-sm">
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-2">
              <dt className="text-sage-500">Now</dt>
              <dd className="text-sage-800 dark:text-sage-100">
                {groupLabel(open.currentGroup)}
                {open.reason === 'caution_waiting' && `, rated ${tierLabel(open.currentTier)}`}
              </dd>
              <dt className="text-sage-500">Proposed</dt>
              <dd className="text-sage-800 dark:text-sage-100">
                {open.reason === 'caution_waiting' ? 'Caution' : groupLabel(open.proposedGroup)}
                {open.reason === 'weak_evidence' && ', then Caution'}
              </dd>
              {open.reasonLine && (
                <>
                  <dt className="text-sage-500">Why it irritates</dt>
                  <dd className="text-sage-800 dark:text-sage-100">{open.reasonLine}</dd>
                </>
              )}
              {open.checkFailed && (
                <>
                  <dt className="text-sage-500">Not applied because</dt>
                  <dd className="text-sage-800 dark:text-sage-100">{checkFailedLabel(open.checkFailed)}</dd>
                </>
              )}
              {open.quote && (
                <>
                  <dt className="text-sage-500">Quote</dt>
                  <dd className="text-sage-800 dark:text-sage-100">“{open.quote}”</dd>
                </>
              )}
              {open.quoteCheck && (
                <>
                  <dt className="text-sage-500">Quote check</dt>
                  <dd className="text-sage-800 dark:text-sage-100">{quoteCheckLabel(open.quoteCheck)}</dd>
                </>
              )}
              <dt className="text-sage-500">Evidence</dt>
              <dd className="text-sage-800 dark:text-sage-100">{evidenceLabel(open.evidenceKind)}</dd>
              <dt className="text-sage-500">Source</dt>
              <dd className="text-sage-800 dark:text-sage-100">
                {open.source}
                {sourceDateLabel(open.sourceDate, open.sourceDatePrecision) && (
                  <span className="text-sage-500"> ({sourceDateLabel(open.sourceDate, open.sourceDatePrecision)})</span>
                )}
              </dd>
              <dt className="text-sage-500">Link</dt>
              <dd className="break-all"><SourceLink url={open.sourceUrl} /></dd>
              <dt className="text-sage-500">Filed</dt>
              <dd className="text-sage-800 dark:text-sage-100">{formatDate(open.createdAt)}</dd>
              {open.decidedAt && (
                <>
                  <dt className="text-sage-500">Decided</dt>
                  <dd className="text-sage-800 dark:text-sage-100">{formatDate(open.decidedAt)} ({open.status})</dd>
                </>
              )}
            </dl>

            {open.sources.length > 1 && (
              <div>
                <p className="text-sage-500 mb-1">All sources in this answer</p>
                <ul className="space-y-1">
                  {open.sources.map((s, i) => (
                    <li key={i} className="text-sage-800 dark:text-sage-100">
                      {s.group && <span className="text-sage-500">{groupLabel(s.group)}{s.support ? ', support only' : ''}: </span>}
                      {s.url ? (
                        <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-forest-700 dark:text-forest-400 underline underline-offset-2 break-all">
                          {s.title}
                        </a>
                      ) : (
                        s.title
                      )}
                      {s.quote && <span className="block text-sage-500">“{s.quote}”</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {open.status === 'pending' && open.reason === 'conflict' && (
              <p className="text-sage-500">
                The sources disagree, so Irritant already applies. Approve records it with this source as the decision; Decline marks it seen and leaves the sort as it is now.
              </p>
            )}
            {open.status === 'pending' && open.checkFailed === 'quote_not_found' && (
              <p className="text-sage-500">Approve applies Caution even though the quote was not found, so open the link and check the sentence first.</p>
            )}
            {open.status === 'pending' && open.reason === 'move_down' && open.proposedGroup === 'not_irritant' && (
              <p className="text-sage-500">Approve makes it Not irritant for everyone and removes any automatic Caution it caused.</p>
            )}

            {outcome && (
              <div className={`rounded-lg p-3 ${outcome.ok ? 'bg-forest-50 text-forest-700' : 'bg-coral-50 text-coral-700'}`} role="status">
                {outcome.message}
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        isOpen={openChange !== null}
        onClose={closeSheet}
        title={openChange?.displayName}
        description={openChange ? `${tierLabel(openChange.fromTier)} to Caution · ${CHANGE_STATUS_LABEL[openChange.status]}` : undefined}
        size="lg"
        footer={
          openChange && openChange.status === 'applied' && !outcome?.ok ? (
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={closeSheet} disabled={deciding !== null}>Close</Button>
              <Button variant="primary" onClick={() => void undo(openChange)} loading={deciding === 'undo'} disabled={deciding !== null}>
                Undo
              </Button>
            </div>
          ) : (
            <div className="flex justify-end">
              <Button variant="secondary" onClick={closeSheet}>Close</Button>
            </div>
          )
        }
      >
        {openChange && (
          <div className="space-y-4 text-sm">
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-2">
              <dt className="text-sage-500">Before</dt>
              <dd className="text-sage-800 dark:text-sage-100">{tierLabel(openChange.fromTier)}</dd>
              <dt className="text-sage-500">Now</dt>
              <dd className="text-sage-800 dark:text-sage-100">{openChange.status === 'applied' ? 'Caution' : tierLabel(openChange.fromTier)}</dd>
              <dt className="text-sage-500">Why it irritates</dt>
              <dd className="text-sage-800 dark:text-sage-100">{openChange.reasonLine}</dd>
              {openChange.quote && (
                <>
                  <dt className="text-sage-500">Quote</dt>
                  <dd className="text-sage-800 dark:text-sage-100">“{openChange.quote}”</dd>
                </>
              )}
              <dt className="text-sage-500">Source</dt>
              <dd className="text-sage-800 dark:text-sage-100">
                {openChange.source}
                {openChange.sourceDate && <span className="text-sage-500"> ({openChange.sourceDate})</span>}
              </dd>
              <dt className="text-sage-500">Link</dt>
              <dd className="break-all"><SourceLink url={openChange.sourceUrl} /></dd>
              <dt className="text-sage-500">Applied</dt>
              <dd className="text-sage-800 dark:text-sage-100">
                {formatDate(openChange.createdAt)} ({openChange.appliedBy === 'research' ? 'automatically' : 'by your approval'})
              </dd>
              {openChange.undoneAt && (
                <>
                  <dt className="text-sage-500">{openChange.status === 'undone' ? 'Undone' : 'Removed'}</dt>
                  <dd className="text-sage-800 dark:text-sage-100">{formatDate(openChange.undoneAt)}</dd>
                </>
              )}
            </dl>
            {openChange.evidence.length > 1 && (
              <div>
                <p className="text-sage-500 mb-1">Decided on these sources</p>
                <ul className="space-y-1">
                  {openChange.evidence.map((s, i) => (
                    <li key={i} className="text-sage-800 dark:text-sage-100">
                      {s.support && <span className="text-sage-500">Support only: </span>}
                      {s.url ? (
                        <a href={s.url} target="_blank" rel="noopener noreferrer" className="text-forest-700 dark:text-forest-400 underline underline-offset-2 break-all">
                          {s.title}
                        </a>
                      ) : (
                        s.title
                      )}
                      {s.quote && <span className="block text-sage-500">“{s.quote}”</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {outcome && (
              <div className={`rounded-lg p-3 ${outcome.ok ? 'bg-forest-50 text-forest-700' : 'bg-coral-50 text-coral-700'}`} role="status">
                {outcome.message}
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}

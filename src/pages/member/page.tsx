import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../../lib/supabase';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type PageState = 'loading' | 'ready' | 'not-found';

interface MemberData {
  email: string;
  // null when founding_member_slots could not be read: the block is hidden, never 0.
  slotsRemaining: number | null;
  waveNumber: number | null;
  isFoundingMember: boolean;
  foundingNumber: number | null;
  textOptIn: boolean;
  textOptInDeclined: boolean;
  textOptInOfferSentAt: string | null;
  textOptInExpiresAt: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// THE OFFER CODE (waitlist 27). The offer email's link is /member?code=<64 hex>,
// and /api/text-opt-in accepts or declines by that code alone. It is kept in
// localStorage so it survives the sign-in step (a signed-out visit goes to
// /waitlist and comes back through the magic link, often in a new tab), and it
// is removed from the address bar at once. Cleared after an accept or decline.
const OFFER_CODE_KEY = 'curae.textOfferCode';
const OFFER_CODE_RE = /^[0-9a-f]{64}$/;

function takeOfferCode(): string | null {
  let fromUrl: string | null = null;
  try {
    const url = new URL(window.location.href);
    const raw = url.searchParams.get('code');
    if (raw !== null) {
      url.searchParams.delete('code');
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
      const cleaned = raw.trim().toLowerCase();
      if (OFFER_CODE_RE.test(cleaned)) fromUrl = cleaned;
    }
  } catch {
    // An unreadable address: fall through to a stored code.
  }
  try {
    if (fromUrl) {
      window.localStorage.setItem(OFFER_CODE_KEY, fromUrl);
      return fromUrl;
    }
    const stored = window.localStorage.getItem(OFFER_CODE_KEY);
    return stored && OFFER_CODE_RE.test(stored) ? stored : null;
  } catch {
    return fromUrl;
  }
}

function clearOfferCode() {
  try {
    window.localStorage.removeItem(OFFER_CODE_KEY);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

function hoursRemaining(expiresAt: string): number {
  const ms = new Date(expiresAt).getTime() - Date.now();
  return Math.max(0, Math.floor(ms / 3600000));
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function MemberPage() {
  const navigate = useNavigate();
  const [state, setState] = useState<PageState>('loading');
  const [data, setData] = useState<MemberData | null>(null);
  const [phone, setPhone] = useState('');
  const [optInStatus, setOptInStatus] = useState<'idle' | 'submitting' | 'accepted' | 'declined' | 'error'>('idle');
  const [optInError, setOptInError] = useState('');
  const [offerCode, setOfferCode] = useState<string | null>(null);

  useEffect(() => {
    // First, before any redirect can drop it from the address.
    setOfferCode(takeOfferCode());

    // If Supabase redirected here instead of /auth/callback (Site URL misconfiguration),
    // hand off to the callback page so it can exchange the token and redirect properly.
    if (window.location.hash.includes('access_token')) {
      navigate('/auth/callback' + window.location.search + window.location.hash, { replace: true });
      return;
    }

    let cancelled = false;

    async function load() {
      // Auth guard — redirect unauthenticated users to the magic link page.
      const { data: { session } } = await supabase.auth.getSession();
      if (cancelled) return;
      if (!session?.user?.email) {
        navigate('/waitlist');
        return;
      }

      const email = session.user.email.trim().toLowerCase();

      // Fetch the user's waitlist row and founding-slots view in parallel.
      const [
        { data: row, error: rowErr },
        { data: slotRow, error: slotErr },
      ] = await Promise.all([
        supabase
          .from('waitlist')
          .select('id, wave_number, is_founding_member, founding_number, text_opt_in, text_opt_in_declined, text_opt_in_offer_sent_at, text_opt_in_expires_at')
          .eq('email', email)
          .maybeSingle(),
        supabase.from('founding_member_slots').select('slots_remaining').single(),
      ]);

      if (cancelled) return;

      if (rowErr || !row) {
        setState('not-found');
        return;
      }

      // No earlier-signups count here (#45): the browser can read only its own
      // row, so it was always 0, and a failed count showed "We couldn't find
      // your account". A founder's spot is their stored founding_number.
      setData({
        email,
        slotsRemaining: (() => {
          if (slotErr) return null;
          const n = (slotRow as { slots_remaining?: number } | null)?.slots_remaining;
          return typeof n === 'number' && Number.isFinite(n) ? n : null;
        })(),
        waveNumber: (row as { wave_number?: number | null }).wave_number ?? null,
        isFoundingMember: (row as { is_founding_member?: boolean }).is_founding_member ?? false,
        // The stored founding number from the person's own row (waitlist #43), the
        // same number the signup screen and welcome email show. Never counted here.
        foundingNumber: (() => {
          const n = (row as { founding_number?: number | null }).founding_number;
          return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
        })(),
        textOptIn: (row as { text_opt_in?: boolean }).text_opt_in ?? false,
        textOptInDeclined: (row as { text_opt_in_declined?: boolean }).text_opt_in_declined ?? false,
        textOptInOfferSentAt: (row as { text_opt_in_offer_sent_at?: string | null }).text_opt_in_offer_sent_at ?? null,
        textOptInExpiresAt: (row as { text_opt_in_expires_at?: string | null }).text_opt_in_expires_at ?? null,
      });
      setState('ready');
    }

    load().catch(() => {
      if (!cancelled) setState('not-found');
    });

    return () => {
      cancelled = true;
    };
  }, [navigate]);

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  if (state === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-cream-50">
        <div className="w-8 h-8 border-2 border-sage-300 border-t-sage-600 rounded-full animate-spin" />
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Not found
  // ---------------------------------------------------------------------------

  if (state === 'not-found') {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-cream-50 px-6 text-center">
        <span className="font-serif text-2xl font-semibold text-sage-900 tracking-tight mb-12">
          Curae
        </span>
        <p className="text-sage-600 text-base">We couldn't find your account.</p>
        <a
          href="/waitlist"
          className="mt-6 text-sm text-coral-600 hover:text-coral-700 underline underline-offset-2 transition-colors"
        >
          Back to waitlist
        </a>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Ready
  // ---------------------------------------------------------------------------

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-cream-50 px-6 py-12">
      {/* Wordmark — links back to the main waitlist page */}
      <a
        href="/waitlist"
        className="font-serif text-2xl font-semibold text-sage-900 tracking-tight mb-14"
      >
        Curae
      </a>

      <div className="w-full max-w-xs">
        {/* Text opt-in — confirmed */}
        {(data?.textOptIn || optInStatus === 'accepted') && (
          <div className="border-b border-sage-100 pb-8 mb-8">
            <p className="text-sage-500 text-xs font-medium uppercase tracking-widest mb-2">
              Personal texts
            </p>
            <p className="text-sage-700 text-sm">You're on the personal text list.</p>
          </div>
        )}

        {/* Text opt-in — banner (offer active, not yet accepted or declined) */}
        {!data?.textOptIn &&
          !data?.textOptInDeclined &&
          optInStatus !== 'accepted' &&
          optInStatus !== 'declined' &&
          offerCode &&
          data?.textOptInOfferSentAt &&
          data?.textOptInExpiresAt &&
          new Date(data.textOptInExpiresAt) > new Date() && (
          <div className="border-b border-sage-100 pb-8 mb-8">
            <p className="text-sage-500 text-xs font-medium uppercase tracking-widest mb-3">
              Personal texts from Ethan
            </p>
            <p className="text-sage-800 text-sm mb-4">
              {/* The 100 here is the TEXT pool (text_opt_in_config.slots_remaining), not the
                  founding cap. They are coincidentally equal since 2026-09-18. The founding
                  number on this page is `data.slotsRemaining`, from founding_member_slots. */}
              You're one of our first 100 founding members. Drop your number and I'll text you directly.
            </p>
            <div className="space-y-2">
              <input
                type="tel"
                placeholder="Your phone number"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  if (optInStatus === 'error') setOptInStatus('idle');
                }}
                disabled={optInStatus === 'submitting'}
                className="w-full px-4 py-3 border border-sage-200 rounded-xl text-sage-800 placeholder-sage-400 focus:outline-none focus:ring-2 focus:ring-sage-400/40 focus:border-sage-400 transition-colors disabled:opacity-60 text-sm"
              />
              {optInStatus === 'error' && (
                <p className="text-coral-600 text-xs">{optInError}</p>
              )}
              <button
                disabled={optInStatus === 'submitting' || !phone.trim()}
                onClick={async () => {
                  setOptInStatus('submitting');
                  setOptInError('');
                  try {
                    const r = await fetch('/api/text-opt-in', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ code: offerCode, phone_number: phone, action: 'accept' }),
                    });
                    if (!r.ok) {
                      const body = await r.json().catch(() => ({})) as { error?: string };
                      setOptInStatus('error');
                      setOptInError(
                        body.error === 'offer-unavailable'
                          ? "This offer isn't available any more."
                          : body.error === 'no-slots-remaining'
                          ? 'All spots have been claimed.'
                          : 'Something went wrong. Please try again.',
                      );
                    } else {
                      clearOfferCode();
                      setOptInStatus('accepted');
                    }
                  } catch {
                    setOptInStatus('error');
                    setOptInError('Something went wrong. Please try again.');
                  }
                }}
                className="w-full py-3 bg-sage-600 text-white rounded-xl font-medium text-sm hover:bg-sage-700 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {optInStatus === 'submitting' ? 'Saving...' : "I'm in"}
              </button>
              <button
                disabled={optInStatus === 'submitting'}
                onClick={async () => {
                  setOptInStatus('submitting');
                  try {
                    await fetch('/api/text-opt-in', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ code: offerCode, action: 'decline' }),
                    });
                    clearOfferCode();
                  } catch {
                    // Ignore errors on decline — still hide the banner
                  }
                  setOptInStatus('declined');
                }}
                className="w-full py-2 text-sage-400 text-xs hover:text-sage-600 transition-colors disabled:opacity-60"
              >
                No thanks
              </button>
            </div>
            <p className="text-sage-400 text-xs mt-3">
              Offer expires in {hoursRemaining(data.textOptInExpiresAt)}h
            </p>
          </div>
        )}

        {/* Email */}
        <div className="border-b border-sage-100 pb-8 mb-8">
          <p className="text-sage-500 text-xs font-medium uppercase tracking-widest mb-2">
            Signed in as
          </p>
          <p className="text-sage-900 text-sm break-all">{data?.email}</p>
        </div>

        {/* Spot number: founders only, and only their stored founding number
            (waitlist #43). Non-founders get no block (#45, pick A): the browser
            can read only its own row, so an earlier-signups count would always
            be 0 and read #1. A founder with no stored number gets no block. */}
        {data?.isFoundingMember && data.foundingNumber !== null && (
          <div className="border-b border-sage-100 pb-8 mb-8">
            <p className="text-sage-500 text-xs font-medium uppercase tracking-widest mb-3">
              Your spot
            </p>
            <p className="font-serif text-5xl text-sage-900 leading-none">
              #{data.foundingNumber}
            </p>
          </div>
        )}

        {/* Wave assignment */}
        <div className="border-b border-sage-100 pb-8 mb-8">
          <p className="text-sage-500 text-xs font-medium uppercase tracking-widest mb-3">
            Your wave
          </p>
          {data?.waveNumber != null ? (
            <p className="font-serif text-5xl text-sage-900 leading-none">
              Wave {data.waveNumber}
            </p>
          ) : data?.isFoundingMember ? (
            <p className="text-sage-700 text-sm">Founding Member — Priority Access</p>
          ) : (
            <p className="text-sage-400 text-sm">No wave assigned yet</p>
          )}
        </div>

        {/* Founding member contribution */}
        {data?.isFoundingMember && (
          <div className="border-b border-sage-100 pb-8 mb-8">
            <p className="text-sage-500 text-xs font-medium uppercase tracking-widest mb-3">
              Your contribution
            </p>
            <p className="text-sage-700 text-sm">
              {data.foundingNumber !== null ? `Founding Member #${data.foundingNumber}. ` : 'Founding Member. '}Every product you scan makes Curae sharper for the next person.
            </p>
          </div>
        )}

        {/* Founding spots remaining. Hidden when the count could not be read:
            a failed read must never say 0, which would tell people the list is full. */}
        {data?.slotsRemaining != null && (
          <div>
            <p className="text-sage-500 text-xs font-medium uppercase tracking-widest mb-3">
              Founding spots remaining
            </p>
            <p className="font-serif text-5xl text-coral-600 leading-none">
              {data.slotsRemaining}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

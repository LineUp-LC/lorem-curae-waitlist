import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getDeadline, waitUntil } from '@vercel/functions';
import { firstForwardedFor, underRequestLimit } from './_rateLimit.js';
import { forwardUrl, isCountableTap, parseGoPath, TAP_LIMIT_PER_WINDOW } from './_channels.js';

// ----------------------------------------------------------------------------
// CHANNEL LINK: loremcurae.com/go/<channel> and /go/creators/<name>
// (vercel.json rewrites both here as ?path=...).
// ALWAYS forwards with a 302 first, then counts ONE tap row (channel, creator,
// time: nothing else, no address, phone type, email or cookie) in the background
// through waitUntil, so the person never waits for the count.
// Counted only for a real browser's GET (isCountableTap in api/_channels.ts: the
// browser allowlist, minus robot words). Anything else (an empty or unknown
// agent, scripts, previews, HEAD or any other method) gets the same 302 with no
// row and no limiter call.
// Bounded: the limiter waits at most 800 ms and the save 1 s. Over the tap limit
// (TAP_LIMIT_PER_WINDOW per address): no row. Every failure is one console.error
// line and never shown to the person.
// Off Vercel (local dev, a runtime with no request context) there is no
// waitUntil, so the count runs first and the 302 follows, as before; otherwise
// the work could be frozen after the reply and the tap lost.
// ----------------------------------------------------------------------------
export const TAP_LIMIT_TIMEOUT_MS = 800;
export const TAP_SAVE_TIMEOUT_MS = 1000;
export const TAP_LIMIT_KEY_PREFIX = 'tap';

type MakeClient = () => SupabaseClient | null;
/** Hands background work to the platform, or null when there is none. */
type Defer = ((work: Promise<unknown>) => void) | null;

function defaultClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

// getDeadline() is undefined outside the Vercel Functions runtime, the same
// request context waitUntil uses; there waitUntil would silently do nothing.
function defaultDefer(): Defer {
  return getDeadline() === undefined ? null : waitUntil;
}

function logError(event: string, error: unknown) {
  console.error(JSON.stringify({ level: 'error', event, error: error instanceof Error ? error.message : String(error) }));
}

async function countTap(req: VercelRequest, makeClient: MakeClient, channel: string, creator: string | null) {
  const supabase = makeClient();
  if (!supabase) {
    logError('channel_tap_not_saved', 'missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
    return;
  }
  // Own counter ("tap:" key) and own limit, so taps never use up the signup
  // allowance. The limiter fails open on a timeout or error (and logs it).
  const forwardedFor = firstForwardedFor(req);
  if (forwardedFor) {
    const allowed = await underRequestLimit(supabase, 'ip', forwardedFor, {
      keyPrefix: TAP_LIMIT_KEY_PREFIX,
      timeoutMs: TAP_LIMIT_TIMEOUT_MS,
      limit: TAP_LIMIT_PER_WINDOW,
    });
    if (!allowed) return; // over the limit: save nothing
  }
  const { error } = await supabase
    .from('channel_taps')
    .insert({ channel, creator })
    .abortSignal(AbortSignal.timeout(TAP_SAVE_TIMEOUT_MS));
  if (error) logError('channel_tap_save_failed', error.message);
}

export async function handleGo(
  req: VercelRequest,
  res: VercelResponse,
  makeClient: MakeClient = defaultClient,
  defer: Defer = defaultDefer(),
) {
  const { channel, creator } = parseGoPath(req.query?.path);
  const rawUa = req.headers['user-agent'];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa; // read only, never stored or logged
  const work = isCountableTap(req.method, ua)
    ? countTap(req, makeClient, channel, creator).catch((err) => logError('channel_tap_save_failed', err))
    : null;
  if (work && !defer) await work; // no background slot: count first, as before
  res.setHeader('Cache-Control', 'no-store'); // every tap reaches this function
  res.setHeader('Location', forwardUrl(channel, ua));
  res.status(302).end();
  if (work && defer) defer(work);
}

export default function handler(req: VercelRequest, res: VercelResponse) {
  return handleGo(req, res);
}

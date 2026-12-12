import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { firstForwardedFor, underRequestLimit } from './_rateLimit.js';
import { forwardUrl, isLinkPreviewAgent, parseGoPath } from './_channels.js';

// ----------------------------------------------------------------------------
// CHANNEL LINK: loremcurae.com/go/<channel> and /go/creators/<name>
// (vercel.json rewrites both here as ?path=...).
// Counts ONE tap row (channel, creator, time: nothing else, no address, phone
// type, email or cookie) and ALWAYS forwards with a 302, even when the count
// fails. A link preview or crawler (LINK_PREVIEW_AGENTS in api/_channels.ts) gets
// the same 302 and no row. Bounded: the tap's own request-limit check waits at most 800 ms and the
// save 1 s, so the person waits about 2 s at worst. Over the tap limit: forward,
// no row. Every failure is one console.error line and never shown to the person.
// ----------------------------------------------------------------------------
export const TAP_LIMIT_TIMEOUT_MS = 800;
export const TAP_SAVE_TIMEOUT_MS = 1000;
export const TAP_LIMIT_KEY_PREFIX = 'tap';

type MakeClient = () => SupabaseClient | null;

function defaultClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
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
  // Own counter ("tap:" key), so taps never use up the signup allowance. The
  // limiter fails open on a timeout or error (and logs it), like every caller.
  const forwardedFor = firstForwardedFor(req);
  if (forwardedFor) {
    const allowed = await underRequestLimit(supabase, 'ip', forwardedFor, {
      keyPrefix: TAP_LIMIT_KEY_PREFIX,
      timeoutMs: TAP_LIMIT_TIMEOUT_MS,
    });
    if (!allowed) return; // over the limit: forward, save nothing
  }
  const { error } = await supabase
    .from('channel_taps')
    .insert({ channel, creator })
    .abortSignal(AbortSignal.timeout(TAP_SAVE_TIMEOUT_MS));
  if (error) logError('channel_tap_save_failed', error.message);
}

export async function handleGo(req: VercelRequest, res: VercelResponse, makeClient: MakeClient = defaultClient) {
  const { channel, creator } = parseGoPath(req.query?.path);
  const rawUa = req.headers['user-agent'];
  const ua = Array.isArray(rawUa) ? rawUa[0] : rawUa; // read only, never stored or logged
  // A link preview or crawler is forwarded the same way but never counted.
  if (!isLinkPreviewAgent(ua)) {
    try {
      await countTap(req, makeClient, channel, creator);
    } catch (err) {
      logError('channel_tap_save_failed', err);
    }
  }
  res.setHeader('Cache-Control', 'no-store'); // every tap reaches this function
  res.setHeader('Location', forwardUrl(channel, ua));
  return res.status(302).end();
}

export default function handler(req: VercelRequest, res: VercelResponse) {
  return handleGo(req, res);
}

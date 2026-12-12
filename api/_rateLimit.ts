import type { VercelRequest } from '@vercel/node';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';

// ----------------------------------------------------------------------------
// REQUEST LIMIT (our own counter, Ethan's pick). Used by api/request-magic-link.ts
// and api/signup.ts. The limits themselves live only in public.hit_request_limit
// (migration 20261126013622_waitlist_scale_safety.sql).
// Keys leave this server as SHA-256 hashes, never the raw email or address.
// FAIL OPEN: if the counter cannot be reached (error, odd reply, or 3 s with
// no answer), the request is allowed and one line is logged, with no email.
// ----------------------------------------------------------------------------
const REQUEST_LIMIT_TIMEOUT_MS = 3000;

export function firstForwardedFor(req: VercelRequest): string | null {
  const header = req.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header[0] : header;
  const first = value?.split(',')[0]?.trim();
  return first ? first : null;
}

// opts.keyPrefix gives a caller its own counter: the key becomes "<prefix>:<kind>:<raw>",
// a different hash, so it never shares a bucket with signups or magic links (api/go.ts
// uses "tap"). Same limit number per kind (set in the database). With no opts, the key
// and the 3 s timeout are exactly what they were, so signups and magic links are unchanged.
export function requestLimitKeyHash(kind: 'email' | 'ip', raw: string, keyPrefix?: string): string {
  const key = keyPrefix ? `${keyPrefix}:${kind}:${raw}` : `${kind}:${raw}`;
  return createHash('sha256').update(key).digest('hex');
}

export async function underRequestLimit(
  supabase: SupabaseClient,
  kind: 'email' | 'ip',
  raw: string,
  opts: { keyPrefix?: string; timeoutMs?: number } = {},
): Promise<boolean> {
  const keyHash = requestLimitKeyHash(kind, raw, opts.keyPrefix);
  try {
    const { data, error } = await supabase
      .rpc('hit_request_limit', { p_kind: kind, p_key_hash: keyHash })
      .abortSignal(AbortSignal.timeout(opts.timeoutMs ?? REQUEST_LIMIT_TIMEOUT_MS));
    if (error || typeof data !== 'boolean') {
      console.error(JSON.stringify({ level: 'error', event: 'request_limit_unavailable', kind, error: error?.message ?? 'bad_reply' }));
      return true;
    }
    return data;
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', event: 'request_limit_unavailable', kind, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
}

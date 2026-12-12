import type { VercelRequest } from '@vercel/node';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createHmac } from 'node:crypto';

// ----------------------------------------------------------------------------
// REQUEST LIMIT (our own counter, Ethan's pick). Used by api/request-magic-link.ts,
// api/signup.ts and api/go.ts. The default limits live in public.hit_request_limit
// (migration 20261126013622_waitlist_scale_safety.sql); a caller may send its own
// p_limit (migration 20261212210000_request_limit_caller_limit.sql; taps only).
// Keys leave this server as HMAC-SHA256 hashes keyed by the server-only
// SUPABASE_SERVICE_ROLE_KEY, never the raw email or address, so a stored hash
// cannot be turned back into an address by trying every one.
// FAIL OPEN: if the counter cannot be reached (error, odd reply, or 3 s with
// no answer), or the key cannot be made, the request is allowed and one line is
// logged, with no email, address or secret.
// ----------------------------------------------------------------------------
const REQUEST_LIMIT_TIMEOUT_MS = 3000;

export function firstForwardedFor(req: VercelRequest): string | null {
  const header = req.headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header[0] : header;
  const first = value?.split(',')[0]?.trim();
  return first ? first : null;
}

// The ONE key rule, for signups, magic links and taps. opts.keyPrefix gives a
// caller its own counter: the key becomes "<prefix>:<kind>:<raw>", a different
// hash, so it never shares a bucket with signups or magic links (api/go.ts uses "tap").
// Throws when the secret is missing; underRequestLimit catches it and fails open.
export function requestLimitKeyHash(
  kind: 'email' | 'ip',
  raw: string,
  keyPrefix?: string,
  secret: string | undefined = process.env.SUPABASE_SERVICE_ROLE_KEY,
): string {
  if (!secret) throw new Error('request limit key secret missing');
  const key = keyPrefix ? `${keyPrefix}:${kind}:${raw}` : `${kind}:${raw}`;
  return createHmac('sha256', secret).update(key).digest('hex');
}

export async function underRequestLimit(
  supabase: SupabaseClient,
  kind: 'email' | 'ip',
  raw: string,
  opts: { keyPrefix?: string; timeoutMs?: number; limit?: number } = {},
): Promise<boolean> {
  try {
    const keyHash = requestLimitKeyHash(kind, raw, opts.keyPrefix);
    // p_limit is sent only by a caller that sets its own (taps), so the signup
    // and magic-link calls send exactly the two arguments they always did.
    const args: Record<string, unknown> = { p_kind: kind, p_key_hash: keyHash };
    if (opts.limit !== undefined) args.p_limit = opts.limit;
    const { data, error } = await supabase
      .rpc('hit_request_limit', args)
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

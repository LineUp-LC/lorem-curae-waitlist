// Channel links: /go/<channel> counts one tap and forwards; the signup keeps the channel.
// A fake supabase client only; this never touches a live database.
// Run: npx jiti tests/channelLinks.test.ts
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { SupabaseClient } from '@supabase/supabase-js';
import { handleGo, TAP_LIMIT_TIMEOUT_MS, TAP_SAVE_TIMEOUT_MS } from '../api/go.ts';
import { handleSignup } from '../api/signup.ts';
import { CHANNELS, CREATOR_NAME_RE, TAP_LIMIT_PER_WINDOW, parseGoPath } from '../api/_channels.ts';
import { requestLimitKeyHash, underRequestLimit } from '../api/_rateLimit.ts';

delete process.env.RESEND_API_KEY; // no email can be sent from a test
process.env.SUPABASE_URL = 'http://fake.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-secret-9f3c2a';
const errors: string[] = [];
console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
console.log = () => {};
// AbortSignal.timeout timers do not keep Node alive on their own (a server request
// would); hold the loop open so the cut-off cases can fire. Cleared at the end.
const keepAlive = setInterval(() => {}, 1000);

let failures = 0;
let passes = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passes += 1; return; }
  failures += 1;
  process.stderr.write(`FAIL: ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}\n`);
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------
type Mode = 'ok' | 'error' | 'throw' | 'hang';
type FakeOpts = { limit?: Mode | 'over'; save?: Mode };

// A step that, like supabase-js, can be cut off by its abortSignal.
function step<T>(mode: Mode, okValue: T, errValue: T, signal?: AbortSignal): Promise<T> {
  if (mode === 'ok') return Promise.resolve(okValue);
  if (mode === 'error') return Promise.resolve(errValue);
  if (mode === 'throw') return Promise.reject(new Error('network down'));
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });
}

function fakeTapDb(opts: FakeOpts = {}) {
  const rows: Record<string, unknown>[] = [];
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  const client = {
    rpc(fn: string, args: Record<string, unknown>) {
      rpcCalls.push({ fn, args });
      return {
        abortSignal(signal: AbortSignal) {
          const mode = opts.limit ?? 'ok';
          if (mode === 'over') return Promise.resolve({ data: false, error: null });
          return step(mode, { data: true, error: null }, { data: null, error: { message: 'boom' } }, signal);
        },
      };
    },
    from(table: string) {
      return {
        insert(row: Record<string, unknown>) {
          return {
            abortSignal(signal: AbortSignal) {
              const mode = opts.save ?? 'ok';
              if (mode === 'ok') rows.push({ table, ...row });
              return step(mode, { error: null }, { error: { message: 'insert failed' } }, signal);
            },
          };
        },
      };
    },
  };
  return { client: client as unknown as SupabaseClient, rows, rpcCalls };
}

function fakeRes() {
  const out = { status: 0, headers: {} as Record<string, string>, body: undefined as unknown };
  const res = {
    setHeader(k: string, v: string) { out.headers[k.toLowerCase()] = v; return res; },
    status(code: number) { out.status = code; return res; },
    end() { return res; },
    json(b: unknown) { out.body = b; return res; },
  };
  return { res: res as unknown as VercelResponse, out };
}

// A real phone browser, so a test tap is a countable visit unless it says otherwise.
const PHONE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36';

function goReq(path: unknown, headers: Record<string, string> = { 'x-forwarded-for': '1.2.3.4', 'user-agent': PHONE_UA }, method = 'GET') {
  return { method, query: path === undefined ? {} : { path }, headers } as unknown as VercelRequest;
}

// Runs a tap the way Vercel does: the 302 is sent first and the count is handed to
// waitUntil (captured here). replyMs is when handleGo returned with the 302 set;
// ms is when the background count finished too.
async function tap(path: unknown, opts: FakeOpts = {}, headers?: Record<string, string>, method = 'GET') {
  const db = fakeTapDb(opts);
  const { res, out } = fakeRes();
  const deferred: Promise<unknown>[] = [];
  const t0 = Date.now();
  await handleGo(goReq(path, headers, method), res, () => db.client, (w) => { deferred.push(w); });
  const replyMs = Date.now() - t0;
  const statusAtReply = out.status;
  await Promise.all(deferred);
  return { ...db, out, ms: Date.now() - t0, replyMs, statusAtReply, deferredCount: deferred.length };
}

// ---------------------------------------------------------------------------
// 1. Allowed channel saves and forwards
// ---------------------------------------------------------------------------
for (const ch of CHANNELS) {
  const r = await tap(ch);
  check(`${ch}: 302`, r.out.status === 302, r.out.status);
  check(`${ch}: forwards to the waitlist with src`, r.out.headers.location === `/?src=${ch}`, r.out.headers.location);
  check(`${ch}: one row`, r.rows.length === 1 && r.rows[0].channel === ch && r.rows[0].creator === null, r.rows);
  check(`${ch}: never cached`, r.out.headers['cache-control'] === 'no-store');
}

// ---------------------------------------------------------------------------
// 2. Unknown channel saves "unknown" and forwards
// ---------------------------------------------------------------------------
for (const p of ['youtube', '', undefined, 'tiktok/extra', '../admin', 'creators/a/b', ['x', 'y']]) {
  const r = await tap(p);
  check(`unknown ${JSON.stringify(p)}: 302 to src=unknown`, r.out.status === 302 && r.out.headers.location === '/?src=unknown', r.out);
  check(`unknown ${JSON.stringify(p)}: row is unknown`, r.rows.length === 1 && r.rows[0].channel === 'unknown' && r.rows[0].creator === null, r.rows);
}

// ---------------------------------------------------------------------------
// 3. Save failure still forwards (error, throw, hang); limiter failure fails open
// ---------------------------------------------------------------------------
for (const save of ['error', 'throw'] as const) {
  errors.length = 0;
  const r = await tap('tiktok', { save });
  check(`save ${save}: still 302`, r.out.status === 302 && r.out.headers.location === '/?src=tiktok', r.out);
  check(`save ${save}: logged`, errors.some((e) => e.includes('channel_tap_save_failed')), errors);
}
{
  const r = await tap('reddit', { save: 'hang' });
  check('save hangs: still 302', r.out.status === 302 && r.out.headers.location === '/?src=reddit', r.out);
  check(`save hangs: cut off near ${TAP_SAVE_TIMEOUT_MS} ms`, r.ms >= TAP_SAVE_TIMEOUT_MS - 50 && r.ms < TAP_SAVE_TIMEOUT_MS + 400, r.ms);
}
{
  const r = await tap('reddit', { limit: 'hang', save: 'hang' });
  const worst = TAP_LIMIT_TIMEOUT_MS + TAP_SAVE_TIMEOUT_MS;
  check('limiter and save both hang: still 302', r.out.status === 302, r.out);
  check(`limiter and save both hang: about 2 s at worst (${worst} ms)`, r.ms < worst + 400, r.ms);
}
{
  // Forward first: the 302 is already set when handleGo returns, while the save hangs.
  const r = await tap('tiktok', { limit: 'hang', save: 'hang' });
  check('forward first: 302 set before the count finishes', r.statusAtReply === 302 && r.out.headers.location === '/?src=tiktok', r.out);
  check('forward first: handleGo returns at once (< 100 ms) with limiter and save hanging', r.replyMs < 100, r.replyMs);
  check('forward first: the count went to waitUntil', r.deferredCount === 1, r.deferredCount);
  check('forward first: background count still capped', r.ms < TAP_LIMIT_TIMEOUT_MS + TAP_SAVE_TIMEOUT_MS + 400, r.ms);
}
{
  // No waitUntil (off Vercel): the count runs first and the 302 follows, as before.
  const db = fakeTapDb({ save: 'hang' });
  const { res, out } = fakeRes();
  const t0 = Date.now();
  await handleGo(goReq('tiktok'), res, () => db.client, null);
  const ms = Date.now() - t0;
  check('no waitUntil: count first, then 302', out.status === 302 && ms >= TAP_SAVE_TIMEOUT_MS - 50 && ms < TAP_SAVE_TIMEOUT_MS + 400, { status: out.status, ms });
  const db2 = fakeTapDb();
  const r2 = fakeRes();
  await handleGo(goReq('reddit'), r2.res, () => db2.client, null);
  check('no waitUntil: row saved before the 302', db2.rows.length === 1 && r2.out.status === 302, db2.rows);
}
{
  const r = await tap('instagram', { limit: 'error' });
  check('limiter error: fails open, saves, forwards', r.out.status === 302 && r.rows.length === 1, r);
}
{
  const r = await tap('instagram', { limit: 'over' });
  check('over the tap limit: forwards', r.out.status === 302 && r.out.headers.location === '/?src=instagram', r.out);
  check('over the tap limit: no row', r.rows.length === 0, r.rows);
}
{
  const { res, out } = fakeRes();
  await handleGo(goReq('tiktok'), res, () => null);
  check('no database settings: still 302', out.status === 302 && out.headers.location === '/?src=tiktok', out);
}

// ---------------------------------------------------------------------------
// 4. Taps have their own counter; the signup key is unchanged
// ---------------------------------------------------------------------------
{
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY as string;
  const r = await tap('tiktok');
  const sent = r.rpcCalls[0]?.args.p_key_hash;
  const signupKey = requestLimitKeyHash('ip', '1.2.3.4');
  // Keyed hash: never the plain sha256 that could be turned back into an address.
  check('signup key is not plain sha256', signupKey !== createHash('sha256').update('ip:1.2.3.4').digest('hex'));
  check('signup key is HMAC-SHA256 keyed by the server secret', signupKey === createHmac('sha256', secret).update('ip:1.2.3.4').digest('hex'));
  check('same address gives the same key', requestLimitKeyHash('ip', '1.2.3.4') === signupKey);
  check('another secret gives another key', requestLimitKeyHash('ip', '1.2.3.4', undefined, 'other') !== signupKey);
  check('tap key is HMAC of "tap:ip:<address>"', sent === createHmac('sha256', secret).update('tap:ip:1.2.3.4').digest('hex'), sent);
  check('tap key is not plain sha256', sent !== createHash('sha256').update('tap:ip:1.2.3.4').digest('hex'));
  check('tap key never equals the signup key', sent !== signupKey);
  check(`tap sends its own limit (${TAP_LIMIT_PER_WINDOW})`, TAP_LIMIT_PER_WINDOW === 300 && r.rpcCalls[0]?.args.p_limit === 300, r.rpcCalls[0]?.args);
  const none = await tap('tiktok', {}, { 'user-agent': PHONE_UA });
  check('no address: no limiter call, still counted', none.rpcCalls.length === 0 && none.rows.length === 1, none);

  // Signups and magic links: the same keyed rule, and still exactly two arguments.
  const calls: Record<string, unknown>[] = [];
  const fake = {
    rpc(_fn: string, args: Record<string, unknown>) {
      calls.push(args);
      return { abortSignal: () => Promise.resolve({ data: true, error: null }) };
    },
  } as unknown as SupabaseClient;
  await underRequestLimit(fake, 'ip', '1.2.3.4');
  await underRequestLimit(fake, 'email', 'a@b.co');
  check('signup call sends only p_kind and p_key_hash', JSON.stringify(Object.keys(calls[0]).sort()) === '["p_key_hash","p_kind"]', calls[0]);
  check('signup call uses the keyed hash', calls[0].p_key_hash === signupKey, calls[0]);
  check('email key is keyed too', calls[1].p_key_hash === createHmac('sha256', secret).update('email:a@b.co').digest('hex'), calls[1]);

  // A missing secret fails open, and the secret never reaches a log line.
  errors.length = 0;
  const saved = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const openWithoutSecret = await underRequestLimit(fake, 'ip', '1.2.3.4');
  process.env.SUPABASE_SERVICE_ROLE_KEY = saved;
  check('missing secret: fails open and logs', openWithoutSecret === true && errors.some((e) => e.includes('request_limit_unavailable')), errors);
  const failing = {
    rpc() { return { abortSignal: () => Promise.resolve({ data: null, error: { message: 'boom' } }) }; },
  } as unknown as SupabaseClient;
  await underRequestLimit(failing, 'ip', '1.2.3.4');
  await tap('tiktok', { limit: 'error', save: 'error' });
  check('secret never logged', errors.length > 0 && !errors.some((e) => e.includes(secret)), errors);
  check('address never logged', !errors.some((e) => e.includes('1.2.3.4')), errors);
}

// ---------------------------------------------------------------------------
// 5. Creator name rules
// ---------------------------------------------------------------------------
const goodNames = ['jane', 'jane-doe', 'a', 'x'.repeat(30), 'abc123', '1-2-3'];
// "creators/" is "creators" with one trailing slash (rule 6 below), so it is not a bad name.
const badNames = ['x'.repeat(31), 'jane_doe', 'jane.doe', 'jané', 'jane doe', '%2e%2e', 'a/b'];
for (const n of goodNames) {
  const r = await tap(`creators/${n}`);
  check(`creator "${n}" kept`, r.rows[0]?.channel === 'creators' && r.rows[0]?.creator === n, r.rows);
  check(`creator "${n}" forwards src=creators only`, r.out.headers.location === '/?src=creators', r.out.headers.location);
}
for (const n of badNames) {
  const r = await tap(`creators/${n}`);
  check(`bad creator "${n}" -> unknown, no name`, r.rows[0]?.channel === 'unknown' && r.rows[0]?.creator === null, r.rows);
}
check('creators with no name -> creators', parseGoPath('creators').channel === 'creators' && parseGoPath('creators').creator === null);
check('"creators/" -> creators, no name', parseGoPath('creators/').channel === 'creators' && parseGoPath('creators/').creator === null);
check('"creators//" -> unknown', parseGoPath('creators//').channel === 'unknown');
check('rule is lowercase letters, digits, hyphen, 1 to 30', CREATOR_NAME_RE.source === '^[a-z0-9-]{1,30}$');

// ---------------------------------------------------------------------------
// 6. Normalising: case and one trailing slash
// ---------------------------------------------------------------------------
for (const [p, want] of [['TikTok', 'tiktok'], ['tiktok/', 'tiktok'], ['TIKTOK/', 'tiktok'], ['ProductHunt', 'producthunt']] as const) {
  const r = await tap(p);
  check(`"${p}" counts as ${want}`, r.rows[0]?.channel === want && r.out.headers.location === `/?src=${want}`, r);
}
{
  const r = await tap('Creators/Jane-Doe/');
  check('"Creators/Jane-Doe/" counts as creators/jane-doe', r.rows[0]?.channel === 'creators' && r.rows[0]?.creator === 'jane-doe', r.rows);
  const two = await tap('tiktok//');
  check('two trailing slashes are not ignored', two.rows[0]?.channel === 'unknown', two.rows);
}

// ---------------------------------------------------------------------------
// 7. The saved tap row holds only channel, creator (and tapped_at, set by the database)
// ---------------------------------------------------------------------------
{
  const r = await tap('creators/jane', {}, {
    'x-forwarded-for': '9.9.9.9',
    'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    cookie: 'sid=abc',
    referer: 'https://www.tiktok.com/@someone',
  });
  const row = r.rows[0] ?? {};
  const keys = Object.keys(row).filter((k) => k !== 'table').sort();
  check('row keys are only channel and creator', JSON.stringify(keys) === '["channel","creator"]', keys);
  check('row went to channel_taps', row.table === 'channel_taps', row.table);
  const text = JSON.stringify(row);
  const hashed = createHash('sha256').update('tap:ip:9.9.9.9').digest('hex');
  for (const leak of ['9.9.9.9', 'iPhone', 'sid=abc', 'tiktok.com', hashed]) {
    check(`row does not hold "${leak.slice(0, 16)}"`, !text.includes(leak), text);
  }
}

// ---------------------------------------------------------------------------
// 8. The signup stores the checked channel
// ---------------------------------------------------------------------------
function fakeSignupDb() {
  const inserted: Record<string, unknown>[] = [];
  const client = {
    rpc() { return Promise.resolve({ data: null, error: null }); },
    from() {
      return {
        insert(rows: Record<string, unknown>[]) {
          inserted.push(...rows);
          return {
            select() {
              return {
                single: () => Promise.resolve({
                  data: { id: 'id-1', created_at: '2026-12-12T00:00:00Z', status: 'active', wave_number: 1, is_founding_member: false, is_founding_member_creator: false, founding_number: null, unsubscribe_token: null },
                  error: null,
                }),
              };
            },
          };
        },
      };
    },
  };
  return { client: client as unknown as SupabaseClient, inserted };
}

async function signup(src: unknown, includeSrc = true) {
  const db = fakeSignupDb();
  const { res, out } = fakeRes();
  const body: Record<string, unknown> = { email: 'test@example.com', first_name: 'Ada', segment: 'regular', wants_tester_access: false };
  if (includeSrc) body.src = src;
  await handleSignup({ method: 'POST', body, headers: {}, query: {} } as unknown as VercelRequest, res, () => db.client);
  return { out, row: db.inserted[0] };
}

for (const ch of CHANNELS) {
  const r = await signup(ch);
  check(`signup src=${ch} stores ${ch}`, r.out.status === 200 && r.row?.channel === ch, r);
}
for (const [src, want] of [['TikTok', 'tiktok'], ['reddit/', 'reddit']] as const) {
  const r = await signup(src);
  check(`signup src="${src}" stores ${want}`, r.row?.channel === want, r.row);
}
for (const src of ['youtube', 'tiktok; drop table waitlist', 'creators/jane', 'unknown', '<script>', 42, { channel: 'tiktok' }, ['tiktok'], 'x'.repeat(500)]) {
  const r = await signup(src);
  check(`tampered src ${JSON.stringify(src).slice(0, 30)} stores unknown`, r.out.status === 200 && r.row?.channel === 'unknown', r.row);
}
for (const [label, src, include] of [['absent', undefined, false], ['null', null, true], ['empty', '', true]] as const) {
  const r = await signup(src, include);
  check(`signup with ${label} src stores null`, r.out.status === 200 && r.row?.channel === null, r.row);
}

// ---------------------------------------------------------------------------
// 9. The code's list and the migration's two CHECKs are the same list
// ---------------------------------------------------------------------------
{
  const sql = readFileSync(new URL('../supabase/migrations/20261212190500_channel_taps.sql', import.meta.url), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  const lists = [...sql.matchAll(/channel IN \(([^)]*)\)/g)].map((m) => m[1].split(',').map((s) => s.trim().replace(/'/g, '')).sort().join(','));
  const want = [...CHANNELS, 'unknown'].sort().join(',');
  check('migration has both CHECK lists', lists.length === 2, lists);
  check('both CHECK lists equal api/_channels.ts + unknown', lists.every((l) => l === want), { lists, want });
  check('creator CHECK uses the same rule', sql.includes(`creator ~ '${CREATOR_NAME_RE.source}'`));
}

// ---------------------------------------------------------------------------
// 10. Link previews and crawlers forward but are never counted
// ---------------------------------------------------------------------------
const previewAgents: Record<string, string> = {
  facebookexternalhit: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  Facebot: 'Facebot',
  Twitterbot: 'Twitterbot/1.0',
  Slackbot: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
  'Slack-ImgProxy': 'Slack-ImgProxy (+https://api.slack.com/robots)',
  Discordbot: 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
  WhatsApp: 'WhatsApp/2.23.20.0 A',
  TelegramBot: 'TelegramBot (like TwitterBot)',
  LinkedInBot: 'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
  Applebot: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
  'iMessage preview': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0',
  AppleNewsBot: 'AppleNewsBot',
  Pinterestbot: 'Mozilla/5.0 (compatible; Pinterestbot/1.0; +http://www.pinterest.com/bot.html)',
  redditbot: 'Mozilla/5.0 (compatible; redditbot/1.0; +http://www.reddit.com/feedback)',
  SkypeUriPreview: 'Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5',
  Googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  bingbot: 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  Embedly: 'Mozilla/5.0 (compatible; Embedly/0.2; +http://support.embed.ly/)',
  'generic bot': 'SomeNewBot/3.1',
  'generic bot word': 'my link bot',
  'generic crawler': 'AcmeCrawler 1.0',
  'generic spider': 'Baiduspider/2.0',
  'generic preview': 'LinkPreviewService/1.0',
  'Pinterest fetcher': 'Pinterest/0.2 (+http://www.pinterest.com/bot.html)',
  Mastodon: 'http.rb/5.1.1 (Mastodon/4.2.10; +https://mastodon.social/)',
  'Bluesky Cardyb': 'Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)',
  Iframely: 'Iframely/1.3.1 (+https://iframely.com/docs/about)',
  Viber: 'Viber/20.0 CFNetwork/1410.0.3 Darwin/22.6.0',
  'Yahoo! Slurp': 'Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)',
  curl: 'curl/8.4.0',
  Wget: 'Wget/1.21.4',
  'python-requests': 'python-requests/2.31.0',
  'Go-http-client': 'Go-http-client/1.1',
  'node-fetch': 'node-fetch/1.0 (+https://github.com/bitinn/node-fetch)',
  axios: 'axios/1.6.0',
  HeadlessChrome: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36',
  'blank agent': '   ',
  'made-up agent': 'NewThing/1.0',
  'named preview that looks like Safari': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1',
  'named preview that looks like Chrome': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Slack-ImgProxy',
  'Googlebot smartphone (looks like Chrome)': 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.126 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  Lighthouse: 'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse',
  'TikTok spider': 'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; TikTokSpider; ttspider-feedback@tiktok.com)',
};
for (const [name, ua] of Object.entries(previewAgents)) {
  errors.length = 0;
  const r = await tap('tiktok', {}, { 'x-forwarded-for': '1.2.3.4', 'user-agent': ua });
  check(`${name}: same 302`, r.out.status === 302 && r.out.headers.location === '/?src=tiktok', r.out);
  check(`${name}: no row`, r.rows.length === 0, r.rows);
  check(`${name}: no limiter call`, r.rpcCalls.length === 0, r.rpcCalls.length);
  check(`${name}: agent never logged`, !errors.some((e) => e.includes(ua)), errors);
}
const peopleAgents: Record<string, string> = {
  'iPhone Safari': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'Mac Safari': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Android Chrome': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36',
  'iPhone Chrome (CriOS)': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.153 Mobile/15E148 Safari/604.1',
  'Desktop Chrome': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Android Firefox': 'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0',
  'iPhone Firefox (FxiOS)': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/128.0 Mobile/15E148 Safari/605.1.15',
  'Android Edge (EdgA)': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 EdgA/126.0.2592.80',
  'iPhone Edge (EdgiOS)': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/126.2592.86 Mobile/15E148 Safari/605.1.15',
  'Desktop Edge (Edg)': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.2592.87',
  'Samsung Internet': 'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
  'TikTok iPhone in-app': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 musical_ly_35.1.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en Region/US ByteFullLocale/en WKWebView/1 BytedanceWebview/d8a21c6',
  'TikTok Android in-app': 'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 trill_350102 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/musical_ly app_version/35.1.2 ByteLocale/en BytedanceWebview/d8a21c6',
  'Instagram iPhone in-app': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 337.0.3.23.54 (iPhone15,2; iOS 17_5; en_US; en; scale=3.00; 1179x2556; 614231253)',
  'Instagram Android in-app': 'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 Instagram 337.0.0.35.102 Android (34/14; 480dpi; 1080x2340; samsung; SM-S918B; dm3q; qcom; en_US; 614231000)',
  'Facebook iPhone in-app': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.43.108;FBBV/606497466;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBID/phone;FBLC/en_US;FBOP/5;FBRV/0]',
  'Facebook Android in-app': 'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/470.0.0.37.109;]',
  'Snapchat iPhone in-app': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Snapchat/13.0.0.48 (like Safari/8618.2.12.10.6, panda)',
  'Snapchat Android in-app': 'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 Snapchat/13.0.0.48',
  'Pinterest iPhone in-app': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [Pinterest/iOS]',
  'Pinterest Android in-app': 'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 [Pinterest/Android]',
  'LinkedIn iPhone in-app': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [LinkedInApp]/9.29.3021',
  'LinkedIn Android in-app': 'Mozilla/5.0 (Linux; Android 14; SM-S918B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.71 Mobile Safari/537.36 [LinkedInApp]/4.1.960',
  'Android with a CUBOT phone': 'Mozilla/5.0 (Linux; Android 12; CUBOT X50 Build/SP1A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
};
for (const [name, ua] of Object.entries(peopleAgents)) {
  errors.length = 0;
  const r = await tap('creators/jane', { save: 'ok' }, { 'x-forwarded-for': '5.6.7.8', 'user-agent': ua });
  const row = r.rows[0] ?? {};
  const keys = Object.keys(row).filter((k) => k !== 'table').sort();
  check(`${name}: one row`, r.rows.length === 1 && row.channel === 'creators' && row.creator === 'jane', r.rows);
  check(`${name}: row holds only channel and creator`, JSON.stringify(keys) === '["channel","creator"]', keys);
  check(`${name}: row does not hold the agent`, !JSON.stringify(row).includes(ua.slice(0, 20)), row);
  check(`${name}: 302`, r.out.status === 302 && r.out.headers.location === '/?src=creators', r.out);
  const failed = await tap('tiktok', { save: 'error' }, { 'user-agent': ua });
  check(`${name}: a failed save does not log the agent`, failed.out.status === 302 && !errors.some((e) => e.includes(ua.slice(0, 20))), errors);
}

// ---------------------------------------------------------------------------
// 11. Only a person's GET counts: no agent, or any other method, forwards with no row
// ---------------------------------------------------------------------------
{
  const r = await tap('tiktok', {}, { 'x-forwarded-for': '1.2.3.4' });
  check('missing agent: same 302', r.out.status === 302 && r.out.headers.location === '/?src=tiktok', r.out);
  check('missing agent: no row, no limiter call', r.rows.length === 0 && r.rpcCalls.length === 0, r);
}
for (const method of ['HEAD', 'POST', 'OPTIONS', 'PUT', 'DELETE']) {
  const r = await tap('tiktok', {}, undefined, method);
  check(`${method}: same 302`, r.out.status === 302 && r.out.headers.location === '/?src=tiktok', r.out);
  check(`${method}: no row, no limiter call, nothing deferred`, r.rows.length === 0 && r.rpcCalls.length === 0 && r.deferredCount === 0, r);
}
{
  const r = await tap('tiktok', {}, undefined, 'get');
  check('lowercase get still counts', r.rows.length === 1, r.rows);
}

clearInterval(keepAlive);
process.stdout.write(`channelLinks: ${passes} passed, ${failures} failed\n`);
if (failures > 0) process.exit(1);

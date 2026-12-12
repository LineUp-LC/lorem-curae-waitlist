// ----------------------------------------------------------------------------
// CHANNEL LINKS (Tracker card "give each channel its own loremcurae.com link").
// The ONE allowed list, used by api/go.ts (the tap) and api/signup.ts (the
// signup's channel). SYNC PAIR with the two CHECKs in
// supabase/migrations/20261212190500_channel_taps.sql (channel_taps.channel and
// waitlist.channel); tests/channelLinks.test.ts fails when they drift.
// Browser code does not import this file (a dev server serves api/ as routes);
// the form only carries ?src through, and the server checks it here.
// ----------------------------------------------------------------------------

export const CHANNELS = ['tiktok', 'instagram', 'reddit', 'producthunt', 'creators'] as const;
export type KnownChannel = (typeof CHANNELS)[number];
export type Channel = KnownChannel | 'unknown';

/**
 * Taps per address per 10-minute window (the database's window). Its own number,
 * well above signups' 30, so a shared phone network does not undercount a busy
 * moment. Sent to public.hit_request_limit as p_limit (api/go.ts).
 */
export const TAP_LIMIT_PER_WINDOW = 300;

/** One creator's short name: lowercase letters, digits, hyphen, 1 to 30 characters. */
export const CREATOR_NAME_RE = /^[a-z0-9-]{1,30}$/;

/**
 * Where a tap is forwarded: the ONE setting. Today everyone goes to the waitlist
 * page. Fill in ios / android with a store link once Curae is listed; the phone
 * type is read from the request only to pick one and is never saved.
 * A site path (starting with "/") gets ?src=<channel>; a store link is used as is.
 */
export const CHANNEL_LINK_DESTINATION: { default: string; ios: string | null; android: string | null } = {
  default: '/',
  ios: null,
  android: null,
};

function isKnownChannel(value: string): value is KnownChannel {
  return (CHANNELS as readonly string[]).includes(value);
}

/** Lowercase and drop one trailing slash, so "TikTok" and "tiktok/" read as "tiktok". */
function normalize(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.endsWith('/') ? lower.slice(0, -1) : lower;
}

/**
 * Reads the part of the link after /go/ ("tiktok", "creators/jane-doe", "TikTok/").
 * Anything not on the list, including a creator name that breaks the rule, is
 * "unknown" with no creator.
 */
export function parseGoPath(raw: unknown): { channel: Channel; creator: string | null } {
  const value = Array.isArray(raw) ? raw.join('/') : raw;
  if (typeof value !== 'string') return { channel: 'unknown', creator: null };
  const parts = normalize(value).split('/');
  if (parts.length === 1 && isKnownChannel(parts[0])) return { channel: parts[0], creator: null };
  if (parts.length === 2 && parts[0] === 'creators' && CREATOR_NAME_RE.test(parts[1])) {
    return { channel: 'creators', creator: parts[1] };
  }
  return { channel: 'unknown', creator: null };
}

/**
 * The channel a signup stores: no src (absent, null or empty) is null; a src on
 * the list is that channel; anything else sent is "unknown". Never trusts the
 * client's value without this check.
 */
export function channelForSignup(src: unknown): Channel | null {
  if (src === undefined || src === null || src === '') return null;
  if (typeof src !== 'string') return 'unknown';
  const value = normalize(src);
  return isKnownChannel(value) ? value : 'unknown';
}

// ----------------------------------------------------------------------------
// WHO COUNTS AS A TAP (Ethan's rule: count only real browsers; never try to list
// every bot on the internet). A row is saved ONLY for a GET whose User-Agent is on
// the browser allowlist below AND carries no robot word. Everything else (an empty
// agent, scripts, unknown agents, link previews, HEAD and other methods) gets the
// same 302 with no row and no limiter call. The agent is read only here and is
// never stored or logged.
// ----------------------------------------------------------------------------

/**
 * Real browsers, matched anywhere in the header (ignoring case): Safari, Chrome
 * (CriOS on iPhone), Firefox (FxiOS), Edge (Edg, EdgiOS, EdgA), Samsung Internet,
 * and the in-app browsers of TikTok, Instagram, Facebook, Snapchat, Pinterest and
 * LinkedIn.
 */
export const BROWSER_AGENT_TOKENS = [
  'Safari/', 'Chrome/', 'CriOS/', 'Firefox/', 'FxiOS/', 'Edg/', 'EdgiOS/', 'EdgA/', 'SamsungBrowser/',
  'musical_ly', 'BytedanceWebview', 'TikTok', 'Instagram', 'FBAN/', 'FBAV/', 'FB_IAB/',
  'Snapchat', 'Pinterest', 'LinkedInApp',
] as const;

/**
 * Named link previews and crawlers that look like browsers (iMessage's preview,
 * for one, carries "Safari/" and "facebookexternalhit"). Not "Pinterest/":
 * Pinterest's in-app browser sends "[Pinterest/iOS]" and "[Pinterest/Android]"
 * for real people; its fetcher ("Pinterest/0.2 (+...bot.html)") has the robot word.
 */
export const LINK_PREVIEW_AGENTS = [
  'facebookexternalhit', 'Facebot', 'Twitterbot', 'Slackbot', 'Slack-ImgProxy', 'Discordbot',
  'WhatsApp', 'TelegramBot', 'LinkedInBot', 'Applebot', 'AppleNewsBot', 'Pinterestbot',
  'redditbot', 'SkypeUriPreview', 'Googlebot', 'bingbot', 'Embedly',
] as const;

// The robot words. "bot" must stand alone or end a product name ("SomeBot/1.0"),
// so a phone model such as "CUBOT X30" in a normal Android header is not caught.
const ROBOT_WORD_RE = /\bbot\b|bot\/|crawler|spider|preview|HeadlessChrome|Lighthouse/i;

function includesAny(ua: string, names: readonly string[]): boolean {
  const lower = ua.toLowerCase();
  return names.some((name) => lower.includes(name.toLowerCase()));
}

/** True when the agent carries a robot word or names a known link preview. */
export function hasRobotWord(userAgent: string): boolean {
  return ROBOT_WORD_RE.test(userAgent) || includesAny(userAgent, LINK_PREVIEW_AGENTS);
}

/** True when the agent is on the real-browser allowlist. */
export function isBrowserAgent(userAgent: string): boolean {
  return includesAny(userAgent, BROWSER_AGENT_TOKENS);
}

/** The one test api/go.ts uses: a GET from a real browser with no robot word. */
export function isCountableTap(method: string | undefined, userAgent: string | undefined): boolean {
  if ((method ?? '').toUpperCase() !== 'GET') return false;
  const ua = (userAgent ?? '').trim();
  if (!ua) return false;
  return isBrowserAgent(ua) && !hasRobotWord(ua);
}

/** The 302 target for a tap on this channel. */
export function forwardUrl(channel: Channel, userAgent: string | undefined): string {
  const ua = userAgent ?? '';
  let target = CHANNEL_LINK_DESTINATION.default;
  if (CHANNEL_LINK_DESTINATION.ios && /iPhone|iPad|iPod/i.test(ua)) target = CHANNEL_LINK_DESTINATION.ios;
  else if (CHANNEL_LINK_DESTINATION.android && /Android/i.test(ua)) target = CHANNEL_LINK_DESTINATION.android;
  if (!target.startsWith('/')) return target;
  return `${target}${target.includes('?') ? '&' : '?'}src=${encodeURIComponent(channel)}`;
}

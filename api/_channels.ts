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

/**
 * Link previews and crawlers (a chat app or social site fetching the link to
 * draw a card) are not people tapping: api/go.ts still forwards them but saves
 * no row. The User-Agent is read only to decide this and is never stored or logged.
 * Named agents match anywhere in the header, ignoring case.
 */
export const LINK_PREVIEW_AGENTS = [
  'facebookexternalhit', 'Facebot', 'Twitterbot', 'Slackbot', 'Slack-ImgProxy', 'Discordbot',
  'WhatsApp', 'TelegramBot', 'LinkedInBot', 'Applebot', 'AppleNewsBot', 'Pinterestbot', 'Pinterest/',
  'redditbot', 'SkypeUriPreview', 'Googlebot', 'bingbot', 'Embedly',
] as const;

// The generic words. "bot" must stand alone or end a product name ("SomeBot/1.0"),
// so a phone model such as "CUBOT X30" in a normal Android header is not caught.
const GENERIC_PREVIEW_RE = /\bbot\b|bot\/|crawler|spider|preview/i;

export function isLinkPreviewAgent(userAgent: string | undefined): boolean {
  if (!userAgent) return false;
  const ua = userAgent.toLowerCase();
  return LINK_PREVIEW_AGENTS.some((name) => ua.includes(name.toLowerCase())) || GENERIC_PREVIEW_RE.test(userAgent);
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

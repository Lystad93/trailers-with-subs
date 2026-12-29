// Asks YouTube's official Data API which countries videos can be watched in, before they are
// offered. Optional: needs YOUTUBE_API_KEY. One request covers 50 videos, goes to Google's API and
// not to youtube.com, and so has nothing to do with bot checks. Without a key a blocked video is
// only discovered when it is fetched (see blocked.js).
import { env, log, logThrottled } from './env.js';
import { Memo } from './memo.js';
import { markBlocked } from './blocked.js';

const API = 'https://www.googleapis.com/youtube/v3/videos';
const HOUR = 60 * 60 * 1000;
const asked = new Memo({ max: 50000 }); // video id → true once answered
const lengths = new Memo({ max: 50000 }); // video id → seconds
let pausedUntil = 0;

/** Seconds in YouTube's notation, "PT2M26S"; null for anything else. */
export function secondsOf(iso) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || '');
  return (m && Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) || null;
}

/** How long a YouTube video is, when the API has said so. */
export const lengthOf = (videoId) => lengths.get(videoId) ?? null;

/** Can it be watched in this country? */
export function watchableIn(restriction, country) {
  if (Array.isArray(restriction?.allowed)) return restriction.allowed.includes(country);
  if (Array.isArray(restriction?.blocked)) return !restriction.blocked.includes(country);
  return true;
}

async function ask(ids, { key, viewer, server, fetchImpl }) {
  const url = new URL(API);
  url.searchParams.set('part', 'contentDetails');
  url.searchParams.set('id', ids.join(','));
  url.searchParams.set('fields', 'items(id,contentDetails(duration,regionRestriction))');
  try {
    const res = await fetchImpl(url, { headers: { 'x-goog-api-key': key, accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    const body = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(body?.items)) throw new Error(`HTTP ${res.status}${body?.error?.message ? ` (${String(body.error.message).slice(0, 200)})` : ''}`);
    const found = new Map(body.items.map((v) => [v.id, v]));
    for (const id of ids) {
      asked.set(id, true, 72 * HOUR);
      const video = found.get(id);
      const seconds = secondsOf(video?.contentDetails?.duration);
      if (seconds) lengths.set(id, seconds, 72 * HOUR);
      const restriction = video?.contentDetails?.regionRestriction;
      for (const [country, forViewer] of [[server, false], [viewer, true]]) {
        if (!video) await markBlocked(id, 'private or removed', { viewer: forViewer });
        else if (!watchableIn(restriction, country)) await markBlocked(id, `cannot be watched in ${country}`, { viewer: forViewer });
      }
    }
  } catch (err) {
    // The check is a help, not a condition: go on without it for a while.
    pausedUntil = Date.now() + HOUR;
    logThrottled('youtube-api', HOUR, 'warn', `YouTube Data API: ${err.message}; countries are not checked for an hour. Is "YouTube Data API v3" enabled for YOUTUBE_API_KEY?`);
  }
}

/**
 * Finds out which of the videos are blocked, and notes them. Waits at most budgetMs; resolves to
 * false when the answer was not in by then (it is noted when it comes).
 */
export async function checkRegions(ids, { budgetMs = 1500, key = env.youtubeApiKey, viewer = env.viewerCountry, server = env.serverCountry, fetchImpl = fetch } = {}) {
  const unknown = [...new Set(ids)].filter((id) => !asked.get(id)).slice(0, 50);
  if (!key || !unknown.length || Date.now() < pausedUntil) return true;
  let timer;
  const late = new Promise((r) => (timer = setTimeout(() => r(false), budgetMs)));
  const done = await Promise.race([ask(unknown, { key, viewer, server, fetchImpl }).then(() => true), late]);
  clearTimeout(timer);
  if (!done) log.debug(`YouTube Data API: no answer within ${budgetMs} ms about ${unknown.length} videos; noted when it comes`);
  return done;
}

export function resetRegionsForTests() {
  asked.store.clear();
  lengths.store.clear();
  pausedUntil = 0;
}

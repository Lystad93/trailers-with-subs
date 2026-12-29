// Trailers from Plex's public catalogue: 1080p MP4 files, in English and without any subtitle track.
// The way to them (an anonymous token, match on IMDb id, the title's extras) was learned from
// trailers-ng (github.com/skoruppa/trailers-ng, MIT). No account is used.
import { randomUUID } from 'node:crypto';
import { env, log, logThrottled } from './env.js';
import { Memo, DiskMemo } from './memo.js';
import { createLimiter } from './tmdb.js';
import { isBlocked } from './blocked.js';
import { RECAP, seasonIn, fullPerSeason, onePerSeason } from './seasons.js';
import { isApple } from './apple.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const METADATA = 'https://metadata.provider.plex.tv/library/metadata';
const FILE_HOST = 'video.internetvideoarchive.net';
const MIN_SECONDS = 45; // shorter ones are spots
const MAX_SECONDS = 300;
const MAX_RECAP_SECONDS = 600;
const NOT_TRAILER = /\b(featurette|interview|behind the scenes|making of|opening look|title sequence|cast (?:reveal|announcement))\b/i;
const LESSER = /\b(teaser|sneak peek|look|announcement|clip|home ent|theaters|brickified|subtitled)\b/i;

/** Plex trailers are named plex-iva-<number> where a YouTube trailer has its video id: always longer than one. */
export const isPlex = (videoId) => /^plex-iva-\d{4,12}$/.test(videoId);
/** A trailer that does not come from YouTube. */
export const isDirect = (videoId) => isApple(videoId) || isPlex(videoId);

/** Can a trailer without a subtitle track get Norwegian text? */
export { captionsOn as canCaption } from './captions.js';

const HEADERS = { accept: 'application/json', 'x-plex-client-identifier': randomUUID(), 'x-plex-product': 'Plex Web', 'x-plex-version': '4.141.1' };
const PAUSE_MS = 10 * 60 * 1000;
const limiter = createLimiter({ concurrency: 4, perSecond: 4, burst: 8 }); // a series takes eight requests
const tokens = new Memo({ max: 1 });
const lists = new DiskMemo('plex-trailers', { max: 5000 }); // title → its trailers
const files = new DiskMemo('plex-files', { max: 10000 }); // video id → { url, title, seconds, height }
let failures = 0;
let pausedUntil = 0;

async function getJson(url, fetchImpl, options = {}) {
  return limiter.run(async () => {
    if (Date.now() < pausedUntil) throw new Error('Plex: left alone for a while');
    let status = 0;
    try {
      const res = await fetchImpl(url, { ...options, headers: { ...HEADERS, ...options.headers }, signal: AbortSignal.timeout(8000) });
      status = res.status;
      if (status !== 404 && !res.ok) throw new Error(`HTTP ${status}`);
      const body = status === 404 ? null : await res.json();
      failures = 0;
      return body;
    } catch (err) {
      if (status === 401) tokens.store.clear(); // a new one is asked for next time
      failures++;
      if (status === 403 || status === 429 || failures >= 3) {
        pausedUntil = Date.now() + PAUSE_MS;
        failures = 0;
        logThrottled('plex-paused', HOUR, 'warn', `Plex: ${err.message}; not asked for 10 minutes`);
      }
      throw new Error(`Plex: ${err.message}`);
    }
  });
}

const token = (fetchImpl) =>
  tokens.wrap('token', 7 * DAY, async () => {
    const body = await getJson('https://plex.tv/api/v2/users/anonymous', fetchImpl, { method: 'POST' });
    if (typeof body?.authToken !== 'string') throw new Error('Plex: gave no token');
    return body.authToken;
  });

async function metadata(where, fetchImpl) {
  const body = await getJson(`${METADATA}/${where}`, fetchImpl, { headers: { 'x-plex-token': await token(fetchImpl) } });
  return Array.isArray(body?.MediaContainer?.Metadata) ? body.MediaContainer.Metadata : [];
}

const https = (value, host) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (!host || url.hostname === host) ? url.href : null;
  } catch {
    return null;
  }
};

/**
 * The full trailers among a title's extras, in Plex's order; teasers and the like only when there is nothing else, for
 * that season if it is a series. `season`: null = the series itself, a number = one of its seasons.
 */
export function trailersIn(extras, film = '', season) {
  const all = [];
  for (const extra of extras) {
    const videoId = `plex-${extra?.ratingKey}`;
    // The qualities listed share one address, which gives the best of them.
    const media = [...(extra?.Media || [])].sort((a, b) => (Number(b.videoResolution) || 0) - (Number(a.videoResolution) || 0))[0];
    const url = https(media?.url, FILE_HOST);
    const seconds = Math.round(Number(extra?.duration) / 1000);
    const title = String(extra?.title || '');
    if (extra?.subtype !== 'trailer' || !isPlex(videoId) || !url || NOT_TRAILER.test(title) || !(seconds >= MIN_SECONDS && seconds <= (RECAP.test(title) ? MAX_RECAP_SECONDS : MAX_SECONDS))) continue;
    // "Oppenheimer (Trailer 2)", just "Oppenheimer", or "The Batman: The Bat And The Cat (International Trailer)".
    // What follows the film's name says what it is.
    const bracket = /\(([^()]+)\)\s*$/.exec(title)?.[1];
    const named = film && title.toLowerCase().startsWith(`${film.toLowerCase()}: `) ? title.slice(film.length + 2).replace(/\s*\([^()]+\)\s*$/, '').trim() : '';
    const about = season === undefined ? { rest: named, season: null } : seasonIn(named, season);
    const after = about.rest;
    const kind = bracket || after;
    all.push({ videoId, url, title, season: about.season, recap: RECAP.test(title), name: [after, bracket].filter(Boolean).join(' · ') || 'Trailer', seconds, height: Number(media.height) || 1080, thumbnail: https(extra.thumb), full: !kind || (/trailer/i.test(kind) && !LESSER.test(kind)) });
  }
  return fullPerSeason(all, (t) => t.full);
}

// A series has the trailers of its seasons with the seasons (seen on 8 series, 2026-12-29). Each costs a request, so
// only the newest are asked about; a season that is only announced has none yet.
const SEASONS = 5;

async function seasonTrailers(show, fetchImpl) {
  const seasons = (await metadata(`${show.ratingKey}/children`, fetchImpl)).filter((s) => s.index > 0 && /^[\w-]+$/.test(s.ratingKey || ''));
  const newest = seasons.sort((a, b) => b.index - a.index).slice(0, SEASONS);
  return (await Promise.all(newest.map(async (s) => trailersIn(await metadata(`${s.ratingKey}/extras`, fetchImpl), show.title, s.index)))).flat();
}

/** The title's Plex trailers: [{ videoId, name, season, recap, seconds, thumbnail }]. */
export async function findPlexTrailers({ imdb, tmdbType }, { max = 2, days = 1, fetchImpl = fetch } = {}) {
  if (!/^tt\d+$/.test(imdb || '')) return [];
  const found = await lists.wrap(`${tmdbType}:${imdb}:3`, (v) => (v.incomplete ? 1 / 24 : v.length ? days : Math.max(3, days)) * DAY, async () => {
    const [match] = await metadata(`matches?type=${tmdbType === 'tv' ? 2 : 1}&guid=imdb://${imdb}`, fetchImpl);
    if (!/^[\w-]+$/.test(match?.ratingKey || '')) return [];
    const own = metadata(`${match.ratingKey}/extras`, fetchImpl);
    // Without the seasons the series still has its own trailers; the seasons are asked for again within the hour.
    const seasons = tmdbType === 'tv' ? seasonTrailers(match, fetchImpl).catch(() => null) : [];
    const [bySeasons, extras] = await Promise.all([seasons, own]);
    const found = [...(bySeasons || []), ...trailersIn(extras, match.title, tmdbType === 'tv' ? null : undefined)];
    const list = found.map(({ videoId, url, title, name, season, recap, seconds, height, thumbnail }) => {
      files.set(videoId, { url, title, seconds, height }, 60 * DAY); // longer than a list or a player keeps the trailer
      return { videoId, name, season, recap, seconds, thumbnail };
    });
    return bySeasons ? list : Object.assign(list, { incomplete: true });
  });
  return onePerSeason(found.filter((t) => !isBlocked(t.videoId)), max).slice(0, max);
}

/** The trailer's details in the shape yt-dlp gives YouTube's. */
export async function getPlexInfo(videoId) {
  const file = files.get(videoId);
  if (!file) throw new Error('this Plex trailer is not known here any more');
  log.debug(`${videoId}: ${file.title} from Plex`);
  return {
    id: videoId, title: file.title, duration: file.seconds, language: 'en', plex: file.url, subtitles: {}, automatic_captions: {},
    formats: [{ format_id: 'plex', protocol: 'https', url: file.url, vcodec: 'avc1', acodec: 'mp4a.40.2', height: file.height, language: 'en' }],
  };
}

/** Arguments for an ffmpeg that writes the file to its output, as it is. The address leads to another that lasts 12 minutes. */
export const plexSourceArgs = (url) => [
  '-hide_banner', '-loglevel', 'error', '-nostdin',
  '-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5',
  '-i', url, '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-f', 'matroska', '-',
];

export function resetPlexForTests() {
  for (const memo of [tokens, lists, files]) memo.store.clear();
  failures = pausedUntil = 0;
}

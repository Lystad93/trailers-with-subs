// Fetches and translates subtitles ahead of time for the titles on chosen MDBList lists, so the
// first play has them. AIOMetadata asks about every catalog title, and its warm-up looks just like
// a person opening a title, so stream requests never start this: only the lists do.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env, log } from './env.js';
import { decodeConfig } from './config.js';
import { findTrailers } from './trailers.js';
import { getInfo } from './youtube.js';
import { isApple, getAppleInfo } from './apple.js';
import { isPlex, getPlexInfo } from './plex.js';
import { MAIN, routeStatus, noteRouteError, noteRouteWorks, BOT_CHECK, RATE_LIMITED, botCheckHint } from './ytdlp.js';
import { norwegianSubtitles, readSubCache } from './media.js';
import { noSubs, noteNoSubs } from './nosubs.js';
import { noteIfBlocked } from './blocked.js';

const HOUR = 60 * 60 * 1000;
const FIRST_RUN_MS = 2 * 60 * 1000; // lets the channel lists load first
const MAX_FAILURES_IN_A_ROW = 3;
const GONE = /Video unavailable|confirm your age/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let status = null;
export const prefetchStatus = () => (env.prefetchLists.length ? { lists: env.prefetchLists.length, ...status } : null);

/** https://mdblist.com/lists/<user>/<list> → the address that gives it as JSON; null for anything else. */
export function listJsonUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (!/^(www\.)?mdblist\.com$/i.test(url.hostname)) return null;
  const m = /^\/lists\/([^/]+)\/([^/]+)(?:\/json)?\/?$/.exec(url.pathname);
  return m ? `https://mdblist.com/lists/${m[1]}/${m[2]}/json` : null;
}

/** MDBList entries → [{ type, id, title }], without repeats. */
export function titlesOf(entries) {
  const out = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    const type = e?.mediatype === 'movie' ? 'movie' : e?.mediatype === 'show' ? 'series' : null;
    if (!type) continue;
    const imdb = /^tt\d+$/.test(e.imdb_id || '') ? e.imdb_id : null;
    const id = imdb || (Number.isInteger(e.id) && e.id > 0 ? `tmdb:${e.id}` : null);
    if (id) out.set(`${type}/${id}`, { type, id, title: e.title || id });
  }
  return [...out.values()];
}

/** The settings in a manifest URL (the default ones without a URL); null when they cannot be read. */
export function settingsFrom(manifestUrl) {
  if (!manifestUrl) return decodeConfig('');
  try {
    const parts = new URL(manifestUrl).pathname.split('/').filter(Boolean);
    return parts.at(-1) === 'manifest.json' ? decodeConfig(parts.at(-2) || '') : null;
  } catch {
    return null;
  }
}

async function fetchList(input, fetchImpl) {
  const url = listJsonUrl(input);
  if (!url) throw new Error('not an MDBList list address (https://mdblist.com/lists/<user>/<list>)');
  const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`MDBList answered HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error('MDBList did not send a list');
  return titlesOf(body);
}

// The main route only: a round must not get the fallbacks' accounts blocked too.
async function mainInfo(videoId) {
  if (isApple(videoId)) return getAppleInfo(videoId);
  if (isPlex(videoId)) return getPlexInfo(videoId);
  const main = routeStatus()[MAIN];
  if (main.until) throw new Error(`the main YouTube route is down (${main.reason})`); // rested: worth a try, also with an ended session
  try {
    const info = await getInfo(videoId, { only: MAIN });
    if (!main.ok) noteRouteWorks(MAIN);
    return info;
  } catch (err) {
    noteRouteError(MAIN, err);
    throw err;
  }
}

/**
 * One round over the lists. Each title's first trailer that needs subtitles gets them, one at a
 * time. Stops early when YouTube blocks the server or several trailers in a row fail.
 */
export async function runPrefetch({
  lists = env.prefetchLists,
  config = settingsFrom(env.prefetchManifest),
  max = env.prefetchMax,
  gapMs = env.prefetchGapMs,
  fetchImpl = fetch,
  find = findTrailers,
  loadInfo = mainInfo,
  subtitles = norwegianSubtitles,
} = {}) {
  const counts = { titles: 0, fetched: 0, ready: 0, noTrailer: 0, noSubtitles: 0, blocked: 0, failed: 0, stopped: null };
  const titles = new Map();
  for (const list of lists) {
    try {
      for (const t of await fetchList(list, fetchImpl)) titles.set(`${t.type}/${t.id}`, t);
    } catch (err) {
      log.warn(`prefetch: could not read ${list}: ${err.message}`);
    }
  }
  counts.titles = titles.size;

  const handled = new Set();
  let asked = 0;
  let failuresInARow = 0;
  const fail = (what, err) => {
    counts.failed++;
    failuresInARow++;
    log.debug(`prefetch: ${what}: ${err}`);
    if (failuresInARow >= MAX_FAILURES_IN_A_ROW) counts.stopped = `${failuresInARow} failures in a row`;
  };

  const queue = [...titles.values()];
  for (const title of queue) {
    if (counts.stopped) break;
    let trailer;
    try {
      // The dub search is for the trailer list only; it would cost YouTube searches here.
      const trailers = await find(title.type, title.id, { ...config, search: 'off' }, { tmdbKey: env.tmdbKey });
      const subbed = trailers.filter((t) => t.mode === 'sub');
      // Text in the picture needs nothing, but a 4K trailer after it does.
      trailer = (subbed[0]?.burned && !subbed[0].uhd && subbed.find((t) => t.uhd && !t.burned)) || subbed[0];
    } catch (err) {
      fail(title.title, err.message);
      continue;
    }
    if (!trailer) {
      counts.noTrailer++;
      continue;
    }
    const { videoId } = trailer;
    if (handled.has(videoId)) continue;
    handled.add(videoId);
    if (trailer.burned || (await readSubCache(videoId, config.auto))) {
      counts.ready++;
      continue;
    }
    if (noSubs(videoId, config.auto)) {
      counts.noSubtitles++;
      continue;
    }
    if (asked >= max) {
      counts.stopped = `PREFETCH_MAX (${max}) reached`;
      break;
    }
    if (asked++ > 0) await sleep(gapMs);

    try {
      const result = await subtitles(videoId, await loadInfo(videoId), config.auto, { patient: true });
      if (result.srt) {
        counts.fetched++;
        failuresInARow = 0;
      } else if (result.none) {
        counts.noSubtitles++;
        failuresInARow = 0;
      } else {
        fail(`${title.title} [${videoId}]`, 'no subtitles this time');
      }
    } catch (err) {
      if (/main YouTube route is down/.test(err.message)) {
        counts.stopped = err.message;
      } else if (BOT_CHECK.test(err.message)) {
        counts.failed++;
        counts.stopped = 'YouTube bot check';
        botCheckHint('fetching subtitles ahead of time');
      } else if (RATE_LIMITED.test(err.message)) {
        counts.failed++;
        counts.stopped = 'YouTube rate limit';
      } else if (await noteIfBlocked(videoId, err)) {
        counts.blocked++;
        failuresInARow = 0;
        queue.push(title); // its next trailer is offered from now on
      } else if (GONE.test(err.message)) {
        counts.noSubtitles++;
        failuresInARow = 0;
        await noteNoSubs(videoId, config.auto, true);
      } else {
        fail(`${title.title} [${videoId}]`, err.message);
      }
    }
  }

  const line =
    `prefetch: ${counts.titles} titles on the lists: subtitles fetched for ${counts.fetched}, ${counts.ready} had them already, ` +
    `${counts.noSubtitles} without usable subtitles, ${counts.blocked} not available to this server, ${counts.noTrailer} without a trailer to subtitle, ${counts.failed} failed`;
  if (counts.stopped) log.warn(`${line}. Stopped early: ${counts.stopped}; the rest is tried in the next round`);
  else log.info(line);
  return counts;
}

// When the last round ended, so that a restart does not start a new one and wear the account out.
const roundFile = () => path.join(env.cacheDir, 'prefetch.json');
const asked = () => JSON.stringify([env.prefetchLists, env.prefetchManifest]);

/** How long until the next round: at once (nearly) the first time and when the lists have changed. */
export async function firstDelay(now = Date.now()) {
  try {
    const last = JSON.parse(await fsp.readFile(roundFile(), 'utf8'));
    if (last.asked === asked()) return Math.max(FIRST_RUN_MS, Math.min(last.at + env.prefetchHours * HOUR - now, env.prefetchHours * HOUR));
  } catch {
    /* no round yet */
  }
  return FIRST_RUN_MS;
}

export const noteRound = (at = Date.now()) =>
  fsp.writeFile(roundFile(), JSON.stringify({ at, asked: asked() })).catch((err) => log.warn(`prefetch: could not save when it ran: ${err.message}`));

export async function startPrefetch() {
  if (!env.prefetchLists.length) return;
  const config = settingsFrom(env.prefetchManifest);
  if (!config) {
    log.warn('prefetch: PREFETCH_MANIFEST is not a manifest URL of this addon; nothing is fetched ahead of time');
    return;
  }
  if (!config.tmdb && !env.tmdbKey) {
    log.warn('prefetch: needs a TMDB key, in TMDB_API_KEY or in the settings of PREFETCH_MANIFEST; nothing is fetched ahead of time');
    return;
  }
  const wait = await firstDelay();
  log.info(`prefetch: subtitles for ${env.prefetchLists.length} MDBList list(s), every ${env.prefetchHours} hours; the next round starts in ${Math.round(wait / 60000)} minutes`);
  // The next round is planned when one ends, so two never overlap.
  const round = async () => {
    try {
      const counts = await runPrefetch({ config });
      status = { lastRun: new Date().toISOString(), ...counts };
      await noteRound();
    } catch (err) {
      log.warn(`prefetch: ${err.message}`);
    }
    setTimeout(round, env.prefetchHours * HOUR).unref();
  };
  setTimeout(round, wait).unref();
}

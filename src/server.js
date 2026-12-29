import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env, log, logThrottled } from './env.js';
import { decodeConfig, encodeConfig, makeProfile, parseProfile, DEFAULTS } from './config.js';
import { findTrailers, findAlternative, foreignName, rememberTitle } from './trailers.js';
import { initMedia, hasSubs, markUnsubtitled, sign, handlePlay, cacheKey as fileKey, finalPath } from './media.js';
import { noSubs } from './nosubs.js';
import { isBlocked, isBlockedForViewer } from './blocked.js';
import { Memo, DiskMemo, loadMemos, saveMemos } from './memo.js';
import { YT_ID } from './youtube.js';
import { isApple, prepareApple } from './apple.js';
import { canStream, handleStream } from './applestream.js';
import { isPlex, isDirect, canCaption } from './plex.js';
import { routeStatus, checkRoutes, youtubeDown } from './ytdlp.js';
import { startPrefetch, prefetchStatus } from './prefetch.js';
import { startChannelIndex, indexStatus } from './channels.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
const configureHtml = () => fs.readFileSync(path.join(here, '..', 'public', 'configure.html'), 'utf8');

export function manifest() {
  return {
    id: 'community.trailers-with-subs.no',
    version: pkg.version,
    name: 'Norske trailere',
    description: 'Norwegian dubbed trailers, and English trailers with Norwegian subtitles, in the best quality YouTube has. Made for AIOMetadata’s “trailer addon” setting.',
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false },
  };
}

function baseUrl(req) {
  if (env.baseUrl) return env.baseUrl;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket.encrypted ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${env.port}`).split(',')[0].trim();
  return `${proto}://${host}`;
}

function json(res, status, body, maxAge = 0) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
  });
  res.end(JSON.stringify(body));
}

// Answers are kept here, and not left to AIOMetadata, which knows only one lifetime for all. One in
// streamMemo is given as it is; what became known about its videos since then ends it early.
const streamMemo = new Memo({ max: 20000 });
const ANSWER_HOURS = { new: 1, released: 6, old: 24 }; // by how likely the title is to get new trailers
const UNFINISHED_ANSWER_MS = 20 * 1000;
// After that the title is looked up again. A catalog page waits only 1.5 s for all its titles, so
// when that is not instant the last finished answer is given meanwhile, also after a restart.
const lastAnswers = new DiskMemo('answers', { max: 20000 });
const LAST_ANSWER_MS = 7 * 24 * 60 * 60 * 1000;
const LAST_ANSWER_AFTER_MS = 300;
const LATE = Symbol('late');
// AIOMetadata keeps an answer for a day, but drops it 5 minutes before the first `expire=` time
// among its links. Every answer gets one: soon when something may change, so that new subtitles, a
// blocked trailer or a new upload do not take a day to show. Asking again is cheap, because what
// YouTube said is remembered here. Direct YouTube links cannot carry it.
const recheckSeconds = (streams) => (streams.partial ? env.partialRecheckSeconds : streams.open ? env.openRecheckSeconds : env.finalRecheckSeconds);
const AIO_EXPIRY_MARGIN_SECONDS = 300;

export function withExpiry(streams, seconds = env.partialRecheckSeconds, now = Date.now()) {
  const expire = Math.floor(now / 1000) + seconds + AIO_EXPIRY_MARGIN_SECONDS;
  return streams.map((s) => (s.url ? { ...s, url: `${s.url}${s.url.includes('?') ? '&' : '?'}expire=${expire}` } : s));
}

const FLAG = { no: '🇳🇴', da: '🇩🇰', sv: '🇸🇪' };

// Whether a video has captions is only known once it has been asked for, so Norwegian text is
// promised only when it is fetched already.
const TEXT = { ready: '🇳🇴', none: 'uten tekst', unknown: '➡🇳🇴' }; // the arrow: will be made, if it can be
const textOf = (videoId, auto) => (hasSubs(videoId, auto) ? 'ready' : noSubs(videoId, auto)?.none || (isPlex(videoId) && !canCaption()) ? 'none' : 'unknown');
// What an answer was based on; when it no longer holds, the answer is made again.
const stateOf = (videos, auto) => videos.map((v) => `${v}:${isBlocked(v) ? 'blocked' : textOf(v, auto)}${isBlockedForViewer(v) ? ' not direct' : ''}`).join() + (youtubeDown() ? ' YouTube down' : '');

// Apple's trailers are played from Apple, with a playlist; the rest are made into a file here.
const endingFor = (videoId, profile, config) => (config.applestream && canStream(videoId, parseProfile(profile)) ? 'm3u8' : 'mkv');

// "Trailer 3 · 4K · 🇳🇴 Tekst · 2:40 (Plex)" and "🇳🇴 Kinotrailer - Whalefall · 2:14 (20th Century Studios)": what
// sets a trailer apart comes first, and the length shows which ones are the same.
function titleFor(t, text, source = t.source || 'YouTube') {
  const length = t.seconds && `${Math.floor(Math.round(t.seconds) / 60)}:${String(Math.round(t.seconds) % 60).padStart(2, '0')}`;
  if (t.mode === 'no') return `${[`${t.label} - ${t.name}`, length].filter(Boolean).join(' · ')} (${source})`;
  return `${[t.seasons && `S${t.seasons.replace(/\d+/g, (n) => n.padStart(2, '0'))}`, t.name, t.uhd && '4K', t.short && 'Short', foreignName(t.lang), text, length].filter(Boolean).join(' · ')} (${source})`;
}

export async function buildStreams(type, id, config, origin, deps = {}) {
  const trailers = await findTrailers(type, id, config, { tmdbKey: env.tmdbKey, searchBudgetMs: env.searchBudgetMs, ...deps });
  const streams = [];
  if (trailers.partial) streams.partial = true;
  streams.stage = trailers.stage;
  streams.videos = trailers.map((t) => t.videoId);
  streams.state = stateOf(streams.videos, config.auto);
  for (const t of trailers) {
    // One that has been made already plays from here, also while YouTube is down.
    const straight = t.straight && !fs.existsSync(finalPath(fileKey(t.videoId, makeProfile(t.mode, config))));
    const text = straight ? 'none' : t.mode !== 'sub' ? null : t.texted ? 'ready' : textOf(t.videoId, config.auto);
    if (text === 'unknown') streams.open = true;
    const title = titleFor(t, TEXT[text]);
    const flag = (t.mode === 'no' && FLAG[t.lang]) || '🇳🇴';
    // Shown by apps that have room for them; AIOMetadata passes both on.
    const details = { description: `${title}\n${t.source || 'YouTube'}`, thumbnail: t.thumbnail || `https://i.ytimg.com/vi/${t.videoId}/hqdefault.jpg` };
    const direct = !isBlockedForViewer(t.videoId);
    if (straight || (t.mode === 'no' && direct && (config.ytno || isBlocked(t.videoId)))) {
      // Nothing is added to a Norwegian trailer, so the player can fetch it from YouTube itself.
      // AIOStreams (2.39.4) puts addresses that start with "https://www.youtube.com/" after all others. With the
      // port written out it is the same address, played the same way, and keeps its place.
      streams.push({ name: straight ? 'Trailer' : `${flag} Trailer`, title, ...(config.ytorder ? { url: `https://www.youtube.com:443/watch?v=${t.videoId}` } : { ytId: t.videoId }), ...details });
      continue;
    }
    const profile = makeProfile(t.mode, config);
    const url = `${origin}/play/${t.videoId}/${profile}/${sign(t.videoId, profile)}.${endingFor(t.videoId, profile, config)}`;
    streams.push({
      name: t.mode === 'no' ? `${flag} Trailer` : text === 'ready' ? '🇳🇴 Tekstet' : 'Trailer',
      title,
      url,
      ...details,
      behaviorHints: { bingeGroup: `trailers-${t.mode}`, notWebReady: true },
    });
    if (config.yt && direct && !isDirect(t.videoId)) streams.push({ name: 'YouTube', title: titleFor({ ...t, uhd: false }, 'uten tekst', 'direkte fra YouTube'), ytId: t.videoId });
  }
  // What was found, so the log shows which trailers a title was given.
  // One line per title with what was found; the full list at LOG_LEVEL=debug.
  const list = (lang, word) => {
    const found = trailers.filter((t) => t.mode === 'no' && (t.lang || 'no') === lang);
    return found.length ? `${word}: ${found.map((t) => `${t.name}${t.short ? ' (Short)' : ''} [${t.videoId}]`).join('; ')}` : '';
  };
  const subbed = trailers.filter((t) => t.mode === 'sub');
  const nordic = [list('no', 'Norwegian'), list('da', 'Danish'), list('sv', 'Swedish')].filter(Boolean);
  const summary = [
    ...(nordic.length ? nordic : ['no Nordic trailer']),
    `${subbed.length} with added subtitles${subbed.some((t) => t.short) ? ' (a Short, nothing else exists)' : ''}${subbed.some((t) => isApple(t.videoId)) ? `, ${subbed.filter((t) => isApple(t.videoId)).length} of them from Apple TV` : ''}${subbed.some((t) => isPlex(t.videoId)) ? `, ${subbed.filter((t) => isPlex(t.videoId)).length} from Plex` : ''}`,
  ].join(' · ');
  log.info(`${trailers.film || `${type}/${id}`} (${id}): ${trailers.length ? summary : 'no trailers'}`);
  log.debug(streams.map((st, i) => `  ${i + 1}. ${st.title} [${st.ytId ? `YouTube ${st.ytId}` : 'served by the addon'}]`).join('\n'));
  return streams;
}

// Where a link to a blocked video is sent. Relative, so it works behind any address or path.
// A player that opened a file goes on to a file; one that opened a playlist can take either.
async function alternative(videoId, profileStr, profile, { playlist = false } = {}) {
  const found = await findAlternative(videoId, profile.mode, { tmdbKey: env.tmdbKey, searchBudgetMs: 12000, deadline: Date.now() + 15000 });
  if (!found) return null;
  const { trailer, config } = found;
  const next = trailer.mode === profile.mode ? profileStr : makeProfile(trailer.mode, config);
  return `../../${trailer.videoId}/${next}/${sign(trailer.videoId, next)}.${playlist ? endingFor(trailer.videoId, next, config) : 'mkv'}`;
}

async function route(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    return res.end();
  }

  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  if (parts[0] === 'health') return json(res, 200, { ok: true, version: pkg.version, channels: indexStatus(), prefetch: prefetchStatus(), youtube: routeStatus() });

  // /play/<videoId>/<profile>/<sig>.mkv, or .m3u8, .sub.m3u8 and .vtt for one that is played from Apple
  if (parts[0] === 'play' && parts.length === 4) {
    const [, videoId, profileStr, sigFile] = parts;
    const [, sig, kind] = /^([\w-]*)\.(mkv|mp4|m3u8|sub\.m3u8|vtt)$/.exec(sigFile) || []; // .mp4 links from before 2.0 may still be cached
    const profile = parseProfile(profileStr);
    if (!(YT_ID.test(videoId) || isDirect(videoId)) || !profile || sig !== sign(videoId, profileStr)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Bad or unsigned trailer link');
    }
    if (kind === 'mkv' || kind === 'mp4') return handlePlay(req, res, videoId, profileStr, profile, { alternative });
    if (!canStream(videoId, profile)) return json(res, 404, { error: 'Not found' });
    return handleStream(req, res, videoId, profile, { sig, kind, alternative: () => alternative(videoId, profileStr, profile, { playlist: true }) });
  }

  // Optional leading config segment: /<config>/manifest.json, /<config>/stream/...
  let config = decodeConfig('');
  let rest = parts;
  const known = new Set(['manifest.json', 'stream', 'configure']);
  if (parts.length && !known.has(parts[0])) {
    config = decodeConfig(parts[0]);
    if (!config) return json(res, 400, { error: 'Could not read the settings in this URL' });
    rest = parts.slice(1);
  }

  if (rest.length === 0 || rest[0] === 'configure') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    const html = configureHtml()
      .replace('__CONFIG__', JSON.stringify(config).replace(/</g, '\\u003c'))
      .replace('__DEFAULTS__', JSON.stringify(DEFAULTS))
      .replace('__SERVER_HAS_TMDB__', JSON.stringify(Boolean(env.tmdbKey)));
    return res.end(html);
  }

  if (rest[0] === 'manifest.json') return json(res, 200, manifest(), 3600);

  if (rest[0] === 'stream' && rest.length === 3) {
    const type = rest[1];
    const id = decodeURIComponent(rest[2].replace(/\.json$/, ''));
    if (!['movie', 'series'].includes(type)) return json(res, 200, { streams: [] });
    if (!config.tmdb && !env.tmdbKey) return json(res, 200, { streams: [] });
    const origin = baseUrl(req);
    const cacheKey = `${origin}|${encodeConfig(config)}|${type}|${id}`;
    // AIOMetadata gives up after 6 s. The YouTube search and the Shorts check stop waiting a
    // little before the budget runs out (they finish in the background); if even TMDB has not
    // answered by then, say "try again" at once instead of letting the request time out. The
    // lookup carries on and is cached, so the next request for the title is answered at once.
    const started = Date.now();
    const deadline = started + Math.max(0, env.streamBudgetMs - 300);
    const kept = streamMemo.get(cacheKey);
    const lastKey = createHash('sha256').update(cacheKey).digest('base64url'); // the settings may hold a TMDB key
    const last = lastAnswers.get(lastKey);
    const fallback = last && last.state === stateOf(last.videos, config.auto) ? last : null;
    const sendLast = () => {
      rememberTitle(fallback.videos, type, id, config);
      return json(res, 200, { streams: withExpiry(fallback.streams) });
    };
    if (kept && kept.state !== stateOf(kept.videos, config.auto)) streamMemo.store.delete(cacheKey);
    const work = streamMemo.wrap(cacheKey, (v) => (v.partial ? UNFINISHED_ANSWER_MS : (ANSWER_HOURS[v.stage] ?? 1) * 60 * 60 * 1000), async () => {
      const built = await buildStreams(type, id, config, origin, { deadline });
      if (built.length && !built.partial) lastAnswers.set(lastKey, { streams: [...built], videos: built.videos, state: built.state }, LAST_ANSWER_MS);
      return built;
    });
    let timer;
    const late = new Promise((r) => (timer = setTimeout(() => r(LATE), fallback ? Math.min(LAST_ANSWER_AFTER_MS, env.streamBudgetMs) : env.streamBudgetMs)));
    try {
      const streams = await Promise.race([work, late]);
      if (streams === LATE) {
        work.catch(() => {}); // still running; its result (or error) is cached or logged on its own
        if (fallback) return sendLast();
        logThrottled('stream-busy', 60000, 'info', `Busy: ${type}/${id} was not looked up within ${env.streamBudgetMs} ms, so it was answered "try again shortly"; the lookup finishes in the background and is cached.`);
        res.setHeader('Retry-After', '30');
        return json(res, 503, { streams: [], error: 'Still looking, try again shortly' });
      }
      if (streams.partial && fallback) return sendLast();
      if (streams.partial && !streams.length) {
        // Nothing found yet is not "no trailers", which AIOMetadata would keep for a day.
        res.setHeader('Retry-After', String(env.partialRecheckSeconds));
        return json(res, 503, { streams: [], error: 'The search is not complete, try again later' });
      }
      return json(res, 200, { streams: withExpiry(streams, recheckSeconds(streams)) });
    } catch (err) {
      // An error status makes AIOMetadata try again later; an empty list would be kept for a day.
      logThrottled('stream-error', 60000, 'warn', `stream ${type}/${id}: ${err.message}`);
      if (fallback) return sendLast();
      res.setHeader('Retry-After', '60');
      return json(res, 503, { streams: [], error: 'Temporarily unavailable, try again later' });
    } finally {
      clearTimeout(timer);
    }
  }

  json(res, 404, { error: 'Not found' });
}

export function createServer() {
  return http.createServer((req, res) => {
    route(req, res).catch((err) => {
      log.error(err);
      if (!res.headersSent) json(res, 500, { error: 'Internal error' });
      else res.destroy();
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await initMedia();
  loadMemos();
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      saveMemos();
      process.exit(0);
    });
  }
  checkRoutes();
  await startChannelIndex();
  markUnsubtitled().catch((err) => log.warn(`looking for trailers without subtitles: ${err.message}`));
  startPrefetch();
  if (env.appleTrailers) prepareApple();
  createServer().listen(env.port, () => {
    log.info(`Norske trailere v${pkg.version} listening on :${env.port}`);
    log.info(`Configure at ${env.baseUrl || `http://localhost:${env.port}`}/configure`);
    if (!env.tmdbKey) log.warn('TMDB_API_KEY is not set: each user must put a TMDB key in their settings');
  });
}

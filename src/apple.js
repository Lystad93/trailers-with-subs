// Trailers from Apple TV, found the way trailers-ng (github.com/skoruppa/trailers-ng) and TrailerDock
// (github.com/mclgoerg/trailerdock) find them: Wikidata links IMDb ids to Apple TV pages.
// Apple's own productions have human-made Norwegian subtitles on their trailers. No account, cookies
// or proxy are used, and an encrypted playlist is refused.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env, log, logThrottled } from './env.js';
import { Memo, DiskMemo } from './memo.js';
import { createLimiter } from './tmdb.js';
import { isBlocked } from './blocked.js';
import { RECAP, seasonIn, fullPerSeason } from './seasons.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TV = 'https://tv.apple.com';
const WIKIDATA = 'https://query.wikidata.org/sparql';
const MASTER_HOSTS = /^play(-edge)?\.itunes\.apple\.com$/;
const MEDIA_HOSTS = /\.apple\.com$/;
const TITLE_ID = /^umc\.cmc\.[a-z0-9]+$/;
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MIN_SECONDS = 45; // shorter ones are spots, like the preview at the top of a title's page
const NOT_TRAILER = /\b(featurette|interview|behind the scenes|making of)\b/i;
const LESSER = /\b(teaser|sneak peek|first look|announcement|clip)\b/i; // only when there is no full trailer

/** Apple trailers are named apple-<id> where a YouTube trailer has its video id. */
export const isApple = (videoId) => /^apple-[a-z0-9]{10,40}$/.test(videoId);
const videoIdOf = (clipId) => clipId.replace('umc.cmc.', 'apple-');
const clipIdOf = (videoId) => videoId.replace('apple-', 'umc.cmc.');

const lists = new DiskMemo('apple-trailers', { max: 5000 }); // title → its usable trailers
const clips = new DiskMemo('apple-clips', { max: 10000 }); // video id → { url, title }
const infos = new Memo({ max: 100 });

// ---------------------------------------------------------------------------------------------
// Requests. A source that refuses or keeps failing is left alone for a while, so that trailer
// lists do not wait for it.

const PAUSE_MS = 10 * 60 * 1000;
const limiter = createLimiter({ concurrency: 4, perSecond: 4, burst: 8 }); // a series with six seasons takes eight requests
// The sound of a trailer is about 25 small files, which a player fetches too. All trailers share this.
const soundLimiter = createLimiter({ concurrency: 4, perSecond: 50 });
// iTunes allows about 20 searches a minute. It has a pause of its own: when it refuses, Apple TV is still asked.
const storeLimiter = createLimiter({ concurrency: 1, perSecond: 0.3 });
const calm = () => ({ failures: 0, pausedUntil: 0 });
let tvState = calm();
let storeState = calm();

const country = () => env.viewerCountry.toLowerCase();

async function request(url, fetchImpl, hosts, { by = limiter, read = (res) => res.text(), state = tvState, name = 'Apple TV', now = false, mayRefuse = false } = {}) {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' || !hosts.test(hostname)) throw new Error(`unexpected address for an Apple TV trailer: ${hostname}`);
  return by.run(async () => {
    if (Date.now() < state.pausedUntil) throw new Error(`${name}: left alone for a while`);
    let status = 0;
    try {
      const res = await fetchImpl(url, { headers: { 'user-agent': BROWSER }, signal: AbortSignal.timeout(8000) });
      status = res.status === 403 && mayRefuse ? 404 : res.status;
      if (status !== 404 && !res.ok) throw new Error(`HTTP ${status}`);
      const body = status === 404 ? null : await read(res);
      state.failures = 0;
      return body;
    } catch (err) {
      state.failures++;
      if (status === 403 || status === 429 || state.failures >= 3) {
        Object.assign(state, { pausedUntil: Date.now() + PAUSE_MS, failures: 0 });
        logThrottled(`paused-${name}`, HOUR, 'warn', `${name}: ${err.message}; not asked for 10 minutes, other trailers are used meanwhile`);
      }
      throw new Error(`${name}: ${err.message}`);
    }
  }, { now });
}

// Lookups for the trailer lists come in bursts of hundreds and take their turn. What one trailer needs to
// be played is a handful, and goes first (`now`): someone may be waiting for it.
const page = (where, fetchImpl, options) => request(`${TV}/${where}`, fetchImpl, MEDIA_HOSTS, options);
const playlist = (url, fetchImpl, { hosts = MEDIA_HOSTS, ...options } = {}) => request(url, fetchImpl, hosts, options);
const playing = (url, fetchImpl, hosts) => playlist(url, fetchImpl, { hosts, now: true });

// ---------------------------------------------------------------------------------------------
// From a title to its Apple TV page. Wikidata refuses a server that asks about one title after another,
// so the whole list of IMDb ids with an Apple TV id is fetched at once, daily, and kept on disk.

const LIST_MS = DAY;
const RETRY_MS = HOUR;
const listFile = () => path.join(env.cacheDir, 'apple-ids.json');
let idList = null; // { at, movie: { tt…: id }, show: { tt…: id } }
let listJob = null;
let retryAt = 0;

async function askForList(property, fetchImpl) {
  const query = `SELECT ?imdb ?apple WHERE { ?item wdt:${property} ?apple; wdt:P345 ?imdb. }`;
  const res = await fetchImpl(`${WIKIDATA}?${new URLSearchParams({ query })}`, {
    headers: { accept: 'text/csv', 'user-agent': 'stremio-trailer-addon/1.0' },
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const found = {};
  for (const line of (await res.text()).split(/\r?\n/)) {
    const [imdb, id] = line.split(',');
    if (/^tt\d+$/.test(imdb) && TITLE_ID.test(id || '')) found[imdb] ??= id;
  }
  return found;
}

async function refreshList(fetchImpl) {
  try {
    const next = { at: Date.now(), movie: await askForList('P9586', fetchImpl), show: await askForList('P9751', fetchImpl) };
    const [now, before] = [next, idList].map((l) => Object.keys(l?.movie || {}).length + Object.keys(l?.show || {}).length);
    if (!now || now < before * 0.8) throw new Error(`the list is incomplete (${now} titles, ${before} before)`);
    idList = next;
    await fsp.mkdir(env.cacheDir, { recursive: true });
    await fsp.writeFile(`${listFile()}.tmp`, JSON.stringify(next));
    await fsp.rename(`${listFile()}.tmp`, listFile());
    log.info(`Apple TV: Wikidata has the ids of ${now} titles`);
  } catch (err) {
    retryAt = Date.now() + RETRY_MS;
    log.warn(`Apple TV: no new list of ids from Wikidata: ${err.message}; tried again in an hour${idList ? ', the last one is used' : ', YouTube trailers are used meanwhile'}`);
    throw err;
  }
}

async function loadList(fetchImpl) {
  idList ??= await fsp.readFile(listFile(), 'utf8').then(JSON.parse).catch(() => null);
  if (!(idList?.at > Date.now() - LIST_MS) && Date.now() >= retryAt) {
    listJob ??= refreshList(fetchImpl).finally(() => (listJob = null));
    if (idList) listJob.catch(() => {}); // an old list will do meanwhile
  }
  if (!idList && listJob) await listJob;
  if (!idList) throw new Error('the list of Apple TV ids could not be fetched');
  return idList;
}

/** Has the list ready before the first title is asked about: the first time it takes Wikidata about 20 seconds. */
export const prepareApple = () => loadList(fetch).then(() => {}, () => {}); // a failure is logged there

/** { kind: 'movie' | 'show', id } for a title, or null when Wikidata has no Apple TV id for it. */
export async function findAppleId({ imdb, tmdbType }, fetchImpl = fetch) {
  if (!imdb) return null;
  const list = await loadList(fetchImpl);
  const kinds = tmdbType === 'tv' ? ['show', 'movie'] : ['movie', 'show'];
  const kind = kinds.find((k) => list[k][imdb]);
  return kind ? { kind, id: list[kind][imdb] } : null;
}

// ---------------------------------------------------------------------------------------------
// Films Wikidata has no Apple TV id for, which is most new ones: Apple's public iTunes search knows them by
// name, and its link leads to the Apple TV page. Names are shared, so the year and the director or an actor must fit.

// iTunes takes one film every few seconds, and an app asks about a whole row at a time. The film asked about last goes
// first, since that is the one being looked at. The others follow in the background, for the next time they are asked about.
const MAX_WAITING = 60;
const inLine = []; // the newest last
let searching = false;
let lastSearch = 0;

async function nextInLine() {
  if (searching) return;
  searching = true;
  while (inLine.length) {
    await inLine.pop().start();
    lastSearch = Date.now();
  }
  searching = false;
}

/** The film's page, when its turn has come. onWait is called when that will take a while. */
function pageFromStore(title, fetchImpl, onWait) {
  if (searching || Date.now() - lastSearch < 3000) onWait?.();
  return new Promise((resolve, reject) => {
    inLine.push({ start: () => searchStore(title, fetchImpl).then(resolve, reject), reject });
    if (inLine.length > MAX_WAITING) inLine.shift().reject(new Error('iTunes: too many films are waiting'));
    nextInLine();
  });
}

const plainName = (s) => String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function searchStore({ title, originalTitle, year, directors = [], cast = [] }, fetchImpl) {
  const names = [title, originalTitle].map(plainName).filter(Boolean);
  for (const store of new Set(['us', country()])) {
    const query = new URLSearchParams({ term: title, country: store, limit: '200' }); // asked for films only, it finds nothing (December 2026)
    const answer = await request(`https://itunes.apple.com/search?${query}`, fetchImpl, MEDIA_HOSTS, { by: storeLimiter, state: storeState, name: 'iTunes' });
    const hits = (JSON.parse(answer || '{}').results || []).filter(
      (r) => r.kind === 'feature-movie' && r.trackViewUrl && names.includes(plainName(String(r.trackName).replace(/\(\d{4}\)\s*$/, ''))) && Math.abs(Number(String(r.releaseDate).slice(0, 4)) - Number(year)) <= 1
    );
    for (const hit of hits.slice(0, 2)) {
      const html = await request(hit.trackViewUrl, fetchImpl, MEDIA_HOSTS);
      const maker = plainName(hit.artistName);
      const text = plainName(html);
      const same = directors.some((d) => maker.includes(plainName(d))) || cast.slice(0, 5).some((c) => text.includes(plainName(c.name)));
      if (same && trailersOnPage(html).length) return html;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Apple TV pages: the data the page is built from lies in it as JSON

function pageData(html) {
  const m = /<script[^>]*\bid="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/.exec(html || '');
  return m ? JSON.parse(m[1]) : null;
}

// The title's picture, https only.
function pictureOf(html) {
  const tag = /<meta\b[^>]*\bproperty="og:image"[^>]*>/i.exec(html || '')?.[0] || '';
  return /\bcontent="(https:\/\/[^"\s]+)"/i.exec(tag)?.[1].replaceAll('&amp;', '&') || null;
}

const programOf = ({ programId, hlsUrl }) => String(programId ?? '') || (URL.canParse(hlsUrl) && new URL(hlsUrl).searchParams.get('id')) || null;

function* playables(node) {
  if (!node || typeof node !== 'object') return;
  if (node.assets?.hlsUrl && TITLE_ID.test(node.canonicalId || '')) {
    yield { videoId: videoIdOf(node.canonicalId), url: node.assets.hlsUrl, title: node.title || 'Trailer', programId: programOf(node.assets), duration: Number(node.duration) || null };
    return;
  }
  for (const child of Object.values(node)) yield* playables(child);
}

const pageIdOf = (html) => /\buts\.col\.Trailers\.(umc\.cmc\.[a-z0-9]+)/.exec(html || '')?.[1];

/** The full trailers on a title's page, in the page's order; teasers and the like only when there is nothing else. */
export function trailersOnPage(html) {
  const data = pageData(html);
  const sections = Array.isArray(data) ? data : data?.data || [];
  const shelves = sections.flatMap((s) => s?.data?.shelves || []).filter((s) => /^uts\.col\.Trailers\b/.test(s?.id || ''));
  const found = new Map();
  // A recap of the earlier seasons lies among the bonus content, with interviews and the like.
  const bonus = sections.flatMap((s) => s?.data?.shelves || []).filter((s) => /^uts\.col\.BonusContent\b/.test(s?.id || ''));
  const recaps = [...playables(bonus.map((s) => [s.playlistItems, s.items]))].filter((t) => RECAP.test(t.title));
  // A shelf with a single trailer has it in its items only.
  for (const t of [...playables(shelves.map((s) => [s.playlistItems, s.items])), ...recaps]) {
    if (!found.has(t.videoId) && !NOT_TRAILER.test(t.title) && (t.duration === null || t.duration >= MIN_SECONDS)) found.set(t.videoId, t);
  }
  const all = [...found.values()].map((t) => ({ ...t, season: seasonIn(t.title).season, recap: RECAP.test(t.title) }));
  return fullPerSeason(all, (t) => !LESSER.test(t.title));
}

// ---------------------------------------------------------------------------------------------
// HLS playlists

function attributes(line) {
  const out = {};
  for (const [, name, quoted, plain] of line.matchAll(/([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g)) out[name] = quoted ?? plain;
  return out;
}

const linesOf = (text) => String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const encrypted = (lines) => lines.some((l) => /^#EXT-X-(SESSION-)?KEY:/.test(l) && attributes(l).METHOD !== 'NONE');
const base = (lang) => String(lang || '').toLowerCase().split('-')[0];

// A 1918x802 picture is Apple's 1080p for a wide film.
function nominalHeight(resolution) {
  const [w, h] = String(resolution || '').split('x').map(Number);
  if (!w || !h) return 0;
  return Math.max(h, [2160, 1440, 1080, 720].find((n) => w >= ((n * 16) / 9) * 0.98) || 0);
}

/** { videos, audios, subtitles } of a master playlist; throws when it is encrypted or not one. */
export function parseMaster(text, url) {
  const lines = linesOf(text);
  if (lines[0] !== '#EXTM3U') throw new Error('Apple TV did not send a playlist');
  if (encrypted(lines)) throw new Error('the Apple TV trailer is encrypted');
  const out = { videos: [], audios: [], subtitles: [] };
  lines.forEach((line, i) => {
    const a = attributes(line);
    if (line.startsWith('#EXT-X-MEDIA:') && a.URI) {
      const media = { group: a['GROUP-ID'], lang: a.LANGUAGE || '', name: a.NAME || '', url: new URL(a.URI, url).href, traits: a.CHARACTERISTICS || '', isDefault: a.DEFAULT === 'YES', forced: a.FORCED === 'YES' };
      if (a.TYPE === 'AUDIO') out.audios.push(media);
      if (a.TYPE === 'SUBTITLES') out.subtitles.push(media);
    } else if (line.startsWith('#EXT-X-STREAM-INF:') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
      out.videos.push({
        url: new URL(lines[i + 1], url).href,
        height: nominalHeight(a.RESOLUTION),
        size: a.RESOLUTION || '',
        codecs: a.CODECS || '',
        sdr: !a['VIDEO-RANGE'] || a['VIDEO-RANGE'] === 'SDR',
        rate: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0,
        peak: Number(a.BANDWIDTH) || 0,
        frameRate: Number(a['FRAME-RATE']) || 0,
        hdcp: a['HDCP-LEVEL'] || '',
        audio: a.AUDIO,
      });
    }
  });
  return out;
}

/** The subtitle track in a language: the ordinary one before the one for the hard of hearing; nb before no before nn. */
export function subtitleIn(master, langs) {
  const rank = (s) => langs.indexOf(base(s.lang)) * 2 + (s.traits.includes('describes-music-and-sound') ? 1 : 0);
  return master.subtitles.filter((s) => !s.forced && langs.includes(base(s.lang))).sort((a, b) => rank(a) - rank(b))[0] || null;
}
const NORWEGIAN = ['nb', 'no', 'nn'];

const spoken = (a) => !a.traits.includes('describes-video');
const audioRank = (a) => (a.traits.includes('original-content') ? 2 : 0) + (a.isDefault ? 1 : 0);

/** The picture and sound to copy. AAC stereo and SDR, which every player can handle; HEVC only when H.264 is not asked for. */
export function pickStreams(master, { maxHeight = 1080, codec = 'h264' } = {}) {
  const avc = (v) => /\bavc[13]\./.test(v.codecs);
  const usable = master.videos.filter((v) => v.sdr && /\bmp4a\./.test(v.codecs) && (avc(v) || (codec !== 'h264' && /\b(hvc1|hev1)\./.test(v.codecs))));
  const small = usable.filter((v) => v.height <= maxHeight);
  const pool = small.length ? small : usable.filter((v) => v.height === Math.min(...usable.map((u) => u.height)));
  const [video] = pool.sort((a, b) => b.height - a.height || Number(avc(b)) - Number(avc(a)) || b.rate - a.rate);
  if (!video) return null;
  const inGroup = master.audios.filter((a) => a.group === video.audio && spoken(a));
  const [audio] = inGroup.sort((a, b) => audioRank(b) - audioRank(a));
  if (video.audio && !audio) return null;
  return { video, audio: audio || null };
}

// ---------------------------------------------------------------------------------------------
// The trailer list

const lengthOfPlaylist = (lines) => lines.reduce((sum, l) => sum + (l.startsWith('#EXTINF:') ? parseFloat(l.slice(8)) || 0 : 0), 0);

// Studios give Norway its own version of some trailers, with Norwegian text in the picture. Nothing in the
// trailer's own data says so, but it is then another program than on the US and the Swedish page. The US alone
// will not do: Interstellar's trailer is the same all over Europe, without text. Frames of 19 films agreed
// (2026-12-29). `abroad` gives another country's trailers of the title.
// The Aviator showed that another program is not enough: Norway, Sweden and Finland each have their own, all with
// Finnish text. The Norwegian and Swedish files then have the same bitrates, which they have not when the text differs.
const sameFiles = (a, b) => {
  const rates = (m) => m.videos.map((v) => `${v.size}:${v.rate}:${v.peak}`).sort().join();
  return a.videos.length > 0 && rates(a) === rates(b);
};

/** Is it the Swedish trailer under another number? The one nearest in length is compared. */
async function alsoSwedish(t, master, swedish, fetchImpl) {
  const apart = (o) => Math.abs((o.duration || 0) - (t.duration || 0));
  const theirs = [...swedish].sort((a, b) => apart(a) - apart(b))[0];
  if (!theirs) return false;
  try {
    return sameFiles(master, parseMaster(await playlist(theirs.url, fetchImpl, { hosts: MASTER_HOSTS, mayRefuse: true }), theirs.url));
  } catch (err) {
    if (/^Apple TV: /.test(err.message)) throw err;
    return false;
  }
}

async function usableTrailers(html, { max, translate, captions, abroad, fetchImpl }) {
  const out = [];
  const thumbnail = pictureOf(html);
  const listed = trailersOnPage(html).map((t) => ({ ...t, home: true }));
  // The recap goes last: the one we know of (Slow Horses, 2026-12-29) is refused while the trailers beside it are not.
  const queue = [...listed.filter((t) => !t.recap).slice(0, max + 1), ...listed.filter((t) => t.recap).slice(0, 1)];
  const ask = (t) => playlist(t.url, fetchImpl, { hosts: MASTER_HOSTS, mayRefuse: t.recap });
  // Asked for together, as someone may be waiting for the list. The one beyond `max` only if it is needed.
  const asked = new Map(queue.filter((t, i) => i < max || t.recap).map((t) => [t, ask(t)]));
  for (const job of asked.values()) job.catch(() => {}); // seen below
  for (const t of queue) {
    if (out.length >= max) break;
    let master;
    try {
      master = parseMaster(await (asked.get(t) || ask(t)), t.url);
    } catch (err) {
      if (/^Apple TV: /.test(err.message)) throw err; // not answered, as opposed to not usable
      log.debug(`${t.videoId}: ${err.message}`);
      continue;
    }
    const text = subtitleIn(master, NORWEGIAN) ? 'no' : subtitleIn(master, ['en']) ? 'en' : null;
    const streams = pickStreams(master);
    const lang = base(streams?.audio?.lang) || null;
    const others = streams && !text && t.home && abroad ? await abroad('us') : [];
    const among = (list) => list.some((o) => o.programId === t.programId || o.videoId === t.videoId);
    const ours = Boolean(t.programId) && others.length > 0 && !among(others); // not the one the US has
    const swedish = ours ? await abroad('se') : [];
    const burned = ours && !among(swedish) && !(await alsoSwedish(t, master, swedish, fetchImpl));
    // The US has the one without text, which may also be in 4K where this one is not.
    if (ours) queue.push(...others.filter((o) => !queue.some((q) => q.videoId === o.videoId)).slice(0, 1));
    // Shared with other countries: it may have Finnish text, or none. The US one is sure to have none.
    if (ours && !burned) continue;
    if (!streams || !(burned || text === 'no' || (text === 'en' && translate) || (!text && captions && lang === 'en'))) continue;
    if (burned) infos.store.delete(t.videoId);
    clips.set(t.videoId, { url: t.url, title: t.title, burned }, 30 * DAY);
    // Some have no length on the page; it is needed to spot the same trailer elsewhere.
    t.duration ??= Math.round(lengthOfPlaylist(linesOf(await playlist((streams.audio || streams.video).url, fetchImpl).catch(() => '')))) || null;
    out.push({ videoId: t.videoId, name: t.title, text: burned ? 'burned' : text, uhd: pickStreams(master, { maxHeight: 2160, codec: 'any' }).video.height >= 2160, lang, seconds: t.duration, thumbnail });
  }
  // The ones with Apple's own text first; otherwise in the page's order.
  const rank = (t) => ['no', 'burned', 'en', null].indexOf(t.text);
  return out.sort((a, b) => rank(a) - rank(b));
}

/**
 * The title's Apple TV trailers that can have Norwegian text: [{ videoId, name, text, uhd, lang, seconds, thumbnail }].
 * text: 'no' = Apple has Norwegian subtitles; 'burned' = Norwegian text is in the picture already; 'en' = only English ones, listed when `translate` is set;
 * null = none, listed when `captions` is set and the trailer is in English. uhd: there is a 4K picture we can use.
 */
export async function findAppleTrailers(title, { max = 2, translate = false, captions = false, days = 1, onWait, fetchImpl = fetch } = {}) {
  const target = await findAppleId(title, fetchImpl);
  const byName = !target && title.tmdbType === 'movie' && title.title && title.year && (translate || captions);
  if (!target && !byName) return [];
  const key = `${env.viewerCountry}:${target ? target.id : `${title.title} (${title.year}) ${title.imdb || ''}`}:${max}:${translate ? 'en' : 'no'}:${captions ? 'speech' : 'text'}:5`;
  const found = await lists.wrap(key, (v) => (v.length ? days : Math.max(3, days)) * DAY, async () => {
    let html = target ? await page(`${country()}/${target.kind}/${target.id}`, fetchImpl) : await pageFromStore(title, fetchImpl, onWait);
    if (!html) return [];
    let abroad = null;
    if (country() === 'no') {
      const where = target ? `${target.kind}/${target.id}` : pageIdOf(html) && `movie/${pageIdOf(html)}`;
      const pages = new Memo();
      abroad = (store) => pages.wrap(store, HOUR, async () => trailersOnPage(where ? await page(`${store}/${where}`, fetchImpl) : null));
      // By name it is mostly the US page that is found.
      const ours = !target && where ? await page(`no/${where}`, fetchImpl) : null;
      if (trailersOnPage(ours).length) html = ours;
    }
    return usableTrailers(html, { max, translate, captions, abroad, fetchImpl });
  });
  return found.filter((t) => !isBlocked(t.videoId));
}

// ---------------------------------------------------------------------------------------------
// Playing one

async function clipFromPage(videoId, fetchImpl) {
  let clip;
  for (const store of new Set([country(), 'us'])) { // some of the listed ones are the US version
    const html = await page(`${store}/clip/${clipIdOf(videoId)}`, fetchImpl, { now: true });
    clip = [...playables(pageData(html))].find((p) => p.videoId === videoId);
    if (clip) break;
  }
  if (!clip) throw new Error('Apple TV no longer has this trailer');
  const burned = Boolean(clips.get(videoId)?.burned);
  clips.set(videoId, { url: clip.url, title: clip.title, burned }, 30 * DAY);
  return { ...clip, burned };
}

/** The trailer's details in the shape yt-dlp gives YouTube's, as far as the subtitle steps need it. */
export function getAppleInfo(videoId, { fetchImpl = fetch } = {}) {
  return infos.wrap(videoId, HOUR, async () => {
    const load = async (clip) => ({ clip, master: parseMaster(await playing(clip.url, fetchImpl, MASTER_HOSTS), clip.url) });
    const known = clips.get(videoId);
    const { clip, master } = known
      ? await load(known).catch(async () => load(await clipFromPage(videoId, fetchImpl)))
      : await load(await clipFromPage(videoId, fetchImpl));
    const subtitles = {};
    for (const track of [subtitleIn(master, NORWEGIAN), subtitleIn(master, ['en'])]) if (track) subtitles[track.lang] = [{ url: track.url }];
    return { id: videoId, title: clip.title, apple: master, burned: Boolean(clip.burned), subtitles, automatic_captions: {} };
  });
}

export const forgetAppleInfo = (videoId) => infos.store.delete(videoId);

/** What buildVideo copies: one combined source, described by a playlist of our own that names just these two streams. */
export async function pickApple(info, { maxHeight, codec, fetchImpl = fetch }) {
  const picked = pickStreams(info.apple, { maxHeight, codec });
  if (!picked) return null;
  const { video, audio } = picked;
  const [lines, sound] = await Promise.all([video, audio].map(async (s) => (s ? linesOf(await playing(s.url, fetchImpl)) : [])));
  if (encrypted(lines) || encrypted(sound)) throw new Error('the Apple TV trailer is encrypted');
  const duration = lengthOfPlaylist(lines);
  const master = [
    '#EXTM3U',
    ...(audio ? [`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="${audio.url}"`] : []),
    `#EXT-X-STREAM-INF:BANDWIDTH=${video.rate || 1},CODECS="${video.codecs}"${audio ? ',AUDIO="a"' : ''}`,
    video.url,
    '',
  ].join('\n');
  const [vcodec, acodec] = [/\b(avc|hvc|hev)/, /\bmp4a/].map((re) => video.codecs.split(',').find((c) => re.test(c)));
  // No size is given: Apple states bitrates, and those are only near enough to guess from.
  return { duration, master, streams: picked, muxed: { format_id: `apple-${video.size}`, height: video.height, vcodec, acodec, language: audio?.lang } };
}

/** Arguments for an ffmpeg that writes such a playlist's streams to its output, as they are. */
export const appleSourceArgs = (file) => [
  '-hide_banner', '-loglevel', 'error', '-nostdin',
  '-protocol_whitelist', 'file,crypto,data,http,https,httpproxy,tls,tcp',
  '-i', file, '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-f', 'matroska', '-',
];

/** A subtitle track as one WebVTT text. Its times count from the start of the trailer. */
export async function fetchAppleSubtitle(info, key, { fetchImpl = fetch } = {}) {
  const { url } = info.subtitles[key][0];
  const lines = linesOf(await playing(url, fetchImpl));
  if (lines[0] !== '#EXTM3U' || encrypted(lines)) throw new Error('the subtitle playlist cannot be read');
  // Parts of one file (byte ranges) are fetched as the whole file.
  const files = new Set(lines.filter((l) => !l.startsWith('#')).map((l) => new URL(l, url).href));
  const parts = [];
  for (const file of files) parts.push(await playing(file, fetchImpl));
  return parts.join('\n\n');
}

/** Writes the trailer's sound to a file for speech recognition. About 3 MB, needed once per trailer. */
export async function downloadAppleAudio(info, file, { fetchImpl = fetch } = {}) {
  const { url } = pickStreams(info.apple).audio;
  const lines = linesOf(await playing(url, fetchImpl));
  if (lines[0] !== '#EXTM3U' || encrypted(lines)) throw new Error('the sound playlist cannot be read');
  const named = lines.map((l) => (l.startsWith('#EXT-X-MAP:') ? attributes(l).URI : l.startsWith('#') ? null : l)).filter(Boolean);
  const urls = [...new Set(named.map((l) => new URL(l, url).href))]; // parts that are byte ranges of one file: the whole file
  const read = async (res) => Buffer.from(await res.arrayBuffer());
  const parts = await Promise.all(urls.map((u) => request(u, fetchImpl, MEDIA_HOSTS, { by: soundLimiter, read })));
  if (parts.includes(null)) throw new Error('a part of the sound is missing');
  await fsp.writeFile(file, Buffer.concat(parts));
}

// Apple's pictures start at 10 seconds on their own clock (measured on 7 trailers, with and without
// subtitles, 2026-12-29). The subtitle files say so in this line.
const CLOCK = 'X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000';

/** The line that ties subtitle times to the picture, from one of the trailer's own subtitle files. */
export async function appleClock(info, { fetchImpl = fetch } = {}) {
  const [key] = Object.keys(info.subtitles);
  if (!key) return CLOCK;
  info.clock ??= await fetchAppleSubtitle(info, key, { fetchImpl }).then(
    (text) => /^X-TIMESTAMP-MAP=[A-Z0-9:.,]+/m.exec(text)?.[0] ?? null,
    () => null
  );
  return info.clock || CLOCK;
}

export function resetAppleForTests() {
  inLine.length = 0;
  lastSearch = 0;
  for (const memo of [lists, clips, infos]) memo.store.clear();
  idList = null;
  [tvState, storeState, retryAt] = [calm(), calm(), 0];
  return fsp.rm(listFile(), { force: true });
}

// Trailers from Apple TV, found the way trailers-ng (github.com/skoruppa/trailers-ng) and TrailerDock
// (github.com/mclgoerg/trailerdock) find them: Wikidata links a title's IMDb id to its Apple TV page.
// Apple's own productions have human-made Norwegian subtitles on their trailers. No account, cookies
// or proxy are used, and an encrypted playlist is refused.
import { env, log, logThrottled } from './env.js';
import { Memo, DiskMemo } from './memo.js';
import { createLimiter } from './tmdb.js';
import { isBlocked } from './blocked.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TV = 'https://tv.apple.com';
const WIKIDATA = 'https://www.wikidata.org/w/api.php';
const MASTER_HOSTS = /^play(-edge)?\.itunes\.apple\.com$/;
const MEDIA_HOSTS = /\.apple\.com$/;
const TITLE_ID = /^umc\.cmc\.[a-z0-9]+$/;
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MIN_SECONDS = 45; // shorter ones are spots, like the preview at the top of a title's page
const TEASER = /\bteaser\b/i;

/** Apple trailers are named apple-<id> where a YouTube trailer has its video id. */
export const isApple = (videoId) => /^apple-[a-z0-9]{10,40}$/.test(videoId);
const videoIdOf = (clipId) => clipId.replace('umc.cmc.', 'apple-');
const clipIdOf = (videoId) => videoId.replace('apple-', 'umc.cmc.');

const ids = new DiskMemo('apple-ids', { max: 20000 }); // IMDb/TMDB id → { kind, id } or null
const lists = new DiskMemo('apple-trailers', { max: 5000 }); // title → its usable trailers
const clips = new DiskMemo('apple-clips', { max: 10000 }); // video id → { url, title }
const infos = new Memo({ max: 100 });

// ---------------------------------------------------------------------------------------------
// Requests. A source that refuses or keeps failing is left alone for a while, so that trailer
// lists do not wait for it.

const PAUSE_MS = 10 * 60 * 1000;
const source = (name, limits) => ({ name, limiter: createLimiter(limits), failures: 0, pausedUntil: 0 });
const apple = source('Apple TV', { concurrency: 3, perSecond: 4 });
const wikidata = source('Wikidata', { concurrency: 2, perSecond: 4 });

async function getText(from, url, { fetchImpl, headers, hosts }) {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' || (hosts && !hosts.test(hostname))) throw new Error(`unexpected address for ${from.name}: ${hostname}`);
  return from.limiter.run(async () => {
    if (Date.now() < from.pausedUntil) throw new Error(`${from.name} is left alone for a while`);
    let status = 0;
    try {
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(8000) });
      status = res.status;
      if (status !== 404 && !res.ok) throw new Error(`HTTP ${status}`);
      const text = status === 404 ? null : await res.text();
      from.failures = 0;
      return text;
    } catch (err) {
      from.failures++;
      if (status === 403 || status === 429 || from.failures >= 3) {
        from.pausedUntil = Date.now() + PAUSE_MS;
        from.failures = 0;
        logThrottled(`paused-${from.name}`, HOUR, 'warn', `${from.name}: ${err.message}; not asked for 10 minutes, YouTube trailers are used meanwhile`);
      }
      throw new Error(`${from.name}: ${err.message}`);
    }
  });
}

const page = (path, fetchImpl) => getText(apple, `${TV}/${path}`, { fetchImpl, headers: { 'user-agent': BROWSER } });
const playlist = (url, fetchImpl, hosts = MEDIA_HOSTS) => getText(apple, url, { fetchImpl, hosts, headers: { 'user-agent': BROWSER } });

// ---------------------------------------------------------------------------------------------
// From a title to its Apple TV page

async function askWikidata(params, fetchImpl) {
  const url = `${WIKIDATA}?${new URLSearchParams({ ...params, format: 'json', formatversion: '2' })}`;
  const body = JSON.parse(await getText(wikidata, url, { fetchImpl, headers: { 'user-agent': 'stremio-trailer-addon/1.0' } }));
  if (body.error) throw new Error(`Wikidata: ${body.error.code}`);
  return body;
}

/** { kind: 'movie' | 'show', id } for a title, or null when Wikidata has no Apple TV id for it. */
export function findAppleId({ imdb, tmdbType, tmdbId, wikidataId }, fetchImpl = fetch) {
  const tmdb = tmdbId ? `${tmdbType === 'movie' ? 'P4947' : 'P4983'}=${tmdbId}` : '';
  return ids.wrap(imdb || tmdb, (v) => (v ? 90 : 3) * DAY, async () => {
    const kinds = [['movie', 'P9586'], ['show', 'P9751']];
    if (tmdbType === 'tv') kinds.reverse();
    const idOf = async (entity) => {
      for (const [kind, property] of kinds) {
        const { claims } = await askWikidata({ action: 'wbgetclaims', entity, property }, fetchImpl);
        const values = (claims?.[property] || []).filter((c) => c.rank !== 'deprecated').map((c) => c.mainsnak?.datavalue?.value);
        const id = values.find((v) => TITLE_ID.test(v));
        if (id) return { kind, id };
      }
      return null;
    };
    // TMDB often knows the Wikidata entry, which saves the search.
    if (/^Q\d+$/.test(wikidataId || '')) return idOf(wikidataId);
    const statements = [imdb && `P345=${imdb}`, tmdb].filter(Boolean).join('|');
    const found = await askWikidata({ action: 'query', list: 'search', srsearch: `haswbstatement:${statements}`, srlimit: '3', srprop: '' }, fetchImpl);
    for (const { title } of found.query?.search || []) {
      const hit = await idOf(title);
      if (hit) return hit;
    }
    return null;
  });
}

// ---------------------------------------------------------------------------------------------
// Apple TV pages: the data the page is built from lies in it as JSON

function pageData(html) {
  const m = /<script[^>]*\bid="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/.exec(html || '');
  return m ? JSON.parse(m[1]) : null;
}

function* playables(node) {
  if (!node || typeof node !== 'object') return;
  if (node.assets?.hlsUrl && TITLE_ID.test(node.canonicalId || '')) {
    yield { videoId: videoIdOf(node.canonicalId), url: node.assets.hlsUrl, title: node.title || 'Trailer', duration: Number(node.duration) || null };
    return;
  }
  for (const child of Object.values(node)) yield* playables(child);
}

/** The full trailers on a title's page, in the page's order; teasers only when there is nothing else. */
export function trailersOnPage(html) {
  const data = pageData(html);
  const sections = Array.isArray(data) ? data : data?.data || [];
  const shelves = sections.flatMap((s) => s?.data?.shelves || []).filter((s) => /^uts\.col\.Trailers\b/.test(s?.id || ''));
  const found = new Map();
  for (const t of playables(shelves.map((s) => s.playlistItems))) {
    if (!found.has(t.videoId) && (t.duration === null || t.duration >= MIN_SECONDS)) found.set(t.videoId, t);
  }
  const all = [...found.values()];
  const full = all.filter((t) => !TEASER.test(t.title));
  return full.length ? full : all;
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
      const media = { group: a['GROUP-ID'], lang: a.LANGUAGE || '', url: new URL(a.URI, url).href, traits: a.CHARACTERISTICS || '', isDefault: a.DEFAULT === 'YES', forced: a.FORCED === 'YES' };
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

async function usableTrailers({ kind, id }, { max, translate, fetchImpl }) {
  // A title Apple does not have in the viewer's country may still have a page in the US.
  for (const country of new Set([env.viewerCountry.toLowerCase(), 'us'])) {
    const out = [];
    for (const t of trailersOnPage(await page(`${country}/${kind}/${id}`, fetchImpl)).slice(0, max + 1)) {
      if (out.length >= max) break;
      let master;
      try {
        master = parseMaster(await playlist(t.url, fetchImpl, MASTER_HOSTS), t.url);
      } catch (err) {
        log.debug(`${t.videoId}: ${err.message}`);
        if (/^Apple TV:/.test(err.message)) throw err; // not answered, as opposed to not usable
        continue;
      }
      const text = subtitleIn(master, NORWEGIAN) ? 'no' : subtitleIn(master, ['en']) ? 'en' : null;
      const streams = pickStreams(master);
      if (!streams || !(text === 'no' || (text === 'en' && translate))) continue;
      clips.set(t.videoId, { url: t.url, title: t.title }, 30 * DAY);
      out.push({ videoId: t.videoId, name: t.title, text, lang: base(streams.audio?.lang) || null });
    }
    if (out.length) return out;
  }
  return [];
}

/**
 * The title's Apple TV trailers that can have Norwegian text: [{ videoId, name, text, lang }].
 * text: 'no' = Apple has Norwegian subtitles; 'en' = only English ones, listed when `translate` is set.
 */
export async function findAppleTrailers(title, { max = 2, translate = false, fetchImpl = fetch } = {}) {
  const target = await findAppleId(title, fetchImpl);
  if (!target) return [];
  const key = `${env.viewerCountry}:${target.id}:${max}:${translate ? 'en' : 'no'}`;
  const found = await lists.wrap(key, DAY, () => usableTrailers(target, { max, translate, fetchImpl }));
  return found.filter((t) => !isBlocked(t.videoId));
}

// ---------------------------------------------------------------------------------------------
// Playing one

async function clipFromPage(videoId, fetchImpl) {
  const html = await page(`${env.viewerCountry.toLowerCase()}/clip/${clipIdOf(videoId)}`, fetchImpl);
  const clip = [...playables(pageData(html))].find((p) => p.videoId === videoId);
  if (!clip) throw new Error('Apple TV no longer has this trailer');
  clips.set(videoId, { url: clip.url, title: clip.title }, 30 * DAY);
  return clip;
}

/** The trailer's details in the shape yt-dlp gives YouTube's, as far as the subtitle steps need it. */
export function getAppleInfo(videoId, { fetchImpl = fetch } = {}) {
  return infos.wrap(videoId, HOUR, async () => {
    const load = async (clip) => ({ clip, master: parseMaster(await playlist(clip.url, fetchImpl, MASTER_HOSTS), clip.url) });
    const known = clips.get(videoId);
    const { clip, master } = known
      ? await load(known).catch(async () => load(await clipFromPage(videoId, fetchImpl)))
      : await load(await clipFromPage(videoId, fetchImpl));
    const subtitles = {};
    for (const track of [subtitleIn(master, NORWEGIAN), subtitleIn(master, ['en'])]) if (track) subtitles[track.lang] = [{ url: track.url }];
    return { id: videoId, title: clip.title, apple: master, subtitles, automatic_captions: {} };
  });
}

export const forgetAppleInfo = (videoId) => infos.store.delete(videoId);

/** What buildVideo copies: one combined source, described by a playlist of our own that names just these two streams. */
export async function pickApple(info, { maxHeight, codec, fetchImpl = fetch }) {
  const picked = pickStreams(info.apple, { maxHeight, codec });
  if (!picked) return null;
  const { video, audio } = picked;
  const lines = linesOf(await playlist(video.url, fetchImpl));
  if (encrypted(lines) || (audio && encrypted(linesOf(await playlist(audio.url, fetchImpl))))) throw new Error('the Apple TV trailer is encrypted');
  const duration = lines.reduce((sum, l) => sum + (l.startsWith('#EXTINF:') ? parseFloat(l.slice(8)) || 0 : 0), 0);
  const master = [
    '#EXTM3U',
    ...(audio ? [`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="${audio.url}"`] : []),
    `#EXT-X-STREAM-INF:BANDWIDTH=${video.rate || 1},CODECS="${video.codecs}"${audio ? ',AUDIO="a"' : ''}`,
    video.url,
    '',
  ].join('\n');
  const [vcodec, acodec] = [/\b(avc|hvc|hev)/, /\bmp4a/].map((re) => video.codecs.split(',').find((c) => re.test(c)));
  // No size is given: Apple states bitrates, and those are only near enough to guess from.
  return { duration, master, muxed: { format_id: `apple-${video.size}`, height: video.height, vcodec, acodec, language: audio?.lang } };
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
  const lines = linesOf(await playlist(url, fetchImpl));
  if (lines[0] !== '#EXTM3U' || encrypted(lines)) throw new Error('the subtitle playlist cannot be read');
  // Parts of one file (byte ranges) are fetched as the whole file.
  const files = new Set(lines.filter((l) => !l.startsWith('#')).map((l) => new URL(l, url).href));
  const parts = [];
  for (const file of files) parts.push(await playlist(file, fetchImpl));
  return parts.join('\n\n');
}

export function resetAppleForTests() {
  for (const memo of [ids, lists, clips, infos]) memo.store.clear();
  for (const s of [apple, wikidata]) Object.assign(s, { failures: 0, pausedUntil: 0 });
}

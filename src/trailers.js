import { resolveTmdb, getTitleData, parseStremioId, titleStage } from './tmdb.js';
import { searchYoutube, SearchSkipped, YT_ID } from './youtube.js';
import { env, log, logThrottled } from './env.js';
import { findChannelTrailers, indexReady, normalizeTitle } from './channels.js';
import { findShorts } from './shorts.js';
import { isBlocked, isBlockedForViewer } from './blocked.js';
import { checkRegions, lengthOf } from './regions.js';
import { noSubs } from './nosubs.js';
import { findAppleTrailers } from './apple.js';
import { findPlexTrailers, canCaption, isDirect, isPlex } from './plex.js';
import { youtubeDown } from './ytdlp.js';
import { hasSubs } from './media.js';
import { translatorName } from './translate.js';
import { RECAP, seasonIn, bySeason, onePerSeason } from './seasons.js';

export { normalizeTitle };

export const NO_LANGS = new Set(['no', 'nb', 'nn']);
const ANIMATION = 16;
const FAMILY = 10751;

const TYPE_RANK = { Trailer: 3, Teaser: 2 };
const EXTRAS = ['Bloopers', 'Behind the Scenes', 'Featurette']; // a "Premiere Recap" among these is not one of the story
const isRecap = (v) => v.type === 'Recap' || (RECAP.test(v.name || '') && !EXTRAS.includes(v.type));

export function rankVideos(videos) {
  const yt = (videos || []).filter((v) => v && v.site === 'YouTube' && YT_ID.test(v.key || ''));
  const trailers = yt.filter((v) => TYPE_RANK[v.type] && !isRecap(v));
  const pool = [...(trailers.length ? trailers : yt.filter((v) => !isRecap(v) && !EXTRAS.includes(v.type))), ...yt.filter(isRecap)];
  return pool.sort(
    (a, b) =>
      Number(isRecap(a)) - Number(isRecap(b)) ||
      (TYPE_RANK[b.type] || 0) - (TYPE_RANK[a.type] || 0) ||
      Number(Boolean(b.official)) - Number(Boolean(a.official)) ||
      String(b.published_at || '').localeCompare(String(a.published_at || '')) ||
      (b.size || 0) - (a.size || 0)
  );
}

/**
 * Studios also file ads as trailers at TMDB ("Tickets On Sale Now", "Vision ASMR"). When a title has an English
 * video that is called a trailer, only the ones called trailer or teaser are kept. Other languages have
 * other words for it, so those are left alone.
 */
export function withoutAds(videos) {
  const english = (v) => v?.iso_639_1 === 'en' && v.site === 'YouTube';
  const spot = (v) => /\bspot\b/i.test(v.name || '');
  if (!videos.some((v) => english(v) && v.type === 'Trailer' && /\btrailer\b/i.test(v.name || '') && !spot(v))) return videos;
  return videos.filter((v) => !english(v) || isRecap(v) || (TRAILERISH.test(v.name || '') && !spot(v)));
}

const NOISE = /\s*[([](?:4k|hd|uhd|4k uhd|ultra hd|\d{4})[)\]]/gi;

// The app shows two short lines; the language and the length should fit after the name.
const NAME_MAX = 30;
const shorten = (name) => (name.length <= NAME_MAX ? name : `${name.slice(0, NAME_MAX).replace(/\s+\S*$/, '').replace(/[\s:|,–—-]+$/, '')}…`);

/** What a trailer is called without the film's name, the year and "Official": "Trailer 3". */
export const shortName = (name, data) => shorten(fullName(name, data)) || 'Trailer';

function fullName(name, data) {
  let out = String(name || '').replace(NOISE, '').trim();
  for (const film of [data.norwegianTitle, data.title, data.originalTitle].filter(Boolean)) {
    const escaped = film.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[-–—]/g, '[-–—]');
    out = out.replace(new RegExp(`^${escaped}(?![\\p{L}\\p{N}])[\\s:|–—-]*`, 'iu'), '');
  }
  // A line from the film after the kind says nothing here: "Teaser - 'Familiar faces. Well, mostly.'"
  out = out.replace(/\b(trailer|teaser)\s*[:|–—-]\s*['"‘“].*$/i, '$1').replace(/\bofficial\s+(?=\S)/i, '').trim();
  return out || 'Trailer';
}

const NETWORK = /\s*[|–—-]\s*(?:netflix|hbo(?: max)?|max|apple tv\+?|prime video|disney\+|hulu|fx|peacock|paramount\+|skyshowtime)\s*$/i;

/** What sets a trailer apart, for a series with the season it is for: { name, season, seasons, recap }. */
function describe(name, data, { season = null, recap = RECAP.test(name || '') } = {}) {
  if (data.tmdbType !== 'tv') return { name: recap ? 'Oppsummering' : shortName(name, data), recap };
  const about = seasonIn(fullName(name, data).replace(NETWORK, ''), season);
  return { name: recap ? 'Oppsummering' : shortName(about.rest, data), season: about.season, seasons: about.seasons, recap };
}

const numberIn = (title) => /\b(?:trailer|teaser)\s*#?\s*([2-9])\b/i.exec(title || '')?.[1];
/** "20th Century Studios Norge" → "20th Century Studios": the flag says the rest. */
export const studioOf = (channel) => String(channel || '').replace(/[\s-]*(?:Norge|Norway|Danmark|Sverige)$/i, '').trim() || 'YouTube';

const DUB_HINT = /norsk\s*tale|norske\s*stemmer|dubb|norwegian\s*(voices|dub)|norsk\s*versjon|norsk\s*dub/i;
const NORWEGIAN_HINT = /\b(norsk|norske|norwegian|norge|norway)\b/i;
const OTHER_NORDIC = /\b(dansk|danish|svensk|swedish|suomi|finsk|finnish|islandsk|icelandic|swe|dk)\b/i;
const JUNK = /\b(lyric|lyrics|sang|song|music video|musikkvideo|fan ?made|fan trailer|concept|reaction|review|anmeldelse|soundtrack|full movie|hele filmen|clip|klipp)\b/i;
const TRAILERISH = /\b(trailer|teaser|traileren|treiler)\b/i;

// What may follow the film's name in the title of a trailer upload.
const AFTER_NAME = /^ (?:(?:official|trailer|teaser|final|first|new|main|international|exclusive|red band|hd|4k|movie|film|series|tv|season|us|uk|nordic|\d{4})(?= |$))/;

/** Another upload of a film's own trailer: exactly this film and year, not a dub, a clip or a fan edit. */
export function isSameTrailer(entry, { title, originalTitle, year }) {
  const raw = entry.title || '';
  if (!year || !TRAILERISH.test(raw) || JUNK.test(raw) || OTHER_NORDIC.test(raw)) return false;
  if (entry.duration && (entry.duration < 30 || entry.duration > 300)) return false;
  const norm = normalizeTitle(raw);
  // Many films share a name, so the upload has to say the right year.
  const named = [title, originalTitle].filter(Boolean).map(normalizeTitle).find((n) => n && norm.startsWith(n) && AFTER_NAME.test(norm.slice(n.length)));
  if (!named) return false;
  const years = norm.slice(named.length).match(/\b(?:19|20)\d{2}\b/g) || [];
  return years.length > 0 && years.every((y) => Math.abs(Number(y) - Number(year)) <= 1);
}

async function searchUploads(data) {
  const results = await searchYoutube(`${data.title} ${data.year} official trailer`.replace(/\s+/g, ' ').trim(), 8);
  return results.filter((r) => isSameTrailer(r, data));
}

export function isDubCandidate(entry, titles) {
  const title = entry.title || '';
  if (!NORWEGIAN_HINT.test(title) || OTHER_NORDIC.test(title) || JUNK.test(title) || !TRAILERISH.test(title)) return false;
  if (entry.duration && entry.duration > 300) return false;
  const norm = normalizeTitle(title);
  return titles.some((t) => {
    const n = normalizeTitle(t);
    return n.length >= 2 && (` ${norm} `).includes(` ${n} `);
  });
}

function noLabel(name, data) {
  const dubbed = DUB_HINT.test(name || '') || data.genres.includes(ANIMATION);
  return dubbed ? '🇳🇴 Norsk tale' : '🇳🇴 Trailer';
}

const LANG_NAMES = { en: 'Engelsk', fr: 'Fransk', de: 'Tysk', es: 'Spansk', it: 'Italiensk', ja: 'Japansk', ko: 'Koreansk', sv: 'Svensk', da: 'Dansk', zh: 'Kinesisk', hi: 'Hindi', pt: 'Portugisisk', ru: 'Russisk', pl: 'Polsk', fi: 'Finsk', nl: 'Nederlandsk', tr: 'Tyrkisk', th: 'Thai', is: 'Islandsk' };

/** The language, for a trailer that is not in English; most are, so that goes without saying. */
export const foreignName = (lang) => (!lang || lang === 'en' ? null : LANG_NAMES[lang] || lang.toUpperCase());

async function searchDubs(data, limit) {
  const titles = [...new Set([data.norwegianTitle, data.title, data.originalTitle].filter(Boolean))];
  const main = data.norwegianTitle || data.title;
  const queries = [`${main} ${data.year} trailer norsk tale`.replace(/\s+/g, ' ').trim()];
  const found = [];
  for (const q of queries) {
    const results = await searchYoutube(q, 8);
    for (const r of results) {
      if (found.length >= limit) break;
      if (isDubCandidate(r, titles) && !found.some((f) => f.id === r.id)) found.push(r);
    }
  }
  return found;
}

// Two entries for one trailer: the same language and as long to the second, or nearly as long and with the same
// number ("Trailer 3"), since some copies have a few seconds more at the end.
// Two that are just called "Trailer" count too, when they come from different sources: 7 of 7 such pairs had the same sound
// (2026-12-29), but 6 of 8 were different with a word like New or Teaser in a name. A length that is not known says nothing.
const sameTrailer = (a, b) => {
  if (a.videoId === b.videoId) return true;
  if (Boolean(a.recap) !== Boolean(b.recap) || (a.season ?? b.season ?? null) !== (b.season ?? a.season ?? null)) return false;
  if (!a.seconds || !b.seconds || a.lang !== b.lang) return false;
  const apart = Math.abs(a.seconds - b.seconds);
  if (apart <= 1) return true;
  if (apart > 6 || a.name?.toLowerCase() !== b.name?.toLowerCase()) return false;
  return /\d/.test(a.name) || (/^trailer$/i.test(a.name) && (a.source || 'YouTube') !== (b.source || 'YouTube'));
};

/** Lists the same trailer once. The first one stays, unless a later one is in 4K, which then takes its place.
 * One with Norwegian text in the picture stays too: it always has its text. */
export function withoutRepeats(list, { trusted = () => true } = {}) {
  const kept = [];
  for (const t of list) {
    const at = kept.findLastIndex((k) => sameTrailer(k, t));
    if (at < 0) kept.push(t);
    else if (t.uhd && !kept[at].uhd && trusted(t)) kept[at].burned ? kept.push(t) : (kept[at] = t);
  }
  return kept;
}

const APPLE_MAX = 4; // each trailer of Apple's costs a request or two when a list is made
const APPLE_MAX_SERIES = 8; // Apple's own series have one for each season
const MAX_EXTRA = 16; // trailers of seasons, and recaps, below the ones that the settings limit
const LIST_DAYS = { new: 1, released: 7, old: 30 }; // how long Apple's or Plex's answer about a title is kept

/**
 * Finds the trailers to offer for a title.
 * Returns [{ videoId, mode: 'no'|'sub', lang, name, seconds, uhd, short }], with a label for 'no', in the configured order, Shorts last.
 */
// A Danish or Swedish cinema trailer has Danish or Swedish text in the picture: readable for a
// Norwegian, and used when there is no Norwegian trailer.
const NORDIC = {
  da: { flag: '🇩🇰', film: 'danishTitle' },
  sv: { flag: '🇸🇪', film: 'swedishTitle' },
};
const SHORT_HINT = /\b(vertical|shorts?)\b|#shorts/i;

export async function findTrailers(type, id, config, { tmdbKey, fetchImpl, searchBudgetMs = 3500, shortsBudgetMs = 2000, deadline = Infinity, search = searchDubs, uploads = searchUploads, regions = checkRegions, channelTrailers = findChannelTrailers, channelsReady = indexReady, shorts = findShorts, apple = env.appleTrailers ? findAppleTrailers : null, plex = env.plexTrailers ? findPlexTrailers : null, captions = canCaption, down = youtubeDown, ready = hasSubs, plexAnyway = false } = {}) {
  // Time left before the answer must go out. The YouTube search and the Shorts check wait at
  // most this long; whatever they have not answered by then finishes in the background.
  const left = (ms) => Math.max(0, Math.min(ms, deadline - Date.now()));
  const key = config.tmdb || tmdbKey;
  const target = await resolveTmdb(type, id, key, fetchImpl);
  if (!target) return [];
  const data = await getTitleData(target.tmdbType, target.tmdbId, key, fetchImpl);
  if (!data) return [];

  let partial = false;
  // Apple TV is asked while the rest is looked up. Not for a Norwegian film, which needs no subtitles.
  let appleLater;
  const appleWaits = new Promise((r) => (appleLater = () => r(null)));
  const appleJob =
    apple && config.sub && config.maxSub > 0 && !NO_LANGS.has(data.originalLanguage)
      ? apple({ imdb: parseStremioId(id)?.imdb || data.imdbId, tmdbType: target.tmdbType, title: data.title, originalTitle: data.originalTitle, year: data.year, directors: data.directors, cast: data.cast }, { max: Math.min(config.maxSub, target.tmdbType === 'tv' ? APPLE_MAX_SERIES : APPLE_MAX), translate: config.auto && Boolean(translatorName()), captions: config.auto && captions(), days: LIST_DAYS[titleStage(data)], onWait: appleLater }).catch((err) => {
          log.debug(`no Apple TV trailers for ${id}: ${err.message}`);
          return /^(?:Apple TV|iTunes): /.test(err.message) ? null : []; // null: not answered this time
        })
      : Promise.resolve([]);
  const captioned = captions() && config.auto && data.originalLanguage === 'en';
  const askPlex = () => plex({ imdb: parseStremioId(id)?.imdb || data.imdbId, tmdbType: target.tmdbType }, { max: config.maxSub + (target.tmdbType === 'tv' ? MAX_EXTRA : 0), days: LIST_DAYS[titleStage(data)] }).catch((err) => {
        log.debug(`no Plex trailers for ${id}: ${err.message}`);
        return [];
      });
  // With captions Plex is always wanted, and is asked at once: a series takes a second or two.
  const plexSoon = plex && captioned && config.sub && config.maxSub > 0 ? askPlex() : null;
  const family = data.genres.includes(ANIMATION) || data.genres.includes(FAMILY);
  // Norwegian distributors' own uploads: Norwegian text is already in the picture.
  const fromChannels = config.no && config.kino ? channelTrailers(data, { preferDubbed: family, nordic: config.nordic }) : [];
  // Which of the videos can be watched here, and how long they are, when there is a key to ask with.
  if (!(await regions([...rankVideos(data.videos).slice(0, 40).map((v) => v.key), ...fromChannels.slice(0, 10).map((v) => v.id)], { budgetMs: left(1500) }))) partial = true;
  // A Norwegian trailer needs nothing added, so it can come from YouTube directly or through the
  // addon: one of the two is enough. One that gets subtitles has to be downloaded.
  const unreachable = (v) => isBlocked(v) && isBlockedForViewer(v);
  const reachable = (data.videos || []).filter((v) => !unreachable(v?.key));
  const ranked = rankVideos(withoutAds(reachable.filter((v) => !isBlocked(v.key))));
  const isNo = (v) => NO_LANGS.has(v.iso_639_1);
  const noVideos = config.no ? rankVideos(reachable).filter(isNo).slice(0, config.maxNo) : [];
  const norwegianFilm = NO_LANGS.has(data.originalLanguage);

  const filmName = data.norwegianTitle || data.title;
  let no = [];
  let neighbours = []; // Danish, else Swedish
  if (config.no && config.kino) {
    for (const v of fromChannels) { // these come first
      if (unreachable(v.id)) continue;
      const kind = `${v.teaser ? 'Kinoteaser' : 'Kinotrailer'}${numberIn(v.title) ? ` ${numberIn(v.title)}` : ''}`;
      const about = { videoId: v.id, mode: 'no', upload: v.title, seconds: v.duration || lengthOf(v.id), source: studioOf(v.channel) };
      if (v.lang && v.lang !== 'no') {
        const n = NORDIC[v.lang];
        if (!norwegianFilm && (!neighbours.length || neighbours[0].lang === v.lang)) neighbours.push({ ...about, lang: v.lang, label: `${n.flag} ${kind}`, name: data[n.film] || data.title });
        continue;
      }
      no.push({ ...about, lang: 'no', label: `🇳🇴 ${v.dubbed ? 'Norsk tale' : kind}`, name: filmName });
    }
    if (!channelsReady()) partial = true; // the channel lists are still being fetched
  }
  for (const v of noVideos) {
    if (!no.some((n) => n.videoId === v.key)) no.push({ videoId: v.key, mode: 'no', lang: 'no', label: noLabel(v.name, data), name: seasonIn(v.name, v.season).season ? `${filmName} sesong ${seasonIn(v.name, v.season).season}` : filmName, upload: v.name, seconds: lengthOf(v.key) });
  }

  // 4K is shown when the settings ask for it. Text in the picture is only made in lower resolutions.
  const canShow4k = config.q >= 2160 && config.codec !== 'h264' && config.subs === 'soft';
  let pool = [];
  if (config.sub && !norwegianFilm) {
    const langs = ['en', data.originalLanguage].filter((l, i, a) => l && !NO_LANGS.has(l) && a.indexOf(l) === i);
    pool = ranked.filter((v) => langs.includes(v.iso_639_1));
    if (!pool.length) pool = ranked.filter((v) => !v.iso_639_1);
    // English trailers first, then the ones in the film's own language; best ranked first within each.
    pool.sort((a, b) => langs.indexOf(a.iso_639_1) - langs.indexOf(b.iso_639_1) || (canShow4k && a.type === b.type ? Number(b.size >= 2160) - Number(a.size >= 2160) : 0) || ranked.indexOf(a) - ranked.indexOf(b));
    pool = pool
      .filter((v) => !no.some((n) => n.videoId === v.key))
      .map((v) => ({ videoId: v.key, mode: 'sub', lang: v.iso_639_1 || null, seconds: lengthOf(v.key), uhd: canShow4k && v.size >= 2160, upload: v.name, ...describe(v.name, data, { season: v.season, recap: isRecap(v) }) }));
  }

  // Start the Shorts check for what is already known while Apple TV and the YouTube search are waited for.
  const early = [...new Set([...no.slice(0, config.maxNo + 2), ...pool.slice(0, config.maxSub + 3)].map((c) => c.videoId))];
  const earlyAnswers = early.length ? shorts(early, { budgetMs: left(shortsBudgetMs) }) : Promise.resolve(new Map());

  // Apple's trailers go before YouTube's: their subtitles are made by people, often in Norwegian too.
  let appleTimer;
  const fromApple = await Promise.race([appleJob, ...(deadline === Infinity ? [] : [appleWaits]), new Promise((r) => (appleTimer = setTimeout(() => r(null), left(deadline === Infinity ? 15000 : 2500))))]); // nobody waits when there is no deadline
  clearTimeout(appleTimer);
  if (!fromApple) partial = true; // it finishes in the background
  const appleTrailers = (fromApple || []).map((t) => ({ videoId: t.videoId, mode: 'sub', source: 'Apple TV', texted: t.text === 'no' || t.text === 'burned', burned: t.text === 'burned', uhd: Boolean(t.uhd) && canShow4k, lang: t.lang, seconds: t.seconds, thumbnail: t.thumbnail, ...describe(t.name, data) }));

  // Plex's trailers have no subtitle track. They go before YouTube's when captions can be made for them,
  // when YouTube cannot be reached, and when nothing else here can have Norwegian text. Without captions
  // they are never put next to a Norwegian, Danish or Swedish trailer: AIOStreams and Nuvio list the
  // addon's own links before YouTube ids, so the one without text would play instead.
  const plexFirst = captioned || down();
  const nordicFound = () => !captioned && !plexAnyway && (no.length > 0 || neighbours.length > 0);
  const shortOnes = new Map(await earlyAnswers);
  const plexWanted = () => plex && config.sub && config.maxSub > 0 && !norwegianFilm && !nordicFound() && (plexFirst || ![...appleTrailers, ...pool].some((t) => shortOnes.get(t.videoId) !== true && !noSubs(t.videoId, config.auto)?.none));
  const plexJob = plexSoon || (plexWanted() ? askPlex() : null);

  // Every trailer is blocked here: look for another upload of it. This is rare, so it is done even
  // when the search for Norwegian dubs is off.
  if (config.sub && !norwegianFilm && !pool.length && !appleTrailers.length && (data.videos || []).some((v) => isBlocked(v?.key))) {
    const job = uploads(data).catch((err) => {
      log.debug(`no search for another upload for ${id}: ${err.message}`);
      return null;
    });
    let timer;
    const found = await Promise.race([job, new Promise((r) => (timer = setTimeout(() => r(null), left(searchBudgetMs))))]);
    clearTimeout(timer);
    if (!found) partial = true;
    else if (found.length && !(await regions(found.map((r) => r.id), { budgetMs: left(1500) }))) partial = true;
    pool = (found || []).filter((r) => !isBlocked(r.id)).map((r) => ({ videoId: r.id, mode: 'sub', lang: 'en', seconds: r.duration || null, name: shortName(r.title, data) }));
  }

  let plexTrailers = [];
  if (plexJob && plexWanted()) {
    let timer;
    const fromPlex = await Promise.race([plexJob, new Promise((r) => (timer = setTimeout(() => r(null), left(2500))))]);
    clearTimeout(timer);
    if (!fromPlex) partial = true;
    plexTrailers = (fromPlex || []).map((t) => ({ videoId: t.videoId, mode: 'sub', source: 'Plex', lang: 'en', seconds: t.seconds, thumbnail: t.thumbnail, ...describe(t.name, data, t) }));
  }
  if (down()) {
    partial = true; // YouTube may be back soon, and with it the trailers with text
    // Until then the server cannot fetch them. The app plays recaps, and what neither Apple nor Plex has, straight from
    // YouTube, without text.
    const others = [...appleTrailers, ...plexTrailers];
    const seasons = new Set(others.filter((t) => !t.recap).map((t) => t.season));
    pool = pool
      .filter((t) => !isBlockedForViewer(t.videoId) && (!others.length || t.recap || (t.season && !seasons.has(t.season))))
      .map((t) => ({ ...t, straight: true, uhd: false }));
  }

  pool = withoutRepeats([...appleTrailers, ...plexTrailers, ...pool], { trusted: (t) => isDirect(t.videoId) || !down() })
    .sort(bySeason);
  // The quick sources come first, but one of the places in the list goes to a 4K trailer when there is one.
  const surely = (t) => t.texted || ready(t.videoId, config.auto);
  const playable4k = pool.filter((t) => t.uhd && !t.recap && shortOnes.get(t.videoId) !== true && !noSubs(t.videoId, config.auto)?.none && (isDirect(t.videoId) || !down()));
  const best = config.first === 'uhd' && config.maxSub > 0 ? playable4k.find(surely) || pool.find((t) => t.burned && !t.recap) || playable4k[0] : null;
  if (best) pool = [best, ...pool.filter((t) => t !== best)];
  const recaps = pool.filter((t) => t.recap);
  pool = onePerSeason(pool.filter((t) => !t.recap), config.maxSub, [pool[0], config.maxSub > 1 && pool.find((t) => t.uhd && !t.recap)]);
  pool.push(...recaps);

  // Look for Norwegian dubs on YouTube when neither the channels nor TMDB have a Norwegian trailer.
  const searchWanted =
    config.no &&
    no.length === 0 &&
    !norwegianFilm &&
    (config.search === 'all' || (config.search === 'family' && family));
  if (searchWanted) {
    const job = search(data, config.maxNo).catch((err) => {
      if (err instanceof SearchSkipped) log.debug(`YouTube search skipped for ${id}: ${err.message}`);
      else logThrottled('yt-search-failed', 60000, 'warn', `YouTube search failed for ${id}: ${err.message}`);
      return SKIPPED;
    });
    const job2 = job.then((r) => {
      if (r === SKIPPED) partial = true;
      return r === SKIPPED ? [] : r;
    });
    let timer;
    const results = await Promise.race([job2, new Promise((r) => (timer = setTimeout(() => r(null), left(searchBudgetMs))))]);
    clearTimeout(timer);
    if (results === null) partial = true;
    if (results === null) log.debug(`YouTube search for ${id} is still running; it will be cached for next time`);
    for (const r of results || []) {
      if (!unreachable(r.id) && !no.some((n) => n.videoId === r.id)) no.push({ videoId: r.id, mode: 'no', lang: 'no', label: noLabel(r.title, data), name: filmName, upload: r.title, seconds: r.duration || null });
    }
  }

  if (nordicFound()) pool = pool.filter((v) => !isPlex(v.videoId)); // the search may have found one since

  // Shorts (upright phone videos) are a narrow strip on a TV. They are only used when a group
  // has nothing else, and then they go last. Only the videos that could be listed are checked.
  pool = pool.filter((v) => !no.some((n) => n.videoId === v.videoId)); // a search hit may also be a TMDB video
  const candidates = [...no.slice(0, config.maxNo + 2), ...pool.filter((t) => !t.recap).slice(0, config.maxSub + 3)];
  const answers = shortOnes;
  for (const t of [...appleTrailers, ...plexTrailers]) answers.set(t.videoId, false);
  const late = [...new Set(candidates.map((c) => c.videoId))].filter((v) => !answers.has(v));
  if (late.length) for (const [v, a] of await shorts(late, { budgetMs: left(shortsBudgetMs) })) answers.set(v, a);
  const isShort = (t) => answers.get(t.videoId) === true || (answers.get(t.videoId) !== false && SHORT_HINT.test(t.upload || t.name));
  if (candidates.some((c) => answers.get(c.videoId) === null)) partial = true; // asked, no answer yet
  const split = (list, max) => {
    const checked = list.filter((t) => answers.has(t.videoId));
    const normal = checked.filter((t) => !isShort(t)).slice(0, max);
    return [normal, normal.length ? [] : checked.filter(isShort).slice(0, 1).map((t) => ({ ...t, short: true, ...(t.label && { label: `${t.label} · Short` }) }))];
  };
  const [noNormal, noShorts] = split(no, config.maxNo);
  // Danish or Swedish only when there is no ordinary Norwegian trailer.
  const nordic = noNormal.length ? noNormal : neighbours.slice(0, config.maxNo);
  const [sub, subShorts] = split(pool.filter((t) => !t.recap), config.maxSub);
  // What else there is of a series' seasons, and recaps, goes below and does not count. Nothing waits for the Shorts
  // check of these; it is done for the next time.
  const more = config.maxSub > 0 ? pool.filter((t) => (t.recap || t.season) && !sub.includes(t) && !isShort(t)).sort(bySeason).slice(0, MAX_EXTRA) : [];
  const unchecked = more.map((t) => t.videoId).filter((v) => !answers.has(v));
  if (unchecked.length) shorts(unchecked, { budgetMs: 0 }).catch(() => {});
  const last = [...(more.length ? [] : noShorts), ...(more.length ? [] : subShorts), ...more];

  // The 4K trailer goes before everything else. Once its text is ready, the Norwegian ones are not needed.
  const top = sub.filter((t) => t === best);
  const others = sub.filter((t) => t !== best);
  const norwegian = top.length && best.uhd && surely(best) && !plexAnyway ? [] : nordic;
  const out = [...top, ...(config.first === 'sub' ? [...others, ...norwegian] : [...norwegian, ...others]), ...last];
  // The dub search was skipped or is still running: worth asking again soon.
  if (partial) out.partial = true;
  rememberTitle(out.map((t) => t.videoId), type, id, config);
  out.stage = titleStage(data);
  out.film = `${data.title}${data.year ? ` (${data.year})` : ''}`;
  return out;
}

const SKIPPED = Symbol('search skipped');

const titleOf = new Map(); // video id → the title it was last offered for

export function rememberTitle(videos, type, id, config) {
  for (const videoId of videos) {
    if (titleOf.size >= 20000) titleOf.delete(titleOf.keys().next().value);
    titleOf.set(videoId, { type, id, config });
  }
}

/** What TMDB says about the title this video was last offered for, or null. */
export async function titleDataOf(videoId, { tmdbKey, fetchImpl } = {}) {
  const title = titleOf.get(videoId);
  if (!title) return null;
  const key = title.config?.tmdb || tmdbKey;
  const target = await resolveTmdb(title.type, title.id, key, fetchImpl);
  return target ? getTitleData(target.tmdbType, target.tmdbId, key, fetchImpl) : null;
}

/**
 * Another trailer of the title this video was offered for: { trailer, config }, or null. For a
 * link that turns out to be blocked, since players keep the old list for up to a day.
 */
export async function findAlternative(videoId, mode, options) {
  const title = titleOf.get(videoId);
  if (!title) return null;
  const { type, id, config } = title;
  const others = (await findTrailers(type, id, { ...config, search: 'off' }, { ...options, plexAnyway: true })).filter((t) => t.videoId !== videoId && !isBlocked(t.videoId) && (isDirect(t.videoId) || !(options?.down || youtubeDown)()));
  const worth = (t) => (t.mode === mode ? 2 : 0) + (t.mode === 'sub' && noSubs(t.videoId, config.auto) ? 0 : 1);
  const [trailer] = others.sort((a, b) => worth(b) - worth(a));
  return trailer ? { trailer, config } : null;
}

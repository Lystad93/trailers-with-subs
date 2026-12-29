import path from 'node:path';

function num(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Splits a shell-like argument string, honouring single and double quotes.
export function splitArgs(input) {
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (const ch of String(input || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (cur || has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
    }
  }
  if (cur || has) out.push(cur);
  return out;
}

export const env = {
  port: num(process.env.PORT, 7000),
  // Public URL of this addon (e.g. https://trailers.example.com). Derived from the request when empty.
  baseUrl: (process.env.BASE_URL || '').replace(/\/+$/, ''),
  tmdbKey: process.env.TMDB_API_KEY || '',
  // Optional: lets the addon ask which countries a trailer can be watched in before offering it.
  youtubeApiKey: (process.env.YOUTUBE_API_KEY || '').trim(),
  // Direct YouTube links are opened from the viewer's country; what the addon downloads, from the server's.
  viewerCountry: (process.env.VIEWER_COUNTRY || 'NO').trim().toUpperCase(),
  serverCountry: (process.env.SERVER_COUNTRY || process.env.VIEWER_COUNTRY || 'NO').trim().toUpperCase(),
  // Apple TV's trailers, ahead of the English YouTube ones.
  appleTrailers: process.env.APPLE_TRAILERS !== '0',
  // Plex's, which have no subtitles: for titles where YouTube cannot give one with text.
  plexTrailers: process.env.PLEX_TRAILERS !== '0',
  cacheDir: path.resolve(process.env.CACHE_DIR || './data/cache'),
  cacheMaxBytes: num(process.env.CACHE_MAX_GB, 10) * 1024 ** 3,
  maxJobs: Math.max(1, num(process.env.MAX_JOBS, 2)),
  secret: process.env.SECRET || '',
  ytdlp: process.env.YTDLP_PATH || 'yt-dlp',
  ytdlpArgs: splitArgs(process.env.YTDLP_ARGS || ''),
  cookies: process.env.YTDLP_COOKIES || '',
  // Other routes to YouTube, used in order when the main one (the two above) is blocked or down.
  ytdlpFallbacks: [1, 2, 3, 4, 5].flatMap((n) => {
    const [proxy, cookies] = ['PROXY', 'COOKIES'].map((k) => (process.env[`YTDLP_FALLBACK_${n}_${k}`] || '').trim());
    return proxy || cookies ? [{ name: `fallback ${n}`, proxy: /^direct$/i.test(proxy) ? '' : proxy, cookies }] : [];
  }),
  proxyRetryMs: num(process.env.YTDLP_PROXY_RETRY_MS, 2000),
  // yt-dlp needs a JavaScript runtime for YouTube; Node is already here.
  jsRuntime: process.env.YTDLP_JS_RUNTIME ?? 'node',
  ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobe: process.env.FFPROBE_PATH || 'ffprobe',
  burnPreset: process.env.BURN_PRESET || 'veryfast',
  burnCrf: num(process.env.BURN_CRF, 20),
  burnMaxHeight: num(process.env.BURN_MAX_HEIGHT, 1080),
  maxDuration: num(process.env.MAX_DURATION, 600),
  subFont: process.env.SUB_FONT || 'DejaVu Sans',
  subFontSize: num(process.env.SUB_FONT_SIZE, 18),
  // The most a stream request takes; AIOMetadata gives up after 6 s. Slower lookups finish in the background.
  streamBudgetMs: num(process.env.STREAM_BUDGET_MS, 3000),
  // How soon AIOMetadata should ask again about a title whose lookup was not complete.
  partialRecheckSeconds: Math.max(60, num(process.env.PARTIAL_RECHECK_SECONDS, 60)),
  // The same for a complete answer: while Norwegian text is only possible, and once nothing is open.
  openRecheckSeconds: Math.max(60, num(process.env.OPEN_RECHECK_SECONDS, 600)),
  finalRecheckSeconds: Math.max(60, num(process.env.FINAL_RECHECK_SECONDS, 6 * 3600)),
  // How long a stream request may wait for the YouTube search fallback (within STREAM_BUDGET_MS).
  searchBudgetMs: num(process.env.SEARCH_BUDGET_MS, 2500),
  // YouTube searches allowed to wait in line; more are skipped (catalog warm-ups ask about hundreds of titles).
  searchQueueMax: num(process.env.SEARCH_QUEUE_MAX, 5),
  // YouTube searches as from Norway in Norwegian, so Norwegian uploads rank higher. Empty = YouTube's default.
  searchRegion: (process.env.SEARCH_REGION ?? 'NO').trim().toUpperCase(),
  searchLang: (process.env.SEARCH_LANG ?? 'no').trim(),
  // TMDB is shared with AIOMetadata on the same IP, so stay well under its ~50 requests/second.
  tmdbRps: Math.max(1, num(process.env.TMDB_RPS, 20)),
  tmdbConcurrency: Math.max(1, num(process.env.TMDB_CONCURRENCY, 6)),
  // How long a trailer waits for its subtitles before it starts without them (burn-in waits twice
  // as long). Late subtitles are finished in the background and used from the next play.
  subWaitMs: num(process.env.SUB_WAIT_MS, 10000),
  // How long the first viewer waits for a copy that is about to finish, to get a seekable file.
  finishWaitMs: num(process.env.FINISH_WAIT_MS, 3000),
  // The index of Norwegian distributors' YouTube channels: how often it is refreshed, how many
  // videos per channel the first time, and how many on each refresh after that.
  channelRefreshHours: Math.max(1, num(process.env.CHANNEL_REFRESH_HOURS, 12)),
  channelDepth: num(process.env.CHANNEL_DEPTH, 1500),
  channelRecent: num(process.env.CHANNEL_RECENT, 60),
  // MDBList lists whose titles get their subtitles fetched and translated before anyone presses play.
  prefetchLists: (process.env.PREFETCH_LISTS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // The manifest URL AIOMetadata uses, so the same trailers are prepared as it is given. Empty = default settings.
  prefetchManifest: (process.env.PREFETCH_MANIFEST || '').trim(),
  prefetchHours: Math.max(1, num(process.env.PREFETCH_HOURS, 6)),
  // Trailers asked about per round, and the pause between them: YouTube blocks servers that ask too much.
  prefetchMax: Math.max(1, num(process.env.PREFETCH_MAX, 60)),
  prefetchGapMs: Math.max(0, num(process.env.PREFETCH_GAP_SECONDS, 15)) * 1000,
  logLevel: process.env.LOG_LEVEL || 'info',
  // Translate subtitles ourselves instead of asking YouTube (whose translations are rate limited).
  geminiKey: (process.env.GEMINI_API_KEY || '').trim(),
  geminiModel: (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim(),
  // Asked instead when the main model is too slow or overloaded. Empty turns the fallback off.
  geminiFallbackModel: (process.env.GEMINI_FALLBACK_MODEL ?? 'gemini-3.6-flash,gemini-flash-lite-latest,gemini-3.5-flash-lite').trim(),
  geminiRetryMs: num(process.env.GEMINI_RETRY_MS, 4000),
  // Asked first, all at once, while someone waits for a trailer. Not when GEMINI_MODEL is set: that is the user's own choice.
  geminiFastModel: (process.env.GEMINI_FAST_MODEL ?? ((process.env.GEMINI_MODEL || '').trim() ? '' : 'gemini-flash-lite-latest,gemini-3.5-flash-lite')).trim(),
  // While someone waits for a trailer: how long before the next model is asked as well.
  geminiHedgeMs: num(process.env.GEMINI_HEDGE_MS, 1500),
  geminiTimeoutMs: num(process.env.GEMINI_TIMEOUT_MS, 20000),
  libreUrl: (process.env.LIBRETRANSLATE_URL || '').trim(),
  libreKey: (process.env.LIBRETRANSLATE_API_KEY || '').trim(),
  // Speech recognition for trailers without any captions: tinyasr, whisper or off.
  asrEngine: (process.env.CAPTIONS_ENGINE || 'off').trim().toLowerCase(),
  asrDir: process.env.CAPTIONS_DIR || '/opt/asr',
  asrThreads: Math.max(1, num(process.env.CAPTIONS_THREADS, 2)),
  asrTimeoutMs: num(process.env.CAPTIONS_TIMEOUT_SECONDS, 600) * 1000,
};

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
export const log = Object.fromEntries(
  Object.keys(LEVELS).map((level) => [
    level,
    (...args) => {
      if (LEVELS[level] < (LEVELS[env.logLevel] ?? 20)) return;
      const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
      (level === 'error' || level === 'warn' ? console.error : console.log)(line);
    },
  ])
);

// Logs a message at most once per interval per key, with a count of what was held back.
const throttled = new Map();
export function logThrottled(key, intervalMs, level, message) {
  const now = Date.now();
  const entry = throttled.get(key);
  if (entry && now - entry.at < intervalMs) {
    entry.suppressed++;
    return;
  }
  const extra = entry?.suppressed ? ` (${entry.suppressed} similar messages hidden)` : '';
  throttled.set(key, { at: now, suppressed: 0 });
  log[level](message + extra);
}

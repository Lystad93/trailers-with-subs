// Videos that cannot be watched: limited to other countries, private or removed. The server, which
// downloads trailers, and the viewer, who opens direct YouTube links, may be in different countries,
// so each has a list. Kept on disk, so a trailer list offers another trailer of the title instead
// of one that ends in an error.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env, log } from './env.js';
import { BOT_CHECK, RATE_LIMITED, MAIN } from './ytdlp.js';

const BLOCKED_MS = 72 * 60 * 60 * 1000; // a trailer may be opened to more countries later
const FALLBACK_BLOCKED_MS = 60 * 60 * 1000; // a fallback route may be in another country than the main one
const BLOCKED = /This video is available in |not (?:made this video )?available in your country|Private video|has been removed|has been terminated|no longer available/i;

const file = () => path.join(env.cacheDir, 'blocked.json');
let known = new Map(); // video id (server) or "<id>@viewer" → until
let writing = Promise.resolve();

export async function loadBlocked() {
  try {
    known = new Map(Object.entries(JSON.parse(await fsp.readFile(file(), 'utf8'))));
  } catch {
    known = new Map(); // first run
  }
}

const blockedNow = (key) => (known.get(key) ?? 0) > Date.now();
/** The server cannot download it. */
export const isBlocked = (videoId) => blockedNow(videoId);
/** A direct YouTube link does not work for the viewer. */
export const isBlockedForViewer = (videoId) => blockedNow(`${videoId}@viewer`);

export async function markBlocked(videoId, why, { viewer = false, ms = BLOCKED_MS } = {}) {
  const key = viewer ? `${videoId}@viewer` : videoId;
  const now = Date.now();
  for (const [id, until] of known) if (until <= now) known.delete(id);
  if (!known.has(key)) log.info(`${videoId}: ${why}; ${viewer ? 'no direct YouTube link' : 'not downloaded'} for ${ms / 3600000} hours`);
  known.set(key, now + ms);
  writing = writing
    .then(async () => {
      await fsp.writeFile(`${file()}.tmp`, JSON.stringify(Object.fromEntries(known)));
      await fsp.rename(`${file()}.tmp`, file());
    })
    .catch((e) => log.warn(`could not save which videos are blocked: ${e.message}`));
  await writing;
}

/** Remembers the video when the error says nobody here can watch it. Resolves to whether it does. */
export async function noteIfBlocked(videoId, err) {
  const message = err?.message || '';
  if (!BLOCKED.test(message) || BOT_CHECK.test(message) || RATE_LIMITED.test(message)) return false;
  await markBlocked(videoId, 'cannot be watched from this server (limited to other countries, private or removed)', { ms: err.route > MAIN ? FALLBACK_BLOCKED_MS : BLOCKED_MS });
  return true;
}

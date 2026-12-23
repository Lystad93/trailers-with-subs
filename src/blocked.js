// Videos this server cannot get at all: limited to other countries, private or removed. Kept on
// disk, so a trailer list offers another trailer of the title instead of one that ends in an error.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env, log } from './env.js';
import { BOT_CHECK, RATE_LIMITED } from './ytdlp.js';

const BLOCKED_MS = 72 * 60 * 60 * 1000; // a trailer may be opened to more countries later
const BLOCKED = /This video is available in |not (?:made this video )?available in your country|Private video|has been removed|has been terminated|no longer available/i;

const file = () => path.join(env.cacheDir, 'blocked.json');
let known = new Map(); // video id → until
let writing = Promise.resolve();

export async function loadBlocked() {
  try {
    known = new Map(Object.entries(JSON.parse(await fsp.readFile(file(), 'utf8'))));
  } catch {
    known = new Map(); // first run
  }
}

export const isBlocked = (videoId) => known.get(videoId) > Date.now();

/** Remembers the video when the error says nobody here can watch it. Resolves to whether it does. */
export async function noteIfBlocked(videoId, err) {
  const message = err?.message || '';
  if (!BLOCKED.test(message) || BOT_CHECK.test(message) || RATE_LIMITED.test(message)) return false;
  const now = Date.now();
  for (const [id, until] of known) if (until <= now) known.delete(id);
  if (!known.has(videoId)) log.info(`${videoId}: cannot be watched from this server (limited to other countries, private or removed); not offered for 3 days`);
  known.set(videoId, now + BLOCKED_MS);
  writing = writing
    .then(async () => {
      await fsp.writeFile(`${file()}.tmp`, JSON.stringify(Object.fromEntries(known)));
      await fsp.rename(`${file()}.tmp`, file());
    })
    .catch((e) => log.warn(`could not save which videos are blocked: ${e.message}`));
  await writing;
  return true;
}

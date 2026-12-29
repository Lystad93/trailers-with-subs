// Videos that gave no subtitles, and until when that is taken as the answer. Kept on disk, so a
// trailer list does not promise Norwegian text it cannot deliver, and YouTube is not asked again
// and again about a video without captions.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env, log } from './env.js';
import { captionsOn } from './captions.js';

const HOUR = 60 * 60 * 1000;
export const NO_CAPTIONS_MS = 72 * HOUR; // a new trailer may get captions later
export const FAILED_MS = 24 * HOUR;

const file = () => path.join(env.cacheDir, 'nosubs.json');
const keyOf = (videoId, auto) => `${videoId}.${auto ? 'a' : 'm'}`;
let known = new Map(); // key → { until, none }
let writing = Promise.resolve();

export async function loadNoSubs() {
  try {
    known = new Map(Object.entries(JSON.parse(await fsp.readFile(file(), 'utf8'))));
  } catch {
    known = new Map(); // first run
  }
}

function save() {
  const now = Date.now();
  for (const [key, { until }] of known) if (until <= now) known.delete(key);
  writing = writing
    .then(async () => {
      await fsp.writeFile(`${file()}.tmp`, JSON.stringify(Object.fromEntries(known)));
      await fsp.rename(`${file()}.tmp`, file());
    })
    .catch((err) => log.warn(`could not save which videos have no subtitles: ${err.message}`));
  return writing;
}

/** none: YouTube has no captions for the video, as opposed to captions that could not be used. */
export function noteNoSubs(videoId, auto, none) {
  known.set(keyOf(videoId, auto), { until: Date.now() + (none ? NO_CAPTIONS_MS : FAILED_MS), none, listened: captionsOn() });
  return save();
}

export function forgetNoSubs(videoId, auto) {
  return known.delete(keyOf(videoId, auto)) ? save() : writing;
}

/** What is known: { until, none }, or null. No captions on YouTube is no answer once we can make our own. */
export function noSubs(videoId, auto) {
  const hit = known.get(keyOf(videoId, auto));
  if (!hit || hit.until <= Date.now() || (hit.none && !hit.listened && captionsOn())) return null;
  return hit;
}

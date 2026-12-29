// Builds one trailer from the command line and says what happened and how long each step took:
//   node src/selftest.js <YouTube id or link> [burn] [route=main|1|2…]
//   node src/selftest.js <IMDb id>   [plex|mkv]  (the title's first Apple TV or Plex trailer; YouTube is not used)
// An Apple TV trailer is checked the way it is played, straight from Apple; with mkv a file is built of it.
// route tries just that route to YouTube (see YTDLP_FALLBACK_1_PROXY); without it, the first that works.
// In Docker: docker exec trailers-with-subs node src/selftest.js <id>
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env } from './env.js';
import { buildVideo, initMedia } from './media.js';
import { getInfo } from './youtube.js';
import { findAppleTrailers } from './apple.js';
import { appleStream } from './applestream.js';
import { findPlexTrailers } from './plex.js';
import { baseArgs, routeNumber, routeStatus } from './ytdlp.js';
import { captionsOn } from './captions.js';
import { translatorName } from './translate.js';

const arg = process.argv[2] || '';
const imdb = /^tt\d+$/.test(arg) ? arg : null;
let videoId = /(?:v=|youtu\.be\/|^)([A-Za-z0-9_-]{11})(?:[&?].*)?$/.exec(arg)?.[1];
if (!videoId && !imdb) {
  console.error('Usage: node src/selftest.js <YouTube id or link, or IMDb id for Apple TV> [plex|mkv] [4k] [burn] [route=main|1|2…]');
  process.exit(2);
}
const options = process.argv.slice(3);
const routeName = options.find((o) => o.startsWith('route='))?.slice(6);
const only = routeName === undefined ? undefined : routeNumber(routeName);
if (only === -1) {
  console.error(`No route "${routeName}". There is: ${routeStatus().map((r) => r.name).join(', ')}`);
  process.exit(2);
}
const profile = { mode: 'sub', q: options.includes('4k') ? 2160 : 1080, codec: options.includes('4k') ? 'any' : 'h264', subs: options.includes('burn') ? 'burn' : 'soft', auto: true };

// A folder for each run: start-up clears the folder it is given, and two may run at the same time.
const runs = path.join(env.cacheDir, 'selftest');
await fsp.mkdir(runs, { recursive: true });
for (const name of await fsp.readdir(runs)) {
  const old = await fsp.stat(path.join(runs, name)).then((s) => Date.now() - s.mtimeMs > 60 * 60 * 1000, () => false);
  if (old) await fsp.rm(path.join(runs, name), { recursive: true, force: true }); // left by a run that was cut off
}
const work = path.relative(env.cacheDir, await fsp.mkdtemp(path.join(runs, 'run-')));
await initMedia({ work });
const workDir = await fsp.mkdtemp(path.join(env.cacheDir, work, 'build-'));
console.log(`Translator: ${translatorName() || 'none (set GEMINI_API_KEY); YouTube\'s own translation is used'}`);
if (imdb) {
  const started = Date.now();
  const plex = options.includes('plex');
  const ask = plex
    ? findPlexTrailers({ imdb, tmdbType: 'movie' }).then(async (l) => (l.length ? l : findPlexTrailers({ imdb, tmdbType: 'tv' })))
    : findAppleTrailers({ imdb }, { translate: Boolean(translatorName()), captions: captionsOn() });
  const found = await ask.catch((err) => {
    console.error(`\nFAILED: ${err.message}`);
    process.exit(1);
  });
  console.log(`${plex ? 'Plex' : 'Apple TV'}: ${found.map((t) => `${t.name} (${plex ? 'no subtitle track' : t.text === 'no' ? 'Norwegian subtitles' : t.text === 'burned' ? 'Norwegian text in the picture' : t.text ? 'English subtitles, to be translated' : 'no subtitles, captions are made here'})`).join('; ') || 'no usable trailer, YouTube is used for this title'} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  if (!found.length) process.exit(1);
  videoId = found[0].videoId;
}
const shown = imdb ? [] : only === undefined ? routeStatus().map((r, i) => i) : [only];
for (const i of shown) console.log(`Route "${routeStatus()[i].name}": ${baseArgs(i).slice(2).map((a) => a.replace(/\/\/[^/@]*@/, '//***@') || '""').join(' ')}`);
let failed = false;
if (imdb && !options.some((o) => ['plex', 'mkv', 'burn'].includes(o))) {
  try {
    const { streams, duration, vtt, burned } = await appleStream(videoId, profile);
    console.log(`\nResult: ${streams.video.size} ${streams.video.codecs}, ${Math.round(duration)}s, played straight from Apple; ${vtt ? vtt.split(' --> ').length - 1 : 0} Norwegian subtitle lines`);
    console.log(burned ? 'OK: the trailer has Norwegian text in the picture, so none is added.' : vtt ? 'OK: the trailer has Norwegian subtitles.' : 'The trailer plays WITHOUT subtitles: see the warnings above.');
    failed = !vtt && !burned;
  } catch (err) {
    console.error(`\nFAILED: ${err.message}`);
    failed = true;
  }
  await fsp.rm(path.join(env.cacheDir, work), { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
try {
  const { outPath, retrySubs } = await buildVideo(videoId, profile, workDir, only === undefined ? {} : { getInfo: (id) => getInfo(id, { only }) });
  const probe = spawnSync(env.ffprobe, ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type,codec_name,height:stream_tags=language', '-of', 'json', outPath]);
  const data = JSON.parse(probe.stdout.toString() || '{}');
  const streams = (data.streams || []).map((s) => `${s.codec_type} ${s.codec_name}${s.height ? ` ${s.height}p` : ''}${s.tags?.language ? ` [${s.tags.language}]` : ''}`);
  console.log(`\nResult: ${streams.join(', ')}; ${Math.round(Number(data.format?.duration || 0))}s, ${(Number(data.format?.size || 0) / 1e6).toFixed(1)} MB`);
  const hasSubs = profile.subs === 'burn' ? !retrySubs : streams.some((s) => s.startsWith('subtitle'));
  console.log(hasSubs && !retrySubs ? 'OK: the trailer has Norwegian subtitles.' : 'The trailer was built WITHOUT subtitles: see the warnings above.');
  failed = !hasSubs || retrySubs;
} catch (err) {
  console.error(`\nFAILED: ${err.message}`);
  failed = true;
} finally {
  await fsp.rm(path.join(env.cacheDir, work), { recursive: true, force: true });
}
// A slow subtitle task may still be running in the background; don't wait for it.
process.exit(failed ? 1 : 0);

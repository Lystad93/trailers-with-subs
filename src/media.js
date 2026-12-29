import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { env, log } from './env.js';
import { titleDataOf } from './trailers.js';
import { captionsFor, captionsOn } from './captions.js';
import { getInfo, forgetInfo, pickFormats, subtitlePlan } from './youtube.js';
import { runYtdlp, startRun, youtubeDown, MAIN, PROXY_DOWN, BOT_CHECK, botCheckHint } from './ytdlp.js';
import { noteShort } from './shorts.js';
import { loadNoSubs, noteNoSubs, forgetNoSubs, NO_CAPTIONS_MS } from './nosubs.js';
import { translateCues, translatorName } from './translate.js';
import { isBlocked, loadBlocked, markBlocked, noteIfBlocked } from './blocked.js';
import { isApple, getAppleInfo, forgetAppleInfo, pickApple, appleSourceArgs, fetchAppleSubtitle, pickStreams, downloadAppleAudio } from './apple.js';
import { isPlex, isDirect, getPlexInfo, plexSourceArgs } from './plex.js';
import { vttToSrt, parseVtt, cleanCues, cuesToSrt } from './subtitles.js';

// ---------------------------------------------------------------------------------------------
// Signing: play URLs are signed so the server cannot be used to fetch arbitrary YouTube videos.

let secret = env.secret;

// Where unfinished files live. The self-test has a folder of its own: it runs next to the server,
// and each clears its own folder when it starts.
let workRoot = path.join(env.cacheDir, 'work');

export async function initMedia({ work = 'work' } = {}) {
  workRoot = path.join(env.cacheDir, work);
  await fsp.mkdir(workRoot, { recursive: true });
  // Unfinished work from a previous run is useless.
  for (const entry of await fsp.readdir(workRoot)) {
    await fsp.rm(path.join(workRoot, entry), { recursive: true, force: true });
  }
  // Files from versions before 2.0 (MP4) are never served again.
  for (const name of await fsp.readdir(env.cacheDir)) {
    if (name.endsWith('.mp4')) {
      await fsp.rm(path.join(env.cacheDir, name), { force: true });
      await fsp.rm(path.join(env.cacheDir, name.replace(/\.mp4$/, '.retry-subs')), { force: true });
    }
  }
  await loadNoSubs();
  await loadBlocked();
  if (!secret) {
    const file = path.join(env.cacheDir, '.secret');
    try {
      secret = (await fsp.readFile(file, 'utf8')).trim();
    } catch {
      secret = '';
    }
    if (!secret) {
      secret = randomBytes(24).toString('hex');
      await fsp.writeFile(file, secret, { mode: 0o600 });
    }
  }
}

// Trailers built before 2.4.1 without subtitles were not always marked, and then stayed without for
// good. Marks them once, so they are built again when played.
export async function markUnsubtitled() {
  const done = path.join(env.cacheDir, '.unsubtitled-marked');
  if (fs.existsSync(done)) return;
  let marked = 0;
  for (const name of await fsp.readdir(env.cacheDir)) {
    const key = name.replace(/\.mkv$/, '');
    if (key === name || !/_sub-\d+-\w+-soft-[am]$/.test(key) || fs.existsSync(retryMarker(key))) continue;
    const types = await trackTypes(finalPath(key)).catch(() => null);
    if (!types || types.includes('subtitle')) continue;
    await fsp.writeFile(retryMarker(key), '0');
    marked++;
  }
  await fsp.writeFile(done, '');
  if (marked) log.info(`${marked} finished trailers have no subtitles; they are built again the next time they are played`);
}

export function sign(videoId, profile) {
  return createHmac('sha256', secret || 'unset').update(`${videoId}/${profile}`).digest('base64url').slice(0, 16);
}

// ---------------------------------------------------------------------------------------------
// Jobs: one per (video, profile). The output is a Matroska file: it can be streamed to the first
// viewer while it is still being written, and once finished it has an index and is served with
// ranges. Matroska holds every YouTube codec without re-encoding, plus a subtitle track that
// players pick up by its language and default flag.

const jobs = new Map();
const failures = new Map();
const FAILURE_COOLDOWN_MS = 2 * 60 * 1000;
let running = 0;
const queue = [];

function acquire() {
  if (running < env.maxJobs) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queue.push(resolve));
}
function release() {
  const next = queue.shift();
  if (next) next();
  else running--;
}

export const cacheKey = (videoId, profile) => `${videoId}_${profile.replace(/[^A-Za-z0-9]+/g, '-')}`;
export const finalPath = (key) => path.join(env.cacheDir, `${key}.mkv`);
// Marks a trailer built without subtitles: when, and how long until it is worth trying again.
const retryMarker = (key) => path.join(env.cacheDir, `${key}.retry-subs`);
const SUBS_RETRY_MS = 10 * 60 * 1000;

// Rebuild as soon as the subtitles have arrived in the cache, else try again after a while.
async function needsRebuild(key, videoId, profile) {
  let since;
  let retryMs;
  try {
    [since, retryMs = SUBS_RETRY_MS] = (await fsp.readFile(retryMarker(key), 'utf8')).split(' ').map(Number);
  } catch {
    return false;
  }
  if (profile.mode === 'sub' && (await readSubCache(videoId, profile.auto))) return true;
  return Date.now() - since > retryMs;
}

export function getJob(key) {
  return jobs.get(key);
}

export function startJob(videoId, profileStr, profile, deps = {}) {
  const key = cacheKey(videoId, profileStr);
  const existing = jobs.get(key);
  if (existing) return existing;
  const failedAt = failures.get(key);
  if (failedAt && Date.now() - failedAt.at < FAILURE_COOLDOWN_MS) {
    const job = { key, failed: failedAt.error, done: Promise.reject(failedAt.error), partReady: Promise.reject(failedAt.error) };
    job.done.catch(() => {});
    job.partReady.catch(() => {});
    return job;
  }

  const job = { key, videoId, profile, partPath: null, encodeFinished: false, listeners: new Set() };
  let partResolve;
  let partReject;
  job.partReady = new Promise((res, rej) => {
    partResolve = res;
    partReject = rej;
  });
  job.partReady.catch(() => {});
  job.notify = () => {
    for (const fn of job.listeners) fn();
  };

  job.done = (async () => {
    await acquire();
    const workDir = path.join(workRoot, `${key}-${Date.now()}`);
    try {
      await fsp.mkdir(workDir, { recursive: true });
      const build = (dir) => buildVideo(videoId, profile, dir, {
        ...deps,
        onPlan: (plan) => Object.assign(job, plan),
        onPart: (p) => {
          job.partPath = p;
          job.partAt = Date.now();
          partResolve(p);
        },
        onProgress: () => job.notify(),
        onEncoded: () => {
          job.encodeFinished = true;
          job.notify();
        },
      });
      const { outPath: out, retrySubs, retryMs } = await build(workDir).catch(async (err) => {
        // YouTube's download links sometimes refuse (403) though they are fresh, and a proxy can
        // drop out. New links usually work, as long as no viewer has been given part of the first attempt.
        const refused = /HTTP Error 403/.test(err.message);
        if (!(refused || PROXY_DOWN.test(err.message)) || job.partPath) throw err;
        log.warn(`${videoId}: ${refused ? 'YouTube refused the download (HTTP 403)' : 'the proxy failed'}; fetching new links and trying once more`);
        forgetInfo(videoId, refused ? null : err);
        const again = path.join(workDir, 'again');
        await fsp.mkdir(again, { recursive: true });
        return build(again);
      });
      job.encodeFinished = true;
      job.notify();
      // Marked before the file is in place: an unmarked file may be cached on the way to the player.
      if (retrySubs) await fsp.writeFile(retryMarker(key), `${Date.now()} ${retryMs}`);
      await fsp.rename(out, finalPath(key));
      if (!retrySubs) await fsp.rm(retryMarker(key), { force: true });
      log.info(`ready: ${key}${retrySubs ? ' (without subtitles for now; rebuilt on a later play)' : ''}`);
      return finalPath(key);
    } catch (err) {
      if (isDirect(videoId)) {
        // The title's next trailer, usually YouTube's, is played instead (see handlePlay).
        forgetAppleInfo(videoId);
        await markBlocked(videoId, `the ${isPlex(videoId) ? 'Plex' : 'Apple TV'} trailer failed (${err.message.slice(0, 200)})`, { ms: 60 * 60 * 1000 });
      } else {
        await noteIfBlocked(videoId, err);
      }
      failures.set(key, { at: Date.now(), error: err });
      partReject(err);
      job.failed = err;
      job.encodeFinished = true;
      job.notify();
      if (BOT_CHECK.test(err.message)) {
        log.error(`job ${key} failed: YouTube bot check`);
        botCheckHint('playing a trailer');
      } else {
        log.error(`job ${key} failed: ${err.message}`);
      }
      throw err;
    } finally {
      release();
      jobs.delete(key);
      // Readers of the growing part file keep their open file handle, so removing it is safe.
      fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
      enforceCacheLimit().catch((e) => log.warn(`cache cleanup: ${e.message}`));
    }
  })();
  job.done.catch(() => {});
  jobs.set(key, job);
  return job;
}

function assStyle() {
  // Sizes are relative to libass' 288-line default canvas, so they scale with the video.
  return [
    `FontName=${env.subFont}`,
    `FontSize=${env.subFontSize}`,
    'PrimaryColour=&H00FFFFFF',
    'OutlineColour=&H00000000',
    'BackColour=&H80000000',
    'BorderStyle=1',
    'Outline=1.3',
    'Shadow=0.6',
    'MarginV=22',
  ].join(',');
}

function waitExit(child, name) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${name} exited ${code ?? signal}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`));
    });
  });
}

// Stream types that actually hold packets. Every track is declared up front, so a track whose
// input failed is listed but empty.
function streamTypes(file) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,nb_read_packets', '-of', 'csv=p=0', file];
    const p = spawn(env.ffprobe, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffprobe exited ${code}`));
      const types = out
        .split('\n')
        .map((line) => line.trim().split(','))
        .filter(([type, packets]) => type && Number(packets) > 0)
        .map(([type]) => type);
      resolve(types);
    });
  });
}

// The kinds of track a finished file lists (reads only its header).
function trackTypes(file) {
  return new Promise((resolve, reject) => {
    const p = spawn(env.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out.split(/[\s,]+/).filter(Boolean)) : reject(new Error(`ffprobe exited ${code}`))));
  });
}

// Spawns yt-dlp writing one format to stdout, using the info already fetched.
function defaultOpenSource(infoPath, formatId, info) {
  if (info.apple) {
    return spawn(env.ffmpeg, appleSourceArgs(path.join(path.dirname(infoPath), 'apple.m3u8')), { stdio: ['ignore', 'pipe', 'pipe'] });
  }
  if (info.plex) return spawn(env.ffmpeg, plexSourceArgs(info.plex), { stdio: ['ignore', 'pipe', 'pipe'] });
  const run = startRun(info.route);
  const child = spawn(env.ytdlp, [...run.args, '--no-warnings', '--quiet', '--load-info-json', infoPath, '-f', formatId, '-o', '-'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.once('close', (_code, signal) => run.finished('', signal));
  child.once('error', () => run.finished());
  return child;
}

async function defaultFetchSubtitle(infoPath, subKey, workDir, info) {
  if (info.apple) return fetchAppleSubtitle(info, subKey);
  await runYtdlp(
    ['--load-info-json', infoPath, '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', subKey, '--sub-format', 'vtt', '-o', path.join(workDir, 'sub.%(ext)s')],
    { timeoutMs: 60000, only: info.route ?? MAIN }
  );
  const file = (await fsp.readdir(workDir)).find((f) => f.startsWith('sub.') && f.endsWith('.vtt'));
  if (!file) return null;
  const text = await fsp.readFile(path.join(workDir, file), 'utf8');
  await fsp.rm(path.join(workDir, file), { force: true });
  return text;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;

// Matroska wants ISO 639-2 language codes.
const ISO3 = { en: 'eng', no: 'nor', nb: 'nor', nn: 'nno', sv: 'swe', da: 'dan', de: 'ger', fr: 'fre', es: 'spa', it: 'ita', ja: 'jpn', ko: 'kor', zh: 'chi', fi: 'fin', nl: 'dut', pt: 'por', ru: 'rus', pl: 'pol', hi: 'hin', tr: 'tur', is: 'ice' };
const iso3 = (lang) => ISO3[String(lang || '').toLowerCase().split(/[-_]/)[0]] || null;

export async function buildVideo(videoId, profile, workDir, deps = {}) {
  const loadInfo = deps.getInfo || (isApple(videoId) ? getAppleInfo : isPlex(videoId) ? getPlexInfo : getInfo);
  const openSource = deps.openSource || defaultOpenSource;
  const t0 = Date.now();

  const info = await loadInfo(videoId);
  const tInfo = Date.now();
  if (info.duration && info.duration > env.maxDuration) throw new Error(`video is ${info.duration}s, longer than MAX_DURATION`);
  const infoPath = path.join(workDir, 'info.json');
  await fsp.writeFile(infoPath, JSON.stringify(info));

  const withSubs = profile.mode === 'sub' && !info.burned; // Norwegian text in the picture is enough
  const wantBurn = withSubs && profile.subs === 'burn';
  const wanted = {
    maxHeight: wantBurn ? Math.min(profile.q, env.burnMaxHeight) : profile.q,
    codec: profile.codec,
    burn: wantBurn,
    audioLang: profile.mode === 'no' ? /^(no|nb|nn)/ : null,
  };
  const picked = info.apple ? await pickApple(info, { ...wanted, fetchImpl: deps.fetchImpl }) : pickFormats(info, wanted);
  if (!picked) throw new Error('no playable formats');
  if (picked.duration > env.maxDuration) throw new Error(`video is ${Math.round(picked.duration)}s, longer than MAX_DURATION`);
  if (picked.master) await fsp.writeFile(path.join(workDir, 'apple.m3u8'), picked.master);
  const shape = picked.video || picked.muxed;
  if (shape?.width && shape?.height) noteShort(videoId, shape.height > shape.width); // upright = a Short
  const sources = picked.muxed ? [picked.muxed] : [picked.video, picked.audio];

  // Start the downloads now: their pipes fill while the subtitles are fetched and translated.
  const procs = sources.map((f) => openSource(infoPath, f.format_id, info));
  // Node throws away the output of a child that exits before anyone reads it, so collect it from
  // the start. A few megabytes of head start per stream also get the picture going sooner.
  const feeds = procs.map((p) => p.stdout.pipe(new PassThrough({ highWaterMark: 8 * 1024 * 1024 })));
  // Watched from the start: a short download can be over before ffmpeg is even running.
  const sourceExits = procs.map((p, i) => waitExit(p, `${info.apple || info.plex ? 'ffmpeg' : 'yt-dlp'}(${sources[i].format_id})`));
  for (const exit of sourceExits) exit.catch(() => {});
  const killSources = () => {
    for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  };
  try {
    return await assemble();
  } catch (err) {
    killSources();
    throw err;
  }

  async function assemble() {

  let srt = null;
  let subsNote = '';
  let retryMs = SUBS_RETRY_MS;
  if (withSubs) {
    // Subtitles get a limited head start. Past it the trailer starts without them and they are
    // finished in the background, so the next play has them.
    const budget = (deps.subWaitMs ?? env.subWaitMs) * (wantBurn ? 2 : 1);
    const task = norwegianSubtitles(videoId, info, profile.auto, deps);
    const result = await Promise.race([task, sleep(budget).then(() => null)]);
    if (result?.srt) {
      srt = result.srt;
      subsNote = `subtitles ${secs(Date.now() - tInfo)} (${result.how})`;
    } else if (result) {
      if (!result.transient) retryMs = NO_CAPTIONS_MS;
      subsNote = `no subtitles${result.transient ? ' this time' : ''}`;
      log.warn(`${videoId}: no Norwegian subtitles${result.transient ? ' this time (a temporary failure)' : ' found'}, playing without`);
    } else {
      subsNote = `subtitles not ready after ${secs(budget)}`;
      log.warn(`${videoId}: subtitles not ready after ${secs(budget)}; starting without, they are finished in the background for the next play`);
    }
  }
  const burn = wantBurn && Boolean(srt);
  const softSubs = Boolean(srt) && !burn;
  if (srt) await fsp.writeFile(path.join(workDir, 'sub.srt'), srt);

  const expectedBytes = sources.reduce((sum, f) => sum + (f.filesize || f.filesize_approx || 0), 0);
  deps.onPlan?.({ reencode: burn, expectedBytes: sources.every((f) => f.filesize || f.filesize_approx) ? expectedBytes : 0 });

  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
  args.push('-i', 'pipe:3');
  if (!picked.muxed) args.push('-i', 'pipe:4');
  if (softSubs) args.push('-i', 'sub.srt');
  args.push('-map', '0:v:0', '-map', picked.muxed ? '0:a:0?' : '1:a:0');
  if (softSubs) args.push('-map', `${picked.muxed ? 1 : 2}:s:0`);

  if (burn) {
    args.push(
      '-vf', `subtitles=sub.srt:force_style='${assStyle()}'`,
      '-c:v', 'libx264', '-preset', env.burnPreset, '-crf', String(env.burnCrf),
      '-pix_fmt', 'yuv420p', '-profile:v', 'high',
      '-force_key_frames', 'expr:gte(t,n_forced*2)'
    );
  } else {
    args.push('-c:v', 'copy');
  }
  args.push('-c:a', 'copy', '-disposition:a:0', 'default');
  const audioLang = profile.mode === 'no' ? 'nor' : iso3((picked.audio || picked.muxed).language);
  if (audioLang) args.push('-metadata:s:a:0', `language=${audioLang}`);
  if (softSubs) {
    // Players choose this track by its language (the user's subtitle language) or its default flag.
    args.push('-c:s', 'srt', '-metadata:s:s:0', 'language=nor', '-metadata:s:s:0', 'title=Norsk', '-disposition:s:0', 'default');
  }
  const partPath = path.join(workDir, 'part.mkv');
  args.push('-cluster_time_limit', '1000', '-flush_packets', '1', '-f', 'matroska', partPath);

  log.info(
    `${videoId}: ${burn ? 'encoding with burned-in subtitles' : softSubs ? 'copying with a subtitle track' : 'copying'} from ${sources.map((f) => `${f.format_id}(${f.height ? f.height + 'p ' : ''}${f.vcodec !== 'none' ? f.vcodec : f.acodec})`).join(' + ')} (video details took ${secs(tInfo - t0)})`
  );

  const ff = spawn(env.ffmpeg, args, { cwd: workDir, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const exits = [waitExit(ff, 'ffmpeg'), ...sourceExits];
  feeds.forEach((feed, i) => {
    const sink = ff.stdio[3 + i];
    sink.on('error', () => {}); // EPIPE when ffmpeg stops early
    feed.pipe(sink);
  });
  const killAll = () => {
    killSources();
    if (ff.exitCode === null) ff.kill('SIGKILL');
  };

  // Tell readers as soon as the file has its header; after that, on every growth.
  let announced = false;
  let tFirst = 0;
  const watcher = setInterval(async () => {
    try {
      const st = await fsp.stat(partPath);
      if (!announced && st.size > 0) {
        announced = true;
        tFirst = Date.now();
        deps.onPart?.(partPath);
      }
      deps.onProgress?.();
    } catch {
      /* not created yet */
    }
  }, 100);

  try {
    await Promise.all(
      exits.map((p) =>
        p.catch((err) => {
          killAll();
          throw err;
        })
      )
    );
  } finally {
    clearInterval(watcher);
  }
  if (!announced) deps.onPart?.(partPath);
  // ffmpeg can drop an input it fails to read and still exit 0; a trailer without sound is a failure.
  const types = await streamTypes(partPath);
  if (!types.includes('video') || !types.includes('audio')) throw new Error(`output is missing a track (has: ${types.join(', ') || 'nothing'})`);
  deps.onEncoded?.();

  const timing = [`info ${secs(tInfo - t0)}`, subsNote, `first data after ${secs((tFirst || Date.now()) - t0)}`, `finished after ${secs(Date.now() - t0)}`].filter(Boolean);
  log.info(`${videoId}: ${timing.join(', ')}`);
  return { outPath: partPath, retrySubs: withSubs && !srt, retryMs };
  }
}

const TRANSIENT = /Apple TV: |ProxyError|Socks|HTTP Error (429|5\d\d)|timed out|Connection|Temporary failure|reset by peer/i;

// Norwegian subtitles are kept per video, so other profiles (burned / soft / quality) and
// rebuilds don't ask YouTube or the translator again. 'm' holds only human-made Norwegian.
const subCachePath = (videoId, auto) => path.join(env.cacheDir, 'subs', `${videoId}.${auto ? 'a' : 'm'}.srt`);

/** Whether the video's Norwegian subtitles are fetched already. */
export const hasSubs = (videoId, auto) => fs.existsSync(subCachePath(videoId, false)) || (auto && fs.existsSync(subCachePath(videoId, true)));

export async function readSubCache(videoId, auto) {
  for (const p of auto ? [subCachePath(videoId, true), subCachePath(videoId, false)] : [subCachePath(videoId, false)]) {
    try {
      const srt = await fsp.readFile(p, 'utf8');
      if (srt.trim()) return srt;
    } catch {
      /* not cached */
    }
  }
  return null;
}

// One subtitle task per video at a time. It outlives the build that started it, so subtitles
// that were too slow for the first play are in the cache for the next. Resolves to
// { srt, how } or { srt: null, transient, none }; never rejects. none: the video has no usable track.
const subTasks = new Map();

export function norwegianSubtitles(videoId, info, auto, deps = {}) {
  const key = `${videoId}.${auto ? 'a' : 'm'}`;
  let task = subTasks.get(key);
  if (!task) {
    task = loadNorwegianSubtitles(videoId, info, auto, deps)
      .catch((err) => {
        log.warn(`${videoId}: subtitles failed: ${err.message}`);
        return { srt: null, transient: true };
      })
      .then(async (result) => {
        if (result.srt) await forgetNoSubs(videoId, auto);
        else if (!result.transient) await noteNoSubs(videoId, auto, Boolean(result.none));
        return result;
      })
      .finally(() => subTasks.delete(key));
    subTasks.set(key, task);
  }
  return task;
}

// Tries the Norwegian subtitle plan best first (see subtitlePlan). YouTube often answers 429,
// so a temporary failure is retried once; everything gives up after about 25 seconds.
async function loadNorwegianSubtitles(videoId, info, auto, deps) {
  const cached = await readSubCache(videoId, auto);
  if (cached) return { srt: cached, how: 'from cache' };

  const fetchSubtitle = deps.fetchSubtitle || defaultFetchSubtitle;
  const retryMs = deps.subtitleRetryMs ?? 5000;
  const translate = deps.translateCues || translateCues;
  const canTranslate = Boolean(deps.translateCues || translatorName());

  const plan = subtitlePlan(info, { auto, translate: canTranslate });
  if (!plan.length) {
    const manual = Object.keys(info?.subtitles || {}).filter((k) => k !== 'live_chat');
    const captions = Object.keys(info?.automatic_captions || {});
    log.info(`${videoId}: no usable subtitle tracks (subtitles: ${manual.join(', ') || 'none'}; auto captions: ${captions.length ? captions.slice(0, 8).join(', ') + (captions.length > 8 ? ', …' : '') : 'none'})`);
    return (await ownCaptions(videoId, info, auto, deps)) || { srt: null, transient: false, none: true };
  }

  // Its own folder: the build's folder may be gone before a slow subtitle arrives.
  const dir = await fsp.mkdtemp(path.join(workRoot, 'subs-'));
  const infoPath = path.join(dir, 'info.json');
  await fsp.writeFile(infoPath, JSON.stringify(info));
  const deadline = Date.now() + 25000;
  let transient = false;
  try {
    for (const choice of plan) {
      for (let attempt = 1; attempt <= 2 && Date.now() < deadline; attempt++) {
        try {
          const vtt = await fetchSubtitle(infoPath, choice.key, dir, info);
          let srt;
          let count;
          let how = `"${choice.key}", ${choice.kind}`;
          if (choice.translate) {
            const run = { patient: deps.patient, models: new Set() };
            const cues = await translate(cleanCues(parseVtt(vtt || '')), undefined, info.title || '', run);
            srt = cuesToSrt(cues);
            count = cues.length;
            how += `, translated with ${deps.translateCues ? 'test translator' : translatorName(run.models)}`;
          } else {
            ({ srt, count } = vttToSrt(vtt || ''));
          }
          if (count === 0) break; // empty track: try the next one
          const humanNorwegian = choice.kind === 'manual' && !choice.translate;
          await fsp.mkdir(path.dirname(subCachePath(videoId, true)), { recursive: true });
          await fsp.writeFile(subCachePath(videoId, auto && !humanNorwegian), srt);
          log.info(`${videoId}: Norwegian subtitles from ${how} (${count} lines)`);
          return { srt, how };
        } catch (err) {
          const isTransient = err.transient ?? TRANSIENT.test(err.message);
          transient ||= isTransient;
          log.warn(`${videoId}: subtitles "${choice.key}"${choice.translate ? ' (to translate)' : ''} failed: ${err.message.split('\n')[0]}`);
          if (!isTransient) break;
          if (attempt === 1 && Date.now() + retryMs < deadline) await sleep(retryMs);
        }
      }
    }
    return (!transient && (await ownCaptions(videoId, info, auto, deps))) || { srt: null, transient };
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// What the translator is told about a trailer whose lines were recognized from the sound.
export function captionContext(info, title) {
  const cast = (title?.cast || []).map((c) => (c.role ? `${c.name} as ${c.role}` : c.name)).join(', ');
  return [
    title ? `${title.title}${title.year ? ` (${title.year})` : ''}` : info.title || '',
    title?.plot && `Plot: ${title.plot}`,
    cast && `Cast: ${cast}`,
    'The lines were made by speech recognition from the trailer. A word, above all a name, may be misheard: where the title, plot, cast or the other lines make clear what was said, translate that.',
  ].filter(Boolean).join('\n');
}

// For a video without any captions: recognize the speech on this server and translate it. Null when
// that is off or not possible, and when nobody speaks.
async function ownCaptions(videoId, info, auto, deps) {
  if (!auto || !(deps.captions || captionsOn())) return null;
  const picked = info.apple ? null : pickFormats(info);
  const format = info.apple ? pickStreams(info.apple)?.audio : picked?.audio || picked?.muxed;
  if (!format) return null;
  const title = await (deps.titleData || titleDataOf)(videoId, { tmdbKey: env.tmdbKey }).catch(() => null);
  // The recognizers know English only, and write nonsense for anything else.
  const language = format.language || format.lang || info.language || title?.originalLanguage || 'en';
  if (!/^en/i.test(language)) {
    log.info(`${videoId}: no captions, and its language is "${language}", which is not recognized here`);
    return null;
  }
  // Its own folder and download: the build this belongs to may be over long before this is.
  const dir = await fsp.mkdtemp(path.join(workRoot, 'speech-'));
  try {
    const source = path.join(dir, 'audio');
    const started = Date.now();
    if (info.apple) {
      await downloadAppleAudio(info, source, { fetchImpl: deps.fetchImpl });
    } else {
      const infoPath = path.join(dir, 'info.json');
      await fsp.writeFile(infoPath, JSON.stringify(info));
      const child = (deps.openSource || defaultOpenSource)(infoPath, format.format_id, info);
      await Promise.all([waitExit(child, `yt-dlp(${format.format_id})`), pipeline(child.stdout, fs.createWriteStream(source))]);
    }
    log.info(`${videoId}: the sound was fetched in ${secs(Date.now() - started)}`);
    const cues = await (deps.captions || captionsFor)(source, dir);
    if (!cues.length) {
      log.info(`${videoId}: no captions, and nobody speaks`);
      return null;
    }
    const run = { patient: deps.patient, keepTimes: true, models: new Set() };
    const translated = await (deps.translateCues || translateCues)(cues, undefined, captionContext(info, title), run);
    const srt = cuesToSrt(translated);
    await fsp.mkdir(path.dirname(subCachePath(videoId, true)), { recursive: true });
    await fsp.writeFile(subCachePath(videoId, true), srt);
    const how = `captions made here, translated with ${deps.translateCues ? 'test translator' : translatorName(run.models)}`;
    log.info(`${videoId}: Norwegian subtitles from ${how} (${translated.length} lines)`);
    return { srt, how };
  } catch (err) {
    log.warn(`${videoId}: captions made here failed: ${err.message.split('\n')[0]}`);
    return { srt: null, transient: err.transient ?? TRANSIENT.test(err.message) };
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------------
// Disk cache

export async function enforceCacheLimit() {
  const entries = [];
  for (const name of await fsp.readdir(env.cacheDir)) {
    if (!name.endsWith('.mkv')) continue;
    const p = path.join(env.cacheDir, name);
    const st = await fsp.stat(p).catch(() => null);
    if (st) entries.push({ p, size: st.size, used: Math.max(st.atimeMs, st.mtimeMs) });
  }
  let total = entries.reduce((s, e) => s + e.size, 0);
  entries.sort((a, b) => a.used - b.used);
  for (const e of entries) {
    if (total <= env.cacheMaxBytes) break;
    await fsp.rm(e.p, { force: true });
    await fsp.rm(e.p.replace(/\.mkv$/, '.retry-subs'), { force: true });
    total -= e.size;
    log.info(`cache: evicted ${path.basename(e.p)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Serving

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

export async function serveFile(req, res, file) {
  const st = await fsp.stat(file);
  const now = new Date();
  fsp.utimes(file, now, st.mtime).catch(() => {}); // remember it was used, for the cache limit
  const range = req.headers.range ? parseRange(req.headers.range, st.size) : null;
  // A trailer still without subtitles is replaced at the same address once they arrive. Cloudflare
  // caches .mkv files, and would go on handing out the one without for a day.
  const waiting = fs.existsSync(file.replace(/\.mkv$/, '.retry-subs'));
  const headers = { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Cache-Control': waiting ? 'no-store' : 'public, max-age=86400' };
  if (range === 'invalid') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}` });
    return res.end();
  }
  if (range) {
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${st.size}`, 'Content-Length': range.end - range.start + 1 });
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
  }
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file, range ? { start: range.start, end: range.end } : {});
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// Streams the part file while ffmpeg is still writing it.
export async function serveGrowing(req, res, job) {
  res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none' });
  if (req.method === 'HEAD') return res.end();
  const fh = await fsp.open(job.partPath, 'r');
  let closed = false;
  let unblock = null;
  res.on('close', () => {
    closed = true;
    unblock?.();
  });
  res.on('drain', () => unblock?.());
  const buf = Buffer.alloc(256 * 1024);
  let pos = 0;
  let wake = null;
  const listener = () => wake?.();
  job.listeners.add(listener);
  try {
    while (!closed) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead > 0) {
        pos += bytesRead;
        if (!res.write(Buffer.from(buf.subarray(0, bytesRead))) && !closed) {
          await new Promise((r) => (unblock = r));
          unblock = null;
        }
        continue;
      }
      if (job.encodeFinished) {
        // One last read in case the final bytes landed after the previous one.
        const tail = await fh.read(buf, 0, buf.length, pos);
        if (tail.bytesRead > 0) {
          pos += tail.bytesRead;
          res.write(Buffer.from(buf.subarray(0, tail.bytesRead)));
          continue;
        }
        break;
      }
      await new Promise((r) => {
        wake = r;
        setTimeout(r, 500);
      });
      wake = null;
    }
  } finally {
    job.listeners.delete(listener);
    await fh.close().catch(() => {});
  }
  if (job.failed) res.destroy();
  else res.end();
}

// A copy is usually done within a few seconds. When it will be, the first viewer is better off
// waiting for the finished file: it has a duration and can be seeked in.
async function finishesSoon(job, budgetMs) {
  if (job.reencode || budgetMs <= 0) return job.encodeFinished;
  const start = Date.now();
  while (!job.encodeFinished && Date.now() - start < budgetMs) {
    await sleep(150);
    const elapsed = Date.now() - start;
    if (job.expectedBytes && elapsed >= 600) {
      const size = await fsp.stat(job.partPath).then((st) => st.size, () => 0);
      const rate = size / (Date.now() - job.partAt + 1);
      if (rate > 0 && (job.expectedBytes - size) / rate > budgetMs - elapsed) return false; // too slow: go live
    }
  }
  return job.encodeFinished;
}

export async function handlePlay(req, res, videoId, profileStr, profile, deps = {}) {
  const key = cacheKey(videoId, profileStr);
  const file = finalPath(key);
  // A trailer built without subtitles is rebuilt once they are there; the old file stays until
  // the new one replaces it.
  if (fs.existsSync(file) && !getJob(key) && !(await needsRebuild(key, videoId, profile))) return serveFile(req, res, file);

  // Sends the player to another trailer of the same title, when there is one.
  const elsewhere = async () => {
    const unreachable = isBlocked(videoId) || (!isDirect(videoId) && (deps.youtubeDown || youtubeDown)());
    if (!unreachable || fs.existsSync(file)) return false;
    const location = await deps.alternative?.(videoId, profileStr, profile).catch(() => null);
    if (!location || res.headersSent) return false;
    log.info(`${videoId}: cannot be watched from this server; playing another trailer of the title instead`);
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  };
  if (await elsewhere()) return;

  const job = startJob(videoId, profileStr, profile, deps);
  const range = req.headers.range ? /^bytes=(\d+)-/.exec(req.headers.range) : null;
  const fromStart = !range || Number(range[1]) === 0;
  try {
    if (fromStart) {
      await job.partReady;
      if (!(await finishesSoon(job, deps.finishWaitMs ?? env.finishWaitMs))) {
        // Start playing while the file is being made.
        if (job.partPath && fs.existsSync(job.partPath)) return await serveGrowing(req, res, job);
      }
    }
    // A seek into a file that is not finished yet, or a file that is about to be: wait for it.
    await job.done;
    return serveFile(req, res, file);
  } catch (err) {
    if (!res.headersSent && fs.existsSync(file)) return serveFile(req, res, file);
    if (await elsewhere()) return;
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Could not prepare trailer: ${err.message}`);
    } else {
      res.destroy();
    }
  }
}

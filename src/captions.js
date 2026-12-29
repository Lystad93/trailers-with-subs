// Makes captions for trailers that have none: speech recognition on this server, one job at a time
// and on few CPU threads. Both engines listen for voices first (Silero voice detection) and only
// recognize those stretches, since recognizers make up text for music. The times come from here
// and are final: the translation only changes the words.
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env, log } from './env.js';

const bin = (name) => path.join(env.asrDir, 'bin', name);
const model = (name) => path.join(env.asrDir, 'models', name);

// audio: 16 kHz mono; read() gives words as [{ text, start, end }], times in milliseconds.
export const ENGINES = {
  tinyasr: {
    name: 'TinyASR',
    audio: ['-f', 'f32le'],
    command: () => [bin('tinyasr-cli'), model('en-ru-uk.tzf'), model('silero_vad.onnx'), 'en', String(env.asrThreads)],
    stdin: true,
    read: async (_file, stdout) => JSON.parse(stdout).map((w) => ({ text: w.text.trim(), start: Math.round(w.start * 1000), end: Math.round(w.end * 1000) })),
  },
  whisper: {
    name: 'Whisper small.en',
    audio: ['-f', 'wav'],
    // -ml 1 -sow: one word per line, which is how whisper.cpp gives the time of each word.
    // -mc 0: no text carried over between windows, or one mistake can repeat itself to the end.
    command: (file) => [
      bin('whisper-cli'), '-m', model('ggml-small.en.bin'), '-l', 'en', '-t', String(env.asrThreads),
      '--vad', '-vm', model('ggml-silero-v6.2.0.bin'), '-ml', '1', '-sow', '-mc', '0', '-sns', '-np', '-nt', '-oj', '-of', file, '-f', file,
    ],
    read: async (file) =>
      (JSON.parse(await fsp.readFile(`${file}.json`, 'utf8')).transcription || []).map((s) => ({ text: s.text.trim(), start: s.offsets.from, end: s.offsets.to })),
  },
};

export const captionsOn = () => Object.hasOwn(ENGINES, env.asrEngine);

function run(command, args, { input = null, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(command)} exited ${signal ?? code}: ${stderr.trim().split('\n').slice(-2).join(' | ')}`));
    });
    if (input) {
      child.stdin.on('error', () => {}); // it stopped early; the exit code says why
      input.pipe(child.stdin);
    }
  });
}

/** Recognizes the speech in an audio or video file. wrap: a command to run the engine under, for measuring. */
export async function transcribe(source, dir, { engine = env.asrEngine, wrap = [] } = {}) {
  const e = ENGINES[engine];
  if (!e) throw new Error(`no speech recognition engine "${engine}"`);
  const audio = path.join(dir, `speech-${engine}`);
  await run(env.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', source, '-map', '0:a:0', '-ac', '1', '-ar', '16000', ...e.audio, audio], { timeoutMs: 120000 });
  const input = e.stdin ? await fsp.open(audio).then((h) => h.createReadStream()) : null;
  const [command, ...args] = [...wrap, ...e.command(audio)];
  const { stdout, stderr } = await run(command, args, { input, timeoutMs: env.asrTimeoutMs });
  const words = (await e.read(audio, stdout)).filter((w) => w.text && !/^[[(♪*]/.test(w.text));
  return { words, stderr };
}

const MAX_CHARS = 84; // two lines
const MAX_MS = 6000;
const PAUSE_MS = 700;
const MIN_MS = 1000;

/** Words → subtitles: a new one at the end of a sentence, at a pause, and when one is full. */
export function wordsToCues(words) {
  const cues = [];
  let cur = null;
  for (const w of words) {
    const full = cur && (cur.text.length + 1 + w.text.length > MAX_CHARS || w.end - cur.start > MAX_MS);
    const over = cur && (w.start - cur.end > PAUSE_MS || (/[.!?…]["”]?$/.test(cur.text) && cur.text.length > 12));
    if (!cur || full || over) cues.push((cur = { start: w.start, end: w.end, text: w.text }));
    else Object.assign(cur, { text: `${cur.text} ${w.text}`, end: Math.max(cur.end, w.end) });
  }
  // Long enough to read, but never into the next one.
  return cues.map((c, i) => {
    const next = cues[i + 1]?.start ?? Infinity;
    const wanted = Math.max(c.end + 200, c.start + MIN_MS, c.start + c.text.length * 50);
    return { start: c.start, end: Math.max(c.start + 100, Math.min(wanted, next)), lines: [c.text] };
  });
}

// One at a time, whoever asks: the server has other work.
let chain = Promise.resolve();

/** Subtitles in English for a file without any; an empty list when nobody speaks. */
export function captionsFor(source, dir) {
  const job = chain.then(async () => {
    const started = Date.now();
    const { words } = await transcribe(source, dir, { wrap: ['nice', '-n', '10'] });
    const cues = wordsToCues(words);
    log.info(`${ENGINES[env.asrEngine].name} heard ${words.length} words (${cues.length} lines) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return cues;
  });
  chain = job.catch(() => {});
  return job;
}

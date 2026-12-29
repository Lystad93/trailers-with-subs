// TinyASR against Whisper small.en on trailers that have English captions made by a person:
//   node asr/bench/compare.js [folder]
// Looks for the trailers itself (the PREFETCH_LISTS titles, then what is popular on TMDB) and keeps
// audio and captions in the folder, so a second run asks YouTube for nothing.
import { dir } from './folder.js';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { env } from '../../src/env.js';
import { ENGINES, transcribe } from '../../src/captions.js';
import { parseVtt, cleanCues } from '../../src/subtitles.js';
import { score, total, choose, reference, RULE } from './score.js';

const WANTED = 10;
const MAX_LOOKUPS = 45;
const GAP_MS = 8000; // YouTube blocks servers that ask too fast
const MIN_WORDS = 40;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function saved() {
  const names = await fsp.readdir(dir).catch(() => []);
  return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter((id) => names.includes(`${id}.audio`) && names.includes(`${id}.vtt`)).sort();
}

async function* titles(config) {
  const { listJsonUrl, titlesOf } = await import('../../src/prefetch.js');
  const { tmdbGet } = await import('../../src/tmdb.js');
  for (const list of env.prefetchLists) {
    const url = listJsonUrl(list);
    const entries = url ? await fetch(url, { signal: AbortSignal.timeout(20000) }).then((r) => r.json()).catch(() => []) : [];
    yield* titlesOf(entries);
  }
  for (const [type, kind] of [['movie', 'movie'], ['series', 'tv']]) {
    const found = await tmdbGet(`/${kind}/popular`, {}, config.tmdb || env.tmdbKey).catch(() => null);
    for (const r of found?.results || []) yield { type, id: `tmdb:${r.id}`, title: r.title || r.name };
  }
}

async function collect() {
  const { settingsFrom } = await import('../../src/prefetch.js');
  const { findTrailers } = await import('../../src/trailers.js');
  const { getInfo, pickFormats, YT_ID } = await import('../../src/youtube.js');
  const { runYtdlp, BOT_CHECK } = await import('../../src/ytdlp.js');
  const config = settingsFrom(env.prefetchManifest) || settingsFrom('');
  if (!config.tmdb && !env.tmdbKey) throw new Error('no TMDB key in the container’s settings, so no trailers can be looked up');
  await fsp.mkdir(env.cacheDir, { recursive: true });
  const have = new Set(await saved());
  const seen = new Set(have);
  let lookups = 0;
  for await (const t of titles(config)) {
    if (have.size >= WANTED || lookups >= MAX_LOOKUPS) break;
    const trailers = await findTrailers(t.type, t.id, { ...config, search: 'off' }, { tmdbKey: env.tmdbKey }).catch(() => []);
    const id = trailers.find((x) => x.mode === 'sub' && YT_ID.test(x.videoId))?.videoId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (lookups++) await sleep(GAP_MS);
    try {
      const info = await getInfo(id);
      const key = Object.keys(info.subtitles || {}).find((k) => /^en(-|$)/i.test(k));
      const picked = pickFormats(info);
      const audio = picked?.audio || picked?.muxed;
      const spoken = audio?.language || info.language || 'en';
      if (!key || !audio || !/^en/i.test(spoken)) {
        console.log(`  ${t.title}: ${key ? 'not in English' : 'no captions made by a person'}`);
        continue;
      }
      const infoPath = path.join(dir, 'info.tmp');
      await fsp.writeFile(infoPath, JSON.stringify(info));
      const base = path.join(dir, id);
      const common = ['--load-info-json', infoPath, '--no-warnings', '--force-overwrites'];
      await runYtdlp([...common, '--skip-download', '--write-subs', '--sub-langs', key, '--sub-format', 'vtt', '-o', `${base}.%(ext)s`], { only: info.route });
      const vtt = (await fsp.readdir(dir)).find((n) => n.startsWith(`${id}.`) && n.endsWith('.vtt'));
      if (!vtt) throw new Error('the captions did not arrive');
      if (vtt !== `${id}.vtt`) await fsp.rename(path.join(dir, vtt), `${base}.vtt`);
      const words = reference(cleanCues(parseVtt(await fsp.readFile(`${base}.vtt`, 'utf8')))).words.length;
      if (words < MIN_WORDS) {
        await fsp.rm(`${base}.vtt`);
        console.log(`  ${t.title}: too little speech (${words} words)`);
        continue;
      }
      await runYtdlp([...common, '-f', audio.format_id, '-o', `${base}.audio`], { only: info.route, timeoutMs: 120000 });
      await fsp.writeFile(`${base}.json`, JSON.stringify({ id, title: t.title, duration: info.duration }));
      have.add(id);
      console.log(`${have.size}/${WANTED} ${t.title} (${words} words)`);
    } catch (err) {
      console.log(`  ${t.title}: ${err.message.split('\n')[0].slice(0, 160)}`);
      if (BOT_CHECK.test(err.message)) throw new Error('YouTube asks for a sign-in on every route; new cookies are needed before more trailers can be fetched');
    }
  }
  await fsp.rm(path.join(dir, 'info.tmp'), { force: true });
}

async function measure(engine, id, work) {
  const report = path.join(work, 'time');
  const { words } = await transcribe(path.join(dir, `${id}.audio`), work, { engine, wrap: ['/usr/bin/time', '-o', report, '-f', '%e %M'] });
  const [seconds, kb] = (await fsp.readFile(report, 'utf8')).trim().split(/\s+/).map(Number);
  return { words, seconds, memoryMb: kb / 1024 };
}

if ((await saved()).length < WANTED) {
  console.log(`Looking for ${WANTED} trailers with English captions made by a person...`);
  await collect().catch((err) => console.log(`Stopped looking: ${err.message}`));
}
const ids = (await saved()).slice(0, WANTED);
if (!ids.length) {
  console.log('No trailers to compare on.');
  process.exit(1);
}

const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'captions-'));
const rows = { tinyasr: [], whisper: [] };
const texts = [];
console.log(`\nListening to ${ids.length} trailers, ${env.asrThreads} threads, one at a time (${process.arch}, ${os.cpus().length} CPUs)`);
for (const id of ids) {
  const { title, duration } = JSON.parse(await fsp.readFile(path.join(dir, `${id}.json`), 'utf8'));
  const cues = cleanCues(parseVtt(await fsp.readFile(path.join(dir, `${id}.vtt`), 'utf8')));
  const line = [];
  for (const engine of Object.keys(rows)) {
    const m = await measure(engine, id, work);
    const s = { ...score(cues, m.words), seconds: m.seconds, memoryMb: m.memoryMb };
    rows[engine].push(s);
    line.push(`${engine} ${((100 * (s.substituted + s.missed + s.added)) / s.words).toFixed(0)}% wrong, ${m.seconds.toFixed(1)}s`);
    texts.push(`## ${title} (${id}), ${engine}\n${m.words.map((w) => w.text).join(' ')}\n`);
  }
  texts.push(`## ${title} (${id}), made by a person\n${cues.map((c) => c.lines.join(' ')).join(' ')}\n`);
  console.log(`${title} (${Math.round(duration || 0)}s): ${line.join(' | ')}`);
}
await fsp.rm(work, { recursive: true, force: true });
await fsp.writeFile(path.join(dir, 'texts.md'), texts.join('\n')).catch(() => {});

const t = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, total(v)]));
const show = (label, f) => console.log(`${label.padEnd(34)}${f(t.tinyasr).padStart(12)}${f(t.whisper).padStart(18)}`);
console.log(`\n${''.padEnd(34)}${ENGINES.tinyasr.name.padStart(12)}${ENGINES.whisper.name.padStart(18)}`);
show('Wrong words per 100', (x) => x.wer.toFixed(1));
show('  replaced / missed / added', (x) => `${x.substituted}/${x.missed}/${x.added}`);
show('Words where no caption is near', (x) => String(x.invented));
show('Timing error, median (s)', (x) => x.timingMedian.toFixed(2));
show('Timing error, 9 of 10 within (s)', (x) => x.timing90.toFixed(2));
show('  usually late (+) or early (-) by', (x) => `${x.timingBias > 0 ? '+' : ''}${x.timingBias.toFixed(2)}`);
show('Seconds per trailer, average', (x) => x.seconds.toFixed(1));
show('Seconds per trailer, slowest', (x) => x.secondsMax.toFixed(1));
show('Memory, most (MB)', (x) => x.memoryMb.toFixed(0));
const { engine, why } = choose(t.tinyasr, t.whisper);
console.log(`\n${t.tinyasr.words} words in ${ids.length} trailers. Choice: ${ENGINES[engine].name}${why.length ? ` (TinyASR has ${why.join(', ')})` : ''}`);
console.log(`Rule: TinyASR if at most ${RULE.wer} more wrong words per 100, timing at most ${RULE.timing} s worse, at most ${RULE.invented} more made-up word per 100.`);
if (ids.length < WANTED) console.log(`Only ${ids.length} of ${WANTED} trailers were found, so this says less than it should.`);
process.exit(0);

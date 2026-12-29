import './tmp-cache.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { wordsToCues } from '../src/captions.js';
import { translateCues, resetGeminiForTests } from '../src/translate.js';
import { env } from '../src/env.js';
import { norwegianSubtitles, initMedia, captionContext, readSubCache } from '../src/media.js';
import { noSubs } from '../src/nosubs.js';
import { normalize, score, choose, total } from '../asr/bench/score.js';

const say = (text, start, step = 300) => text.split(' ').map((t, i) => ({ text: t, start: start + i * step, end: start + i * step + step - 50 }));

test('words become subtitles that end at sentences and pauses and never overlap', () => {
  const cues = wordsToCues([...say('Everything you know is wrong.', 1000), ...say('Run!', 2600), ...say('We have to go', 9000), ...say('now or never', 12000)]);
  assert.deepEqual(cues.map((c) => c.lines[0]), ['Everything you know is wrong.', 'Run!', 'We have to go', 'now or never']);
  assert.equal(cues[0].start, 1000);
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i].start >= cues[i - 1].end);
  assert.ok(cues[1].end - cues[1].start >= 1000, 'a short line stays long enough to read');
});

test('a long speech without pauses is split to fit two lines', () => {
  const cues = wordsToCues(say(Array(60).fill('word').join(' '), 0, 200));
  assert.ok(cues.length > 3);
  for (const c of cues) assert.ok(c.lines[0].length <= 84 && c.end - c.start <= 6300);
});

test('translation keeps the times of our own captions, also of unfinished sentences', async () => {
  const cues = [{ start: 0, end: 900, lines: ['We have to'] }, { start: 1000, end: 2000, lines: ['go now'] }];
  let sent;
  env.geminiKey = 'k';
  resetGeminiForTests();
  const fetchImpl = async (_url, req) => {
    sent = JSON.parse(req.body).contents[0].parts[0].text;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '["Vi må","dra nå"]' }] } }] }));
  };
  const out = await translateCues(cues, fetchImpl, captionContext({}, { title: 'Dune', year: '2021', plot: 'Sand.', cast: [{ name: 'Zendaya', role: 'Chani' }] }), { keepTimes: true });
  env.geminiKey = '';
  assert.deepEqual(out.map((c) => [c.start, c.end, c.lines[0]]), [[0, 900, 'Vi må'], [1000, 2000, 'dra nå']]);
  assert.match(sent, /Dune \(2021\)\nPlot: Sand\.\nCast: Zendaya as Chani/);
});

const bare = { title: 'X', formats: [
  { format_id: 'v', vcodec: 'avc1', acodec: 'none', height: 720 },
  { format_id: 'a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128 },
] };
const base = {
  openSource: () => spawn('echo', ['sound'], { stdio: ['ignore', 'pipe', 'pipe'] }),
  titleData: async () => ({ title: 'X', year: '2026', plot: 'A plot.', cast: [], originalLanguage: 'en' }),
  translateCues: async (cues) => cues.map((c) => ({ ...c, lines: ['Hei'] })),
};

test('a video without captions gets its own, once', async () => {
  await initMedia();
  let heard;
  const captions = async (file) => {
    heard = fs.readFileSync(file, 'utf8');
    return [{ start: 5, end: 1500, lines: ['Hi'] }];
  };
  const result = await norwegianSubtitles('nocaptions1', bare, true, { ...base, captions });
  assert.equal(heard, 'sound\n');
  assert.match(result.srt, /00:00:00,005 --> 00:00:01,500\nHei/);
  assert.match(result.how, /made here/);
  assert.ok(await readSubCache('nocaptions1', true));
});

test('nobody speaks, another language, or human-made text only: none are made', async () => {
  const silent = await norwegianSubtitles('nocaptions2', bare, true, { ...base, captions: async () => [] });
  assert.deepEqual([silent.srt, silent.none], [null, true]);
  assert.ok(noSubs('nocaptions2', true).none);
  const never = async () => assert.fail('should not listen');
  const korean = await norwegianSubtitles('nocaptions3', { ...bare, language: 'ko' }, true, { ...base, captions: never });
  assert.equal(korean.none, true);
  const manual = await norwegianSubtitles('nocaptions4', bare, false, { ...base, captions: never });
  assert.equal(manual.none, true);
});

test('a translator that is down is tried again later', async () => {
  const busy = async () => { throw Object.assign(new Error('overloaded'), { transient: true }); };
  const r = await norwegianSubtitles('nocaptions5', bare, true, { ...base, captions: async () => [{ start: 0, end: 1, lines: ['Hi'] }], translateCues: busy });
  assert.deepEqual([r.srt, r.transient], [null, true]);
  assert.equal(noSubs('nocaptions5', true), null);
});

test('scoring ignores spelling, sound descriptions and speaker names', () => {
  assert.deepEqual(normalize("[MUSIC] JOHN: I'm gonna wait—20 minutes, O.K.?"), ["i'm", 'going', 'to', 'wait', 'twenty', 'minutes', 'ok']);
  assert.deepEqual(normalize('ok'), ['okay']);
});

test('scoring counts wrong, missed and made-up words and the timing', () => {
  const cues = [{ start: 1000, end: 2000, lines: ['We are not alone'] }, { start: 20000, end: 22000, lines: ['♪ la la ♪'] }];
  const s = score(cues, [...say('We are now alone', 1200), ...say('thank you', 10000), ...say('la la', 20500)]);
  assert.deepEqual([s.words, s.substituted, s.missed, s.added, s.invented], [4, 1, 0, 4, 2]);
  assert.deepEqual(s.offsets, [200]);
  const t = total([{ ...s, seconds: 2, memoryMb: 100 }]);
  assert.equal(t.wer, 125);
  assert.equal(choose(t, { ...t, wer: 123 }).engine, 'tinyasr');
  assert.equal(choose(t, { ...t, wer: 100 }).engine, 'whisper');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trailers-prefetch-'));
process.env.CACHE_DIR = tmp;
process.env.LOG_LEVEL = 'error';

const { listJsonUrl, titlesOf, settingsFrom, runPrefetch } = await import('../src/prefetch.js');
const { loadNoSubs, noteNoSubs, noSubs } = await import('../src/nosubs.js');
const { encodeConfig, decodeConfig } = await import('../src/config.js');

const LIST = 'https://mdblist.com/lists/someone/some-list';
const entry = (n, more = {}) => ({ id: n, title: `Film ${n}`, imdb_id: `tt000000${n}`, mediatype: 'movie', release_year: 2026, ...more });
const videoOf = (n) => `video00000${n}`;

test.beforeEach(async () => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, 'subs'), { recursive: true });
  await loadNoSubs();
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// Runs a round over films 1..n; `answer(videoId)` stands in for YouTube and the translator.
async function round(n, answer, options = {}) {
  const asked = [];
  const configs = [];
  const counts = await runPrefetch({
    lists: [LIST],
    config: decodeConfig(''),
    gapMs: 0,
    fetchImpl: async (url) => {
      assert.equal(url, `${LIST}/json`);
      return { ok: true, status: 200, json: async () => Array.from({ length: n }, (_, i) => entry(i + 1)) };
    },
    find: async (type, id, config) => {
      configs.push(config);
      return [
        { videoId: 'norwegian01', mode: 'no' },
        { videoId: videoOf(id.at(-1)), mode: 'sub' },
        { videoId: 'secondsub01', mode: 'sub' },
      ];
    },
    loadInfo: async (videoId) => ({ id: videoId }),
    subtitles: async (videoId, info, auto) => {
      asked.push(videoId);
      assert.equal(info.id, videoId);
      const result = await answer(videoId);
      if (result.none) await noteNoSubs(videoId, auto, true); // as norwegianSubtitles does
      if (result.srt) fs.writeFileSync(path.join(tmp, 'subs', `${videoId}.${auto ? 'a' : 'm'}.srt`), result.srt);
      return result;
    },
    ...options,
  });
  return { counts, asked, configs };
}

test('list addresses', () => {
  assert.equal(listJsonUrl(LIST), `${LIST}/json`);
  assert.equal(listJsonUrl(`${LIST}/`), `${LIST}/json`);
  assert.equal(listJsonUrl(`${LIST}/json`), `${LIST}/json`);
  assert.equal(listJsonUrl('https://example.com/lists/someone/some-list'), null);
  assert.equal(listJsonUrl('https://mdblist.com/movies'), null);
  assert.equal(listJsonUrl('some-list'), null);
});

test('list entries become titles, without repeats or unknown kinds', () => {
  assert.deepEqual(titlesOf([entry(1), entry(1), entry(2, { mediatype: 'show' }), entry(3, { imdb_id: null }), entry(4, { mediatype: 'person' }), null]), [
    { type: 'movie', id: 'tt0000001', title: 'Film 1' },
    { type: 'series', id: 'tt0000002', title: 'Film 2' },
    { type: 'movie', id: 'tmdb:3', title: 'Film 3' },
  ]);
  assert.deepEqual(titlesOf({ error: 'x' }), []);
});

test('settings come from the manifest URL', () => {
  assert.equal(settingsFrom('').auto, true);
  assert.equal(settingsFrom(`https://a.b/${encodeConfig({ auto: false })}/manifest.json`).auto, false);
  assert.equal(settingsFrom('https://a.b/manifest.json').auto, true);
  assert.equal(settingsFrom('https://a.b/configure'), null);
  assert.equal(settingsFrom('nonsense'), null);
});

test('the first trailer that needs subtitles gets them, once', async () => {
  const first = await round(2, () => ({ srt: 'tekst' }));
  assert.deepEqual(first.asked, [videoOf(1), videoOf(2)]);
  assert.equal(first.counts.fetched, 2);
  assert.ok(first.configs.every((c) => c.search === 'off'), 'no YouTube searches');

  const second = await round(3, () => ({ srt: 'tekst' }));
  assert.deepEqual(second.asked, [videoOf(3)]);
  assert.equal(second.counts.ready, 2);
});

test('a trailer without subtitles is not asked about again in the next round', async () => {
  const none = () => ({ srt: null, transient: false, none: true });
  assert.equal((await round(2, none)).asked.length, 2);
  await loadNoSubs(); // a restart
  assert.equal(noSubs(videoOf(1), true).none, true);
  const again = await round(2, none);
  assert.equal(again.asked.length, 0);
  assert.equal(again.counts.noSubtitles, 2);
});

test('a temporary failure is tried again in the next round', async () => {
  assert.equal((await round(1, () => ({ srt: null, transient: true }))).counts.failed, 1);
  assert.equal((await round(1, () => ({ srt: 'tekst' }))).counts.fetched, 1);
});

test('the round ends at once when YouTube blocks the server', async () => {
  for (const message of ['Sign in to confirm you’re not a bot', 'HTTP Error 429: Too Many Requests']) {
    let asked = 0;
    const { counts } = await round(5, () => ({}), {
      loadInfo: async () => {
        asked++;
        throw new Error(message);
      },
    });
    assert.equal(asked, 1);
    assert.match(counts.stopped, /bot check|rate limit/);
  }
});

test('the round ends after three failures in a row', async () => {
  const { counts, asked } = await round(9, () => ({ srt: null, transient: true }));
  assert.equal(asked.length, 3);
  assert.match(counts.stopped, /3 failures/);
});

test('a trailer blocked in this country gives way to the title\'s next one', async () => {
  const { isBlocked } = await import('../src/blocked.js');
  const { counts, asked } = await round(1, () => ({ srt: 'tekst' }), {
    find: async () => ['geoblocked1', 'nexttrailer'].filter((v) => !isBlocked(v)).map((videoId) => ({ videoId, mode: 'sub' })),
    loadInfo: async (videoId) => {
      if (videoId === 'geoblocked1') throw new Error('yt-dlp exited 1: This video is available in Canada, United States.');
      return { id: videoId };
    },
  });
  assert.deepEqual(asked, ['nexttrailer']);
  assert.deepEqual([counts.blocked, counts.fetched, counts.failed], [1, 1, 0]);
});

test('a round asks about at most PREFETCH_MAX trailers; the next one goes on from there', async () => {
  const srt = () => ({ srt: 'tekst' });
  assert.deepEqual((await round(3, srt, { max: 2 })).asked, [videoOf(1), videoOf(2)]);
  assert.deepEqual((await round(3, srt, { max: 2 })).asked, [videoOf(3)]);
});

test('a list that cannot be read does not stop the addon', async () => {
  const { counts } = await round(1, () => ({ srt: 'x' }), { fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.equal(counts.titles, 0);
});

test('a restart does not start a new round before it is due', async () => {
  const { firstDelay, noteRound } = await import('../src/prefetch.js');
  const HOUR = 3600000;
  const now = Date.now();
  assert.equal(await firstDelay(now), 120000);
  await noteRound(now - HOUR);
  assert.equal(await firstDelay(now), 5 * HOUR);
  await noteRound(now - 7 * HOUR);
  assert.equal(await firstDelay(now), 120000);
});

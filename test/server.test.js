import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SHORTS_CHECK = '0';
process.env.PLEX_TRAILERS = '0';
process.env.APPLE_TRAILERS = '0'; // the tests of Apple TV hand in their own answers

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trailers-server-'));
process.env.CACHE_DIR = tmp;
process.env.LOG_LEVEL = 'error';
process.env.TMDB_API_KEY = 'server-key';
process.env.SEARCH_BUDGET_MS = '50';
process.env.STREAM_BUDGET_MS = '400';
process.env.YTDLP_PATH = '/bin/false'; // YouTube searches fail, which leaves a lookup incomplete

const { createServer, withExpiry } = await import('../src/server.js');
const { initMedia } = await import('../src/media.js');
const { setIndexForTests } = await import('../src/channels.js');
setIndexForTests({ channels: { UCtest: { name: 'Test', fetchedAt: 1, videos: [{ id: 'unrelated01', title: 'Noe annet | Trailer', duration: 90 }] } } });
const { encodeConfig } = await import('../src/config.js');

// TMDB stand-in; everything else goes to the real fetch (our own server).
const realFetch = globalThis.fetch;
const tmdbCalls = [];
let slowTitle = 0;
globalThis.fetch = async (url, opts) => {
  const u = new URL(url);
  if (u.hostname !== 'api.themoviedb.org') return realFetch(url, opts);
  tmdbCalls.push(u);
  const routes = {
    '/3/find/tt1160419': { movie_results: [{ id: 438631 }] },
    '/3/movie/438631': {
      title: 'Dune',
      original_language: 'en',
      genres: [{ id: 878 }],
      videos: {
        results: [
          { key: 'n9xhJrPXop4', site: 'YouTube', type: 'Trailer', iso_639_1: 'en', name: 'Official Main Trailer', official: true, published_at: '2021-07-22' },
          { key: 'NOduneNO001', site: 'YouTube', type: 'Trailer', iso_639_1: 'no', name: 'DUNE - Offisiell trailer (norsk tekst)', official: true, published_at: '2021-07-22' },
        ],
      },
    },
  };
  // Two animated films without a Norwegian trailer, so YouTube is searched: one has an English trailer.
  for (const [id, results] of [[501, []], [502, [{ key: 'ENanimEN001', site: 'YouTube', type: 'Trailer', iso_639_1: 'en', name: 'Trailer' }]]]) {
    routes[`/3/find/tt0000${id}`] = { movie_results: [{ id }] };
    routes[`/3/movie/${id}`] = { title: `Animated ${id}`, original_language: 'en', genres: [{ id: 16 }], videos: { results } };
  }
  routes['/3/find/tt0000503'] = { movie_results: [{ id: 503 }] };
  routes['/3/movie/503'] = {
    title: 'The Cycle', original_language: 'en', genres: [{ id: 27 }],
    videos: { results: [
      { key: 'GEOblocked1', site: 'YouTube', type: 'Trailer', iso_639_1: 'en', name: 'Official Trailer', official: true },
      { key: 'worksHere01', site: 'YouTube', type: 'Teaser', iso_639_1: 'en', name: 'Teaser' },
    ] },
  };
  routes['/3/find/tt0000505'] = { movie_results: [{ id: 505 }] };
  routes['/3/movie/505'] = { title: 'Slow', original_language: 'en', genres: [], videos: { results: [{ key: 'slowtitle01', site: 'YouTube', type: 'Trailer', iso_639_1: 'en', name: 'Trailer' }] } };
  if (u.pathname === '/3/movie/505' && slowTitle) await new Promise((r) => setTimeout(r, slowTitle));
  if (u.pathname === '/3/find/tt8888888') {
    await new Promise((r) => setTimeout(r, 700)); // TMDB busy with a catalog warm-up
    return { ok: true, status: 200, json: async () => ({ movie_results: [{ id: 438631 }] }) };
  }
  if (u.pathname === '/3/find/tt9999999') {
    return { ok: false, status: 503, headers: { get: (k) => (k === 'retry-after' ? '0.01' : null) }, json: async () => ({}) };
  }
  const body = routes[u.pathname];
  return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
};

let base;
let server;
test.before(async () => {
  await initMedia();
  server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.close();
  globalThis.fetch = realFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// The same checks AIOMetadata's trailer projection applies to each stream.
function aioToStream(raw) {
  const title = typeof raw?.title === 'string' && raw.title.trim() ? raw.title.trim() : typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Trailer';
  if (typeof raw?.ytId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(raw.ytId)) return { title, ytId: raw.ytId };
  if (typeof raw?.url === 'string' && /^https?:\/\//i.test(raw.url)) return { title, url: raw.url };
  return null;
}

test('manifest advertises a stream resource for movies and series', async () => {
  for (const p of ['/manifest.json', `/${encodeConfig({ subs: 'burn' })}/manifest.json`]) {
    const m = await (await fetch(base + p)).json();
    assert.ok(m.resources.includes('stream'));
    assert.deepEqual(m.types, ['movie', 'series']);
    assert.ok(m.idPrefixes.includes('tt'));
  }
});

test('stream response is what AIOMetadata expects, and links play', async () => {
  const res = await fetch(`${base}/stream/movie/tt1160419.json`);
  assert.equal(res.status, 200);
  const { streams } = await res.json();
  const parsed = streams.map(aioToStream);
  assert.equal(parsed.length, 2);
  assert.ok(parsed.every(Boolean));
  assert.equal(parsed[0].title, '🇳🇴 Trailer - Dune (YouTube)');
  // A Norwegian trailer needs nothing added: the player fetches it from YouTube itself.
  assert.match(parsed[0].url, /^https:\/\/www\.youtube\.com:443\/watch\?v=NOduneNO001&expire=\d+$/);
  assert.equal(parsed[1].title, 'Main Trailer · 🇳🇴 Tekst hvis mulig (YouTube)');
  assert.match(parsed[1].url, /\/play\/n9xhJrPXop4\/sub\.2160\.any\.soft\.a\/[\w-]{16}\.mkv\?expire=\d+$/);
  assert.deepEqual(streams.map((s) => s.thumbnail), ['NOduneNO001', 'n9xhJrPXop4'].map((id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`));
  assert.equal(streams[1].description, `${parsed[1].title}\nYouTube`);
  assert.ok(tmdbCalls.every((u) => u.searchParams.get('api_key') === 'server-key'));

  // Tampering with the profile breaks the signature.
  const forged = parsed[1].url.replace('sub.2160.any.soft.a', 'sub.1080.h264.soft.a');
  assert.equal((await fetch(forged)).status, 403);
});

test('settings in the URL change the result', async () => {
  const cfg = encodeConfig({ first: 'sub', yt: true, ytno: false, subs: 'burn', q: 2160, codec: 'any', tmdb: 'user-key' });
  const { streams } = await (await fetch(`${base}/${cfg}/stream/movie/tt1160419.json`)).json();
  assert.equal(streams.length, 4);
  assert.match(streams[0].url, /sub\.2160\.any\.burn\.a/);
  assert.equal(streams[1].ytId, 'n9xhJrPXop4');
  assert.match(streams[2].url, /no\.2160\.any/);
  // TMDB answers are shared between users, so no second lookup was needed.
  assert.equal(tmdbCalls.filter((u) => u.searchParams.get('api_key') === 'user-key').length, 0);
});

// The lifetime AIOMetadata gives an answer (lifetimeOf in its trailerProjection.ts).
function aioLifetime(streams) {
  let ttl = 86400;
  for (const s of streams) {
    const expire = s.url && new URL(s.url).searchParams.get('expire');
    if (expire) ttl = Math.min(ttl, Math.max(60, Number(expire) - Math.floor(Date.now() / 1000) - 300));
  }
  return ttl;
}

test('an incomplete answer is asked about again soon, and its links still play', async () => {
  const res = await fetch(`${base}/stream/movie/tt0000502.json`);
  assert.equal(res.status, 200);
  const { streams } = await res.json();
  assert.equal(streams.length, 1);
  const ttl = aioLifetime(streams);
  assert.ok(ttl > 50 && ttl <= 60, `kept ${ttl}s`);
  // 502: the signature is accepted and only the (missing) download fails.
  assert.equal((await fetch(streams[0].url)).status, 502);

  const complete = await (await fetch(`${base}/stream/movie/tt1160419.json`)).json();
  const open = aioLifetime(complete.streams); // Norwegian text may still come
  assert.ok(open > 590 && open <= 600, `kept ${open}s`);
});

test('an incomplete answer without trailers is an error, not "no trailers" for a day', async () => {
  const res = await fetch(`${base}/stream/movie/tt0000501.json`);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('retry-after'), '60');
});

test('a trailer known to have no captions is not said to have Norwegian text', async () => {
  const { noteNoSubs } = await import('../src/nosubs.js');
  const { buildStreams } = await import('../src/server.js');
  const { decodeConfig } = await import('../src/config.js');
  const titles = async () => (await buildStreams('movie', 'tt1160419', decodeConfig(''), base)).map((s) => s.title);
  assert.equal((await titles())[1], 'Main Trailer · 🇳🇴 Tekst hvis mulig (YouTube)');
  await noteNoSubs('n9xhJrPXop4', true, true);
  assert.equal((await titles())[1], 'Main Trailer · uten tekst (YouTube)');
  // Once the subtitles are fetched they are promised, also in an answer that was kept.
  const listed = async () => (await (await fetch(`${base}/stream/movie/tt1160419.json`)).json()).streams[1];
  assert.match((await listed()).title, /uten tekst/);
  fs.mkdirSync(path.join(tmp, 'subs'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'subs', 'n9xhJrPXop4.a.srt'), 'tekst');
  assert.equal((await listed()).title, 'Main Trailer · 🇳🇴 Tekst (YouTube)');
  assert.equal((await listed()).name, '🇳🇴 Tekstet');
  const final = aioLifetime([await listed()]);
  assert.ok(final > 21590 && final <= 21600, `kept ${final}s`);
});

test('a trailer blocked in this country is replaced by the next one, also behind an old link', async () => {
  const { noteIfBlocked } = await import('../src/blocked.js');
  const list = async () => (await (await fetch(`${base}/stream/movie/tt0000503.json`)).json()).streams;
  const before = await list();
  assert.deepEqual(before.map((s) => /play\/([^/]+)/.exec(s.url)[1]), ['GEOblocked1', 'worksHere01']);
  assert.equal(await noteIfBlocked('GEOblocked1', new Error('Sign in to confirm you’re not a bot')), false);
  assert.equal(await noteIfBlocked('GEOblocked1', new Error('yt-dlp exited 1: This video is available in Canada, United States. You might want to use a VPN')), true);
  assert.deepEqual((await list()).map((s) => /play\/([^/]+)/.exec(s.url)[1]), ['worksHere01']);

  const old = await fetch(before[0].url, { redirect: 'manual' });
  assert.equal(old.status, 302);
  assert.equal(new URL(old.headers.get('location'), before[0].url).href, before[1].url.split('?')[0]);

  // With every trailer blocked there is nowhere to go.
  await noteIfBlocked('worksHere01', new Error('Private video'));
  assert.equal((await fetch(before[0].url, { redirect: 'manual' })).status, 502);
});

test('a Norwegian trailer comes from YouTube or through the addon, whichever works', async () => {
  const { markBlocked } = await import('../src/blocked.js');
  const { buildStreams } = await import('../src/server.js');
  const { normalizeConfig } = await import('../src/config.js');
  const first = async (settings) => (await buildStreams('movie', 'tt1160419', normalizeConfig({ ytorder: false, ...settings }), base))[0];
  assert.equal((await first({})).ytId, 'NOduneNO001');
  assert.match((await first({ ytno: false })).url, /NOduneNO001/);
  // How AIOStreams 2.39.4 tells YouTube links from others, and how it then finds the video.
  const kept = (await first({ ytorder: true })).url;
  assert.doesNotMatch(kept, /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)\//i);
  assert.deepEqual([new URL(kept).hostname, new URL(kept).searchParams.get('v')], ['www.youtube.com', 'NOduneNO001']);
  await markBlocked('NOduneNO001', 'test'); // the server's country
  assert.equal((await first({ ytno: false })).ytId, 'NOduneNO001');
  await markBlocked('NOduneNO001', 'test', { viewer: true });
  assert.match((await first({})).url, /n9xhJrPXop4/);
  for (const viewer of [false, true]) await markBlocked('NOduneNO001', 'test over', { viewer, ms: -1 });
});

test('only links get an expiry, not YouTube ids', () => {
  assert.deepEqual(withExpiry([{ ytId: 'NOduneNO001' }, { url: 'http://a/b.mkv' }], 60, 1000000), [
    { ytId: 'NOduneNO001' },
    { url: 'http://a/b.mkv?expire=1360' },
  ]);
  assert.equal(withExpiry([{ url: 'https://www.youtube.com:443/watch?v=NOduneNO001' }], 60, 1000000)[0].url, 'https://www.youtube.com:443/watch?v=NOduneNO001&expire=1360');
});

test('unknown titles and bad input give empty lists, not errors', async () => {
  assert.deepEqual(await (await fetch(`${base}/stream/movie/tt0000001.json`)).json(), { streams: [] });
  assert.deepEqual(await (await fetch(`${base}/stream/channel/tt1160419.json`)).json(), { streams: [] });
  assert.equal((await fetch(`${base}/!!!/manifest.json`)).status, 400);
  assert.equal((await fetch(`${base}/play/short/no.1080.h264/x.mp4`)).status, 403);
});

test('when TMDB keeps failing, answer with an error so AIOMetadata asks again later', async () => {
  const res = await fetch(`${base}/stream/movie/tt9999999.json`);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('retry-after'), '60');
  assert.deepEqual((await res.json()).streams, []);
});

test('a lookup that takes too long is answered at once and finished in the background', async () => {
  const t0 = Date.now();
  const res = await fetch(`${base}/stream/movie/tt8888888.json`);
  assert.ok(Date.now() - t0 < 650, 'answered within STREAM_BUDGET_MS');
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('retry-after'), '30');
  await new Promise((r) => setTimeout(r, 500));
  const t1 = Date.now();
  const again = await fetch(`${base}/stream/movie/tt8888888.json`);
  assert.equal(again.status, 200);
  assert.ok(Date.now() - t1 < 200, 'the finished lookup was cached');
  assert.equal((await again.json()).streams.length, 2);
});

test('while a title is looked up again, its last trailers are given at once', async (t) => {
  const get = () => fetch(`${base}/stream/movie/tt0000505.json`);
  const first = await (await get()).json();
  assert.equal(first.streams.length, 1);
  slowTitle = 1000; // longer than the whole budget
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 13 * 60 * 60 * 1000 });
  const started = performance.now();
  const res = await get();
  assert.equal(res.status, 200);
  assert.ok(performance.now() - started < 390, `took ${performance.now() - started} ms`);
  const { streams } = await res.json();
  assert.equal(streams[0].title, first.streams[0].title);
  const ttl = aioLifetime(streams);
  assert.ok(ttl > 50 && ttl <= 60, `kept ${ttl}s`);
  slowTitle = 0;
});

test('configure page renders with the settings filled in', async () => {
  const cfg = encodeConfig({ subs: 'burn' });
  const html = await (await fetch(`${base}/${cfg}/configure`)).text();
  assert.match(html, /Norske trailere/);
  assert.match(html, /const CONFIG = \{[^<]*"subs":"burn"/);
  assert.doesNotMatch(html, /__CONFIG__|__DEFAULTS__|__SERVER_HAS_TMDB__/);
});

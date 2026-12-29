// Apple TV trailers as a playlist from the addon, with the picture left at Apple.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import './tmp-cache.js';
import { parseMaster, appleClock } from '../src/apple.js';
import { appleStream, canStream, handleStream, resetStreamsForTests } from '../src/applestream.js';
import { initMedia, sign } from '../src/media.js';
import { buildStreams, createServer } from '../src/server.js';
import { isBlocked } from '../src/blocked.js';
import { normalizeConfig, parseProfile } from '../src/config.js';
import { cuesToVtt, parseVtt } from '../src/subtitles.js';

const CDN = 'https://vod-ap-aoc.tv.apple.com/itunes-assets';
const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",LANGUAGE="en",NAME="English",DEFAULT=YES,CHANNELS="2",CHARACTERISTICS="public.original-content",URI="${CDN}/english.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="no",NAME="norsk",FORCED=NO,URI="${CDN}/no.m3u8"
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=9983084,BANDWIDTH=16213975,VIDEO-RANGE=SDR,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac",FRAME-RATE=23.976,HDCP-LEVEL=TYPE-0,RESOLUTION=1918x802
${CDN}/hd.m3u8
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=20323118,BANDWIDTH=29952042,VIDEO-RANGE=SDR,CODECS="hvc1.2.20000000.H150.B0,mp4a.40.2",AUDIO="aac",FRAME-RATE=23.976,HDCP-LEVEL=TYPE-1,RESOLUTION=3840x1606
${CDN}/uhd.m3u8
`;
const VTT = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:450000,LOCAL:00:00:00.000\n\n1\n00:00:01.500 --> 00:00:03.000 align:middle line:100%,end\n<i>Tom &amp; Jerry\rsier hei</i>\n';
// Apple breaks lines inside a subtitle with a bare CR, which ffmpeg drops along with the space ("overom").
const MEDIA = '#EXTM3U\n#EXTINF:5.5,\na.m4s\n#EXTINF:4.75,\nb.m4s\n#EXT-X-ENDLIST';
const web = async (url) => ({ ok: true, status: 200, text: async () => (url.endsWith('no.m3u8') ? '#EXTM3U\n#EXTINF:10,\nno.webvtt' : url.endsWith('.webvtt') ? VTT : MEDIA) });

const HD = 'sub.1080.h264.soft.a';
let n = 0;
const newId = () => `apple-streamtest${String(n++).padStart(4, '0')}`; // subtitles are kept per trailer
const infoOf = (id) => ({ id, title: 'T', apple: parseMaster(MASTER, `${CDN}/m.m3u8`), subtitles: { no: [{ url: `${CDN}/no.m3u8` }] }, automatic_captions: {} });
const deps = (over = {}) => ({ fetchImpl: web, getInfo: async (id) => infoOf(id), fetchSubtitle: async () => VTT, ...over });

test.before(() => initMedia());
test.beforeEach(() => resetStreamsForTests());

async function ask(id, kind, over = {}, profile = HD) {
  const server = http.createServer((req, res) => handleStream(req, res, id, parseProfile(profile), { sig: 'SIG', kind, ...deps(over) }));
  await new Promise((r) => server.listen(0, r));
  try {
    const res = await fetch(`http://localhost:${server.address().port}/`, { redirect: 'manual' });
    return { status: res.status, type: res.headers.get('content-type'), location: res.headers.get('location'), body: await res.text() };
  } finally {
    server.close();
  }
}

test('a playlist with Apple’s picture and sound, and only Norwegian subtitles, preselected', async () => {
  const id = newId();
  const main = await ask(id, 'm3u8');
  assert.equal(main.type, 'application/vnd.apple.mpegurl');
  const out = parseMaster(main.body, 'https://addon.example/play/x/y/SIG.m3u8?expire=1');
  assert.deepEqual(out.videos.map((v) => v.url), [`${CDN}/hd.m3u8`]);
  assert.deepEqual(out.audios.map((a) => [a.url, a.lang, a.isDefault]), [[`${CDN}/english.m3u8`, 'en', true]]);
  assert.deepEqual(out.subtitles.map((s) => [s.url, s.lang, s.isDefault]), [['https://addon.example/play/x/y/SIG.sub.m3u8', 'no', true]]);
  assert.match(main.body, /BANDWIDTH=16213975,AVERAGE-BANDWIDTH=9983084,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1918x802,FRAME-RATE=23.976,VIDEO-RANGE=SDR,HDCP-LEVEL=TYPE-0,CLOSED-CAPTIONS=NONE,AUDIO="a",SUBTITLES="s"/);

  const list = await ask(id, 'sub.m3u8');
  assert.match(list.body, /#EXT-X-TARGETDURATION:11\n[\s\S]*#EXTINF:10\.250,\nSIG\.vtt\n#EXT-X-ENDLIST/);
  const text = await ask(id, 'vtt');
  assert.equal(text.type, 'text/vtt; charset=utf-8');
  assert.match(text.body, /^WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:450000,LOCAL:00:00:00\.000\n\n00:00:01\.500 --> 00:00:03\.000\nTom &amp; Jerry\nsier hei\n$/, 'on the picture’s clock, without Apple’s own styling');
});

test('4K when the settings allow it', async () => {
  const body = (p) => ask(newId(), 'm3u8', {}, p).then((r) => r.body);
  assert.match(await body('sub.2160.vp9.soft.a'), /RESOLUTION=3840x1606.*HDCP-LEVEL=TYPE-1.*\n.*uhd\.m3u8/);
  assert.match(await body('sub.2160.h264.soft.a'), /hd\.m3u8/);
  assert.doesNotMatch(await body('sub.2160.h264.soft.a'), /uhd/);
});

test('text that takes too long is left out, and there on the next play', async () => {
  const id = newId();
  const slow = { subWaitMs: 20, fetchSubtitle: () => new Promise((r) => setTimeout(() => r(VTT), 100)) };
  const first = await ask(id, 'm3u8', slow);
  assert.equal(first.status, 200);
  assert.doesNotMatch(first.body, /SUBTITLES/);
  assert.equal((await ask(id, 'vtt', slow)).status, 404);
  await new Promise((r) => setTimeout(r, 1200));
  assert.match((await ask(id, 'm3u8', slow)).body, /SUBTITLES="s"/);
});

test('a trailer that fails sends the player to the next one', async () => {
  const id = newId();
  const broken = { getInfo: async () => { throw new Error('Apple TV: HTTP 500'); } };
  assert.equal((await ask(id, 'm3u8', { ...broken, alternative: async () => null })).status, 502);
  assert.ok(isBlocked(id));
  const other = await ask(id, 'm3u8', { ...broken, alternative: async () => '../../next/p/s.mkv' });
  assert.deepEqual([other.status, other.location], [302, '../../next/p/s.mkv']);
  assert.equal((await ask(id, 'vtt', { ...broken, alternative: async () => 'x' })).status, 502);
});

test('requests side by side ask Apple once', async () => {
  let asked = 0;
  const d = deps({ getInfo: async (id) => (asked++, infoOf(id)) });
  const id = newId();
  await Promise.all([1, 2, 3].map(() => appleStream(id, parseProfile(HD), d)));
  assert.equal(asked, 1);
});

test('without Apple’s clock line the usual 10 seconds are used', async () => {
  assert.match(await appleClock({ subtitles: {} }), /MPEGTS:900000/);
  assert.match(await appleClock(infoOf('x'), { fetchImpl: async () => ({ ok: false, status: 500 }) }), /MPEGTS:900000/);
});

test('VTT text survives a round trip', () => {
  const cues = [{ start: 3723004, end: 3725000, lines: ['1 < 2 & 3 > 2', 'ny linje'] }];
  assert.deepEqual(parseVtt(cuesToVtt(cues, 'X')).map((c) => ({ ...c, lines: c.lines })), cues);
});

test('which links are playlists', async () => {
  const id = 'apple-linktest0001';
  const tmdb = async (url) => {
    const body = { '/3/movie/7': { title: 'T', original_language: 'en', genres: [], videos: { results: [] } } }[url.pathname];
    return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
  };
  const link = async (config) => {
    const streams = await buildStreams('movie', 'tmdb:7', normalizeConfig({ tmdb: 'k', search: 'off', kino: false, ...config }), 'http://a', {
      fetchImpl: tmdb, regions: async () => true, uploads: async () => [], shorts: async () => new Map(), down: () => false, apple: async () => [{ videoId: id, name: 'T', text: 'no', lang: 'en' }],
    });
    return streams[0].url.split('/').at(-1).replace(/^[^.]*/, '');
  };
  assert.equal(await link({}), '.m3u8');
  assert.equal(await link({ applestream: false }), '.mkv');
  assert.equal(await link({ subs: 'burn' }), '.mkv');
  assert.ok(!canStream('n9xhJrPXop4', parseProfile(HD)));
});

test('the server signs the playlist links too, and gives them for Apple trailers only', async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, r));
  const status = (id, file) => fetch(`http://localhost:${server.address().port}/play/${id}/${HD}/${file}`, { redirect: 'manual' }).then((r) => r.status);
  try {
    assert.equal(await status('apple-linktest0001', 'wrong.m3u8'), 403);
    assert.equal(await status('apple-linktest0001', 'wrong.sub.m3u8'), 403);
    assert.equal(await status('n9xhJrPXop4', `${sign('n9xhJrPXop4', HD)}.m3u8`), 404);
    assert.equal(await status('n9xhJrPXop4', sign('n9xhJrPXop4', HD)), 403);
  } finally {
    server.close();
  }
});

test('the wait for text is counted from when play is pressed', async () => {
  const slow = { subWaitMs: 300, getInfo: async (id) => (await new Promise((r) => setTimeout(r, 200)), infoOf(id)), fetchSubtitle: () => new Promise((r) => setTimeout(() => r(VTT), 1000)) };
  const t0 = Date.now();
  const res = await ask(newId(), 'm3u8', slow);
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.body, /SUBTITLES/);
  assert.ok(Date.now() - t0 < 450, `took ${Date.now() - t0}ms`);
});

test('when Apple itself is slow, another trailer is played, or this one if there is none', async () => {
  const late = (ms) => ({ subWaitMs: 20, getInfo: async (id) => (await new Promise((r) => setTimeout(r, ms)), infoOf(id)) });
  const id = newId();
  const other = await ask(id, 'm3u8', { ...late(1500), alternative: async () => '../../next/p/s.mkv' });
  assert.deepEqual([other.status, other.location], [302, '../../next/p/s.mkv']);
  assert.ok(!isBlocked(id), 'slow once is not a reason to leave it out of the lists');
  assert.equal((await ask(newId(), 'm3u8', { ...late(700), alternative: async () => null })).status, 200);
  // Found too late: Apple has answered meanwhile.
  assert.equal((await ask(newId(), 'm3u8', { ...late(700), alternative: () => new Promise((r) => setTimeout(r, 1500, '../../next/p/s.mkv')) })).status, 200);
});

// Plex as a trailer source, with answers shaped like the ones for Oppenheimer (read 2026-12-29).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import './tmp-cache.js';
import { findPlexTrailers, trailersIn, getPlexInfo, isPlex, isDirect, plexSourceArgs, resetPlexForTests } from '../src/plex.js';
import { findTrailers, findAlternative, withoutRepeats } from '../src/trailers.js';
import { buildVideo, initMedia, handlePlay } from '../src/media.js';
import { noteNoSubs } from '../src/nosubs.js';
import { YT_ID } from '../src/youtube.js';
import { normalizeConfig, parseProfile } from '../src/config.js';

const FILE = 'https://video.internetvideoarchive.net/video.mp4';
const extra = (n, title, seconds, more = {}) => ({
  ratingKey: `iva-${n}`, subtype: 'trailer', title, duration: seconds * 1000, thumb: `https://metadata-static.plex.tv/extras/iva/${n}/a.jpg`,
  Media: [{ videoResolution: 'sd', height: 400, url: `${FILE}?publishedid=${n}` }, { videoResolution: '1080', height: 874, url: `${FILE}?publishedid=${n}` }], ...more,
});
const EXTRAS = [extra(553716, 'Oppenheimer', 111), extra(553717, 'Oppenheimer (Opening Look)', 290), extra(553718, 'Oppenheimer (Trailer 2)', 184), extra(553719, 'Oppenheimer (Teaser Trailer)', 66), extra(553720, 'Oppenheimer (Trailer 9)', 30), extra(553721, 'Cast', 90, { subtype: 'interview' })];

function fakePlex(over = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts });
    const [status, body] = Object.entries({
      'users/anonymous': [201, { authToken: 'guest' }],
      'matches?type=1&guid=imdb://tt15398776': [200, { MediaContainer: { Metadata: [{ ratingKey: '5d77' }] } }],
      'matches?': [200, { MediaContainer: {} }],
      '5d77/extras': [200, { MediaContainer: { Metadata: EXTRAS } }],
      ...over,
    }).find(([part]) => String(url).includes(part))[1];
    return { ok: status < 300, status, json: async () => body };
  };
  return { fetchImpl, calls };
}
const TITLE = { imdb: 'tt15398776', tmdbType: 'movie' };
test.beforeEach(() => resetPlexForTests());

test('full trailers in the best quality; teasers only when there is nothing else', () => {
  assert.deepEqual(trailersIn(EXTRAS).map((t) => [t.videoId, t.name, t.seconds, t.height]), [['plex-iva-553716', 'Trailer', 111, 874], ['plex-iva-553718', 'Trailer 2', 184, 874]]);
  assert.deepEqual(trailersIn([EXTRAS[3]]).map((t) => t.name), ['Teaser Trailer']);
  assert.deepEqual(trailersIn([extra(5537, 'X', 90, { Media: [{ url: 'https://example.com/video.mp4' }] }), extra(5538, 'X', 90, { Media: [] }), {}]), [], 'files only from the known host');
  for (const n of ['1234', '553716']) assert.ok(isPlex(`plex-iva-${n}`) && isDirect(`plex-iva-${n}`) && !YT_ID.test(`plex-iva-${n}`));
  assert.ok(!isPlex('plex-iva-12'), 'could be a YouTube id');
});

test('an anonymous token, a match and the extras, asked once', async () => {
  const { fetchImpl, calls } = fakePlex();
  const found = await findPlexTrailers(TITLE, { fetchImpl });
  assert.deepEqual(found[0], { videoId: 'plex-iva-553716', name: 'Trailer', season: null, recap: false, seconds: 111, thumbnail: 'https://metadata-static.plex.tv/extras/iva/553716/a.jpg' });
  assert.equal((await findPlexTrailers(TITLE, { max: 1, fetchImpl })).length, 1);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[2].opts.headers['x-plex-token'], 'guest');
  assert.ok(calls.every((c) => !c.url.includes('guest')));
  assert.deepEqual(await findPlexTrailers({ imdb: 'tt0000001', tmdbType: 'movie' }, { fetchImpl }), []);
  assert.deepEqual(await findPlexTrailers({ imdb: null, tmdbType: 'movie' }, { fetchImpl }), []);
});

test('a token that no longer works is replaced, and a refusal ends the asking for a while', async () => {
  await assert.rejects(findPlexTrailers(TITLE, fakePlex({ 'matches?type=1&guid=imdb://tt15398776': [401] })), /401/);
  const again = fakePlex();
  assert.equal((await findPlexTrailers(TITLE, again)).length, 2);
  assert.equal(again.calls.length, 3, 'with a new token');
  resetPlexForTests();
  const refused = fakePlex({ 'users/anonymous': [429] });
  await assert.rejects(findPlexTrailers(TITLE, refused), /429/);
  await assert.rejects(findPlexTrailers(TITLE, refused), /left alone/);
  assert.equal(refused.calls.length, 1);
});

test('the same trailer from two places is listed once, the preferred one', () => {
  const t = (videoId, seconds, lang = 'en') => ({ videoId, seconds, lang });
  const ids = (l) => withoutRepeats(l).map((x) => x.videoId);
  assert.deepEqual(ids([t('a', 120), t('b', 121), t('c', 122), t('d', 120, 'fr')]), ['a', 'c', 'd']);
  assert.deepEqual(ids([t('a', null), t('b', null), t('a', 5)]), ['a', 'b'], 'an unknown length says nothing');
});

// A new title each time, since TMDB's answers are remembered.
let n = 0;
const tmdb = (videos) => async (url) => {
  const body = {
    [`/3/find/tt1000${n}`]: { movie_results: [{ id: 1000 + n }] },
    [`/3/movie/${1000 + n}`]: { title: 'Oppenheimer', original_language: 'en', release_date: '2023-07-19', genres: [], translations: { translations: [] }, videos: { results: videos.map((key) => ({ key, iso_639_1: 'en', site: 'YouTube', type: 'Trailer', name: 'Official Trailer', official: true })) } },
  }[url.pathname];
  return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
};
async function list(videos, { config = {}, shorts = () => false, ...deps } = {}) {
  let asked = 0;
  const plex = async () => (asked++, [{ videoId: 'plex-iva-553716', name: 'Trailer', season: null, recap: false, seconds: 111, thumbnail: null }]);
  const out = await findTrailers('movie', `tt1000${++n}`, normalizeConfig({ search: 'off', kino: false, ...config }), { tmdbKey: 'k', fetchImpl: tmdb(videos), regions: async () => true, uploads: async () => [], shorts: async (ids) => new Map(ids.map((id) => [id, shorts(id)])), apple: null, plex, down: () => false, ...deps });
  return { ids: out.map((t) => t.videoId), asked, partial: Boolean(out.partial), out };
}

test('Plex is used where YouTube has no trailer with text, or cannot be reached', async () => {
  await initMedia();
  const run = list;
  assert.deepEqual(await run(['ENtrailer01']).then(({ ids, asked }) => [ids, asked]), [['ENtrailer01'], 0], 'not asked when YouTube has one');
  const alone = await run([]);
  assert.deepEqual(alone.ids, ['plex-iva-553716']);
  assert.equal(alone.out[0].source, 'Plex');
  assert.deepEqual((await run(['ENshort0001'], { shorts: () => true })).ids, ['plex-iva-553716']);
  await noteNoSubs('ENnocaps001', true, true);
  assert.deepEqual((await run(['ENnocaps001'])).ids, ['plex-iva-553716', 'ENnocaps001']);
  const down = await run(['ENtrailer01'], { down: () => true });
  assert.deepEqual([down.ids, down.partial], [['plex-iva-553716'], true], 'one that cannot be fetched now is left out');
  assert.deepEqual((await run(['ENtrailer01'], { captions: () => true })).ids, ['plex-iva-553716', 'ENtrailer01'], 'before YouTube once captions can be made');
  assert.deepEqual((await run(['ENtrailer01'], { captions: () => true, config: { auto: false } })).ids, ['ENtrailer01']);
  const nordic = { config: { kino: true }, channelsReady: () => true, channelTrailers: () => [{ id: 'NOkino00001', title: 'Oppenheimer | Trailer', channel: 'X', lang: 'no' }] };
  assert.deepEqual((await run([], { ...nordic, down: () => true })).ids, ['NOkino00001'], 'one without text never next to a Norwegian one');
  assert.deepEqual((await run([], { ...nordic, plexAnyway: true })).ids, ['NOkino00001', 'plex-iva-553716'], 'except to replace a dead link');
  const dub = { config: { search: 'all' }, search: async () => [{ id: 'NOdub000001', title: 'Oppenheimer norsk trailer' }] };
  assert.deepEqual((await run([], dub)).ids, ['NOdub000001']);
  assert.deepEqual((await run([], { config: { sub: false } })).ids, []);
  assert.deepEqual((await run([], { plex: async () => { throw new Error('Plex: HTTP 500'); } })).ids, []);
});

test('with YouTube down, a YouTube link goes on to a trailer from elsewhere', async () => {
  await list(['ENtrailer01', 'ENtrailer02']);
  const deps = { tmdbKey: 'k', fetchImpl: tmdb(['ENtrailer01', 'ENtrailer02']), regions: async () => true, shorts: async (ids) => new Map(ids.map((id) => [id, false])), apple: null, plex: async () => [{ videoId: 'plex-iva-553716', name: 'Trailer' }] };
  assert.equal((await findAlternative('ENtrailer01', 'sub', { ...deps, down: () => true })).trailer.videoId, 'plex-iva-553716');

  const server = http.createServer((req, res) => handlePlay(req, res, 'ENtrailer01', 'sub.1080.h264.soft.a', parseProfile('sub.1080.h264.soft.a'), { youtubeDown: () => true, alternative: async () => '../../other/p/s.mkv' }));
  await new Promise((r) => server.listen(0, r));
  const res = await fetch(`http://localhost:${server.address().port}/`, { redirect: 'manual' });
  assert.deepEqual([res.status, res.headers.get('location')], [302, '../../other/p/s.mkv']);
  server.close();
});

test('builds an MKV from the file behind a redirect', { skip: spawnSync('ffmpeg', ['-version']).status !== 0 }, async () => {
  await initMedia();
  const work = fs.mkdtempSync(path.join(process.env.CACHE_DIR, 'build-'));
  const mp4 = path.join(work, 'source.mp4');
  assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x268:rate=24', '-f', 'lavfi', '-i', 'sine', '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', mp4]).status, 0);
  const server = http.createServer((req, res) => {
    if (req.url !== '/signed') return res.writeHead(302, { location: '/signed' }).end();
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': fs.statSync(mp4).size });
    fs.createReadStream(mp4).pipe(res);
  });
  await new Promise((r) => server.listen(0, r));
  await findPlexTrailers(TITLE, fakePlex());
  const info = await getPlexInfo('plex-iva-553716');
  assert.equal(info.plex, `${FILE}?publishedid=553716`);
  assert.ok(plexSourceArgs(info.plex).includes(info.plex));
  const { outPath, retrySubs } = await buildVideo('plex-iva-553716', parseProfile('sub.1080.h264.soft.a'), work, { getInfo: async () => ({ ...info, plex: `http://localhost:${server.address().port}/video.mp4` }) });
  server.close();
  assert.equal(retrySubs, true, 'without subtitles for now');
  const { streams } = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', outPath]).stdout.toString());
  assert.deepEqual(streams.map((s) => s.codec_name), ['h264', 'aac']);
  await assert.rejects(getPlexInfo('plex-iva-999999'), /not known here/);
});

test('what follows the film’s name tells its trailers apart, and a clip is not taken for a trailer', () => {
  const extra = (n, title) => ({ ratingKey: `iva-${10000 + n}`, subtype: 'trailer', title, duration: 100000 + n * 5000, Media: [{ url: `https://video.internetvideoarchive.net/${n}`, videoResolution: '1080', height: 1080 }] });
  const names = (film, ...titles) => trailersIn(titles.map((t, i) => extra(i, t)), film).map((t) => t.name);
  assert.deepEqual(names('Dune: Part Two', 'Dune: Part Two', 'Dune: Part Two (Trailer 3)', 'Dune: Part Two: A Remarkable Achievement'), ['Trailer', 'Trailer 3']);
  assert.deepEqual(names('The Batman', 'The Batman', 'The Batman: The Bat and The Cat Trailer', 'The Batman: The Bat And The Cat (International Trailer)'), ['Trailer', 'The Bat and The Cat Trailer', 'The Bat And The Cat · International Trailer']);
});

test('a series has the trailers of its newest seasons, without spots and title sequences', async () => {
  const own = [extra(55371, 'The Bear', 100), extra(55372, 'The Bear (Teaser)', 60)];
  const five = [extra(55373, 'The Bear: Season 5', 110), extra(55374, 'The Bear: Season 5 Teaser 2', 148), extra(55375, 'The Bear: Season 5 Opening Title Sequence', 78), extra(55376, 'The Bear: Season 5 Cast Reveal', 52)];
  const { fetchImpl, calls } = fakePlex({
    'bear/children': [200, { MediaContainer: { Metadata: [0, 1, 2, 3, 4, 5, 6].map((index) => ({ index, ratingKey: `s${index}` })) } }],
    'bear/extras': [200, { MediaContainer: { Metadata: own } }],
    's6/extras': [200, { MediaContainer: {} }],
    's5/extras': [200, { MediaContainer: { Metadata: five } }],
    's3/extras': [200, { MediaContainer: { Metadata: [extra(55379, 'The Bear: Season 3 Recap', 326)] } }],
    's2/extras': [200, { MediaContainer: {} }],
    's4/extras': [200, { MediaContainer: { Metadata: [extra(55377, 'The Bear: Season 4 Teaser', 70), extra(55378, 'One Last Service', 80)] } }],
  });
  const series = async (url, o) => (String(url).includes('type=2') ? { ok: true, status: 200, json: async () => ({ MediaContainer: { Metadata: [{ ratingKey: 'bear', title: 'The Bear' }] } }) } : fetchImpl(url, o));
  const list = await findPlexTrailers({ imdb: 'tt14452776', tmdbType: 'tv' }, { max: 8, fetchImpl: series });
  assert.deepEqual(list.map((t) => [t.season, t.name]), [[5, 'Trailer'], [4, 'Trailer'], [3, 'Recap'], [null, 'Trailer']], 'the only full one of season 4 names no season');
  assert.ok(!calls.some((c) => /s[01]\/extras/.test(c.url)), 'the five newest only');
  resetPlexForTests();
  const broken = async (url, o) => (/children/.test(url) ? { ok: false, status: 500, json: async () => ({}) } : series(url, o));
  const rest = await findPlexTrailers({ imdb: 'tt14452776', tmdbType: 'tv' }, { max: 8, fetchImpl: broken });
  assert.deepEqual(rest.map((t) => t.videoId), ['plex-iva-55371'], 'the series keeps its own when the seasons fail');
});

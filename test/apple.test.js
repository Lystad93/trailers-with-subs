// Apple TV as a trailer source, with pages and playlists shaped like the ones for Severance and F1
// (read 2026-12-29) and local media in their place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import './tmp-cache.js';
import { findAppleId, findAppleTrailers, trailersOnPage, parseMaster, pickStreams, subtitleIn, getAppleInfo, fetchAppleSubtitle, pickApple, appleSourceArgs, isApple, resetAppleForTests } from '../src/apple.js';
import { findTrailers } from '../src/trailers.js';
import { buildVideo, initMedia } from '../src/media.js';
import { markBlocked } from '../src/blocked.js';
import { normalizeConfig, parseProfile } from '../src/config.js';

const SHOW = 'umc.cmc.1srk2goyh2q2zdxcx605w8vtx';
const HLS = 'https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8';
const CDN = 'https://vod-ap-aoc.tv.apple.com/itunes-assets';
const SDH = 'public.accessibility.describes-music-and-sound,public.accessibility.transcribes-spoken-dialog';

const clip = (id, title, duration) => ({ type: 'Preview', playable: { canonicalId: `umc.cmc.${id}`, title, duration, assets: { hlsUrl: `${HLS}?a=${id}` } } });
const pageOf = (items) =>
  `<html><head><meta property="og:image" content="https://is1-ssl.mzstatic.com/a.jpg?w=1&amp;h=2"><meta property="og:video" content="${HLS}?a=spot"></head><body><script type="application/json" id="serialized-server-data">${JSON.stringify({
    data: [{ data: {} }, { data: { shelves: [{ id: 'uts.col.Episodes', items: [] }, { id: `uts.col.Trailers.${SHOW}`, items: [], playlistItems: items }, { id: `uts.col.BonusContent.${SHOW}`, playlistItems: [clip('bonusbonusbonus', 'Interview', 300)] }] } }],
  })}</script></body></html>`;
const CLIPS = [clip('trailertwotrailer', 'Welcome Back: Season 2', 156), clip('trailertwotrailer', 'Welcome Back: Season 2', 156), clip('teaserteaserteaser', 'Teaser Trailer: Season 1', 87), clip('spotspotspotspot', 'Date Announcement', 30), clip('traileronetrailer', 'Daydream: Season 1', 162)];

const sub = (lang, traits = '', forced = 'NO') => `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="${lang}",NAME="x, y",FORCED=${forced}${traits ? `,CHARACTERISTICS="${traits}"` : ''},URI="${CDN}/${lang}${traits ? '-sdh' : ''}${forced === 'YES' ? '-forced' : ''}.m3u8"`;
const audio = (group, traits, file) => `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${group}",LANGUAGE="en",NAME="English",DEFAULT=YES,CHARACTERISTICS="${traits}",URI="${CDN}/${file}.m3u8"`;
const variant = (size, codecs, group, rate, range = 'SDR') => `#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=${rate},BANDWIDTH=${rate + 1},VIDEO-RANGE=${range},CODECS="${codecs}",AUDIO="${group}",RESOLUTION=${size}\n${CDN}/v-${size}-${rate}.m3u8`;
const masterOf = (subs, extra = []) =>
  ['#EXTM3U', ...extra, ...subs,
    audio('aac', 'com.apple.amp.tv.is-default,public.accessibility.describes-video,public.original-content', 'described'),
    audio('aac', 'com.apple.amp.tv.is-default,public.original-content', 'english'),
    audio('atmos', 'public.original-content', 'atmos'),
    variant('1186x496', 'avc1.64001f,mp4a.40.2', 'aac', 3000000),
    variant('1918x802', 'avc1.640028,mp4a.40.2', 'aac', 6000000),
    variant('1918x802', 'avc1.640028,mp4a.40.2', 'aac', 9000000),
    variant('1918x802', 'ac-3,avc1.640028,ec-3', 'atmos', 10000000),
    variant('1918x802', 'hvc1.2.20000000.L123.B0,mp4a.40.2', 'aac', 9500000),
    variant('3840x1606', 'hvc1.2.20000000.H150.B0,mp4a.40.2', 'aac', 20000000),
    variant('3840x1606', 'dvh1.05.06,mp4a.40.2', 'aac', 25000000, 'PQ'),
  ].join('\n');
const FULL = masterOf([sub('en'), sub('no', SDH), sub('no'), sub('sv')]);

function fakeWeb(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const hit = routes.find(([part]) => decodeURIComponent(String(url)).replaceAll('+', ' ').includes(part));
    const body = hit ? hit[1] : null;
    if (typeof body === 'number') return { ok: false, status: body, text: async () => '' };
    return { ok: body !== null, status: body === null ? 404 : 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  return { fetchImpl, calls };
}
const WIKIDATA = [
  ['wdt:P9586', 'imdb,apple\r\ntt16311594,umc.cmc.3t6dvnnr87zwd4wmvpdx5came\r\nbad,line\r\n'],
  ['wdt:P9751', `imdb,apple\r\ntt11280740,${SHOW}\r\n`],
];
const TITLE = { imdb: 'tt11280740', tmdbType: 'tv' };

test.beforeEach(() => resetAppleForTests());

test('the page gives the full trailers, not the spot, teasers or bonus content', () => {
  assert.deepEqual(trailersOnPage(pageOf(CLIPS)).map((t) => t.videoId), ['apple-trailertwotrailer', 'apple-traileronetrailer']);
  assert.deepEqual(trailersOnPage(pageOf(CLIPS.slice(2, 4))).map((t) => t.title), ['Teaser Trailer: Season 1'], 'a teaser when there is nothing else');
  const lone = pageOf([]).replace('"items":[],"playlistItems":[]', `"items":[{"playAction":{"contentDescriptor":{"items":[${JSON.stringify(CLIPS[0])}]}}}],"playlistItems":[]`);
  assert.deepEqual(trailersOnPage(lone).map((t) => t.videoId), ['apple-trailertwotrailer'], 'a shelf with one trailer');
  assert.deepEqual(trailersOnPage(pageOf([clip('sneaksneaksneak', 'Sneak Peek: Season 4', 90), clip('featurettefeat', 'Featurette 3', 90), CLIPS[4]])).map((t) => t.title), ['Daydream: Season 1']);
  assert.deepEqual(trailersOnPage('<html></html>'), []);
  assert.deepEqual(trailersOnPage(null), []);
});

test('picks ordinary Norwegian subtitles, H.264 with stereo AAC, and never the described sound', () => {
  const master = parseMaster(FULL, HLS);
  assert.equal(subtitleIn(master, ['nb', 'no']).url, `${CDN}/no.m3u8`);
  assert.equal(subtitleIn(parseMaster(masterOf([sub('no', SDH), sub('no', '', 'YES')]), HLS), ['no']).url, `${CDN}/no-sdh.m3u8`);
  assert.equal(subtitleIn(parseMaster(masterOf([sub('no'), sub('nb')]), HLS), ['nb', 'no']).url, `${CDN}/nb.m3u8`);
  const urls = (o) => Object.values(pickStreams(master, o)).map((s) => s.url.replace(`${CDN}/`, ''));
  assert.deepEqual(urls({}), ['v-1918x802-9000000.m3u8', 'english.m3u8']);
  assert.deepEqual(urls({ maxHeight: 720 }), ['v-1186x496-3000000.m3u8', 'english.m3u8']);
  assert.deepEqual(urls({ maxHeight: 2160 }), ['v-1918x802-9000000.m3u8', 'english.m3u8'], 'H.264 only');
  assert.deepEqual(urls({ maxHeight: 2160, codec: 'any' }), ['v-3840x1606-20000000.m3u8', 'english.m3u8'], 'no HDR');
});

test('an encrypted playlist is refused', async () => {
  assert.throws(() => parseMaster(masterOf([], ['#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x"']), HLS), /encrypted/);
  const { fetchImpl } = fakeWeb([['.m3u8', '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:5,\na.m4s']]);
  await assert.rejects(pickApple({ apple: parseMaster(FULL, HLS) }, { fetchImpl }), /encrypted/);
});

test('from IMDb id to trailers, asked once', async () => {
  const { fetchImpl, calls } = fakeWeb([...WIKIDATA, [`tv.apple.com/no/show/${SHOW}`, pageOf(CLIPS)], ['playlist.m3u8', FULL]]);
  const found = await findAppleTrailers(TITLE, { fetchImpl });
  assert.deepEqual(found, [
    { videoId: 'apple-trailertwotrailer', name: 'Welcome Back: Season 2', text: 'no', lang: 'en', seconds: 156, thumbnail: 'https://is1-ssl.mzstatic.com/a.jpg?w=1&h=2' },
    { videoId: 'apple-traileronetrailer', name: 'Daydream: Season 1', text: 'no', lang: 'en', seconds: 162, thumbnail: 'https://is1-ssl.mzstatic.com/a.jpg?w=1&h=2' },
  ]);
  assert.ok(found.every((t) => isApple(t.videoId)));
  const asked = calls.length;
  await findAppleTrailers(TITLE, { fetchImpl });
  assert.equal(calls.length, asked);
});

test('the list of ids is one question for all titles, kept when Wikidata refuses', async () => {
  const web = fakeWeb(WIKIDATA);
  assert.deepEqual(await findAppleId({ imdb: 'tt16311594', tmdbType: 'movie' }, web.fetchImpl), { kind: 'movie', id: 'umc.cmc.3t6dvnnr87zwd4wmvpdx5came' });
  assert.deepEqual(await findAppleId(TITLE, web.fetchImpl), { kind: 'show', id: SHOW });
  assert.equal(await findAppleId({ imdb: 'tt0000001' }, web.fetchImpl), null);
  assert.equal(web.calls.length, 2);

  await resetAppleForTests();
  const refused = fakeWeb([['sparql', 429]]);
  await assert.rejects(findAppleId(TITLE, refused.fetchImpl), /429/);
  await assert.rejects(findAppleId(TITLE, refused.fetchImpl), /could not be fetched/);
  assert.equal(refused.calls.length, 1, 'not asked again at once');

  // Yesterday's list is used at once, also when a new one cannot be had.
  await resetAppleForTests();
  fs.writeFileSync(path.join(process.env.CACHE_DIR, 'apple-ids.json'), JSON.stringify({ at: 1, movie: {}, show: { tt11280740: SHOW } }));
  assert.equal((await findAppleId(TITLE, refused.fetchImpl)).id, SHOW);
  assert.equal((await findAppleId(TITLE, refused.fetchImpl)).id, SHOW);
  assert.equal(refused.calls.length, 2);
});

test('English subtitles count only when they can be translated; without either there is nothing', async () => {
  const web = (subs) => fakeWeb([...WIKIDATA, ['tv.apple.com', pageOf(CLIPS)], ['playlist.m3u8', masterOf(subs)]]);
  assert.deepEqual((await findAppleTrailers(TITLE, { max: 1, translate: true, ...web([sub('en')]) })).map((t) => t.text), ['en']);
  assert.deepEqual(await findAppleTrailers(TITLE, web([sub('en')])), []);
  await resetAppleForTests();
  assert.deepEqual(await findAppleTrailers(TITLE, { translate: true, ...web([sub('sv')]) }), []);
});

test('a title Apple does not know, and a source that refuses', async () => {
  const unknown = fakeWeb(WIKIDATA);
  assert.deepEqual(await findAppleTrailers({ imdb: 'tt0000001', tmdbType: 'movie' }, unknown), []);
  assert.ok(unknown.calls.every((u) => !u.includes('tv.apple.com')));
  const refused = fakeWeb([...WIKIDATA, ['tv.apple.com', 403]]);
  await assert.rejects(findAppleTrailers(TITLE, refused), /HTTP 403/);
  const asked = refused.calls.length;
  await assert.rejects(findAppleTrailers(TITLE, refused), /left alone/);
  assert.equal(refused.calls.length, asked, 'not asked again at once');
});

test('playlists are only fetched from Apple', async () => {
  const evil = [{ ...CLIPS[0], playable: { ...CLIPS[0].playable, assets: { hlsUrl: 'https://example.com/x.m3u8' } } }];
  const { fetchImpl, calls } = fakeWeb([...WIKIDATA, ['tv.apple.com', pageOf(evil)]]);
  assert.deepEqual(await findAppleTrailers(TITLE, { fetchImpl }), []);
  assert.ok(calls.every((u) => !u.includes('example.com')));
});

const tmdb = async (url) => {
  const body = {
    '/3/find/tt11280740': { movie_results: [], tv_results: [{ id: 95396 }] },
    '/3/tv/95396': { name: 'Severance', external_ids: { imdb_id: 'tt11280740' }, original_name: 'Severance', original_language: 'en', first_air_date: '2022-02-17', genres: [], translations: { translations: [] }, videos: { results: ['ENtrailer01', 'ENtrailer02'].map((key) => ({ key, iso_639_1: 'en', site: 'YouTube', type: 'Trailer', name: 'Official Trailer', official: true })) } },
  }[url.pathname];
  return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
};
const list = (apple, config = {}) =>
  findTrailers('series', 'tt11280740:1:2', normalizeConfig({ search: 'off', kino: false, ...config }), { tmdbKey: 'k', fetchImpl: tmdb, regions: async () => true, shorts: async (ids) => new Map(ids.map((id) => [id, false])), apple });

test('Apple goes before the English YouTube trailers, which fill the rest', async () => {
  let asked;
  const one = async (...args) => ((asked = args), [{ videoId: 'apple-trailertwotrailer', name: 'Trailer 2', text: 'no', lang: 'en' }]);
  assert.deepEqual((await list(one)).map((t) => t.videoId), ['apple-trailertwotrailer', 'ENtrailer01']);
  assert.deepEqual(asked, [{ imdb: 'tt11280740', tmdbType: 'tv' }, { max: 2, translate: false, days: 7 }]);
  assert.deepEqual((await list(async () => [])).map((t) => t.videoId), ['ENtrailer01', 'ENtrailer02']);
  const failed = await list(async () => { throw new Error('HTTP 403'); });
  assert.deepEqual(failed.map((t) => t.videoId), ['ENtrailer01', 'ENtrailer02']);
  assert.ok(!failed.partial);
  assert.equal((await list(one, { sub: false })).length, 0);
});

test('a trailer that failed is not listed for a while', async () => {
  const web = fakeWeb([...WIKIDATA, ['tv.apple.com', pageOf(CLIPS)], ['playlist.m3u8', FULL]]);
  await markBlocked('apple-trailertwotrailer', 'test', { ms: 60000 });
  assert.deepEqual((await findAppleTrailers(TITLE, web)).map((t) => t.videoId), ['apple-traileronetrailer']);
});

const VTT = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n1\n00:00:01.500 --> 00:00:03.000 align:middle line:100%,end position:50%,middle\n<i>Så du liker å si\nting rett ut?</i>\n';

test('builds an MKV with Apple’s Norwegian subtitles, without a translator', { skip: spawnSync('ffmpeg', ['-version']).status !== 0 }, async () => {
  await initMedia();
  const dir = fs.mkdtempSync(path.join(process.env.CACHE_DIR, 'hls-'));
  const work = fs.mkdtempSync(path.join(process.env.CACHE_DIR, 'build-'));
  const make = (name, input, codec) => {
    // Apple's times start at 10 seconds, and so does the picture and sound here.
    const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', input, '-t', '5', ...codec, '-output_ts_offset', '10', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', `${name}-0.mp4`, `${name}.m3u8`], { cwd: dir });
    assert.equal(r.status, 0, r.stderr.toString());
  };
  make('v-1918x802-9000000', 'testsrc2=size=640x268:rate=24', ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-pix_fmt', 'yuv420p']);
  make('english', 'sine=frequency=440', ['-c:a', 'aac']);
  const segments = `#EXTM3U\n#EXTINF:3.0,\n#EXT-X-BYTERANGE:200@0\nno.webvtt\n#EXTINF:2.0,\n#EXT-X-BYTERANGE:100@200\nno.webvtt\n#EXT-X-ENDLIST`;
  const web = fakeWeb([['/clip/umc.cmc.trailertwotrailer', pageOf(CLIPS)], ['playlist.m3u8', FULL], ['no.m3u8', segments], ['no.webvtt', VTT], ...['v-1918x802-9000000', 'english'].map((n) => [`${n}.m3u8`, fs.readFileSync(path.join(dir, `${n}.m3u8`), 'utf8')])]);

  const { outPath, retrySubs } = await buildVideo('apple-trailertwotrailer', parseProfile('sub.1080.h264.soft.a'), work, {
    fetchImpl: web.fetchImpl,
    getInfo: (id) => getAppleInfo(id, web),
    fetchSubtitle: (_file, key, _dir, info) => fetchAppleSubtitle(info, key, web),
    openSource: () => {
      const master = fs.readFileSync(path.join(work, 'apple.m3u8'), 'utf8').replaceAll(`${CDN}/`, `${dir}/`);
      fs.writeFileSync(path.join(dir, 'local.m3u8'), master);
      return spawn('ffmpeg', appleSourceArgs(path.join(dir, 'local.m3u8')), { stdio: ['ignore', 'pipe', 'pipe'] });
    },
  });
  assert.equal(retrySubs, false);
  assert.equal(web.calls.filter((u) => u.endsWith('no.webvtt')).length, 1, 'byte ranges of one file are one request');
  const { streams } = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', outPath]).stdout.toString());
  assert.deepEqual(streams.map((s) => s.codec_name), ['h264', 'aac', 'subrip']);
  assert.equal(streams[2].tags.language, 'nor');
  assert.equal(streams[2].disposition.default, 1);
  assert.equal(streams[1].tags.language, 'eng');
  assert.ok(Number(streams[0].start_time) < 0.2, 'the picture starts at zero, as the subtitle times expect');
  const srt = spawnSync('ffmpeg', ['-v', 'error', '-i', outPath, '-map', '0:s:0', '-f', 'srt', '-']).stdout.toString();
  assert.match(srt, /00:00:01,500 --> 00:00:03,000\nSå du liker å si\r?\nting rett ut\?/);
});

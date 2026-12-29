// Apple TV as a trailer source, with pages and playlists shaped like the ones for Severance and F1
// (read 2026-12-29) and local media in their place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import './tmp-cache.js';
import { findAppleId, findAppleTrailers, trailersOnPage, parseMaster, pickStreams, subtitleIn, getAppleInfo, fetchAppleSubtitle, pickApple, appleSourceArgs, isApple, resetAppleForTests } from '../src/apple.js';
import { appleStream } from '../src/applestream.js';
import { findTrailers, shortName, withoutAds, withoutRepeats } from '../src/trailers.js';
import { env } from '../src/env.js';
import { buildStreams } from '../src/server.js';
import { buildVideo, initMedia, norwegianSubtitles } from '../src/media.js';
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
  assert.deepEqual(trailersOnPage(pageOf([clip('sneaksneaksneak', 'Sneak Peek: Season 4', 90), clip('featurettefeat', 'Featurette 3', 90), CLIPS[4]])).map((t) => t.title), ['Sneak Peek: Season 4', 'Daydream: Season 1'], 'a season with nothing else keeps it');
  const recap = pageOf([CLIPS[0]]).replace('"title":"Interview"', '"title":"Seasons 1–4 Recap"');
  assert.deepEqual(trailersOnPage(recap).map((t) => [t.title, t.recap]), [['Welcome Back: Season 2', false], ['Seasons 1–4 Recap', true]]);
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
    { videoId: 'apple-trailertwotrailer', name: 'Welcome Back: Season 2', text: 'no', uhd: true, lang: 'en', seconds: 156, thumbnail: 'https://is1-ssl.mzstatic.com/a.jpg?w=1&h=2' },
    { videoId: 'apple-traileronetrailer', name: 'Daydream: Season 1', text: 'no', uhd: true, lang: 'en', seconds: 162, thumbnail: 'https://is1-ssl.mzstatic.com/a.jpg?w=1&h=2' },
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

test('trailers without subtitles are listed when captions can be made, after the ones with text', async () => {
  const plain = masterOf([]);
  const web = (first, second) => fakeWeb([...WIKIDATA, ['tv.apple.com', pageOf(CLIPS)], ['a=trailertwotrailer', first], ['a=traileronetrailer', second]]);
  const found = await findAppleTrailers(TITLE, { captions: true, ...web(plain, FULL) });
  assert.deepEqual(found.map((t) => [t.videoId, t.text]), [['apple-traileronetrailer', 'no'], ['apple-trailertwotrailer', null]]);
  await resetAppleForTests();
  assert.deepEqual((await findAppleTrailers(TITLE, web(plain, FULL))).length, 1);
  await resetAppleForTests();
  const french = plain.replaceAll('LANGUAGE="en"', 'LANGUAGE="fr"');
  assert.deepEqual(await findAppleTrailers(TITLE, { captions: true, ...web(french, french) }), [], 'only English is recognized');
});

test('a trailer without subtitles gets captions from Apple’s sound', async () => {
  await initMedia();
  const id = 'apple-withoutsubs01';
  const calls = [];
  const sound = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:5,\na.m4s\n#EXTINF:5,\nb.m4s\n#EXT-X-ENDLIST';
  const fetchImpl = async (url) => (calls.push(url), { ok: true, status: 200, text: async () => sound, arrayBuffer: async () => Buffer.from(`<${url.split('/').pop()}>`) });
  const info = { id, title: 'T', apple: parseMaster(masterOf([]), HLS), subtitles: {}, automatic_captions: {} };
  let heard;
  const deps = {
    fetchImpl, titleData: async () => null,
    captions: async (file) => ((heard = fs.readFileSync(file, 'utf8')), [{ start: 1000, end: 2000, lines: ['Hello.'] }]),
    translateCues: async (cues) => cues.map((c) => ({ ...c, lines: ['Hei.'] })),
  };
  assert.match((await norwegianSubtitles(id, info, true, deps)).srt, /Hei\./);
  assert.equal(heard, '<init.mp4><a.m4s><b.m4s>');
  assert.ok(calls[0].endsWith('/english.m3u8'));
  const asked = calls.length;
  assert.equal((await norwegianSubtitles(id, info, true, deps)).how, 'from cache');
  assert.equal(calls.length, asked, 'the sound is fetched once');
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
  assert.deepEqual((await list(one)).map((t) => t.videoId), ['apple-trailertwotrailer', 'ENtrailer01', 'ENtrailer02']);
  assert.deepEqual([asked[0].imdb, asked[0].tmdbType, asked[0].title, asked[0].year], ['tt11280740', 'tv', 'Severance', '2022']);
  const { onWait, ...options } = asked[1];
  assert.equal(typeof onWait, 'function');
  assert.deepEqual([options], [{ max: 8, translate: false, captions: false, days: 7 }]);
  assert.deepEqual((await list(async () => [])).map((t) => t.videoId), ['ENtrailer01', 'ENtrailer02']);
  const failed = await list(async () => { throw new Error('HTTP 403'); });
  assert.deepEqual(failed.map((t) => t.videoId), ['ENtrailer01', 'ENtrailer02']);
  assert.ok(!failed.partial);
  assert.ok((await list(async () => { throw new Error('Apple TV: HTTP 503'); })).partial, 'asked again soon');
  assert.ok((await list((title, { onWait }) => { onWait(); return new Promise(() => {}); })).partial, 'does not wait for a queue');
  assert.equal((await list(one, { sub: false })).length, 0);
});

test('Apple in 4K with Norwegian subtitles goes before a Norwegian trailer, when 4K is asked for', async () => {
  const withNo = async (url) => {
    const video = { key: 'NOtrailer01', iso_639_1: 'no', site: 'YouTube', type: 'Trailer', name: 'Norsk trailer' };
    const body = { '/3/movie/77': { title: 'T', imdb_id: 'tt0000077', original_language: 'en', genres: [], videos: { results: [video] } } }[url.pathname];
    return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
  };
  const order = (apple, config) => findTrailers('movie', 'tmdb:77', normalizeConfig({ search: 'off', kino: false, maxSub: 1, q: 1080, codec: 'h264', ...config }), { tmdbKey: 'k', fetchImpl: withNo, regions: async () => true, shorts: async (ids) => new Map(ids.map((id) => [id, false])), apple: async () => [{ videoId: 'apple-trailertwotrailer', name: 'T', lang: 'en', ...apple }] }).then((l) => l.map((t) => t.videoId.slice(0, 5)));
  const uhd = { q: 2160, codec: 'any' };
  assert.deepEqual(await order({ text: 'no', uhd: true }, uhd), ['apple'], 'its text is sure, so the Norwegian one is not needed');
  assert.deepEqual(await order({ text: null, uhd: true }, uhd), ['apple', 'NOtra'], 'its text is still to be made');
  assert.deepEqual(await order({ text: 'no', uhd: true }, { ...uhd, first: 'no' }), ['NOtra', 'apple']);
  assert.deepEqual(await order({ text: 'no', uhd: true }, {}), ['NOtra', 'apple'], 'shown in 1080p');
  assert.deepEqual(await order({ text: 'no', uhd: false }, uhd), ['NOtra', 'apple']);
});

test('a film without an Apple id is found by name, when the year and the people fit', async () => {
  const film = { imdb: 'tt0000009', tmdbType: 'movie', title: 'Mouse', originalTitle: 'Mouse', year: '2026', directors: ['Ana Lopéz'], cast: [{ name: 'Kim Berg' }] };
  const song = { kind: 'song', trackName: 'Mouse', releaseDate: '2026-01-01', trackViewUrl: 'https://music.apple.com/x' };
  const hit = (o) => ({ kind: 'feature-movie', trackName: 'Mouse (2026)', artistName: 'Ana Lopez', releaseDate: '2026-03-01T08:00:00Z', trackViewUrl: 'https://itunes.apple.com/us/movie/mouse/id1', ...o });
  const ask = async (results, over = {}) => {
    await resetAppleForTests();
    const web = fakeWeb([...WIKIDATA, ['itunes.apple.com/search', { results }], ['/us/movie/mouse', pageOf(CLIPS)], ['playlist.m3u8', masterOf([])]]);
    return (await findAppleTrailers({ ...film, ...over }, { captions: true, fetchImpl: web.fetchImpl })).length;
  };
  assert.equal(await ask([song, hit()]), 2);
  // Each of these is asked about in one store only, since the searches are spaced out.
  const was = env.viewerCountry;
  env.viewerCountry = 'US';
  try {
    assert.equal(await ask([hit({ artistName: 'Someone Else' })]), 0, 'another film of the same name');
    assert.equal(await ask([hit({ releaseDate: '1999-01-01' })]), 0);
    assert.equal(await ask([hit()], { tmdbType: 'tv' }), 0, 'films only');
  } finally {
    env.viewerCountry = was;
  }
});

test('the film asked about last is looked for first', async () => {
  const web = fakeWeb([...WIKIDATA, ['itunes.apple.com/search', { results: [] }]]);
  await findAppleId(TITLE, web.fetchImpl);
  const waits = [];
  const was = env.viewerCountry;
  env.viewerCountry = 'US';
  try {
    await Promise.all(['First', 'Second', 'Third'].map((title, i) => findAppleTrailers({ imdb: `tt000009${i}`, tmdbType: 'movie', title, year: '2026' }, { captions: true, onWait: () => waits.push(title), ...web })));
  } finally {
    env.viewerCountry = was;
  }
  assert.deepEqual(web.calls.filter((u) => u.includes('search?')).map((u) => new URL(u).searchParams.get('term')), ['First', 'Third', 'Second']);
  assert.deepEqual(waits, ['Second', 'Third']);
});

test('iTunes refusing does not stop Apple TV', async () => {
  const web = fakeWeb([...WIKIDATA, ['itunes.apple.com/search', 403], [`tv.apple.com/no/show/${SHOW}`, pageOf(CLIPS)], ['playlist.m3u8', FULL]]);
  await assert.rejects(findAppleTrailers({ imdb: 'tt0000009', tmdbType: 'movie', title: 'X', year: '2026' }, { captions: true, ...web }), /iTunes: HTTP 403/);
  assert.equal((await findAppleTrailers(TITLE, web)).length, 2);
});

test('one place goes to a 4K trailer from YouTube when 4K is asked for', async () => {
  const videos = [['HDtrailer01', 1080], ['UHDtrailer1', 2160]].map(([key, size]) => ({ key, size, iso_639_1: 'en', site: 'YouTube', type: 'Trailer', name: key, official: true }));
  const web = async (url) => {
    const body = { '/3/movie/78': { title: 'T', imdb_id: 'tt0000078', original_language: 'en', genres: [], videos: { results: videos } } }[url.pathname];
    return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
  };
  const plex = async () => [{ videoId: 'plex-iva-1001', name: 'A' }, { videoId: 'plex-iva-1002', name: 'B' }];
  const order = async (config, over = {}) => (await findTrailers('movie', 'tmdb:78', normalizeConfig({ search: 'off', kino: false, maxSub: 2, q: 1080, codec: 'h264', ...config }), { tmdbKey: 'k', fetchImpl: web, regions: async () => true, shorts: async (ids) => new Map(ids.map((id) => [id, false])), apple: async () => [], plex, captions: () => true, down: () => false, ...over })).map((t) => t.videoId);
  assert.deepEqual(await order({ q: 2160, codec: 'vp9' }), ['UHDtrailer1', 'plex-iva-1001']);
  assert.deepEqual(await order({ q: 2160, codec: 'vp9' }, { down: () => true }), ['plex-iva-1001', 'plex-iva-1002'], 'YouTube refuses the server');
  assert.deepEqual(await order({ q: 2160, codec: 'vp9', first: 'no' }), ['plex-iva-1001', 'UHDtrailer1']);
  assert.deepEqual(await order({}), ['plex-iva-1001', 'plex-iva-1002']);
  const same = [{ videoId: 'a', lang: 'en', seconds: 100 }, { videoId: 'b', lang: 'en', seconds: 100, uhd: true }, { videoId: 'c', lang: 'en', seconds: 100, uhd: true }];
  assert.deepEqual(withoutRepeats(same).map((t) => t.videoId), ['b'], 'the 4K one takes its place');
  assert.deepEqual(withoutRepeats(same, { trusted: () => false }).map((t) => t.videoId), ['a'], 'not when it may not play');
  const n = (videoId, name, seconds) => ({ videoId, name, seconds, lang: 'en' });
  assert.equal(withoutRepeats([n('a', 'Trailer 3', 160), n('b', 'Trailer 3', 164)]).length, 1);
  assert.equal(withoutRepeats([n('a', 'Trailer', 160), n('b', 'Trailer', 164), n('c', 'Trailer 2', 162)]).length, 3);
  const onPlex = { ...n('p', 'Trailer', 130), source: 'Plex' };
  assert.deepEqual(withoutRepeats([onPlex, { ...n('y', 'Trailer', 134), uhd: true }]).map((t) => t.videoId), ['y'], 'Whalefall: a few seconds more at the end');
  assert.equal(withoutRepeats([onPlex, n('y', 'New Trailer', 133)]).length, 2);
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

test('ads among the trailers are left out when there are real ones', () => {
  const v = (name, type = 'Trailer', iso_639_1 = 'en') => ({ key: name, name, type, iso_639_1, site: 'YouTube' });
  const names = (list) => withoutAds(list).map((x) => x.name);
  const ads = [v('In IMAX One Week Only - Tickets On Sale Now'), v('Vision ASMR', 'Teaser')];
  assert.deepEqual(names([v('Official Trailer 3'), ...ads, v('Official Teaser', 'Teaser'), v('Trailer TV Spot'), v('Bande-annonce', 'Trailer', 'fr'), v('Norsk tale', 'Trailer', 'no')]), ['Official Trailer 3', 'Official Teaser', 'Bande-annonce', 'Norsk tale']);
  assert.equal(names(ads).length, 2, 'better than nothing');
});

test('titles say what sets a trailer apart, and the language only when it is not English', async () => {
  const film = { title: 'Dune: Part Two', originalTitle: 'Dune: Part Two' };
  const short = (name) => shortName(name, film);
  assert.deepEqual(['Dune: Part Two', 'Dune: Part Two | Official Trailer 3', 'Official Trailer 3 (4K)', 'Official Trailer', 'Dune: Part Twofold'].map(short), ['Trailer', 'Trailer 3', 'Trailer 3', 'Trailer', 'Dune: Part Twofold']);
  assert.equal(shortName('Superman (2025)', { title: 'Superman' }), 'Trailer');
  assert.equal(shortName('Harry Potter og Dødstalismanene - Del 1', { title: 'Harry Potter and the Deathly Hallows: Part 1', norwegianTitle: 'Harry Potter og dødstalismanene – del 1' }), 'Trailer');
  assert.deepEqual(["Official Teaser - 'Familiar faces. Well, mostly.'", 'Only Murders in London Official Trailer', 'A very long name for a trailer, with much to say'].map(short), ['Teaser', 'Only Murders in London Trailer', 'A very long name for a…']);
  const web = async (url) => {
    const body = { '/3/movie/79': { title: 'T', imdb_id: 'tt0000079', original_language: 'en', genres: [], videos: { results: [] } } }[url.pathname];
    return { ok: Boolean(body), status: body ? 200 : 404, json: async () => body };
  };
  const streams = await buildStreams('movie', 'tmdb:79', normalizeConfig({ tmdb: 'k', search: 'off', kino: false, maxSub: 3, q: 2160, codec: 'vp9' }), 'http://a', {
    fetchImpl: web, regions: async () => true, uploads: async () => [], shorts: async () => new Map(), captions: () => true, down: () => false,
    apple: async () => [{ videoId: 'apple-titletest0001', name: 'T', text: 'no', uhd: true, lang: 'en', seconds: 183 }, { videoId: 'apple-titletest0002', name: 'Trailer', text: 'no', lang: 'fr', seconds: 59.6 }],
    plex: async () => [{ videoId: 'plex-iva-7001', name: 'Trailer 3', seconds: 160 }],
  });
  assert.deepEqual(streams.map((x) => x.title), ['Trailer · 4K · 🇳🇴 · 3:03 (Apple TV)', 'Trailer · Fransk · 🇳🇴 · 1:00 (Apple TV)', 'Trailer 3 · uten tekst · 2:40 (Plex)'], 'no captions are made in this test');
});

test('playing a trailer does not wait for the lookups of a whole list', async () => {
  const id = 'umc.cmc.aaaaaaaaaaaaaaaaaaaa';
  const ids = Array.from({ length: 12 }, (_, i) => `tt99000${10 + i}`);
  const { fetchImpl } = fakeWeb([
    ['wdt:P9586', `imdb,apple\r\n${ids.map((tt, i) => `${tt},${id}${i}`).join('\r\n')}\r\n`],
    WIKIDATA[1],
    ['/clip/', pageOf(CLIPS)],
    ['tv.apple.com/no/movie', pageOf([])],
    ['playlist.m3u8', FULL],
    ['.m3u8', '#EXTM3U\n#EXTINF:150,\na.m4s'],
  ]);
  await findAppleId({ imdb: ids[0] }, fetchImpl); // the list of ids is there
  let looked = 0;
  const lookups = ids.map((imdb) => findAppleTrailers({ imdb, tmdbType: 'movie' }, { fetchImpl }).catch(() => {}).then(() => looked++));
  await new Promise((r) => setTimeout(r, 50));
  const t0 = Date.now();
  const picked = await pickApple(await getAppleInfo('apple-trailertwotrailer', { fetchImpl }), { maxHeight: 2160, codec: 'any', fetchImpl });
  assert.equal(picked.duration, 150);
  assert.ok(Date.now() - t0 < 400, `took ${Date.now() - t0}ms`);
  assert.ok(looked < 10, `${looked} lookups were done`);
  await Promise.all(lookups);
});

test('Norway’s own version of a trailer has text in the picture, and gets none from us', async () => {
  const own = clip('norwegianversion1', 'Trailer', 140);
  own.playable.assets.programId = '458110301';
  const theirs = clip('americanversion11', 'Trailer', 143);
  theirs.playable.assets.programId = '454477618';
  const hd = masterOf([]).split('\n').filter((l, i, all) => !/3840/.test(l) && !/3840/.test(all[i - 1] || '')).join('\n');
  const id = 'umc.cmc.3t6dvnnr87zwd4wmvpdx5came';
  const FILM = { imdb: 'tt16311594', tmdbType: 'movie' };
  const web = (no, us, se = us) => fakeWeb([...WIKIDATA, [`/se/movie/${id}`, pageOf([se])], [`/no/movie/${id}`, pageOf([no])], [`/us/movie/${id}`, pageOf([us])], ['a=norwegianversion1', hd], ['playlist.m3u8', masterOf([])], ['.m3u8', '#EXTM3U\n#EXTINF:140,\na.m4s']]);
  const { fetchImpl } = web(own, theirs);
  const found = await findAppleTrailers(FILM, { captions: true, fetchImpl });
  assert.deepEqual(found.map((t) => [t.videoId, t.text, t.uhd]), [['apple-norwegianversion1', 'burned', false], ['apple-americanversion11', null, true]], 'and the 4K one without text');
  assert.equal((await findAppleTrailers(FILM, { fetchImpl })).length, 1, 'also when no captions can be made');
  const info = await getAppleInfo('apple-norwegianversion1', { fetchImpl });
  assert.equal(info.burned, true);
  const deps = { fetchImpl, getInfo: async () => info, captions: async () => assert.fail('nothing to recognize') };
  const played = await appleStream('apple-norwegianversion1', parseProfile('sub.2160.any.soft.a'), deps);
  assert.deepEqual([played.vtt, played.burned], [null, true]);

  await resetAppleForTests();
  const same = web(own, own);
  assert.deepEqual((await findAppleTrailers(FILM, { captions: true, fetchImpl: same.fetchImpl })).map((t) => t.text), [null], 'the same program everywhere');
  await resetAppleForTests();
  const european = web(own, theirs, own);
  assert.deepEqual((await findAppleTrailers(FILM, { captions: true, fetchImpl: european.fetchImpl })).map((t) => [t.videoId, t.text]), [['apple-americanversion11', null]], 'shared by Norway and Sweden: the US one has no text');
  // The Aviator: another number in each country, but the same file, with Finnish text.
  await resetAppleForTests();
  const swedish = clip('swedishversion111', 'Trailer', 140);
  swedish.playable.assets.programId = '458110999';
  const nordic = fakeWeb([[`a=swedishversion111`, hd]]);
  const first = web(own, theirs, swedish).fetchImpl;
  const both = (url, o) => (String(url).includes('swedishversion111') ? nordic.fetchImpl(url) : first(url, o));
  assert.deepEqual((await findAppleTrailers(FILM, { captions: true, fetchImpl: both })).map((t) => [t.videoId, t.text]), [['apple-americanversion11', null]], 'the same file in Sweden');
});

test('text in the picture goes first until the 4K one has its own', async () => {
  const [hd, uhd] = [{ videoId: 'a', name: 'Trailer', seconds: 140, lang: 'en', burned: true }, { videoId: 'b', name: 'Trailer', seconds: 140, lang: 'en', uhd: true }];
  assert.deepEqual(withoutRepeats([hd, uhd, { ...uhd, videoId: 'c' }]).map((t) => t.videoId), ['a', 'b']);
  const web = async (url) => {
    const ok = url.pathname === '/3/movie/80';
    return { ok, status: ok ? 200 : 404, json: async () => ({ title: 'T', imdb_id: 'tt0000080', original_language: 'en', genres: [], videos: { results: [] } }) };
  };
  const apple = async () => [{ videoId: 'apple-uhduhduhduhd', name: 'Trailer', text: null, uhd: true, lang: 'en', seconds: 140 }, { videoId: 'apple-burnedburned', name: 'Trailer', text: 'burned', uhd: false, lang: 'en', seconds: 140 }].reverse();
  const order = async (ready) => (await findTrailers('movie', 'tmdb:80', normalizeConfig({ search: 'off', kino: false, q: 2160, codec: 'vp9' }), { tmdbKey: 'k', fetchImpl: web, regions: async () => true, shorts: async () => new Map(), apple, plex: null, captions: () => true, down: () => false, ready })).map((t) => t.videoId);
  assert.deepEqual(await order(() => false), ['apple-burnedburned', 'apple-uhduhduhduhd']);
  assert.deepEqual(await order((v) => v === 'apple-uhduhduhduhd'), ['apple-uhduhduhduhd', 'apple-burnedburned']);
});

test('a recap Apple refuses costs neither the trailers beside it nor the next title', async () => {
  const html = pageOf([clip('freshfreshfresh', 'Welcome Back: Season 2', 156), CLIPS[4]]).replace('"title":"Interview"', '"title":"Seasons 1–4 Recap"');
  const web = (recap) => fakeWeb([...WIKIDATA, [`tv.apple.com/no/show/${SHOW}`, html], ['a=umc.cmc.bonusbonusbonus', recap], ['a=bonusbonusbonus', recap], ['playlist.m3u8', FULL]]);
  const names = async (w) => (await findAppleTrailers(TITLE, { max: 8, ...w })).map((t) => t.name);
  const refused = web(403);
  assert.deepEqual(await names(refused), ['Welcome Back: Season 2', 'Daydream: Season 1']);
  assert.ok(refused.calls.some((u) => u.includes('bonus')), 'it was asked for');
  const asked = refused.calls.length;
  await assert.rejects(getAppleInfo('apple-anotheranother', refused), /no longer has|HTTP|not/);
  assert.ok(refused.calls.length > asked, 'Apple is not paused');
  await resetAppleForTests();
  assert.deepEqual(await names(web(FULL)), ['Welcome Back: Season 2', 'Daydream: Season 1', 'Seasons 1–4 Recap']);
});

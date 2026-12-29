import test from 'node:test';
import assert from 'node:assert/strict';
import './tmp-cache.js';
import { seasonIn } from '../src/seasons.js';
import { studioOf, findTrailers, isDubCandidate, isSameTrailer, rankVideos, foreignName } from '../src/trailers.js';
import { buildStreams } from '../src/server.js';
import { normalizeConfig, encodeConfig, decodeConfig, makeProfile, parseProfile } from '../src/config.js';

process.env.SHORTS_CHECK = '0';

const vid = (key, lang, type, name, extra = {}) => ({ key, iso_639_1: lang, site: 'YouTube', type, name, official: true, published_at: '2024-01-01T00:00:00Z', ...extra });

function fakeTmdb(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url.pathname);
    const body = routes[url.pathname];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => (typeof body === 'function' ? body(url) : body) };
  };
  return { fetchImpl, calls };
}

test('config round trip and defaults', () => {
  const c = normalizeConfig({ subs: 'soft', q: '2160', maxNo: 99, bogus: 1 });
  assert.equal(c.subs, 'soft');
  assert.equal(c.q, 2160);
  assert.equal(c.maxNo, 10);
  assert.deepEqual(decodeConfig(encodeConfig(c)), c);
  assert.deepEqual(decodeConfig(''), normalizeConfig({}));
  assert.equal(decodeConfig('%%%not-base64'), null);
});

test('profiles round trip', () => {
  const c = normalizeConfig({ q: 1440, codec: 'any', subs: 'soft', auto: false });
  assert.equal(makeProfile('sub', c), 'sub.1440.any.soft.m');
  assert.deepEqual(parseProfile('sub.1440.any.soft.m'), { mode: 'sub', q: 1440, codec: 'any', subs: 'soft', auto: false });
  assert.deepEqual(parseProfile(makeProfile('no', c)), { mode: 'no', q: 1440, codec: 'any' });
  assert.equal(parseProfile('sub.999.any.soft.m'), null);
  assert.equal(parseProfile('../etc'), null);
});

test('trailers rank before teasers, official first, newest first', () => {
  const ranked = rankVideos([
    vid('aaaaaaaaaaa', 'en', 'Teaser', 'Teaser'),
    vid('bbbbbbbbbbb', 'en', 'Trailer', 'Trailer 1', { published_at: '2023-01-01' }),
    vid('ccccccccccc', 'en', 'Trailer', 'Final Trailer', { published_at: '2024-05-01' }),
    vid('ddddddddddd', 'en', 'Featurette', 'Making of'),
    vid('eeeeeeeeeee', 'en', 'Trailer', 'Fan', { official: false, published_at: '2025-01-01' }),
    { key: 'fffffffffff', site: 'Vimeo', type: 'Trailer' },
  ]);
  assert.deepEqual(ranked.map((v) => v.key), ['ccccccccccc', 'bbbbbbbbbbb', 'eeeeeeeeeee', 'aaaaaaaaaaa']);
});

test('finds Norwegian dub and English trailers for a movie', async () => {
  const { fetchImpl } = fakeTmdb({
    '/3/find/tt2953050': { movie_results: [{ id: 330457 }], tv_results: [] },
    '/3/movie/330457': {
      title: 'Frozen II',
      original_title: 'Frozen II',
      original_language: 'en',
      release_date: '2019-11-20',
      genres: [{ id: 16 }, { id: 10751 }],
      translations: { translations: [{ iso_639_1: 'no', data: { title: 'Frost 2' } }] },
      videos: {
        results: [
          vid('NOnorsk0001', 'no', 'Trailer', 'Frost 2 | Ny trailer | Norsk tale'),
          vid('ENtrailer01', 'en', 'Trailer', 'Official Trailer 2', { published_at: '2019-06-11' }),
          vid('ENtrailer02', 'en', 'Trailer', 'Official Trailer', { published_at: '2019-02-13' }),
          vid('ENteaser001', 'en', 'Teaser', 'Teaser Trailer'),
        ],
      },
    },
  });
  let searched = 0;
  const search = async () => {
    searched++;
    return [{ id: 'NOsearch001', title: 'FROST 2 - Offisiell trailer - Norsk tale', duration: 120 }];
  };
  // The Norwegian distributor's own uploads come first, then what TMDB lists as Norwegian.
  const channelTrailers = (data, { preferDubbed }) => {
    assert.equal(data.norwegianTitle, 'Frost 2');
    assert.equal(data.date, '2019-11-20');
    assert.equal(preferDubbed, true);
    return [
      { id: 'KINOtale001', title: 'Frost 2 | Offisiell trailer | Norsk tale', channel: 'Disney Norge', dubbed: true, texted: false },
      { id: 'NOnorsk0001', title: 'Frost 2 | Ny trailer | Norsk tale', channel: 'Disney Norge', dubbed: true, texted: false },
      { id: 'KINOtekst01', title: 'Frost 2 | Offisiell trailer | Norsk tekst', channel: 'Disney Norge', dubbed: false, texted: true },
    ];
  };
  const deps = { fetchImpl, search, channelTrailers, channelsReady: () => true };
  const out = await findTrailers('movie', 'tt2953050', normalizeConfig({ tmdb: 'k', maxNo: 4, maxSub: 2 }), deps);
  assert.equal(searched, 0, 'no YouTube search when a Norwegian trailer is already known');
  assert.deepEqual(
    out.map((t) => [t.videoId, t.mode, t.label]),
    [
      ['KINOtale001', 'no', '🇳🇴 Norsk tale'],
      ['NOnorsk0001', 'no', '🇳🇴 Norsk tale'],
      ['KINOtekst01', 'no', '🇳🇴 Kinotrailer'],
      ['ENtrailer01', 'sub', undefined],
      ['ENtrailer02', 'sub', undefined],
    ]
  );
  assert.deepEqual([out[0].name, out[0].source], ['Frost 2', 'Disney']);
  assert.deepEqual(['20th Century Studios Norge', 'WarnerBrosNorge', 'Sony Pictures - Danmark', 'Filmweb'].map(studioOf), ['20th Century Studios', 'WarnerBros', 'Sony Pictures', 'Filmweb']);
  assert.equal(out.partial, undefined);

  // With the channels turned off, TMDB's Norwegian trailer is still listed.
  const noKino = await findTrailers('movie', 'tt2953050', normalizeConfig({ tmdb: 'k', kino: false, maxSub: 2 }), deps);
  assert.deepEqual(noKino.map((t) => t.videoId), ['NOnorsk0001', 'ENtrailer01', 'ENtrailer02']);

  const subFirst = await findTrailers('movie', 'tt2953050', normalizeConfig({ tmdb: 'k', first: 'sub', no: false, maxSub: 1 }), deps);
  assert.deepEqual(subFirst.map((t) => t.videoId), ['ENtrailer01']);
});

test('Danish, else Swedish, when there is no Norwegian trailer; Shorts only when nothing else, and last', async () => {
  const { fetchImpl } = fakeTmdb({
    '/3/find/tt7777777': { movie_results: [{ id: 7777 }] },
    '/3/movie/7777': {
      title: 'Practical Magic 2',
      original_language: 'en',
      genres: [{ id: 35 }],
      release_date: '2026-06-19',
      translations: { translations: [{ iso_639_1: 'da', data: { title: 'Heksene 2' } }, { iso_639_1: 'sv', data: { title: '' } }] },
      videos: { results: [vid('ENshort0001', 'en', 'Trailer', 'Vertical Trailer'), vid('ENshort0002', 'en', 'Trailer', 'Official Trailer', { published_at: '2026-02-01' }), vid('ENnormal001', 'en', 'Teaser', 'Teaser'), vid('NOshort0001', 'no', 'Trailer', 'Offisiell trailer')] },
    },
  });
  const nordic = [
    { id: 'DKtrailer01', title: 'Heksene 2 - Officiel trailer', channel: 'SF Studios Danmark', lang: 'da', texted: false },
    { id: 'SEtrailer01', title: 'Practical Magic 2 | Officiell trailer', channel: 'SF Studios', lang: 'sv', texted: false },
  ];
  const asked = [];
  const titles = [];
  const shorts = async (ids) => {
    asked.push(...ids);
    return new Map(ids.map((id) => [id, id === 'ENshort0001' ? null : id.includes('short')]));
  };
  const deps = { fetchImpl, channelsReady: () => true, shorts, channelTrailers: (data, opts) => (titles.push(data.danishTitle), opts.nordic ? nordic : []) };
  const out = await findTrailers('movie', 'tt7777777', normalizeConfig({ tmdb: 'k' }), deps);
  assert.deepEqual(
    out.map((t) => [t.videoId, t.mode === 'sub' ? 'sub' : t.lang, t.label]),
    [
      ['DKtrailer01', 'da', '🇩🇰 Kinotrailer'],
      ['ENnormal001', 'sub', undefined],
      ['NOshort0001', 'no', '🇳🇴 Trailer · Short'],
    ]
  );
  assert.equal(out.partial, true, 'one video is not known yet: ask again soon');
  assert.ok(!asked.includes('DKtrailer01'), 'channel uploads are never Shorts');
  assert.deepEqual(titles, ['Heksene 2'], 'the Danish title is used to find Danish uploads');

  // Without the neighbours, and with only Shorts in English, one Short is better than nothing.
  const { fetchImpl: onlyShorts } = fakeTmdb({
    '/3/find/tt7777778': { movie_results: [{ id: 7778 }] },
    '/3/movie/7778': { title: 'IT', original_language: 'en', genres: [], videos: { results: [vid('ENshort0003', 'en', 'Trailer', 'Trailer'), vid('ENshort0004', 'en', 'Teaser', 'Teaser')] } },
  });
  const few = await findTrailers('movie', 'tt7777778', normalizeConfig({ tmdb: 'k', nordic: false }), { ...deps, fetchImpl: onlyShorts });
  assert.deepEqual(few.map((t) => [t.videoId, t.short]), [['ENshort0003', true]]);
});

test('live-action films do not search YouTube by default; a slow search does not block', async () => {
  const { fetchImpl } = fakeTmdb({
    '/3/find/tt15239678': { movie_results: [{ id: 693134 }] },
    '/3/movie/693134': { title: 'Dune: Part Two', original_language: 'en', genres: [{ id: 878 }], videos: { results: [vid('Way9Dexny3w', 'en', 'Trailer', 'Official Trailer 3')] } },
  });
  let searched = false;
  const search = async () => {
    searched = true;
    return [];
  };
  const out = await findTrailers('movie', 'tt15239678', normalizeConfig({ tmdb: 'k2' }), { fetchImpl, search });
  assert.equal(searched, false);
  assert.deepEqual(out.map((t) => t.videoId), ['Way9Dexny3w']);

  const slow = () => new Promise((r) => setTimeout(() => r([{ id: 'zzzzzzzzzzz', title: 'Dune 2 trailer norsk' }]), 500));
  const t0 = Date.now();
  const out2 = await findTrailers('movie', 'tt15239678', normalizeConfig({ tmdb: 'k2', search: 'all' }), { fetchImpl, search: slow, searchBudgetMs: 50 });
  assert.ok(Date.now() - t0 < 400);
  assert.deepEqual(out2.map((t) => t.videoId), ['Way9Dexny3w']);
});

test('non-English films get original-language trailers subtitled; Norwegian films are left alone', async () => {
  const { fetchImpl } = fakeTmdb({
    '/3/find/tt6751668': { movie_results: [{ id: 496243 }] },
    '/3/movie/496243': { title: 'Parasite', original_language: 'ko', genres: [{ id: 35 }], videos: { results: [vid('ENparasite1', 'en', 'Trailer', 'Official Trailer')] } },
    '/3/movie/496243/videos': { results: [vid('KOparasite1', 'ko', 'Trailer', '기생충 예고편')] },
    '/3/find/tt8115900': { movie_results: [{ id: 1 }] },
    '/3/movie/1': { title: 'The Worst Person in the World', original_language: 'no', genres: [{ id: 18 }], videos: { results: [vid('NOverdens01', 'no', 'Trailer', 'Verdens verste menneske - trailer')] } },
  });
  const ko = await findTrailers('movie', 'tt6751668', normalizeConfig({ tmdb: 'k3' }), { fetchImpl });
  assert.deepEqual(ko.map((t) => [t.videoId, foreignName(t.lang)]), [
    ['ENparasite1', null],
    ['KOparasite1', 'Koreansk'],
  ]);
  const no = await findTrailers('movie', 'tt8115900', normalizeConfig({ tmdb: 'k3' }), { fetchImpl });
  assert.deepEqual(no.map((t) => [t.videoId, t.mode, t.label]), [['NOverdens01', 'no', '🇳🇴 Trailer']]);
});

test('series resolve through tv_results', async () => {
  const { fetchImpl, calls } = fakeTmdb({
    '/3/find/tt0903747': { movie_results: [], tv_results: [{ id: 1396 }] },
    '/3/tv/1396': { name: 'Breaking Bad', original_language: 'en', genres: [{ id: 18 }], videos: { results: [vid('HhesaQXLuRY', 'en', 'Trailer', 'Season 1 Trailer')] } },
  });
  const out = await findTrailers('series', 'tt0903747:1:1', normalizeConfig({ tmdb: 'k4' }), { fetchImpl });
  assert.deepEqual(out.map((t) => t.videoId), ['HhesaQXLuRY']);
  assert.ok(calls.includes('/3/tv/1396'));
});

test('a skipped dub search marks the answer as partial', async () => {
  const { SearchSkipped } = await import('../src/youtube.js');
  const { fetchImpl } = fakeTmdb({
    '/3/find/tt0000042': { movie_results: [{ id: 42 }] },
    '/3/movie/42': { title: 'Toy', original_language: 'en', genres: [{ id: 16 }], videos: { results: [vid('ENtoy000001', 'en', 'Trailer', 'Trailer')] } },
  });
  const skipped = async () => {
    throw new SearchSkipped('too many YouTube searches waiting');
  };
  const ready = { fetchImpl, channelsReady: () => true };
  const out = await findTrailers('movie', 'tt0000042', normalizeConfig({ tmdb: 'k5' }), { ...ready, search: skipped });
  assert.deepEqual(out.map((t) => t.videoId), ['ENtoy000001']);
  assert.equal(out.partial, true);

  let searched = 0;
  const search = async () => {
    searched++;
    return [];
  };
  const done = await findTrailers('movie', 'tt0000042', normalizeConfig({ tmdb: 'k5' }), { ...ready, search });
  assert.equal(done.partial, undefined);
  assert.equal(searched, 1);

  // While the Norwegian channels' lists are still being fetched, the answer is worth asking for again.
  const early = await findTrailers('movie', 'tt0000042', normalizeConfig({ tmdb: 'k5' }), { fetchImpl, search, channelsReady: () => false });
  assert.equal(early.partial, true);
});

test('YouTube search results are filtered to real Norwegian trailers of the title', () => {
  const titles = ['Frost 2', 'Frozen II'];
  assert.equal(isDubCandidate({ title: 'Frost 2 | Offisiell trailer | Norsk tale', duration: 90 }, titles), true);
  assert.equal(isDubCandidate({ title: 'FROZEN II - Norwegian trailer', duration: 90 }, titles), true);
  assert.equal(isDubCandidate({ title: 'Frost 2 | Officiel trailer | Dansk tale', duration: 90 }, titles), false);
  assert.equal(isDubCandidate({ title: 'Frost 2 - Livet går sin gang (norsk) lyric video', duration: 200 }, titles), false);
  assert.equal(isDubCandidate({ title: 'Frost 2 trailer norsk', duration: 3600 }, titles), false);
  assert.equal(isDubCandidate({ title: 'Frostbite trailer norsk', duration: 90 }, titles), false);
  assert.equal(isDubCandidate({ title: 'Frost 2 norsk tale', duration: 90 }, titles), false); // not a trailer
});

test('the search and the Shorts check share one deadline and run side by side', async () => {
  const { fetchImpl } = fakeTmdb({
    '/3/find/tt2096673': { movie_results: [{ id: 150540 }] },
    '/3/movie/150540': { title: 'Inside Out', original_language: 'en', genres: [{ id: 16 }, { id: 10751 }], videos: { results: [vid('INSIDEOUTen', 'en', 'Trailer', 'Official Trailer')] } },
  });
  let searchStarted = null;
  const slowSearch = () => {
    searchStarted = Date.now();
    return new Promise((r) => setTimeout(() => r([]), 2000));
  };
  let shortsStarted = null;
  const slowShorts = async (ids, { budgetMs = 2000 } = {}) => {
    shortsStarted ??= Date.now();
    await new Promise((r) => setTimeout(r, Math.min(budgetMs, 2000)));
    return new Map(ids.map((i) => [i, null]));
  };
  const t0 = Date.now();
  const out = await findTrailers('movie', 'tt2096673', normalizeConfig({ tmdb: 'kd', search: 'all' }), {
    fetchImpl, search: slowSearch, shorts: slowShorts, channelTrailers: () => [], channelsReady: () => true, searchBudgetMs: 2000, deadline: Date.now() + 300,
  });
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
  assert.ok(shortsStarted - searchStarted < 100, 'the Shorts check did not wait for the search');
  assert.deepEqual(out.map((t) => t.videoId), ['INSIDEOUTen']);
  assert.equal(out.partial, true);
});

test('another upload must be of the same film and year', () => {
  const film = { title: 'The Cycle', originalTitle: 'The Cycle', year: '2026' };
  const ok = (title, duration = 120) => isSameTrailer({ title, duration }, film);
  assert.ok(ok('THE CYCLE Official Trailer (2026)'));
  assert.ok(ok('The Cycle | Trailer 2026 | Horror'));
  assert.ok(!ok('The Cycle Official Trailer'), 'no year');
  assert.ok(!ok('The Cycle Official Trailer (2009)'));
  assert.ok(!ok('The Cycle of Life Trailer (2026)'));
  assert.ok(!ok('The Cycle Trailer (2026) Reaction'));
  assert.ok(!ok('The Cycle Trailer 2026', 5400));
});

test('when every trailer is blocked, another upload is found', async () => {
  const { markBlocked } = await import('../src/blocked.js');
  const { fetchImpl } = fakeTmdb({
    '/3/find/tt0000777': { movie_results: [{ id: 777 }] },
    '/3/movie/777': { title: 'The Cycle', original_language: 'en', release_date: '2026-10-01', genres: [{ id: 27 }], videos: { results: [vid('USAonly0001', 'en', 'Trailer', 'Official Trailer')] } },
  });
  let searches = 0;
  const checked = [];
  const options = {
    fetchImpl, channelTrailers: () => [], channelsReady: () => true, shorts: async (ids) => new Map(ids.map((i) => [i, false])),
    regions: async (ids) => {
      checked.push(...ids);
      if (ids.includes('upload00001')) await markBlocked('upload00001', 'test');
      return true;
    },
    uploads: async () => (searches++, [{ id: 'upload00001', title: 'The Cycle Trailer 2026' }, { id: 'upload00002', title: 'The Cycle Trailer 2026' }]),
  };
  const config = normalizeConfig({ tmdb: 'kr', search: 'off' });
  assert.deepEqual((await findTrailers('movie', 'tt0000777', config, options)).map((t) => t.videoId), ['USAonly0001']);
  assert.equal(searches, 0);
  await markBlocked('USAonly0001', 'test');
  assert.deepEqual((await findTrailers('movie', 'tt0000777', config, options)).map((t) => t.videoId), ['upload00002']);
  assert.equal(searches, 1);
  // A search that is not done in time makes the answer incomplete instead of empty.
  const late = await findTrailers('movie', 'tt0000777', config, { ...options, uploads: () => new Promise(() => {}), searchBudgetMs: 20 });
  assert.equal(late.partial, true);
});

test('a series is listed by season, the newest first, one of each before more of the same, recaps last', async () => {
  const season = (n, list) => ({ results: list.map(([key, name, type = 'Trailer', size = 1080]) => ({ ...vid(key, 'en', type, name), size })) });
  const { fetchImpl, calls } = fakeTmdb({
    '/3/tv/1397': {
      name: 'The Bear', original_language: 'en', genres: [], seasons: [0, 1, 2].map((n) => ({ season_number: n })),
      videos: { results: [vid('BEARseries1', 'en', 'Trailer', 'The Bear | Official Trailer | FX')] },
      'season/2/videos': season(2, [['BEARs2first', 'The Bear | Season 2 Official Trailer | FX'], ['BEARs2secnd', 'Season 2 | Trailer 2'], ['BEARs2third', 'Season 2 Trailer 3']]),
      'season/1/videos': season(1, [['BEARs1first', 'Official Trailer'], ['BEARs1recap', 'Season 1 Recap', 'Recap']]),
    },
  });
  const deps = { fetchImpl, regions: async () => true, shorts: async (ids) => new Map(ids.map((id) => [id, false])), channelsReady: () => true, apple: null, plex: null };
  const list = async (config) => (await findTrailers('series', 'tmdb:1397', normalizeConfig({ tmdb: 'k9', search: 'off', kino: false, ...config }), deps)).map((t) => [t.videoId, t.seasons ?? null, t.name]);
  assert.deepEqual(await list({}), [
    ['BEARs2first', '2', 'Trailer'],
    ['BEARs2secnd', '2', 'Trailer 2'],
    ['BEARs2third', '2', 'Trailer 3'],
    ['BEARs1first', '1', 'Trailer'],
    ['BEARseries1', null, 'Trailer'],
    ['BEARs1recap', '1', 'Oppsummering'],
  ]);
  assert.deepEqual((await list({ maxSub: 4 })).map((t) => t[0]), ['BEARs2first', 'BEARs2secnd', 'BEARs1first', 'BEARseries1', 'BEARs2third', 'BEARs1recap'], 'the rest of the seasons and the recap below, not counted');
  assert.deepEqual((await list({ maxSub: 1 })).map((t) => t[0]), ['BEARs2first', 'BEARs2secnd', 'BEARs2third', 'BEARs1first', 'BEARs1recap']);
  assert.deepEqual(await list({ maxSub: 0 }), []);
  assert.equal(calls.length, 2, 'all seasons in one more request');

  // YouTube refuses the server: recaps, and seasons the others lack, are played by the app itself.
  const plex = async () => [{ videoId: 'plex-iva-2001', name: 'Trailer', season: 2, seconds: 100 }];
  const blocked = await findTrailers('series', 'tmdb:1397', normalizeConfig({ tmdb: 'k9', search: 'off', kino: false }), { ...deps, plex, captions: () => true, down: () => true });
  assert.deepEqual(blocked.map((t) => [t.videoId, Boolean(t.straight)]), [['plex-iva-2001', false], ['BEARs1first', true], ['BEARs1recap', true]]);
  assert.equal(blocked.partial, true, 'asked again soon');
  const streams = await buildStreams('series', 'tmdb:1397', normalizeConfig({ tmdb: 'k9', search: 'off', kino: false }), 'http://a', { ...deps, plex, captions: () => true, down: () => true });
  assert.deepEqual(streams.slice(1).map((s) => [s.title, s.url]), [
    ['S01 · Trailer · uten tekst (YouTube)', 'https://www.youtube.com:443/watch?v=BEARs1first'],
    ['S01 · Oppsummering · uten tekst (YouTube)', 'https://www.youtube.com:443/watch?v=BEARs1recap'],
  ]);
});

test('the season is read from a title', () => {
  const read = (t, known) => Object.values(seasonIn(t, known));
  assert.deepEqual(read('Welcome Back: Season 2'), [2, '2', 'Welcome Back']);
  assert.deepEqual(read('Seasons 1–4 Recap'), [4, '1–4', 'Recap']);
  assert.deepEqual(read('Season 5: Volume 2 Trailer'), [5, '5', 'Volume 2 Trailer']);
  assert.deepEqual(read('Part 2 Official Trailer', 2), [2, '2', 'Part 2 Official Trailer']);
  assert.deepEqual(read('Season Finale'), [null, null, 'Season Finale']);
});

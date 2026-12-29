// run: node measure2.mjs <clone dir>
import fs from 'node:fs';
const root = process.argv[2];
const A = await import(`${root}/src/apple.js`);
const T = await import(`${root}/src/trailers.js`);
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (u, h = {}) => { const r = await fetch(u, { headers: { 'user-agent': UA, 'accept-language': 'en-US', ...h }, signal: AbortSignal.timeout(15000) }); return { status: r.status, url: r.url, text: r.ok ? await r.text() : '' }; };
const list = JSON.parse((await get('https://mdblist.com/lists/sebbai/latest-release-watched/json')).text);
const older = [['Dune: Part Two', 2024], ['Wicked', 2024], ['Gladiator II', 2024], ['Superman', 2025], ['Sinners', 2025], ['Barbie', 2023], ['Avatar: The Way of Water', 2022], ['Joker', 2019], ['The Batman', 2022], ['Mad Max: Fury Road', 2015]].map(([title, release_year]) => ({ title, release_year, older: true }));
const rows = [];
// 1. Apple's public iTunes search: does it know the films Wikidata has no Apple TV id for, and does its page lead to Apple TV with a trailer?
for (const t of [...list, ...older]) {
  const row = { title: t.title, year: t.release_year, older: t.older };
  rows.push(row);
  for (const c of ['us', 'no']) {
    try {
      const s = await get(`https://itunes.apple.com/search?${new URLSearchParams({ term: t.title, country: c, media: 'movie', entity: 'movie', limit: '10' })}`);
      await sleep(3200); // about 20 a minute are allowed
      if (s.status !== 200) { row[c] = `search ${s.status}`; continue; }
      const hit = JSON.parse(s.text).results.find((r) => T.normalizeTitle(r.trackName.replace(/\(\d{4}\)/, '')) === T.normalizeTitle(t.title) && Math.abs(Number(r.releaseDate?.slice(0, 4)) - t.release_year) <= 1);
      if (!hit) { row[c] = 'not in iTunes'; continue; }
      row.tried ??= hit.trackViewUrl;
      const p = await get(hit.trackViewUrl); await sleep(500);
      const clips = A.trailersOnPage(p.text).slice(0, 2);
      const found = [];
      for (const k of clips) { const m = A.parseMaster((await get(k.url)).text, k.url); found.push(`${Math.max(...m.videos.map((v) => v.height))}/${A.pickStreams(m, { maxHeight: 2160, codec: 'any' })?.video.height} subs:${m.subtitles.length}`); }
      row[c] = `${new URL(p.url).host} ${p.status} ${found.join('; ') || 'no trailer on page'}`;
      if (found.length) break;
    } catch (e) { row[c] = `error ${e.message}`; }
  }
  console.log('ITUNES', `${row.title} (${row.year})${row.older ? ' older' : ''} | US ${row.us} | NO ${row.no ?? '-'}`);
}
// 2. YouTube without an account: the first upload that is this film's trailer, and its best picture.
let stopped = null;
for (const t of [...list.filter((_, i) => i % 2 === 0), ...older]) {
  try {
    const s = await get(`https://www.youtube.com/results?${new URLSearchParams({ search_query: `${t.title} ${t.release_year} official trailer` })}`, { cookie: 'SOCS=CAI' });
    if (s.status !== 200) { stopped = `search ${s.status}`; break; }
    const data = JSON.parse(/ytInitialData = (\{[\s\S]*?\});<\/script>/.exec(s.text)[1]);
    const vids = []; (function walk(n) { if (!n || typeof n !== 'object') return; if (n.videoRenderer) vids.push(n.videoRenderer); for (const v of Object.values(n)) walk(v); })(data);
    const film = T.normalizeTitle(t.title);
    const list5 = vids.filter((v) => /trailer/i.test(v.title.runs[0].text) && T.normalizeTitle(v.title.runs[0].text).includes(film)).slice(0, 5);
    const is4k = (v) => JSON.stringify(v.badges || '').includes('"4K"');
    await sleep(2500);
    const first = list5[0]; let formats = '-';
    if (first) {
      const w = await get(`https://www.youtube.com/watch?v=${first.videoId}`, { cookie: 'SOCS=CAI' });
      const pr = JSON.parse(/ytInitialPlayerResponse = (\{[\s\S]*?\});(?:var |<\/script>)/.exec(w.text)?.[1] || '{}');
      if (/not a bot/i.test(pr.playabilityStatus?.reason || '')) { stopped = 'bot check'; break; }
      const f = pr.streamingData?.adaptiveFormats || [];
      const label = (re) => Math.max(0, ...f.filter((x) => re.test(x.mimeType)).map((x) => parseInt(x.qualityLabel) || 0));
      formats = `best ${label(/^video/)}p, H.264 ${label(/avc1/)}p, VP9 ${label(/vp0?9/)}p, AV1 ${label(/av01/)}p; audio MB ${f.filter((x) => /^audio/.test(x.mimeType) && x.contentLength).map((x) => (x.contentLength / 1e6).toFixed(1)).join('/')}; captions ${pr.captions ? 'yes' : 'no'}`;
      await sleep(2500);
    }
    console.log('YOUTUBE', `${t.title} (${t.release_year})${t.older ? ' older' : ''} | ${first?.ownerText?.runs[0].text} | ${formats} | 4K badge among first ${list5.length}: ${list5.filter(is4k).map((v) => v.ownerText?.runs[0].text).join(', ') || 'none'}`);
  } catch (e) { console.log('YOUTUBE', t.title, 'error', e.message); }
}
if (stopped) console.log('YOUTUBE stopped:', stopped);
process.exit(0);

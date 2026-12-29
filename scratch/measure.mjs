// run: node measure.mjs <clone dir> ; writes result.json here, prints a summary
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [root] = process.argv.slice(2);
const A = await import(`${root}/src/apple.js`);
const P = await import(`${root}/src/plex.js`);
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (u, t = 15000) => { const r = await fetch(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(t) }); return { status: r.status, text: r.ok ? await r.text() : '' }; };
const list = JSON.parse((await get('https://mdblist.com/lists/sebbai/latest-release-watched/json')).text);
const rows = [];
const segs = (text, url) => { const L = text.split(/\r?\n/); return { enc: L.some((l) => /^#EXT-X-(SESSION-)?KEY:/.test(l) && !/METHOD=NONE/.test(l)), urls: [...new Set(L.flatMap((l) => l.startsWith('#EXT-X-MAP:') ? [/URI="([^"]+)"/.exec(l)[1]] : l && !l.startsWith('#') ? [l] : []))].map((u) => new URL(u, url).href), ranges: L.some((l) => l.startsWith('#EXT-X-BYTERANGE')), seconds: L.reduce((s, l) => s + (l.startsWith('#EXTINF:') ? parseFloat(l.slice(8)) : 0), 0) }; };
async function clipsIn(country, where) {
  const { status, text } = await get(`https://tv.apple.com/${country}/${where}`);
  const out = [];
  for (const t of status === 200 ? A.trailersOnPage(text).slice(0, 2) : []) {
    const m = await get(t.url); await sleep(300);
    let master; try { master = A.parseMaster(m.text, t.url); } catch (e) { out.push({ title: t.title, error: e.message }); continue; }
    const top = (f) => Math.max(0, ...master.videos.filter(f).map((v) => v.height));
    const s = A.pickStreams(master, { maxHeight: 2160, codec: 'any' });
    let enc = null; if (s) enc = segs((await get(s.video.url)).text, s.video.url).enc;
    out.push({ title: t.title, seconds: t.duration, top: top(() => true), topSdr: top((v) => v.sdr), picked: s?.video.height, codecs: s?.video.codecs, hdcp: s?.video.hdcp, mbit: s && +(s.video.rate / 1e6).toFixed(1), enc, subs: master.subtitles.map((x) => x.lang).join(','), audioLang: s?.audio?.lang, audio: s?.audio?.url, url: t.url });
  }
  return { status, clips: out };
}
for (const t of list) {
  const imdb = t.imdb_id; const tmdbType = t.mediatype === 'show' ? 'tv' : 'movie';
  const row = { title: t.title, year: t.release_year, imdb, tmdbType };
  try {
    const id = await A.findAppleId({ imdb, tmdbType }); row.apple = id?.id || null;
    if (id) for (const c of ['no', 'us']) { row[c] = await clipsIn(c, `${id.kind}/${id.id}`).catch((e) => ({ error: e.message })); await sleep(500); }
  } catch (e) { row.appleError = e.message; }
  try { const p = await P.findPlexTrailers({ imdb, tmdbType }); row.plex = []; for (const x of p) { const i = await P.getPlexInfo(x.videoId); row.plex.push({ name: x.name, seconds: x.seconds, height: i.formats[0].height, url: i.plex }); } } catch (e) { row.plexError = e.message; }
  rows.push(row); fs.writeFileSync('result.json', JSON.stringify(rows, null, 1));
}
const n = (f) => rows.filter(f).length;
const cl = (r, c) => r[c]?.clips || [];
console.log('titles', rows.length, '| Apple id', n((r) => r.apple), '| Plex trailer', n((r) => r.plex?.length), '| Plex >1080', n((r) => r.plex?.some((p) => p.height > 1080)));
for (const c of ['no', 'us']) console.log(c, 'page 200', n((r) => r[c]?.status === 200), '| has trailer', n((r) => cl(r, c).length), '| any 4K', n((r) => cl(r, c).some((x) => x.top >= 2160)), '| 4K SDR playable by us', n((r) => cl(r, c).some((x) => x.picked >= 2160 && !x.enc)), '| encrypted', n((r) => cl(r, c).some((x) => x.enc)), '| no/nb subs', n((r) => cl(r, c).some((x) => /\b(no|nb)\b/.test(x.subs))), '| any subs', n((r) => cl(r, c).some((x) => x.subs)));
for (const r of rows) { const f = (c) => cl(r, c).map((x) => x.error || `${x.top}/${x.picked}${x.enc ? 'ENC' : ''} ${x.mbit}M ${x.hdcp || ''} ${x.audioLang} subs[${x.subs.slice(0, 20)}]`).join('; ') || r[c]?.status || '-'; console.log(`${r.title} (${r.year}) ${r.tmdbType} | NO ${f('no')} | US ${f('us')} | Plex ${r.plex?.map((p) => p.height).join(',') || r.plexError || '-'}`); }
// Audio speed: time until 16 kHz mono sound is ready for the recognizer
const ff = (args) => new Promise((ok) => { const t = Date.now(); let b = 0, first; const p = spawn('ffmpeg', ['-v', 'error', '-nostdin', ...args, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], { stdio: ['ignore', 'pipe', 'inherit'] }); p.stdout.on('data', (d) => { first ??= Date.now() - t; b += d.length; }); p.on('close', () => ok({ ms: Date.now() - t, firstMs: first, seconds: Math.round(b / 64000) })); });
const some = rows.filter((r) => cl(r, 'no').concat(cl(r, 'us')).some((x) => x.audio) && r.plex?.length).slice(0, 6);
for (const r of some) {
  const a = cl(r, 'no').concat(cl(r, 'us')).find((x) => x.audio);
  const t0 = Date.now(); const s = segs((await get(a.audio)).text, a.audio); let bytes = 0; let i = 0;
  await Promise.all(Array.from({ length: 8 }, async () => { while (i < s.urls.length) bytes += (await (await fetch(s.urls[i++])).arrayBuffer()).byteLength; }));
  const par = Date.now() - t0;
  const viaFf = await ff(['-i', a.audio]);
  const head = await fetch(r.plex[0].url, { method: 'HEAD' }); 
  const plex = await ff(['-i', r.plex[0].url]);
  console.log('AUDIO', r.title, '| Apple: files', s.urls.length, 'byteranges', s.ranges, 'MB', (bytes / 1e6).toFixed(1), 'download 8 at once', par, 'ms; ffmpeg', JSON.stringify(viaFf), '| Plex: MB', (head.headers.get('content-length') / 1e6).toFixed(0), JSON.stringify(plex));
}
// Titles without an Apple id: does Apple's own search page find them?
for (const r of rows.filter((x) => !x.apple).slice(0, 8)) { const { status, text } = await get(`https://tv.apple.com/us/search?term=${encodeURIComponent(r.title)}`).catch((e) => ({ status: e.message, text: '' })); const ids = [...new Set(text.match(/\/us\/(?:movie|show)\/[^"\\?]*umc\.cmc\.[a-z0-9]+/g) || [])]; console.log('SEARCH', r.title, status, ids.slice(0, 3).join(' ')); await sleep(700); }
process.exit(0);

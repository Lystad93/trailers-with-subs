// run: node check.mjs <clone dir>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const root = process.argv[2];
const A = await import(`${root}/src/apple.js`);
const films = [['Dune: Part Two', '2024', [], ['Timothée Chalamet']], ['Superman', '2025', ['James Gunn'], []], ['Practical Magic 2', '2026', [], ['Sandra Bullock']], ['Barbie', '2023', ['Nobody Real'], ['Nobody Real']]];
for (const [title, year, directors, cast] of films) {
  const t0 = Date.now();
  const found = await A.findAppleTrailers({ imdb: null, tmdbType: 'movie', title, year, directors, cast: cast.map((name) => ({ name })) }, { captions: true, translate: true }).catch((e) => e.message);
  console.log(title, `${Date.now() - t0} ms`, JSON.stringify(found));
  if (typeof found === 'string' || !found.length) continue;
  const info = await A.getAppleInfo(found[0].videoId);
  const file = path.join(process.env.CACHE_DIR, `${found[0].videoId}.mp4`);
  const t1 = Date.now(); await A.downloadAppleAudio(info, file);
  const t2 = Date.now(); const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], { maxBuffer: 1e9 });
  console.log('  sound', (fs.statSync(file).size / 1e6).toFixed(1), 'MB in', t2 - t1, 'ms; decoded', Math.round(r.stdout.length / 64000), 's in', Date.now() - t2, 'ms;', r.stderr.toString().slice(0, 200), 'picked', (await A.pickApple(info, { maxHeight: 2160, codec: 'any' })).muxed.format_id);
}
process.exit(0);

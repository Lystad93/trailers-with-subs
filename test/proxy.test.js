import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A yt-dlp whose proxy fails as many times as the file `down` says, and which logs its calls.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trailers-proxy-'));
const ytdlp = path.join(tmp, 'yt-dlp');
fs.writeFileSync(
  ytdlp,
  `#!${process.execPath}
const fs = require('node:fs');
const proxy = process.argv[process.argv.lastIndexOf('--proxy') + 1];
fs.appendFileSync(${JSON.stringify(path.join(tmp, 'calls'))}, (proxy ? 'proxy' : 'direct') + '\\n');
const down = Number(fs.readFileSync(${JSON.stringify(path.join(tmp, 'down'))}, 'utf8'));
if (proxy && down > 0) {
  fs.writeFileSync(${JSON.stringify(path.join(tmp, 'down'))}, String(down - 1));
  console.error("ERROR: Unable to download API page: ('[Errno 4] Host unreachable', Socks5Error(4, 'Host unreachable')) (caused by ProxyError())");
  process.exit(1);
}
console.log(JSON.stringify({ id: 'x' }));
`,
  { mode: 0o755 }
);
process.env.CACHE_DIR = tmp;
process.env.LOG_LEVEL = 'error';
process.env.YTDLP_PATH = ytdlp;
process.env.YTDLP_ARGS = '--proxy socks5h://warp:1080 -4';
process.env.YTDLP_PROXY_RETRY_MS = '10';

const { env } = await import('../src/env.js');
const { runYtdlp, getInfo, baseArgs } = await import('../src/youtube.js');
const down = (times) => {
  fs.writeFileSync(path.join(tmp, 'down'), String(times));
  fs.writeFileSync(path.join(tmp, 'calls'), '');
};
const calls = () => fs.readFileSync(path.join(tmp, 'calls'), 'utf8').trim().split('\n');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('going direct drops only the proxy', () => {
  assert.deepEqual(baseArgs().slice(-3), ['--proxy', 'socks5h://warp:1080', '-4']);
  assert.deepEqual(baseArgs({ direct: true }).slice(-3), ['-4', '--proxy', '']);
  assert.ok(!baseArgs({ direct: true }).includes('socks5h://warp:1080'));
});

test('a proxy that fails once is tried again', async () => {
  down(1);
  assert.equal((await runYtdlp(['-J'])).direct, false);
  assert.deepEqual(calls(), ['proxy', 'proxy']);
});

test('without the fallback, a proxy that stays down is an error and YouTube is not asked directly', async () => {
  down(9);
  await assert.rejects(runYtdlp(['-J']), /Host unreachable/);
  assert.deepEqual(calls(), ['proxy', 'proxy']);
});

test('with the fallback, YouTube is asked directly, and at once while the proxy is down', async () => {
  env.proxyFallback = true;
  down(9);
  assert.equal((await getInfo('abcdefghijk')).fetchedDirect, true); // so the download goes the same way
  assert.deepEqual(calls(), ['proxy', 'proxy', 'direct']);
  assert.equal((await runYtdlp(['-J'])).direct, true);
  assert.equal(calls().length, 4);
});

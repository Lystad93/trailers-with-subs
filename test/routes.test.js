import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A yt-dlp that fails as the file `plan` says for the cookie file it is given, and logs its calls.
// plan: { main: ['proxy', 'bot'], … }, one entry per call; after that it works.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trailers-routes-'));
const file = (name) => path.join(tmp, name);
fs.writeFileSync(
  file('yt-dlp'),
  `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv;
const name = args.includes('--cookies') ? require('node:path').basename(args[args.indexOf('--cookies') + 1], '.txt') : 'none';
const proxy = args[args.lastIndexOf('--proxy') + 1];
fs.appendFileSync(${JSON.stringify(file('calls'))}, name + ' ' + (proxy || 'direct') + '\\n');
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(file('plan'))}, 'utf8'));
const next = (plan[name] || []).shift();
fs.writeFileSync(${JSON.stringify(file('plan'))}, JSON.stringify(plan));
const errors = {
  proxy: "Unable to download API page: ('[Errno 4] Host unreachable', Socks5Error(4, 'Host unreachable')) (caused by ProxyError())",
  bot: 'Sign in to confirm you’re not a bot.',
  ended: 'The provided YouTube account cookies are no longer valid. Sign in to confirm you’re not a bot.',
  rate: "Video unavailable. This content isn't available, try again later. Your account has been rate-limited by YouTube for up to an hour.",
  age: 'Sign in to confirm your age. This video may be inappropriate for some users.',
};
if (next) {
  console.error('ERROR: ' + errors[next]);
  process.exit(1);
}
console.log(JSON.stringify({ id: 'x', by: name }));
`,
  { mode: 0o755 }
);
Object.assign(process.env, {
  CACHE_DIR: tmp,
  LOG_LEVEL: 'none',
  YTDLP_PATH: file('yt-dlp'),
  YTDLP_ARGS: '--proxy socks5h://warp:1080 -4',
  YTDLP_COOKIES: file('main.txt'),
  YTDLP_FALLBACK_1_PROXY: 'direct',
  YTDLP_FALLBACK_1_COOKIES: file('one.txt'),
  YTDLP_FALLBACK_3_PROXY: 'http://gluetun:8888',
  YTDLP_FALLBACK_3_COOKIES: file('three.txt'),
  YTDLP_PROXY_RETRY_MS: '10',
});

const { baseArgs, runYtdlp, runOnMain, routeStatus, routeNumber, checkRoutes, resetRoutesForTests } = await import('../src/ytdlp.js');
const { getInfo, forgetInfo } = await import('../src/youtube.js');
const { runPrefetch } = await import('../src/prefetch.js');
const { decodeConfig } = await import('../src/config.js');

const MAIN = 'main socks5h://warp:1080';
const ONE = 'one direct';
const THREE = 'three http://gluetun:8888';
const plan = (p = {}) => {
  fs.writeFileSync(file('plan'), JSON.stringify(p));
  fs.writeFileSync(file('calls'), '');
};
const calls = () => fs.readFileSync(file('calls'), 'utf8').trim().split('\n').filter(Boolean);
const downRoutes = () => routeStatus().filter((r) => !r.ok).map((r) => `${r.name}: ${r.reason}`);

test.beforeEach(() => {
  resetRoutesForTests();
  plan();
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('each route has its own proxy and cookies, and the other arguments', () => {
  assert.deepEqual(routeStatus().map((r) => r.name), ['main', 'fallback 1', 'fallback 3']);
  assert.deepEqual(baseArgs(0).slice(-3), ['--proxy', 'socks5h://warp:1080', '-4']);
  assert.deepEqual(baseArgs(1).slice(-5), ['--cookies', file('one.txt'), '-4', '--proxy', '']);
  assert.deepEqual(baseArgs(2).slice(-5), ['--cookies', file('three.txt'), '-4', '--proxy', 'http://gluetun:8888']);
  assert.deepEqual(['main', '1', '3', '2'].map(routeNumber), [0, 1, 2, -1]);
});

test('a proxy that fails once is tried again before moving on', async () => {
  plan({ main: ['proxy'] });
  assert.equal((await runYtdlp(['-J'])).route, 0);
  assert.deepEqual(calls(), [MAIN, MAIN]);
  assert.deepEqual(downRoutes(), []);
});

test('a blocked route rests, and the next one is used at once from then on', async () => {
  plan({ main: ['bot'], one: ['rate'] });
  assert.equal((await runYtdlp(['-J'])).route, 2);
  assert.deepEqual(calls(), [MAIN, ONE, THREE]);
  assert.deepEqual(downRoutes(), ['main: bot check', 'fallback 1: rate limit']);
  await runYtdlp(['-J']);
  assert.deepEqual(calls().slice(3), [THREE]);
});

test('a problem with the video itself does not cost the route or try the others', async () => {
  plan({ main: ['age'] });
  await assert.rejects(runYtdlp(['-J']), /confirm your age/);
  assert.deepEqual(calls(), [MAIN]);
  assert.deepEqual(downRoutes(), []);
});

test('with every route down, the one due back first is still asked', async () => {
  plan({ main: ['proxy', 'proxy'], one: ['bot'], three: ['bot'] });
  await assert.rejects(runYtdlp(['-J']), /not a bot/);
  assert.equal(downRoutes().length, 3);
  assert.equal((await runYtdlp(['-J'])).route, 0);
  assert.deepEqual(downRoutes(), ['fallback 1: bot check', 'fallback 3: bot check']);
});

test('searches and channel lists stay on the main route', async () => {
  // Without the account as long as YouTube allows it, also while the account is blocked.
  await runOnMain(['-J']);
  assert.deepEqual(calls(), ['none socks5h://warp:1080']);
  plan({ main: ['bot'] });
  await runYtdlp(['-J']); // now main rests
  plan();
  await runOnMain(['-J']);
  assert.deepEqual(calls(), ['none socks5h://warp:1080']);
  resetRoutesForTests();
  plan({ none: ['bot'] });
  await runOnMain(['-J']);
  await runOnMain(['-J']);
  assert.deepEqual(calls(), ['none socks5h://warp:1080', MAIN, MAIN]);
});

test('video details remember their route, and new links come from another when it goes down', async () => {
  plan({ main: ['bot'] });
  assert.equal((await getInfo('abcdefghijk')).route, 1);
  assert.equal((await getInfo('abcdefghijk')).route, 1);
  assert.equal(calls().length, 2);
  // Details from a fallback do not do when only the main route may be used.
  assert.equal((await getInfo('abcdefghijk', { only: 0 })).route, 0);
  resetRoutesForTests();
  forgetInfo('abcdefghijk', new Error('ProxyError'));
  assert.equal((await getInfo('abcdefghijk')).route, 1);
});

test('the prefetch stops when the main route is blocked and leaves the fallbacks alone', async () => {
  const round = () =>
    runPrefetch({
      lists: ['https://mdblist.com/lists/a/b'],
      config: decodeConfig(''),
      gapMs: 0,
      fetchImpl: async () => ({ ok: true, json: async () => [1, 2, 3].map((id) => ({ id, title: `F${id}`, mediatype: 'movie' })) }),
      find: async (_type, id) => [{ videoId: `prefetch00${id.at(-1)}`, mode: 'sub' }],
      subtitles: async () => ({ srt: 'x' }),
    });
  plan({ main: ['bot'] });
  assert.match((await round()).stopped, /bot check/);
  assert.deepEqual(calls(), [MAIN]);
  assert.match((await round()).stopped, /main YouTube route is down/);
  assert.deepEqual(calls(), [MAIN]);
});

test('new cookies end the rest of a blocked route', async () => {
  const jar = (session) => fs.writeFileSync(file('main.txt'), `.youtube.com\tTRUE\t/\tTRUE\t2000000000\tLOGIN_INFO\t${session}\n`);
  jar('old');
  plan({ main: ['bot'] });
  await runYtdlp(['-J']);
  assert.deepEqual(downRoutes(), ['main: bot check']);
  jar('new');
  assert.deepEqual(downRoutes(), []);
  assert.equal((await runYtdlp(['-J'])).route, 0);
  fs.rmSync(file('main.txt'));
});

test('a route whose session has ended stays down after its rest, until something gets through', async () => {
  plan({ main: ['ended', 'bot'], one: ['bot'] });
  await runYtdlp(['-J']);
  const now = Date.now;
  Date.now = () => now() + 31 * 60000;
  try {
    assert.deepEqual(downRoutes(), ['main: bot check'], 'fallback 1 is tried again, main is not trusted');
    assert.equal(routeStatus()[0].until, undefined);
    plan();
    assert.equal((await runYtdlp(['-J'])).route, 0);
    assert.deepEqual(downRoutes(), []);
  } finally {
    Date.now = now;
  }
});

test('a restart remembers an ended session, until the cookies are new', async () => {
  const jar = (session) => fs.writeFileSync(file('main.txt'), `.youtube.com\tTRUE\t/\tTRUE\t2000000000\tLOGIN_INFO\t${session}\n`);
  jar('secretsession');
  plan({ main: ['ended'] });
  await runYtdlp(['-J']);
  resetRoutesForTests();
  checkRoutes();
  assert.deepEqual(downRoutes(), ['main: bot check']);
  assert.doesNotMatch(fs.readFileSync(file('ended-sessions.json'), 'utf8'), /secretsession/);
  jar('new');
  assert.deepEqual(downRoutes(), []);
  resetRoutesForTests();
  checkRoutes();
  assert.deepEqual(downRoutes(), []);
  fs.rmSync(file('main.txt'));
});

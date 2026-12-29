import test from 'node:test';
import assert from 'node:assert/strict';

process.env.LOG_LEVEL = 'error';
const { createLimiter, titleStage, tmdbGet, TmdbError } = await import('../src/tmdb.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const response = (status, body = {}, headers = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body,
});

test('limiter keeps to its concurrency and rate', async () => {
  const limiter = createLimiter({ concurrency: 2, perSecond: 50 });
  let active = 0;
  let peak = 0;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: 10 }, () =>
      limiter.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await sleep(30);
        active--;
      })
    )
  );
  assert.equal(peak, 2);
  // 10 starts at 50/s need at least ~180ms.
  assert.ok(Date.now() - t0 >= 170, `took ${Date.now() - t0}ms`);
});

test('someone who waits goes ahead of the queue, and still counts towards the rate', async () => {
  const limiter = createLimiter({ concurrency: 2, perSecond: 20 });
  const order = [];
  const rest = Array.from({ length: 6 }, (_, i) => limiter.run(async () => order.push(i)));
  const t0 = Date.now();
  await limiter.run(async () => order.push('now'), { now: true });
  assert.ok(Date.now() - t0 < 40, `took ${Date.now() - t0}ms`);
  await Promise.all(rest);
  assert.ok(order.indexOf('now') <= 1, order.join());
  // Seven starts at 20/s.
  assert.ok(Date.now() - t0 >= 280, `took ${Date.now() - t0}ms`);
});

test('a 429 pauses everyone, then the request is retried', async () => {
  const limiter = createLimiter({ concurrency: 4, perSecond: 1000 });
  let calls = 0;
  const fetchImpl = async () => (++calls === 1 ? response(429, {}, { 'retry-after': '0.2' }) : response(200, { ok: true }));
  const t0 = Date.now();
  const [a, b] = await Promise.all([tmdbGet('/a', {}, 'key', fetchImpl, limiter), sleep(20).then(() => tmdbGet('/b', {}, 'key', fetchImpl, limiter))]);
  assert.deepEqual(a, { ok: true });
  assert.deepEqual(b, { ok: true });
  assert.equal(calls, 3);
  // The second request was held back by the pause too.
  assert.ok(Date.now() - t0 >= 190, `took ${Date.now() - t0}ms`);
});

test('gives up after repeated failures, and does not retry a bad key', async () => {
  const limiter = createLimiter({ concurrency: 4, perSecond: 1000 });
  let calls = 0;
  const failing = async () => {
    calls++;
    return response(503, {}, { 'retry-after': '0.01' });
  };
  await assert.rejects(tmdbGet('/x', {}, 'key', failing, limiter), TmdbError);
  assert.equal(calls, 4);

  calls = 0;
  const unauthorized = async () => {
    calls++;
    return response(401);
  };
  await assert.rejects(tmdbGet('/x', {}, 'key', unauthorized, limiter), /401/);
  assert.equal(calls, 1);
});

test('a title’s age decides how often its trailers are looked up', () => {
  const now = Date.parse('2026-12-29');
  const stage = (data) => titleStage(data, now);
  assert.equal(stage({ tmdbType: 'movie', date: '2026-11-01' }), 'new');
  assert.equal(stage({ tmdbType: 'movie', date: '2027-07-01' }), 'new');
  assert.equal(stage({ tmdbType: 'movie', date: '' }), 'new', 'no date yet');
  assert.equal(stage({ tmdbType: 'movie', date: '2025-12-01' }), 'released');
  assert.equal(stage({ tmdbType: 'movie', date: '2010-07-16' }), 'old');
  assert.equal(stage({ tmdbType: 'tv', date: '2015-01-01', lastAired: '2024-01-01', ended: false }), 'released');
  assert.equal(stage({ tmdbType: 'tv', date: '2015-01-01', lastAired: '2024-01-01', moreToCome: true }), 'new');
  assert.equal(stage({ tmdbType: 'tv', date: '2015-01-01', lastAired: '2026-12-01', ended: true }), 'new', 'the last episode was this month');
  assert.equal(stage({ tmdbType: 'tv', date: '2008-01-20', lastAired: '2013-09-29', ended: true }), 'old');
});

test('after a quiet spell a few requests start at once, then the usual rate', async () => {
  const limiter = createLimiter({ concurrency: 20, perSecond: 20, burst: 4 });
  const begin = Date.now();
  const starts = await Promise.all(Array.from({ length: 6 }, () => limiter.run(async () => Date.now() - begin)));
  assert.ok(starts[3] < 40, `four at once: ${starts}`);
  assert.ok(starts[4] >= 40 && starts[5] >= 90, `then one every 50 ms: ${starts}`);
});

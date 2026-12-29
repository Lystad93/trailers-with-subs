import test from 'node:test';
import assert from 'node:assert/strict';
import './tmp-cache.js';
import { checkRegions, secondsOf, lengthOf, watchableIn, resetRegionsForTests } from '../src/regions.js';
import { isBlocked, isBlockedForViewer } from '../src/blocked.js';

test('allowed and blocked country lists', () => {
  assert.ok(watchableIn(undefined, 'NO'));
  assert.ok(watchableIn({ allowed: ['NO', 'SE'] }, 'SE'));
  assert.ok(!watchableIn({ allowed: ['US', 'CA'] }, 'NO'));
  assert.ok(!watchableIn({ blocked: ['SE'] }, 'SE'));
  assert.ok(watchableIn({ blocked: ['DE'] }, 'NO'));
  assert.ok(watchableIn({ blocked: [] }, 'NO'));
  assert.ok(!watchableIn({ allowed: [] }, 'NO'));
});

test('one request for all videos, once; blocked and missing ones are noted', async () => {
  resetRegionsForTests();
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: new URL(url), opts });
    return { ok: true, status: 200, json: async () => ({ items: [{ id: 'openToAll01', contentDetails: { duration: 'PT2M26S' } }, { id: 'usaOnly0001', contentDetails: { regionRestriction: { allowed: ['US'] } } }, { id: 'swedenOnly1', contentDetails: { regionRestriction: { allowed: ['SE'] } } }, { id: 'norwayOnly1', contentDetails: { regionRestriction: { blocked: ['SE'] } } }] }) };
  };
  const options = { key: 'test-key', viewer: 'NO', server: 'SE', fetchImpl };
  const ids = ['openToAll01', 'usaOnly0001', 'swedenOnly1', 'norwayOnly1', 'removed0001'];
  assert.equal(await checkRegions(ids, options), true);
  assert.deepEqual([lengthOf('openToAll01'), lengthOf('usaOnly0001')], [146, null]);
  assert.deepEqual(['PT1H2M3S', 'PT45S', 'P1D', undefined].map(secondsOf), [3723, 45, null, null]);
  assert.deepEqual(ids.map(isBlocked), [false, true, false, true, true]);
  assert.deepEqual(ids.map(isBlockedForViewer), [false, true, true, false, true]);
  await checkRegions(ids, options);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.searchParams.get('id'), ids.join(','));
  assert.equal(calls[0].opts.headers['x-goog-api-key'], 'test-key');
  assert.ok(!calls[0].url.href.includes('test-key'));
});

test('without a key nothing is asked, and a refused key blocks nothing', async () => {
  resetRegionsForTests();
  let calls = 0;
  const fetchImpl = async () => (calls++, { ok: false, status: 403, json: async () => ({ error: { message: 'API not enabled' } }) });
  assert.equal(await checkRegions(['whatever001'], { key: '', viewer: 'NO', server: 'SE', fetchImpl }), true);
  assert.equal(calls, 0);
  assert.equal(await checkRegions(['whatever001'], { key: 'k', viewer: 'NO', server: 'SE', fetchImpl }), true);
  assert.equal(await checkRegions(['whatever002'], { key: 'k', viewer: 'NO', server: 'SE', fetchImpl }), true);
  assert.equal(calls, 1, 'paused after an error');
  assert.equal(isBlocked('whatever001'), false);
});

test('a slow answer does not hold up the list', async () => {
  resetRegionsForTests();
  const fetchImpl = () => new Promise(() => {});
  assert.equal(await checkRegions(['slowvideo01'], { key: 'k', viewer: 'NO', server: 'SE', fetchImpl, budgetMs: 20 }), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import './tmp-cache.js';
import { borrowCookies, parseCookies, sessionOf, clearBorrowed } from '../src/cookies.js';

const real = path.join(process.env.CACHE_DIR, 'cookies.txt');
const line = (name, value, expires = 2000000000) => ['#HttpOnly_.youtube.com', 'TRUE', '/', 'TRUE', expires, name, value].join('\t');
const put = (file, values) => fs.writeFileSync(file, ['# Netscape HTTP Cookie File', ...Object.entries(values).map(([n, v]) => line(n, v))].join('\n') + '\n');
const get = (file) => Object.fromEntries([...parseCookies(fs.readFileSync(file, 'utf8')).values()].map((c) => [c.name, c.value]));
const START = { LOGIN_INFO: 'session', SIDCC: 'a', PSIDCC: 'a', PREF: 'hl=no' };

test('runs side by side do not undo what YouTube renewed for each other', () => {
  put(real, START);
  const slow = borrowCookies(real);
  const fast = borrowCookies(real);
  put(fast.file, { ...START, SIDCC: 'b', NEW: 'x' });
  fast.giveBack();
  put(slow.file, { ...START, PSIDCC: 'c', PREF: 'hl=en' });
  slow.giveBack();
  assert.deepEqual(get(real), { LOGIN_INFO: 'session', SIDCC: 'b', PSIDCC: 'c', PREF: 'hl=no', NEW: 'x' });
  assert.equal(fs.existsSync(slow.file), false);
});

test('an ended session is reported, and the exported file is left alone', () => {
  put(real, START);
  const run = borrowCookies(real);
  put(run.file, { SIDCC: 'z' });
  assert.deepEqual(run.giveBack(), { ended: true });
  assert.deepEqual(get(real), START);
  // As YouTube does it: some of the sign-in cookies stay.
  const signedIn = { ...START, SAPISID: 's', SID: 's', '__Secure-3PAPISID': 's' };
  put(real, signedIn);
  const partly = borrowCookies(real);
  put(partly.file, { ...START, '__Secure-3PAPISID': 's' });
  assert.deepEqual(partly.giveBack(), { ended: true });
  assert.deepEqual(get(real), signedIn);
});

test('a run that was killed, or that began before the file was replaced, changes nothing', () => {
  put(real, START);
  const killed = borrowCookies(real);
  fs.writeFileSync(killed.file, '');
  killed.giveBack({ keep: false });
  assert.deepEqual(get(real), START);

  const old = borrowCookies(real);
  put(old.file, { ...START, SIDCC: 'old session' });
  put(real, { ...START, LOGIN_INFO: 'other', SIDCC: 'fresh' });
  old.giveBack();
  assert.equal(get(real).SIDCC, 'fresh');
  assert.equal(sessionOf(real), 'other');
});

test('a search gets its country without the account', () => {
  const run = borrowCookies('', 'gl=NO&hl=no');
  assert.deepEqual(get(run.file), { PREF: 'gl=NO&hl=no' });
  run.giveBack();
  put(real, START);
  const signedIn = borrowCookies(real, 'gl=NO');
  assert.equal(get(signedIn.file).PREF, 'gl=NO');
  assert.equal(borrowCookies(''), null);
  assert.equal(borrowCookies('/no/such/file'), null);
  clearBorrowed();
  assert.equal(fs.existsSync(signedIn.file), false);
});

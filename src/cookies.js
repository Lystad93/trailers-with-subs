// Cookie files for yt-dlp.
//
// yt-dlp reads its cookie file at the start and writes the whole file back at the end. Several run
// at once here (video, sound, subtitles, the prefetch), so the last one to finish put back the
// cookies it had started with and undid what YouTube had renewed in the meantime. So each run gets
// a copy, and only what that run changed goes back into the real file.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { env, log } from './env.js';

const HEADER = '# Netscape HTTP Cookie File';
const folder = () => path.join(env.cacheDir, 'cookies-in-use');

// → Map "domain path name" → { line, value, expires }
export function parseCookies(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const [domain, , cookiePath, , expires, name, value] = line.replace(/^#HttpOnly_/, '').split('\t');
    if (value === undefined || domain.startsWith('#')) continue;
    out.set(`${domain} ${cookiePath} ${name}`, { line, name, value, expires: Number(expires) || 0 });
  }
  return out;
}

const read = (file) => parseCookies(fs.readFileSync(file, 'utf8'));
const write = (file, cookies) => fs.writeFileSync(file, `${[HEADER, ...[...cookies.values()].map((c) => c.line)].join('\n')}\n`, { mode: 0o600 });
// YouTube's own sign-in cookie: yt-dlp only counts as signed in with it, and YouTube deletes it
// when the session has ended.
const session = (cookies) => [...cookies.values()].find((c) => c.name === 'LOGIN_INFO')?.value ?? null;

const has = (cookies, name) => [...cookies.values()].some((c) => c.name === name && c.value);

/** Tells one exported session from another; null when the file is missing or not signed in. */
export function sessionOf(file) {
  try {
    return session(read(file));
  } catch {
    return null;
  }
}

export const prefCookie = (pref) => ['.youtube.com', 'TRUE', '/', 'TRUE', '2147483647', 'PREF', pref].join('\t');

/**
 * A copy of the cookie file for one run: { file, giveBack }. Without `source` it holds only `pref`
 * (YouTube's PREF cookie, which sets the country and language of a search). Null when there is nothing to copy.
 * giveBack() puts what YouTube changed into the real file, and says whether it ended the session.
 */
export function borrowCookies(source, pref) {
  let before = new Map();
  if (source) {
    try {
      before = read(source);
    } catch {
      return null; // checkRoutes has warned about it
    }
  } else if (!pref) return null;
  const mine = new Map(before);
  if (pref) {
    for (const [key, c] of mine) if (c.name === 'PREF') mine.delete(key);
    mine.set('pref', { line: prefCookie(pref) });
  }
  const dir = path.join(folder(), randomUUID());
  const file = path.join(dir, path.basename(source || 'search.txt'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  write(file, mine);

  let done = false;
  const giveBack = ({ keep = true } = {}) => {
    if (done) return { ended: false };
    done = true;
    try {
      if (!keep) return { ended: false };
      const after = read(file);
      if (!source || !after.size) return { ended: false };
      // An ended session is not written back: the file stays as it was exported.
      if (['LOGIN_INFO', 'SAPISID', 'SID'].some((name) => has(before, name) && !has(after, name))) return { ended: true };
      const now = read(source);
      if (session(now) !== session(before) && session(now) !== session(after)) return { ended: false }; // replaced meanwhile
      let changed = false;
      for (const [key, c] of after) {
        const old = before.get(key);
        if (c.name === 'PREF' || (old && old.value === c.value && Math.abs(old.expires - c.expires) < 60)) continue;
        now.set(key, c);
        changed = true;
      }
      for (const [key, old] of before) {
        if (old.name === 'PREF' || after.has(key) || now.get(key)?.value !== old.value) continue;
        now.delete(key);
        changed = true;
      }
      if (changed) write(source, now);
    } catch (err) {
      log.warn(`could not keep the cookies YouTube renewed: ${err.message}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return { ended: false };
  };
  return { file, giveBack };
}

/** Copies left behind by a run that was cut off. */
export const clearBorrowed = () => fs.rmSync(folder(), { recursive: true, force: true });

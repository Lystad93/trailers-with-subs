// Runs yt-dlp, over one of several routes to YouTube.
//
// The main route is YTDLP_ARGS and YTDLP_COOKIES. YTDLP_FALLBACK_<n>_PROXY / _COOKIES add others, each
// with an address and a Google account of its own. When YouTube blocks a route, or its proxy is
// down, that route rests and the next one is used. Only playing a trailer moves on to a fallback:
// searches, channel lists and the prefetch ask far more, and would get every account blocked.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { env, log, logThrottled } from './env.js';
import { borrowCookies, clearBorrowed, sessionOf } from './cookies.js';

export const BOT_CHECK = /not a bot|requiring a captcha/i;
export const RATE_LIMITED = /HTTP Error 429|Too Many Requests|has been rate-limited/i;
// The proxy itself failed; YouTube was never reached.
export const PROXY_DOWN = /ProxyError|Socks\w*Error|SocksHTTPS?Connection|Unable to connect to proxy/i;

const MINUTE = 60 * 1000;
const SESSION_ENDED = /cookies are no longer valid/i; // a warning of yt-dlp's
const PROXY_REST_MS = 2 * MINUTE;
const BLOCKED_REST_MS = 30 * MINUTE; // doubled each time in a row, up to:
const BLOCKED_REST_MAX_MS = 6 * 60 * MINUTE;

export const MAIN = 0;

const isProxyArg = (a) => /^--proxy(=|$)/.test(a);
const mainHasProxy = () => env.ytdlpArgs.some(isProxyArg);

const routes = [{ name: 'main' }, ...env.ytdlpFallbacks].map((r) => ({ ...r, ...unused() }));
function unused() {
  return { restUntil: 0, blocks: 0, reason: null, lastError: null, blockedSession: null, wantsCookies: false, sessionEnded: false };
}
const cookiesOf = (number) => (number === MAIN ? env.cookies : routes[number].cookies);

// A blocked route whose cookie file has been replaced may be used again at once.
function noticeNewCookies() {
  for (const [i, route] of routes.entries()) {
    if (!route.wantsCookies) continue;
    const now = sessionOf(cookiesOf(i));
    if (!now || now === route.blockedSession) continue;
    log.info(`YouTube route "${route.name}" has new cookies; trying it again`);
    Object.assign(route, unused());
  }
}

export const hasFallbacks = () => routes.length > 1;

/** For /health: which routes work. Says nothing about addresses or accounts. */
export function routeStatus() {
  noticeNewCookies();
  const now = Date.now();
  return routes.map((r) => ({
    name: r.name,
    // Rested or not, a route whose session YouTube has ended stays blocked until it gets new cookies.
    ...(r.restUntil > now || (r.sessionEnded && r.reason === 'bot check')
      ? { ok: false, reason: r.reason, ...(r.restUntil > now && { until: new Date(r.restUntil).toISOString() }) }
      : { ok: true }),
    ...(r.sessionEnded ? { cookies: 'no longer valid' } : {}),
  }));
}

/** Every route to YouTube is blocked or down, so nothing can be downloaded from it now. */
export const youtubeDown = () => routeStatus().every((r) => !r.ok);

/** The route with this name ("main", "fallback 1", or just "1") → its number; -1 when there is none. */
export function routeNumber(name) {
  return routes.findIndex((r) => r.name === name || r.name === `fallback ${name}`);
}

export function baseArgs(route = MAIN, cookies = cookiesOf(route)) {
  const { proxy } = routes[route];
  const args = ['--no-playlist', '--no-progress'];
  if (env.jsRuntime) args.push('--js-runtimes', env.jsRuntime);
  if (cookies) args.push('--cookies', cookies);
  if (route === MAIN) return [...args, ...env.ytdlpArgs];
  const own = env.ytdlpArgs.filter((a, i, all) => !isProxyArg(a) && all[i - 1] !== '--proxy');
  return [...args, ...own, '--proxy', proxy || '']; // empty = no proxy, whatever the environment says
}

// Which sessions YouTube has ended, as a hash, so that a restart does not have to find out by a trailer that fails.
const endedFile = () => path.join(env.cacheDir, 'ended-sessions.json');
const hashOf = (session) => createHash('sha256').update(String(session)).digest('base64url');
const readEnded = () => {
  try {
    return JSON.parse(fs.readFileSync(endedFile(), 'utf8'));
  } catch {
    return {};
  }
};
function rememberEnded(route) {
  if (!route.blockedSession) return;
  try {
    fs.writeFileSync(endedFile(), JSON.stringify({ ...readEnded(), [route.name]: hashOf(route.blockedSession) }));
  } catch (err) {
    log.debug(`could not note that a YouTube session has ended: ${err.message}`);
  }
}
function restoreEnded() {
  const ended = readEnded();
  for (const [i, route] of routes.entries()) {
    const session = sessionOf(cookiesOf(i));
    if (!session || ended[route.name] !== hashOf(session)) continue;
    Object.assign(route, { sessionEnded: true, wantsCookies: true, blockedSession: session, reason: 'bot check' });
    log.warn(`YouTube route "${route.name}": YouTube has ended the session of its cookies. Export new ones from a private window to ${cookiesOf(i)}`);
  }
}

/**
 * Arguments for one run on a route, with cookies of its own; call finished(stderr, signal) when it is over.
 * account: false leaves the Google account out. pref: see borrowCookies.
 */
export function startRun(route = MAIN, { account = true, pref } = {}) {
  const source = account ? cookiesOf(route) : '';
  const own = borrowCookies(source, pref);
  const finished = (stderr = '', signal = null) => {
    const { ended } = own?.giveBack({ keep: !signal }) ?? {}; // a killed run may have left half a file
    if (!account || !(ended || SESSION_ENDED.test(stderr))) return;
    Object.assign(routes[route], { sessionEnded: true, wantsCookies: true, blockedSession: sessionOf(source) });
    rememberEnded(routes[route]);
    logThrottled(`session-ended-${route}`, 30 * MINUTE, 'warn', `YouTube route "${routes[route].name}": its cookies are no longer valid, because YouTube has ended that session. Export new ones from a private window to ${source}`);
  };
  return { args: baseArgs(route, own?.file ?? source), finished };
}

// allowPartial: a long listing that YouTube cuts short still prints what it got; accept that.
function spawnYtdlp(args, route, { timeoutMs = 60000, allowPartial = false, account, pref } = {}) {
  return new Promise((resolve, reject) => {
    const run = startRun(route, { account, pref });
    const child = spawn(env.ytdlp, [...run.args, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      run.finished();
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      run.finished(stderr, signal);
      if (code === 0 || (allowPartial && stdout.trim().startsWith('{'))) return resolve({ stdout, stderr, route });
      const detail = stderr.trim().split('\n').filter((l) => !/^\s*WARNING:/.test(l)).slice(-2).join(' ');
      const err = new Error(timedOut ? `yt-dlp timed out after ${timeoutMs / 1000}s ${detail}`.trim() : `yt-dlp exited ${code}: ${detail}`);
      err.timedOut = timedOut;
      err.route = route;
      reject(err);
    });
  });
}

// Why a route cannot be used now; null when the error is about the video and not the route.
function routeProblem(err) {
  if (BOT_CHECK.test(err.message)) return 'bot check';
  if (RATE_LIMITED.test(err.message)) return 'rate limit';
  if (PROXY_DOWN.test(err.message)) return 'proxy down';
  return err.timedOut ? 'no answer' : null;
}

/** Lets a route rest when the error says it cannot be used. Without fallbacks there is nothing to gain by it. */
export function noteRouteError(number, err) {
  const problem = routeProblem(err);
  if (!problem || !hasFallbacks()) return false;
  const route = routes[number];
  const blocked = problem === 'bot check' || problem === 'rate limit';
  const rest = blocked ? Math.min(BLOCKED_REST_MS * 2 ** route.blocks, BLOCKED_REST_MAX_MS) : PROXY_REST_MS;
  if (blocked) {
    route.blocks++;
    route.wantsCookies = true;
    route.blockedSession = sessionOf(cookiesOf(number));
  }
  route.restUntil = Date.now() + rest;
  route.reason = problem;
  route.lastError = err;
  const others = routes.filter((r) => r.restUntil <= Date.now()).map((r) => r.name);
  const hint = problem === 'bot check' ? ` ${botCheckCause(number)}.` : '';
  log[others.length ? 'warn' : 'error'](
    `YouTube route "${route.name}" is DOWN (${problem}); not used for ${Math.round(rest / MINUTE)} minutes.${hint} ` +
      (others.length ? `Still working: ${others.join(', ')}` : 'No route is left, so new trailers cannot be fetched')
  );
  return true;
}

// What a bot check comes from, as far as it can be told.
function botCheckCause(number) {
  if (!cookiesOf(number)) return 'It has no cookies';
  if (routes[number].sessionEnded) return 'Its cookies are no longer valid: export new ones';
  if (!sessionOf(cookiesOf(number))) return 'Its cookie file has no signed-in YouTube session: export new ones';
  return 'YouTube did not end the session of its cookies, so it is the address or the account that is blocked';
}

export function noteRouteWorks(number) {
  const route = routes[number];
  if (!route.reason) return;
  log.info(`YouTube route "${route.name}" works again`);
  Object.assign(route, { restUntil: 0, blocks: 0, reason: null, lastError: null, wantsCookies: route.sessionEnded });
}

// A proxy such as WARP loses its connection now and then, often for a moment: try it twice.
async function runOn(number, args, options) {
  try {
    return await spawnYtdlp(args, number, options);
  } catch (err) {
    const proxied = number === MAIN ? mainHasProxy() : routes[number].proxy;
    if (!proxied || !PROXY_DOWN.test(err.message)) throw err;
    await new Promise((r) => setTimeout(r, env.proxyRetryMs));
    return spawnYtdlp(args, number, options);
  }
}

/**
 * Runs yt-dlp. `only` names one route to use; without it, the first route that works.
 * Resolves to { stdout, stderr, route }: YouTube's download links only work from the address that
 * asked for them, so whatever follows has to use the same route.
 */
export async function runYtdlp(args, { only, ...options } = {}) {
  if (only !== undefined) return runOn(only, args, options);
  noticeNewCookies();
  const all = routes.map((_, i) => i);
  const awake = all.filter((i) => routes[i].restUntil <= Date.now());
  // Every route resting: ask the one due back first, rather than giving up unasked.
  const order = awake.length ? awake : [all.reduce((a, b) => (routes[b].restUntil < routes[a].restUntil ? b : a))];
  for (const [i, number] of order.entries()) {
    try {
      const result = await runOn(number, args, options);
      noteRouteWorks(number);
      return result;
    } catch (err) {
      if (!noteRouteError(number, err) || i === order.length - 1) throw err;
    }
  }
}

let accountNeededUntil = 0;

/**
 * Searches and channel lists: the main route only, and not while that rests. YouTube seldom asks who
 * wants those, so the account is spared and used only for a day after a bot check without it.
 */
export async function runOnMain(args, options) {
  noticeNewCookies();
  const main = routes[MAIN];
  if (env.cookies && Date.now() >= accountNeededUntil) {
    // A block of the route is mostly a block of its account, which is not used here.
    if (main.restUntil > Date.now() && main.reason !== 'bot check') throw main.lastError;
    try {
      return await runOn(MAIN, args, { ...options, account: false });
    } catch (err) {
      if (!BOT_CHECK.test(err.message)) throw err;
      accountNeededUntil = Date.now() + 24 * 60 * MINUTE;
      log.info('YouTube wants a signed-in account for searches and channel lists too; using the main route\'s cookies for a day');
    }
  }
  if (main.restUntil > Date.now()) throw main.lastError;
  return runOn(MAIN, args, options);
}

export function botCheckHint(source) {
  const advice = env.cookies
    ? `on the main route: ${botCheckCause(MAIN)}.`
    : 'give yt-dlp cookies (YTDLP_COOKIES=/data/cookies.txt) or route it through a proxy (e.g. YTDLP_ARGS=--proxy http://warp:1080).';
  logThrottled('yt-bot-check', 10 * MINUTE, 'warn', `YouTube is asking this server to "confirm you're not a bot" (${source}). Datacenter IPs get this often: ${advice}`);
}

/** Says at start-up which routes there are, and warns about a cookie file that cannot work. */
export function checkRoutes() {
  clearBorrowed();
  const files = new Map();
  for (const [i, route] of routes.entries()) {
    const cookies = i === MAIN ? env.cookies : route.cookies;
    if (!cookies) continue;
    try {
      fs.accessSync(cookies, fs.constants.R_OK | fs.constants.W_OK); // yt-dlp writes renewed cookies back
    } catch {
      log.warn(`YouTube route "${route.name}": the cookie file ${cookies} is missing, or this server may not read and write it`);
      continue;
    }
    if (!sessionOf(cookies)) log.warn(`YouTube route "${route.name}": ${cookies} has no signed-in YouTube session (LOGIN_INFO), so its cookies do not help. Export new ones from a private window`);
    if (files.has(cookies)) log.warn(`YouTube routes "${files.get(cookies)}" and "${route.name}" share a cookie file, so both stop when that account is blocked`);
    files.set(cookies, route.name);
  }
  restoreEnded();
  if (hasFallbacks()) log.info(`YouTube routes, in order: ${routes.map((r) => r.name).join(', ')}`);
}

export function resetRoutesForTests() {
  for (const r of routes) Object.assign(r, unused());
  accountNeededUntil = 0;
}

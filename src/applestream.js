// Apple TV trailers without a download: the player gets a small HLS playlist from the addon that names
// one picture and one sound at Apple, and Norwegian subtitles here. Tried in the AIOStreams apps for
// Android TV and macOS on 2026-12-29, also in 4K; a separate subtitle file or Apple's own playlist did not do.
import { env, log } from './env.js';
import { Memo } from './memo.js';
import { isApple, getAppleInfo, forgetAppleInfo, pickApple, appleClock } from './apple.js';
import { norwegianSubtitles } from './media.js';
import { isBlocked, markBlocked } from './blocked.js';
import { parseVtt, cuesToVtt } from './subtitles.js';

const HOUR = 60 * 60 * 1000;
const SLACK_MS = 500;
const kept = new Memo({ max: 200 });

/** Whether a trailer with these settings can be played this way. Text in the picture needs a video of our own. */
export const canStream = (videoId, profile) => isApple(videoId) && profile?.mode === 'sub' && profile.subs === 'soft';

const quoted = (s) => String(s).replace(/["\r\n]/g, '');

function masterOf({ video, audio }, subtitles) {
  const info = [
    `BANDWIDTH=${video.peak || video.rate || 1}`,
    video.rate && `AVERAGE-BANDWIDTH=${video.rate}`,
    `CODECS="${quoted(video.codecs)}"`,
    video.size && `RESOLUTION=${quoted(video.size)}`,
    video.frameRate && `FRAME-RATE=${video.frameRate}`,
    'VIDEO-RANGE=SDR',
    video.hdcp && `HDCP-LEVEL=${quoted(video.hdcp)}`,
    'CLOSED-CAPTIONS=NONE',
    audio && 'AUDIO="a"',
    subtitles && 'SUBTITLES="s"',
  ].filter(Boolean);
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    ...(audio ? [`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",${audio.lang ? `LANGUAGE="${quoted(audio.lang)}",` : ''}NAME="${quoted(audio.name || audio.lang || 'Audio')}",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="${audio.url}"`] : []),
    ...(subtitles ? [`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",LANGUAGE="no",NAME="Norsk",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="${subtitles}"`] : []),
    `#EXT-X-STREAM-INF:${info.join(',')}`,
    video.url,
    '',
  ].join('\n');
}

const subtitlePlaylist = (file, seconds) =>
  ['#EXTM3U', `#EXT-X-TARGETDURATION:${Math.ceil(seconds)}`, '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', `#EXTINF:${seconds.toFixed(3)},`, file, '#EXT-X-ENDLIST', ''].join('\n');

const waitMs = (deps) => deps.subWaitMs ?? env.subWaitMs;

async function pickedFrom(info, profile, { fetchImpl }) {
  const picked = await pickApple(info, { maxHeight: profile.q, codec: profile.codec, fetchImpl });
  if (!picked) throw new Error('no playable formats');
  if (picked.duration > env.maxDuration) throw new Error(`video is ${Math.round(picked.duration)}s, longer than MAX_DURATION`);
  return picked;
}

async function prepare(videoId, profile, deps) {
  const started = Date.now();
  // The wait is counted from here, when play was pressed. As for an MKV: text that takes too long is
  // finished in the background, and the next play has it.
  let timer;
  const late = new Promise((r) => (timer = setTimeout(() => r({ how: 'not ready yet' }), waitMs(deps))));
  try {
    const info = await (deps.getInfo || getAppleInfo)(videoId);
    const subtitles = async () => {
      if (info.burned) return { how: 'Norwegian text is in the picture already' };
      const text = await norwegianSubtitles(videoId, info, profile.auto, deps);
      return { how: text.how, vtt: text.srt ? cuesToVtt(parseVtt(text.srt), await appleClock(info, { fetchImpl: deps.fetchImpl })) : null };
    };
    // Together: the text is what takes long.
    const [picked, { vtt = null, how }] = await Promise.all([pickedFrom(info, profile, deps), Promise.race([subtitles(), late])]);
    log[vtt || info.burned ? 'info' : 'warn'](`${videoId}: played straight from Apple TV in ${picked.streams.video.size} ${picked.streams.video.codecs}, ${vtt ? `subtitles: ${how}` : `without subtitles (${how || 'none could be had'})`} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    return { streams: picked.streams, duration: picked.duration, vtt, burned: Boolean(info.burned) };
  } finally {
    clearTimeout(timer);
  }
}

/** { streams, duration, vtt } for a trailer; vtt is null when there is no Norwegian text (yet). */
export const appleStream = (videoId, profile, deps = {}) =>
  kept.wrap(`${videoId}.${profile.q}.${profile.codec}.${profile.auto}`, (v) => (v.vtt || v.burned ? HOUR : 1000), () => prepare(videoId, profile, deps));

export const resetStreamsForTests = () => kept.store.clear();

/**
 * Answers for `<sig>.m3u8`, `<sig>.sub.m3u8` and `<sig>.vtt`; `kind` is what follows the signature.
 * When Apple's trailer cannot be played, the player is sent to `alternative()`, if there is one.
 */
export async function handleStream(req, res, videoId, profile, { sig, kind, alternative, ...deps }) {
  const send = (status, type, body) => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  const another = async () => (kind === 'm3u8' && (await alternative?.().catch(() => null))) || null;
  const elsewhere = async (location) => {
    location ??= await another();
    if (!location) return false;
    log.info(`${videoId}: cannot be played now; playing another trailer of the title instead`);
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  };
  if (isBlocked(videoId) && (await elsewhere())) return;
  let stream;
  try {
    const work = appleStream(videoId, profile, deps);
    // Done by then, with or without text, unless Apple itself is slow. Then whichever is first: this or another.
    let timer;
    const slow = new Promise((r) => (timer = setTimeout(r, waitMs(deps) + SLACK_MS, null)));
    stream = await Promise.race([work, slow]).finally(() => clearTimeout(timer));
    if (!stream) {
      log.warn(`${videoId}: no answer from Apple TV in ${((waitMs(deps) + SLACK_MS) / 1000).toFixed(1)}s`);
      const first = await Promise.race([work, another().then((location) => (location ? { location } : work))]);
      if (first.location) {
        work.catch(() => {});
        return void (await elsewhere(first.location));
      }
      stream = first;
    }
  } catch (err) {
    log.error(`${videoId}: cannot be played from Apple TV: ${err.message}`);
    forgetAppleInfo(videoId);
    await markBlocked(videoId, `the Apple TV trailer failed (${err.message.slice(0, 200)})`, { ms: HOUR });
    if (await elsewhere()) return;
    return send(502, 'text/plain; charset=utf-8', `Could not prepare trailer: ${err.message}`);
  }
  const HLS = 'application/vnd.apple.mpegurl';
  if (kind === 'm3u8') return send(200, HLS, masterOf(stream.streams, stream.vtt && `${sig}.sub.m3u8`));
  if (!stream.vtt) return send(404, 'text/plain; charset=utf-8', 'No subtitles');
  if (kind === 'sub.m3u8') return send(200, HLS, subtitlePlaylist(`${sig}.vtt`, stream.duration));
  return send(200, 'text/vtt; charset=utf-8', stream.vtt);
}

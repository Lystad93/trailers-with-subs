// Writes the static test addon in this folder. Not part of the trailer addon: it only answers which kinds
// of subtitles the AIOStreams app shows on a trailer. Run: node player-test/build.mjs
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const BASE = 'https://raw.githubusercontent.com/Lystad93/trailers-with-subs/refs/heads/claude/project-thread-1kppus/player-test';
const CDN = 'https://vod-ap-aoc.tv.apple.com/itunes-assets';

// Severance, "Welcome Back: Season 2" (156 s), read from Apple TV on 2026-12-29.
const APPLE = 'https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8?cc=NO&svcId=tvs.vds.4079&a=1848252368&isExternal=true&brandId=tvs.sbd.4000&id=1555089217&l=en-GB&aec=UHD';
const VIDEO = `${CDN}/VideoPreview211/v4/14/b1/02/14b102e9-3196-37f2-c07b-bb22cdd61e5d/P1555089217_A1848252368_video_gr290_sdr_1918x802_-.m3u8`;
const AUDIO = `${CDN}/VideoPreview211/v4/b6/fb/a9/b6fba946-dc19-8f06-24ce-e6611b2c27ad/P1555089217_A1848252368_audio_en_gr160_mp4a-40-2.m3u8`;
const NORWEGIAN = `${CDN}/VideoPreview221/v4/d9/8f/d4/d98fd428-4334-5767-2c2a-57abc4e14ffc/P1555089217_A1848252368_no_subtitles_V1.m3u8`;

const HD = { url: VIDEO, info: 'BANDWIDTH=16213975,AVERAGE-BANDWIDTH=9983084,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1918x802,FRAME-RATE=23.976,VIDEO-RANGE=SDR' };
const UHD = {
  url: `${CDN}/VideoPreview221/v4/83/8d/0d/838d0d8f-0e2e-87c7-8750-51e8c660ae35/P1555089217_A1848252368_video_gr598_sdr_3840x1606_-.m3u8`,
  info: 'BANDWIDTH=29952042,AVERAGE-BANDWIDTH=20323118,CODECS="hvc1.2.20000000.H150.B0,mp4a.40.2",RESOLUTION=3840x1606,FRAME-RATE=23.976,VIDEO-RANGE=SDR,HDCP-LEVEL=TYPE-1',
};

const master = (subtitles, video = HD) => [
  '#EXTM3U',
  '#EXT-X-VERSION:7',
  '#EXT-X-INDEPENDENT-SEGMENTS',
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",NAME="English",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="${AUDIO}"`,
  ...(subtitles ? [`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",LANGUAGE="no",NAME="Norsk",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="${subtitles}"`] : []),
  `#EXT-X-STREAM-INF:${video.info},CLOSED-CAPTIONS=NONE,AUDIO="a"${subtitles ? ',SUBTITLES="s"' : ''}`,
  video.url,
  '',
].join('\n');

const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const time = (s) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000`;
const cues = (text) => Array.from({ length: 31 }, (_, i) => `${time(i * 5)} --> ${time(i * 5 + 4)}\n${text} ${clock(i * 5)}\n`).join('\n');

const id = 'subtest1';
const preview = {
  id,
  type: 'movie',
  name: 'Subtitle test',
  description: 'Play each trailer and note whether Norwegian subtitles show.',
};
const separate = { id: 'no', lang: 'nor', url: `${BASE}/separate.vtt` };
const meta = {
  ...preview,
  trailerStreams: [
    { title: '1: Separate subtitle file', url: `${BASE}/plain.m3u8`, subtitles: [separate] },
    { title: '2: Apple stream as it is', url: APPLE },
    { title: '3: Apple stream, Norwegian preselected', url: `${BASE}/norwegian.m3u8` },
    { title: '4: Apple video with our own subtitles', url: `${BASE}/own.m3u8` },
    { title: '5: Apple 4K with our own subtitles', url: `${BASE}/own-4k.m3u8` },
  ],
};
const manifest = {
  id: 'no.lystad93.subtitle-test',
  version: '1.0.0',
  name: 'Subtitle test',
  description: 'One made-up title whose trailers carry subtitles in five ways. Remove it after the test.',
  types: ['movie'],
  idPrefixes: ['subtest'],
  resources: ['catalog', { name: 'meta', types: ['movie'], idPrefixes: ['subtest'] }],
  catalogs: [{ type: 'movie', id: 'subtitle-test', name: 'Subtitle test' }],
};

const write = (file, data) => {
  const to = path.join(here, file);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`);
};
write('manifest.json', manifest);
write('catalog/movie/subtitle-test.json', { metas: [preview] });
write(`meta/movie/${id}.json`, { meta });
write('plain.m3u8', master(false));
write('norwegian.m3u8', master(NORWEGIAN));
write('separate.vtt', `WEBVTT\n\n${cues('SEPARAT TEKSTFIL')}`);
// Apple's video starts at 10 s on its own clock, so ours has to say that its zero is there.
write('own.vtt', `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n${cues('VÅR EGEN TEKST')}`);
write('own-subtitles.m3u8', ['#EXTM3U', '#EXT-X-TARGETDURATION:156', '#EXT-X-VERSION:4', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXTINF:156.156,', `${BASE}/own.vtt`, '#EXT-X-ENDLIST', ''].join('\n'));
write('own.m3u8', master(`${BASE}/own-subtitles.m3u8`));
write('own-4k.m3u8', master(`${BASE}/own-subtitles.m3u8`, UHD));

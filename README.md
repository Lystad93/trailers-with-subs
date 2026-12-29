# 🇳🇴 Norske trailere: trailers with Norwegian subtitles for AIOMetadata

A self-hosted trailer addon for [AIOMetadata](https://github.com/cedya77/aiometadata)'s
**Trailers → "A trailer addon"** setting. For every movie and series it offers:

- **Norwegian cinema trailers.** The trailers Norwegian distributors and cinemas publish on YouTube
  (SF Studios, Nordisk Film, UIP, Disney, Warner, Norsk Filmdistribusjon, Filmweb and others). They
  already have Norwegian text in the picture, or Norwegian voices ("norsk tale"), so they are
  copied as they are and start fastest. Trailers TMDB lists as Norwegian are added, and when there
  is nothing Norwegian at all the addon can search YouTube for a dub.
- **Danish or Swedish cinema trailers** when there is no Norwegian one: Danish first, then Swedish,
  from their distributors' channels, with Danish or Swedish text in the picture.
- **English trailers with Norwegian subtitles.** Non-English films also get their original-language trailer subtitled.
  The subtitles are picked best first:
  1. Norwegian subtitles a person made (`nb` / `no` / `nn`)
  2. Human-made English subtitles, translated to Norwegian. The addon uses Gemini or LibreTranslate
     when one is set up (recommended, see `GEMINI_API_KEY`), otherwise YouTube's own translation
  3. The auto-generated captions, translated the same way (can be turned off)

- **Apple TV trailers**, tried before the English YouTube ones. Apple's own films and series have
  human-made Norwegian subtitles on their trailers, so nothing has to be translated. See
  [Apple TV](#apple-tv).

YouTube trailers are fetched in the **best quality YouTube has**: separate video and audio streams up to
4K, not the 360p combined file.

## Why the subtitles are inside the video

*(YouTube and Plex trailers. Apple's are played without a file: see [Apple TV](#apple-tv).)*

AIOMetadata keeps only a trailer's `title` and its `url` (or YouTube id). Any subtitle
list an addon sends is dropped, and a player's YouTube playback cannot be told to show
Norwegian captions. So the addon serves the video itself:

```
AIOMetadata ──/stream/movie/tt…json──▶ addon ──TMDB──▶ which trailers exist
player ──/play/<id>/<profile>/<sig>.mkv──▶ addon ──yt-dlp──▶ best video + audio   ┐ at the same time
                                             ├─ Norwegian subtitles (translated)  ┘
                                             └─ffmpeg──▶ MKV, copied without re-encoding
```

- **Subtitle track** (default): YouTube's video and audio are copied as they are into an MKV, next to a
  Norwegian subtitle track marked *default* with the language `nor`. Nothing is re-encoded, so the
  server does very little work and the picture is YouTube's own. The player has to show the track:
  the AIOStreams app picks it by your subtitle language, and Stremio and most players follow the default flag.
- **Burned in**: the text becomes part of the picture, for players that ignore subtitle tracks. The
  whole video is re-encoded with x264 (CRF 20, capped at 1080p by default), which is slow on a small server.

The download starts as soon as YouTube has answered, while the subtitles are fetched and
translated. A copy is normally complete a few seconds later and is served as a finished, seekable
file; a slow one is streamed while it is written. Subtitles get `SUB_WAIT_MS` (10 seconds) to
arrive. If they are later than that, the trailer starts without them, they are finished in the
background, and the next play has them. Finished trailers are served from the disk cache.

## Where the Norwegian trailers come from

The addon keeps a list of the videos on the Norwegian distributors' YouTube channels in
`channels.json` in the cache folder. It fetches each channel's whole list the first time and once
a week, and only the newest videos every 12 hours in between. A film is matched against that
list by its Norwegian, English and original title, without asking YouTube anything: the video
title has to be the film's name plus trailer wording ("Frost 2 | Offisiell trailer | På kino 25.
desember"), and the video has to be from around the film's release, which keeps remakes apart.
Ten-second spots, featurettes and clips are left out. `/health` shows how many videos are listed.

Danish and Swedish distributors' channels (Nordisk Film, SF Studios, UIP, Sony, Scanbox, Disney,
Noble, Njutafilms, Folkets Bio, Filmsiden, Bio.se) are listed the same way and matched by the
film's Danish or Swedish title too. They are only offered when there is no Norwegian trailer:
Danish if there is one, otherwise Swedish. Trailers with Danish or Swedish voices are left out.

Add channels of your own with `CHANNELS_EXTRA` (channel ids or @handles, comma separated).

## Apple TV

Wikidata links IMDb ids to Apple TV pages; the addon fetches that list once a day. The page lists the title's
trailers, and the addon reads each one's playlist and looks at its subtitle tracks:

1. Norwegian (`nb` or `no`): that track is used as it is. No translation.
2. Only English: it is translated like YouTube's, when a translator is set up.
3. Neither: captions are made from Apple's sound (see [Captions for trailers without any](#captions-for-trailers-without-any))
   when that is on and the trailer is in English. The sound is a separate file of about 3 MB, so this is the quickest source
   for it. It is fetched once per trailer. Without captions, the title uses YouTube as before.

Wikidata lacks most new films, so a film it has no Apple id for is looked up by name in Apple's public iTunes search. The
year and the director or an actor have to fit. iTunes allows about 20 searches a minute, so films wait in
line. The one asked about last goes first, and the others are ready the next time they are asked about. Answers are kept for days.

The picture is H.264 up to 1080p with stereo AAC sound; with *Video codec* set to `vp9` or `any` and a higher
resolution, Apple's 4K HEVC (SDR) is used. Spots under 45 seconds and featurettes are left out, and teasers when there is a full trailer.
Apple TV needs no account, cookies or proxy. Encrypted playlists are refused. When a trailer fails, the player is sent to
the title's next one, and that Apple trailer is not listed for an hour. When Apple refuses or fails
repeatedly, it is not asked for 10 minutes and YouTube is used.

Norway has its own version of some trailers, with Norwegian text in the picture (Top Gun: Maverick, Barbie and Oppenheimer among them).
Those are listed as "🇳🇴" and get no text from the addon. Apple does not say which they are; what gives them away
is a program id that neither the title's US page nor its Swedish one has. A trailer that is the same file in Sweden does not count: The Aviator has Finnish text in both.
The US version is then used, which has none. That was right for all 14 films tried in December 2026. This is only looked at when `VIEWER_COUNTRY` is `NO`. When the
US version is in 4K and the Norwegian one is not, both are listed, and the 4K one goes first once its text is ready.

In practice this helps with Apple's own films and series. Of 15 titles checked in December 2026, all five Apple
originals had Norwegian subtitles, and none of the others had any.

**Nothing is downloaded to the server.** The link is a small HLS playlist (`/play/….m3u8`) that names one picture and
one sound at Apple, and Norwegian subtitles that the addon serves itself, so they are the only choice and come on by
default. The player fetches the video from Apple: about 10 Mbit/s in 1080p and 20 Mbit/s in 4K, without filling the
server's disk or using its bandwidth. If the subtitles are not ready within `SUB_WAIT_MS`, counted from
when play is pressed, the trailer starts without them and the next play has them. A play goes ahead of the
lookups for the trailer lists, and when Apple does not answer in that time, another trailer of the title is played. Tried in the AIOStreams apps for Android TV and macOS; other players are not tested. Turn
*Play Apple TV trailers straight from Apple* off, or choose burned-in subtitles, to get an MKV from the server instead
(around 200 MB for a trailer in 1080p, 400 MB in 4K).

Test it on your server, without using YouTube (add `4k` for the 4K picture, or `mkv` to build a file):

```bash
docker exec -u node trailers-with-subs node src/selftest.js tt11280740
```

Turn it off with `APPLE_TRAILERS=0`. The way to the trailers was learned from
[trailers-ng](https://github.com/skoruppa/trailers-ng) and [TrailerDock](https://github.com/mclgoerg/trailerdock) (both MIT).

## 4K

On by default: it needs *Max resolution* 2160 and *Video codec* `vp9` or `any`. With *Show first* at its default, a title's trailers are then
listed like this:

1. One 4K trailer that gets Norwegian subtitles, from Apple TV, else YouTube.
2. Norwegian trailers. They are left out once the 4K trailer's subtitles are ready, and stay until then, since they always
   have their text.
3. The other subtitled trailers, quickest source first: Apple TV, Plex, YouTube.

While YouTube refuses the server, its trailers are left out when Apple TV or Plex has one. Recaps, seasons that neither has, and titles that neither has are still listed, as *uten tekst*: the app plays them straight from YouTube, over your own connection. They get text again as soon as the server reaches YouTube. A YouTube trailer is not put first then, nor is one known to have no text. When the 4K trailer cannot be played, the
player is sent to another of the title's trailers. Apple's 4K takes no room on the server. YouTube's goes through it as a file,
and `CACHE_MAX_GB` limits those. Plex has nothing above 1080p. Of the 57 titles on a list of new films in December 2026,
23 had an Apple trailer (7 in 4K).

## Series

A series has trailers for its seasons, listed as *S02 · Trailer · 4K · 🇳🇴*. The newest season comes first, apart from the
4K trailer above. When there are more trailers than the setting allows, every season
gets one before any gets a second. The rest of the seasons' trailers follow below, up to 16 more, with recaps last, as
*Oppsummering*; they are rare. The seasons come from Apple TV (its own series), Plex (the five newest seasons) and TMDB's
YouTube videos (the eight newest).

## Plex

Plex's public catalogue has trailers as 1080p MP4 files, for nearly every well-known title (12 of 12 checked in
December 2026). The addon matches the title on its IMDb id and asks with an anonymous token: no account, cookies or proxy.
These files have no subtitles, so a Plex trailer is played **without Norwegian text** and is marked "uten tekst".
It is therefore only used when nothing better can be had:

- the title has no trailer on YouTube, only Shorts, or only trailers known to have no captions
- every route to YouTube is blocked or down

It is not listed when there is a Norwegian, Danish or Swedish trailer: AIOStreams and Nuvio put the addon's own links
before YouTube's, so the one without text would play first. While YouTube
is down, a YouTube link that is already in the player is sent on to the title's Apple TV or Plex trailer
instead of failing.

Teasers are only used when there is no full trailer; spots under 45 seconds and "looks" are left out.
Test it on your server with `docker exec -u node trailers-with-subs node src/selftest.js tt15398776 plex`, which
should end with "built WITHOUT subtitles". Turn it off with `PLEX_TRAILERS=0`. The way to the trailers was learned from
[trailers-ng](https://github.com/skoruppa/trailers-ng) (MIT).

## The order, and YouTube Shorts

1. Norwegian trailers; if there are none, Danish; if there are none, Swedish
2. English (or original-language) trailers with Norwegian subtitles: Apple TV's first, then Plex's in the cases above, then YouTube's
3. Shorts, only for a group that has nothing else

The same trailer from two sources is listed once, from the first of them: two with the same language and
the same length to the second. YouTube's lengths are only known with a `YOUTUBE_API_KEY`.
Each trailer also has a description and a picture, for apps that show them.

TMDB also lists ads as trailers ("Tickets On Sale Now"). When a title has an English video that is called a trailer, only
the English ones called trailer or teaser are used.

TMDB lists YouTube Shorts (upright phone videos) among a film's trailers. On a TV they are a narrow
strip and they seldom have captions, so a Short is only listed when its group has no ordinary
trailer, and then last, marked "Short". The addon asks YouTube which videos are Shorts
(`youtube.com/shorts/<id>` redirects for ordinary videos), keeps the answers in `shorts.json`, and
also remembers any video that turned out upright when it was played. Turn the asking off with
`SHORTS_CHECK=0`.

## Which apps this works in

- **AIOStreams app (Android TV, desktop, web)**: plays the addon's links with its own player and
  lists them first. Set *Norwegian* as a subtitle language and the subtitle mode to *Smart* or
  *Always* in the app's playback settings.
- **Stremio**: plays the links; the subtitle track is on by default.
- **Nuvio**: only the Norwegian trailers. Nuvio reads YouTube ids and plays them with its own
  YouTube player, so it gets the Norwegian cinema trailers but never opens the addon's own links
  (the English trailers with translated subtitles).

## Quick start (Docker)

A ready-built image for amd64 and arm64 is published at `ghcr.io/lystad93/trailers-with-subs`
(`:latest` for the stable version, `:beta` for changes being tried out).

Download [`docker-compose.yml`](docker-compose.yml) into an empty folder and edit it. At minimum, set
`BASE_URL` to the address AIOMetadata and your players use to reach this server. Then start it:

```bash
docker compose up -d
```

To update later:

```bash
docker compose pull && docker compose up -d
```

Open `http://<server>:7000/configure`, choose your settings and copy the manifest URL.

In AIOMetadata's `/configure` page, set **Trailers** to **A trailer addon**, paste the URL, save,
and reinstall AIOMetadata in your client.

You need a free TMDB API key (themoviedb.org → Settings → API). Put it in `TMDB_API_KEY` on
the server, or in the settings page (it is then stored in the manifest URL).

### With Viren070's docker-compose-template

Ready-made files are in [`deploy/docker-compose-template`](deploy/docker-compose-template). They use
Traefik and Authelia, and use the published image, which also runs on ARM (Oracle Ampere).
The steps are in that folder's README.

### Without Docker

You need Node.js 20+, ffmpeg (with libass), ffprobe and yt-dlp (`pip install "yt-dlp[default]"`).

```bash
TMDB_API_KEY=… BASE_URL=http://192.168.1.10:7000 npm start
```

## Settings (per user, in the manifest URL)

| Setting | Default | |
|---|---|---|
| Norwegian trailers | on | Norwegian cinema trailers and dubbed trailers |
| Play Norwegian trailers straight from YouTube | on | They go out as YouTube ids, so the app fetches them itself and nothing is downloaded; they also work in Nuvio. Off = the server fetches them in the best quality |
| Keep their place in the list (AIOStreams only) | on | AIOStreams moves YouTube links below all other trailers. On = they are written as `https://www.youtube.com:443/…`, which it leaves in place. Other apps may not play them: turn it off for those, such as Nuvio |
| Use Norwegian distributors' and cinemas' YouTube channels | on | Off = only the Norwegian trailers TMDB lists |
| Danish or Swedish cinema trailers when there is no Norwegian one | on | Danish first, then Swedish |
| English trailers with Norwegian subtitles | on | |
| Max per group | 8 / 8 | At most 4 of the subtitled ones are from Apple TV |
| Show first | 4K with Norwegian subtitles | What comes first: a 4K trailer that gets Norwegian subtitles, then Norwegian trailers (`uhd`); Norwegian trailers (`no`); or subtitled ones (`sub`). The first trailer is what the *Trailer* button plays. See [4K](#4k) |
| Find Norwegian dubs on YouTube | animation & family | `off`, `family` or `all`. Only used when no Norwegian trailer is known. Searches are rate-limited and cached for 7 days |
| How subtitles are shown | subtitle track | `soft` (a subtitle track, no re-encoding) or `burn` (burned into the picture, slow) |
| Allow YouTube's translated / auto subtitles | on | Off = only Norwegian subtitles made by a person |
| Max resolution | 2160 | 480 to 2160 |
| Video codec | best available | `h264` plays everywhere (YouTube has it up to 1080p); `vp9` = VP9 up to 4K and never AV1, for players without an AV1 decoder such as the NVIDIA Shield; `any` = the same, but AV1 rather than less than 1080p |
| Play Apple TV trailers straight from Apple | on | A playlist instead of a file on the server, see [Apple TV](#apple-tv). Off = an MKV |
| Also list the original video (YouTube link) | off | An extra entry that opens the video in YouTube or the app's YouTube player, without added text. Trailers the addon fetches from YouTube and adds text to are listed either way |

## Server environment

| Variable | Default | |
|---|---|---|
| `BASE_URL` | from the request | Public URL used in play links |
| `PORT` | `7000` | |
| `TMDB_API_KEY` | – | v3 key or v4 read token |
| `YOUTUBE_API_KEY` | – | Free Google Cloud key with *YouTube Data API v3* enabled. Lets the addon see which countries a trailer can be watched in before it is offered; one request covers all of a title's trailers |
| `VIEWER_COUNTRY` / `SERVER_COUNTRY` | `NO` / same as the viewer's | For the check above: direct YouTube links must work in the first, trailers the addon downloads in the second (two-letter codes). The server's country is where its main route to YouTube comes out: `curl -s https://www.cloudflare.com/cdn-cgi/trace` shows it as `loc=` |
| `APPLE_TRAILERS` | `1` | `0` = do not look for trailers on [Apple TV](#apple-tv) |
| `PLEX_TRAILERS` | `1` | `0` = do not use trailers from [Plex](#plex) |
| `CACHE_DIR` | `/data/cache` | Finished trailers |
| `CACHE_MAX_GB` | `10` | Least recently watched files are removed first |
| `MAX_JOBS` | `2` | Trailers prepared at the same time |
| `CHANNELS_EXTRA` | – | More YouTube channels with Norwegian trailers: channel ids (`UC…`) or `@handles`, comma separated |
| `CHANNEL_REFRESH_HOURS` | `12` | How often the channels' newest videos are fetched |
| `CHANNEL_DEPTH` / `CHANNEL_RECENT` | `1500` / `60` | Videos per channel on a full fetch and on a refresh |
| `SUB_WAIT_MS` | `10000` | How long a trailer waits for its subtitles before starting without them (twice as long for burn-in) |
| `FINISH_WAIT_MS` | `3000` | How long the first viewer waits for a copy that is about to finish, to get a seekable file |
| `BURN_MAX_HEIGHT` | `1080` | Highest resolution for burned-in subtitles (re-encoding 4K is slow) |
| `BURN_PRESET` / `BURN_CRF` | `veryfast` / `20` | x264 settings for burned-in subtitles |
| `SUB_FONT` / `SUB_FONT_SIZE` | `DejaVu Sans` / `18` | Burned-in subtitle style (the size is relative to a 288-line canvas) |
| `GEMINI_API_KEY` | – | Translate subtitles with Google Gemini (key from aistudio.google.com; the same key AIOMetadata uses works). Strongly recommended on a VPS: YouTube rate limits its own translations for servers |
| `GEMINI_MODEL` | `gemini-flash-latest` | Gemini model for translation |
| `GEMINI_FALLBACK_MODEL` / `GEMINI_TIMEOUT_MS` | `gemini-3.6-flash,gemini-flash-lite-latest,gemini-3.5-flash-lite` / `20000` | Models asked next, in order, when one has not answered in time or is overloaded (HTTP 429/503). A slow or unknown model is skipped for 6 hours, an overloaded one for 3 minutes. When subtitles are fetched ahead of time, an overloaded main model is asked once more before the next one |
| `GEMINI_FAST_MODEL` | `gemini-flash-lite-latest,gemini-3.5-flash-lite`, or none when `GEMINI_MODEL` is set | Asked first, all at once, while someone waits for a trailer. Subtitles fetched ahead of time use `GEMINI_MODEL` first. Empty turns it off |
| `GEMINI_HEDGE_MS` | `1500` | While someone waits for a trailer, the next model is asked too when none has answered after this long, and the first good answer is used. Costs a few more requests when Gemini is slow. Not used when subtitles are fetched ahead of time |
| `SHORTS_CHECK` | `1` | `0` = do not ask YouTube which videos are Shorts |
| `LIBRETRANSLATE_URL` / `LIBRETRANSLATE_API_KEY` | – | Or translate with a LibreTranslate server, e.g. `http://libretranslate:5000` |
| `YTDLP_COOKIES` | – | Path to a cookies.txt, if YouTube asks you to sign in |
| `YTDLP_ARGS` | – | Extra yt-dlp arguments, e.g. `--extractor-args youtube:player_client=…` |
| `YTDLP_FALLBACK_1_PROXY` / `YTDLP_FALLBACK_1_COOKIES` | – | Another route to YouTube for when the first is blocked, see [Fallback routes](#fallback-routes-to-youtube). Up to `_5_` |
| `YTDLP_AUTO_UPDATE` | `1` | Update yt-dlp each time the container starts |
| `MAX_DURATION` | `600` | Refuse videos longer than this many seconds |
| `STREAM_BUDGET_MS` | `3000` | The longest a trailer lookup takes (AIOMetadata waits 6 s on a title's page, `TRAILER_ADDON_TIMEOUT_MS`). The YouTube search and the Shorts check stop waiting just before it; a title TMDB has not answered for by then gets "try again shortly" (HTTP 503). Either way the lookup finishes in the background and the next request is answered from the cache |
| `PARTIAL_RECHECK_SECONDS` | `60` | How soon AIOMetadata asks again about a title whose lookup was not complete (at least 60), see [How long AIOMetadata keeps an answer](#how-long-aiometadata-keeps-an-answer) |
| `OPEN_RECHECK_SECONDS` / `FINAL_RECHECK_SECONDS` | `600` / `21600` | The same for a complete lookup: while Norwegian text is only possible, and otherwise |
| `PREFETCH_LISTS` | – | MDBList lists, comma separated, whose titles get their subtitles ahead of time, see [Subtitles ahead of time](#subtitles-ahead-of-time) |
| `PREFETCH_MANIFEST` | – | The manifest URL you gave AIOMetadata, so the same trailers are prepared. Only needed when you changed the settings, or when your TMDB key is in that URL |
| `PREFETCH_HOURS` | `6` | Hours between the rounds. The first starts two minutes after start-up |
| `PREFETCH_MAX` / `PREFETCH_GAP_SECONDS` | `60` / `15` | Most trailers asked about per round, and the pause between them |
| `CAPTIONS_ENGINE` | `tinyasr` in the image, else `off` | Speech recognition for trailers without any captions. `off` turns it off. See [Captions for trailers without any](#captions-for-trailers-without-any) |
| `CAPTIONS_THREADS` / `CAPTIONS_TIMEOUT_SECONDS` | `3` / `600` | CPU threads for it, and the longest one trailer may take. Only one trailer is listened to at a time |
| `SEARCH_BUDGET_MS` | `2500` | How long a trailer lookup waits for the YouTube search, within `STREAM_BUDGET_MS` |
| `SEARCH_QUEUE_MAX` | `5` | YouTube searches allowed to wait in line; more are skipped and retried later |
| `SEARCH_REGION` / `SEARCH_LANG` | `NO` / `no` | The dub search asks YouTube as from Norway, in Norwegian, so Norwegian uploads rank higher. Empty = YouTube's default (the server's country, English) |
| `TMDB_RPS` / `TMDB_CONCURRENCY` | `20` / `6` | TMDB request rate and parallelism. TMDB allows ~50/s per IP, shared with AIOMetadata |
| `SECRET` | random, kept in the cache dir | Signs play links so the server can't be used to fetch any YouTube video |

## Subtitles ahead of time

Subtitles are normally fetched and translated when someone presses play. For the titles on lists you
choose, the addon can do it beforehand, so the first play has them:

```bash
PREFETCH_LISTS=https://mdblist.com/lists/<user>/<list>
```

The list must be public; no MDBList key is needed. Every `PREFETCH_HOURS` the addon reads it and gives
each title's first English (or original-language) trailer its Norwegian subtitles. The video itself is
not downloaded. Trailers that already have subtitles are skipped, and ones without any captions are
left alone for three days. Only these lists start this: AIOMetadata's nightly catalog warm-up asks
about every title, and must not cause thousands of translations.

Each trailer costs a few requests to YouTube and one translation. A restart does not start a
new round before it is due. The addon asks about one at a time and
ends the round when YouTube answers with a bot check or a rate limit, or when three in a row fail. The
log has one `prefetch:` line per round, and `/health` shows the last one. To turn it off, empty
`PREFETCH_LISTS` and restart.

## Captions for trailers without any

Some trailers have neither subtitles nor automatic captions on YouTube. The addon can listen to those itself and have Gemini (or LibreTranslate) translate what was said. Voice detection comes first, so music does not turn into made-up text. Gemini gets the title, plot and cast from TMDB, because misheard words are mostly names; the times come from the recognizer and are not changed. It is for English trailers only, one at a time, on three CPU threads. It takes a few seconds per trailer, plus the download of the sound and the translation; when that is longer than `SUB_WAIT_MS`, the first play starts without text and the next one has it. Titles on `PREFETCH_LISTS` have it before that.

The recognizer is [TinyASR](https://github.com/dkaraush/tinyasr) (Apache 2.0). It was compared with Whisper `small.en` ([whisper.cpp](https://github.com/ggml-org/whisper.cpp)) on an Oracle ARM server with 2 threads, on 10 trailers with English captions made by a person (2385 words, December 2026):

| | TinyASR | Whisper small.en |
|---|---|---|
| Wrong words per 100 | 18.5 | 15.6 |
| Timing error, median | 0.10 s | 0.22 s |
| Words where no caption is near | 3 | 3 |
| Seconds per trailer | 5 | 131 |
| Memory | 131 MB | 1014 MB |

To repeat it on a server where the addon runs (`asr/bench`; it uses the addon's settings and cookies, and changes nothing in it):

```bash
docker build -t captions-bench -f asr/bench/Dockerfile https://github.com/Lystad93/trailers-with-subs.git#beta
docker exec trailers-with-subs env | docker run --rm --cpus 2 --env-file /dev/stdin -e LOG_LEVEL=error --volumes-from trailers-with-subs --network container:trailers-with-subs captions-bench
```

Audio, captions and the recognized text (`texts.md`) are kept in `/data/captions-bench`, so a second run asks YouTube for nothing. Delete that folder and the `captions-bench` image afterwards.

## Fallback routes to YouTube

`YTDLP_ARGS` and `YTDLP_COOKIES` are the main route to YouTube. When cookies expire or a proxy goes down,
the addon can move on to another route, each with an address and a cookie file of its own:

```bash
YTDLP_COOKIES=/data/cookies.txt
YTDLP_FALLBACK_1_PROXY=socks5h://warp:1080
YTDLP_FALLBACK_1_COOKIES=/data/cookies-1.txt
```

- Export the cookies the way yt-dlp's [guide](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies) says, or YouTube
  replaces them within hours: sign in in a private window, open `https://www.youtube.com/robots.txt` in that same tab, export, and
  close the window at once. Never open that session again.
- Use a different Google account for each cookie file. YouTube can block all sessions of one account at once.
- `PROXY` can be `direct`, or left out, for the server's own address. The other arguments in `YTDLP_ARGS`
  apply to every route.
- A route YouTube blocks rests for 30 minutes, then twice as long each time it is still blocked, up to
  6 hours. One whose proxy is down rests for 2 minutes. The log says `YouTube route "main" is DOWN` and
  why, and `/health` lists the routes. A replaced cookie file is noticed, and the route is then used again at once.
- The log tells dead cookies from a blocked address: `its cookies are no longer valid` means YouTube has ended
  the session, and only new cookies help. `YouTube did not end the session` means the address or the account is
  blocked for now.
- Searches and channel lists are done without the Google account unless YouTube insists, to spare it.
- Only trailers someone plays use the fallbacks. Searches, channel lists and the subtitle prefetch wait for the
  main route, so they cannot get every account blocked.

Test one route by itself:

```bash
docker exec -u node trailers-with-subs node src/selftest.js <YouTube id> route=1
```

## How long AIOMetadata keeps an answer

| Situation | What AIOMetadata does |
|---|---|
| Catalog page | Waits 1.5 s in all (`TRAILER_ADDON_CATALOG_WAIT_MS`). Titles not answered by then show TMDB's trailer that time. Leave it at the default |
| Title page | Waits up to 6 s (`TRAILER_ADDON_TIMEOUT_MS`) |
| Only direct YouTube links, or an empty list | Kept for 24 hours (`TRAILER_ADDON_TTL`, `TRAILER_ADDON_EMPTY_TTL`) |
| A link with `expire=<unix time>` | The answer is dropped 5 minutes before that time, after 60 s at the earliest |
| An error, such as 503 | Not kept: it asks again next time |

A lookup is incomplete when the YouTube search, the Shorts check or the channel lists were not ready in
time. The addon gives its links an `expire=` time, so AIOMetadata asks again:

- after a minute when the lookup was incomplete (`PARTIAL_RECHECK_SECONDS`). One that found nothing is
  answered with 503 instead.
- after 10 minutes while a trailer says *➡🇳🇴* (`OPEN_RECHECK_SECONDS`)
- after 6 hours otherwise (`FINAL_RECHECK_SECONDS`)

How often the addon itself looks a title up again depends on how likely new trailers are. Until the new answer is
there, the last one is given at once:

| Title | Answer made again | TMDB asked again | Apple TV and Plex asked again |
|---|---|---|---|
| Out within the last 6 months or not out yet; a series with recent or coming episodes | 1 hour | 3 hours | 1 day |
| Older than that | 6 hours | 1 day | 7 days |
| A film over 2 years old; a series that has ended | 1 day | 7 days | 30 days |

Direct YouTube links and empty lists cannot carry a time. The best setup is to let AIOMetadata ask often and
the addon decide. Set this in **AIOMetadata's** environment, or in its dashboard under Cache (60 is the
lowest it accepts):

```bash
TRAILER_ADDON_TTL=60
TRAILER_ADDON_EMPTY_TTL=60
```

The addon then keeps the answers itself:

- A finished answer is given as it is for an hour, or until something about its videos changes: subtitles
  fetched, no captions, blocked in your country.
- An unfinished one is looked up again after 20 seconds.
- When a new lookup takes more than 0.3 s, the title's last finished answer is given meanwhile. Those are
  kept for a week, on disk, so a restart does not empty the catalog pages.

This causes no extra YouTube traffic: searches (kept on disk), the Shorts check and the country check are
remembered per video or film, not per request.

## Troubleshooting

- **"Sign in to confirm you're not a bot"** in the logs. YouTube blocks many datacenter and VPN
  IPs. Run the addon on a home connection, or export YouTube cookies from a browser to
  `./data/cookies.txt` and set `YTDLP_COOKIES=/data/cookies.txt`.
- **`HTTP Error 429` on subtitles.** YouTube rate limits its *translated* subtitles (`no-en`, `no`)
  hard for servers. Set `GEMINI_API_KEY` (or `LIBRETRANSLATE_URL`): the addon then fetches the original
  track, an ordinary request, and translates it itself. Without one it retries, and if YouTube still
  refuses, plays the trailer without subtitles and tries again 10 minutes later.
- **No subtitles on a trailer.** The video has no captions at all (music-only trailers), or you have turned off
  auto-generated subtitles. The trailer still plays. The logs say which track was used. A trailer's
  name says *🇳🇴* only when its subtitles are fetched already, *➡🇳🇴* before anyone
  has asked for them, and *uten tekst* once the video is known to have no captions. AIOMetadata shows the old
  name until it asks again. A title reads like *Trailer 3 · 4K · 🇳🇴 · 2:40 (Plex)*, and a Norwegian distributor's like *🇳🇴 Kinotrailer - Whalefall · 2:14 (20th Century Studios)*: the language is named only when it is
  not English, and the length shows which trailers are the same. A trailer found in two places is listed once, in 4K when one of
  them has it.
- **"This video is available in United States, Canada …"** in the logs. The trailer is limited to other
  countries than the server's. The addon remembers that for three days, offers the title's other trailers
  instead, and sends a player that still has the old link to one of them. When all of them
  are blocked, it searches YouTube for another upload of the trailer with the same film name and year. Only when
  there is none, the old link gives an error (502). With `YOUTUBE_API_KEY` the addon sees it beforehand, so nobody
  has to run into it first.
- **Subtitles are still missing on a later play, and you use Cloudflare.** Cloudflare caches `.mkv` files.
  Before 2.4.1 it could keep a trailer without subtitles for a day. After updating, purge the cache once
  (Cloudflare → Caching → Configuration → *Purge Everything*).
- **No subtitles in the small previews in the AIOStreams app.** The app hides them there. They show when the
  trailer is opened in the player.
- **A trailer is slow to start, or doesn't start.** Build one by hand and read what it says. It
  prints each step, how long it took and what failed:
  ```bash
  docker exec trailers-with-subs node src/selftest.js <YouTube id or link>
  ```
- **The first play has no subtitles, the second has.** The subtitles took longer than `SUB_WAIT_MS`.
- **Subtitles don't show in the AIOStreams app.** Add Norwegian to the app's subtitle languages; with
  the mode *Only forced* or *None* the track is not shown.
- **Which trailers did a title get?** The log lists them each time AIOMetadata asks: the heading,
  and whether it is a YouTube id or served by the addon. No line for a title means AIOMetadata
  answered from its own cache and never asked.
- **Changes don't show up.** AIOMetadata [caches trailer lists](#how-long-aiometadata-keeps-an-answer), per
  manifest URL. Changing any setting gives a new URL and so a fresh start.
- **Lots of requests when AIOMetadata starts.** Its catalog warm-up asks about every title at once. TMDB
  calls are queued and rate limited, and when TMDB still fails the addon answers with an error
  (503), so AIOMetadata asks again later instead of keeping an empty list for a day.

## Development

```bash
npm test
```

The tests cover subtitle clean-up, format and subtitle choice, the TMDB logic, the
HTTP API in the shape AIOMetadata reads, and the whole ffmpeg pipeline: streaming a file that is
still being written, subtitle tracks and burned-in subtitles, slow and refused subtitles, range
requests, and failing on a lost audio track. They use synthetic media instead of YouTube.

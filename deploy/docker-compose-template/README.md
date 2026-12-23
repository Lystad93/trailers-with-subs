# Using Norske trailere with docker-compose-template

For stacks based on [Viren070/docker-compose-template](https://github.com/Viren070/docker-compose-template)
(Traefik + Authelia, files in `/opt/docker`).

1. Copy `apps/trailers-with-subs/` (both `compose.yaml` and `.env`) to `/opt/docker/apps/trailers-with-subs/`.
2. In `/opt/docker/compose.yaml`, add this line to `include:` (alphabetical, before `tuliprox`):
   ```yaml
     - apps/trailers-with-subs/compose.yaml
   ```
3. In `/opt/docker/.env`, add the hostname next to the others, and add `trailers-with-subs` to `COMPOSE_PROFILES`:
   ```bash
   TRAILERS_WITH_SUBS_HOSTNAME=trailers.${DOMAIN}
   ```
4. In `/opt/docker/apps/authelia/compose.yaml`, add the hostname to `TEMPLATE_STREMIO_ADDON_HOSTNAMES`:
   ```yaml
           ${TRAILERS_WITH_SUBS_HOSTNAME},
   ```
   Authelia then requires login for `/configure` but lets AIOMetadata and your players reach
   `/manifest.json`, `/stream/…` and `/play/…`.
5. Put your TMDB key in `apps/trailers-with-subs/.env` (or enter it on the settings page).
6. Start it, and restart Authelia so it picks up the new hostname:
   ```bash
   docker compose --profile trailers-with-subs up -d
   ```
   ```bash
   docker compose --profile authelia up -d --force-recreate authelia
   ```
7. Open `https://trailers.<your domain>/configure`, copy the manifest URL and paste it into
   AIOMetadata → Trailers → *A trailer addon*.

To update to a newer version of the addon later:

```bash
docker compose --profile trailers-with-subs pull && docker compose --profile trailers-with-subs up -d
```

The image is built by GitHub Actions for both amd64 and arm64 (Oracle Ampere), so the server
only downloads it. `:latest` follows the default branch; to try a change from the `beta` branch
first, swap the `image:` line in `compose.yaml` for the commented `:beta` one. Each build is also
tagged with its commit sha, so you can pin `ghcr.io/lystad93/trailers-with-subs:<sha>` to roll back.

## Checking that it works

Build one trailer by hand. It prints each step, how long it took, and what failed:

```bash
docker exec trailers-with-subs node src/selftest.js <YouTube id or link>
```

## YouTube on a VPS

YouTube often answers datacenter IPs (Oracle included) with *"Sign in to confirm you're not a bot"*.
Check with `docker logs trailers-with-subs` after playing a trailer. If you see it:

- **WARP:** add the `warp` profile and set `YTDLP_ARGS=--proxy http://warp:1080` in the app's `.env`.
  yt-dlp then fetches both the video info and the video itself through Cloudflare, so the
  IP-locked YouTube links stay valid.
  If the addon's log says *Host unreachable* now and then, look for `dial tcp [2001:…]: i/o timeout` in
  `docker logs warp`: WARP looks YouTube up itself and picks an IPv6 address that does not answer. `-4` in
  `YTDLP_ARGS` cannot prevent that, and yt-dlp treats `socks5://` as `socks5h://`. Make the proxy use IPv4, in
  the environment of the `warp` container:
  ```yaml
  GOST_ARGS: "-L :1080?dns=1.1.1.1&prefer=ipv4&ttl=1s&retry=3"
  ```
  `ttl=1s` and `retry=3` matter too: without them WARP's proxy tries one address for 5 seconds, and keeps to a
  dead one for as long as the DNS answer lasts.
- **Cookies:** export cookies (Netscape format) from a browser signed in to a throwaway Google
  account to `/opt/docker/data/trailers-with-subs/cookies.txt`, and set `YTDLP_COOKIES=/data/cookies.txt`.
  YouTube replaces the cookies of a session that stays open, and the exported ones then stop working. Sign in
  in a private window, open `youtube.com/robots.txt` in the same tab, export, and close the window without
  signing out. When the bot check comes back, export new ones.

## Tip: let AIOMetadata talk to the addon directly

AIOMetadata and the addon share the Docker network, so in AIOMetadata you can use
`http://trailers-with-subs:7000/<settings>/manifest.json` instead of the public URL. That skips
Traefik for the lookups. The play links still use `BASE_URL`, so your players get the public address.

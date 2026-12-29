# TinyASR, which makes captions for trailers without any. Built on the building machine's own
# processor: compiling for ARM under emulation takes many times longer.
FROM --platform=$BUILDPLATFORM rust:1-slim-bookworm AS asr
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates gcc-aarch64-linux-gnu gcc-x86-64-linux-gnu libc6-dev-arm64-cross libc6-dev-amd64-cross \
 && rm -rf /var/lib/apt/lists/*
COPY asr/build.sh /build.sh
COPY asr/tinyasr-cli /src/tinyasr-cli
RUN sh /build.sh tinyasr

FROM node:22-bookworm-slim

# ffmpeg (with libass for burned-in subtitles), fonts with æøå, and Python for yt-dlp.
# CI passes the ISO week (e.g. 2026-W50) as APT_REFRESH, so the first build of each
# week reinstalls these (and yt-dlp below) with that week's fixes; later builds reuse
# the cached layers.
ARG APT_REFRESH=unset
RUN echo "Packages as of ${APT_REFRESH}" \
 && apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# yt-dlp in its own venv so it can update itself at start-up (YouTube changes often).
ENV YTDLP_VENV=/opt/yt-dlp
RUN python3 -m venv $YTDLP_VENV \
 && $YTDLP_VENV/bin/pip install --no-cache-dir "yt-dlp[default,curl-cffi]" \
 && ln -s $YTDLP_VENV/bin/yt-dlp /usr/local/bin/yt-dlp \
 && chown -R node:node $YTDLP_VENV

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY docker/entrypoint.sh /entrypoint.sh
COPY --from=asr /opt/asr /opt/asr

ENV NODE_ENV=production \
    PORT=7000 \
    CACHE_DIR=/data/cache \
    YTDLP_AUTO_UPDATE=1 \
    CAPTIONS_ENGINE=tinyasr
RUN mkdir -p /data/cache && chown -R node:node /data
VOLUME /data
EXPOSE 7000
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "src/server.js"]

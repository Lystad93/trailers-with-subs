# Compares two speech recognizers on this machine; not part of the addon. See README, "Captions".
FROM rust:1-slim-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends git cmake g++ make curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY asr/build.sh /build.sh
COPY asr/tinyasr-cli /src/tinyasr-cli
COPY asr/whisper-words.cpp /src/
RUN sh /build.sh tinyasr
RUN sh /build.sh whisper

FROM ghcr.io/lystad93/trailers-with-subs:beta
RUN apt-get update && apt-get install -y --no-install-recommends time libgomp1 && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/asr /opt/asr
COPY src ./src
COPY asr/bench ./asr/bench
ENV YTDLP_AUTO_UPDATE=0 LOG_LEVEL=error
HEALTHCHECK NONE
CMD ["node", "asr/bench/compare.js"]

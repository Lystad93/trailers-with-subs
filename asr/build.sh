#!/bin/sh
# Builds one engine and fetches its model into /opt/asr: build.sh tinyasr|whisper
# Everything is pinned and checked, so an image built later is the same.
set -eu
TINYASR=c2e03f26442ab2e4b9e14c3919a85eede2f86d84
WHISPER=v1.9.6
OUT=/opt/asr
mkdir -p $OUT/bin $OUT/models /src
fetch() { curl -fsSL --retry 3 -o "$1" "$2"; }

case "$1" in
tinyasr)
  # Only the code: the whole repository is over 1 GB of models.
  git clone -q --filter=blob:none --no-checkout https://github.com/dkaraush/tinyasr /src/tinyasr
  git -C /src/tinyasr sparse-checkout set --no-cone /src/ /include/ /Cargo.toml /LICENSE /README.md
  git -C /src/tinyasr checkout -q $TINYASR
  # TARGETARCH comes from docker buildx; without it, this machine's own kind.
  case "${TARGETARCH:-$(uname -m)}" in
    arm64 | aarch64) target=aarch64-unknown-linux-gnu; gcc=aarch64-linux-gnu-gcc ;;
    *) target=x86_64-unknown-linux-gnu; gcc=x86_64-linux-gnu-gcc ;;
  esac
  rustup target add $target
  command -v $gcc > /dev/null || gcc=cc
  export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=$gcc CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=$gcc
  (cd /src/tinyasr-cli && cargo build --release --target $target)
  cp /src/tinyasr-cli/target/$target/release/tinyasr-cli $OUT/bin/
  for m in en-ru-uk.tzf silero_vad.onnx; do
    fetch /tmp/$m.gz "https://raw.githubusercontent.com/dkaraush/tinyasr/$TINYASR/models/$m.gz"
    gunzip -c /tmp/$m.gz > $OUT/models/$m
  done
  ;;
whisper)
  git clone -q --depth 1 --branch $WHISPER https://github.com/ggml-org/whisper.cpp /src/whisper.cpp
  # The Oracle ARM machines (Neoverse N1) have these two; without them it is several times slower.
  arch=""
  [ "$(uname -m)" = aarch64 ] && arch="-DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod+fp16"
  cmake -S /src/whisper.cpp -B /src/whisper-build -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=OFF $arch \
    -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=OFF > /dev/null
  cmake --build /src/whisper-build -j 2 --target whisper
  B=/src/whisper-build
  g++ -O2 -std=c++17 -I/src/whisper.cpp/include -I/src/whisper.cpp/ggml/include /src/whisper-words.cpp -o $OUT/bin/whisper-words \
    $B/src/libwhisper.a $B/ggml/src/libggml.a $B/ggml/src/libggml-cpu.a $B/ggml/src/libggml-base.a -fopenmp -lpthread -ldl -lm
  fetch $OUT/models/ggml-small.en.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin
  echo "db8a495a91d927739e50b3fc1cc4c6b8f6c2d022  $OUT/models/ggml-small.en.bin" | sha1sum -c -
  # The voice detector whisper.cpp keeps for its own tests is the real one.
  cp /src/whisper.cpp/models/for-tests-silero-v6.2.0-ggml.bin $OUT/models/ggml-silero-v6.2.0.bin
  ;;
esac

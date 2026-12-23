# The tools that convert and transcribe what people upload. They read files from
# strangers, so they only ever run in a container of this, sealed off (see media.ts).
FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl cmake g++ git make
RUN git clone -q --depth 1 --branch v1.9.6 https://github.com/ggml-org/whisper.cpp /src
# Not tuned to the machine it's built on, so the image also runs elsewhere.
RUN cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF \
      -DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
 && cmake --build /build --target whisper-cli -j 4
# Larger ones hear better, but take minutes for a voice note on a server without a graphics card.
ARG MODEL=ggml-small-q5_1.bin
ARG MODEL_SHA256=ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb
RUN curl -fsSL -o /model.bin "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL" \
 && echo "$MODEL_SHA256  /model.bin" | sha256sum -c

FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgomp1 && rm -rf /var/lib/apt/lists/*
COPY --from=build /build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=build /model.bin /model.bin

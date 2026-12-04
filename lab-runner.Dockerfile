# syntax=docker/dockerfile:1
FROM hashicorp/terraform:1.9.8 AS terraform

FROM debian:trixie-slim AS kotlin
RUN apt-get update && apt-get install -y --no-install-recommends unzip
ADD --checksum=sha256:1ba08a8b45da99339a0601134cc037b54cf85e9bc0edbe76dcbd27c2d684a977 https://github.com/JetBrains/kotlin/releases/download/v2.1.21/kotlin-compiler-2.1.21.zip /tmp/kotlin.zip
RUN unzip -q /tmp/kotlin.zip -d /opt

FROM debian:trixie-slim AS core
RUN apt-get update && apt-get install -y --no-install-recommends gcc g++ libc6-dev python3 default-jdk-headless \
    && rm -rf /var/lib/apt/lists/*
COPY --from=terraform /bin/terraform /usr/local/bin/terraform
COPY --from=kotlin /opt/kotlinc /opt/kotlinc
ENV PATH="/opt/kotlinc/bin:${PATH}"

FROM debian:trixie-slim AS hardware
RUN apt-get update && apt-get install -y --no-install-recommends ngspice kicad \
    && rm -rf /var/lib/apt/lists/*

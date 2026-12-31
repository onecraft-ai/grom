FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

WORKDIR /opt/grom
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY docker/codex/package.json docker/codex/package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && test "$(node_modules/.bin/codex --version)" = "codex-cli 0.174.0"
COPY LICENSE NOTICE ./
ENV PATH="/opt/grom/node_modules/.bin:${PATH}"

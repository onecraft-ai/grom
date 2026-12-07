FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

WORKDIR /opt/grom
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY docker/codex/package.json docker/codex/package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && test "$(node_modules/.bin/codex --version)" = "codex-cli 0.174.0"
COPY LICENSE NOTICE ./
ENV PATH="/opt/grom/node_modules/.bin:${PATH}"

FROM node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

WORKDIR /opt/grom
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY docker/codex/package.json docker/codex/package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && test "$(node_modules/.bin/codex --version)" = "codex-cli 0.174.0"
COPY LICENSE NOTICE ./
ENV PATH="/opt/grom/node_modules/.bin:${PATH}"

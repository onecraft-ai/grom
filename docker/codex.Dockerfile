FROM node:24-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446

WORKDIR /opt/grom
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY docker/codex/package.json docker/codex/package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && test "$(node_modules/.bin/codex --version)" = "codex-cli 0.174.0"
COPY LICENSE NOTICE ./
ENV PATH="/opt/grom/node_modules/.bin:${PATH}"

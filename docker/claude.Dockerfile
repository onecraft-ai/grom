FROM node:24-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446 AS build
WORKDIR /opt/grom
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446

WORKDIR /opt/grom
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY docker/claude/package.json docker/claude/package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && test "$(node -p "require('./node_modules/@anthropic-ai/claude-agent-sdk/package.json').version")" = "0.3.281"
COPY --from=build /opt/grom/dist/engines/claude-output-channel.js ./dist/engines/claude-output-channel.js
COPY --from=build /opt/grom/dist/engines/claude-auth-runner.js ./dist/engines/claude-auth-runner.js
COPY --from=build /opt/grom/dist/engines/claude-auth-status.js ./dist/engines/claude-auth-status.js
COPY --from=build /opt/grom/dist/engines/claude-tool-bridge.js ./dist/engines/claude-tool-bridge.js
COPY --from=build /opt/grom/dist/engines/claude-review-runner.js ./dist/engines/claude-review-runner.js
COPY --from=build /opt/grom/dist/engines/claude-review-entry.js ./dist/engines/claude-review-entry.js

FROM node:24-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446 AS build
WORKDIR /opt/grom
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-trixie-slim@sha256:54f84b4cf8432b21aaffd5d3ce8d41e12cea0d10d33c09d2f3c9879d49d6b446
LABEL org.onecraft-ai.grom.claude-runtime="messages_api"

WORKDIR /opt/grom
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY docker/claude-messages/package.json docker/claude-messages/package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && test "$(node -p "require('./node_modules/@anthropic-ai/sdk/package.json').version")" = "1.16.0"
COPY --from=build /opt/grom/dist/engines/claude-tool-bridge.js ./dist/engines/claude-tool-bridge.js
COPY --from=build /opt/grom/dist/engines/claude-auth-status.js ./dist/engines/claude-auth-status.js
COPY --from=build /opt/grom/dist/engines/claude-messages-runner.js ./dist/engines/claude-messages-runner.js
COPY --from=build /opt/grom/dist/engines/claude-messages-entry.js ./dist/engines/claude-messages-entry.js
COPY --from=build /opt/grom/dist/engines/claude-messages-auth-runner.js ./dist/engines/claude-messages-auth-runner.js
COPY LICENSE NOTICE ./

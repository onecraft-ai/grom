FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
WORKDIR /opt/grom
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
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

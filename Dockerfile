FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS deps
WORKDIR /opt/grom
COPY package.json package-lock.json .npmrc ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM deps AS production-deps
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM build AS runtime-payload
RUN find dist -type f \( \
      -name '*.test.js' -o -name '*.test.d.ts' -o \
      -name '*test-helper.js' -o -name '*test-helper.d.ts' -o \
      -name 'claude-auth-runner.*' -o -name 'claude-messages-auth-runner.*' -o \
      -name 'claude-messages-entry.*' -o -name 'claude-messages-runner.*' -o \
      -name 'claude-output-channel.*' -o -name 'claude-review-entry.*' -o \
      -name 'claude-review-runner.*' -o -name 'claude-tool-bridge.*' -o \
      -name 'fixture-engine.*' -o -name 'review-eval.*' \
    \) -delete

FROM build AS test
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
COPY migrations ./migrations
COPY schemas ./schemas
COPY fixtures ./fixtures
COPY scripts ./scripts
COPY deploy ./deploy
COPY docker ./docker
COPY docs ./docs
COPY .github/workflows/ci.yml ./.github/workflows/ci.yml
COPY .github/workflows/claude-sdk-acceptance.yml ./.github/workflows/claude-sdk-acceptance.yml
COPY .github/workflows/release-images.yml ./.github/workflows/release-images.yml
COPY LICENSE NOTICE ./
COPY AGENTS.md CLAUDE.md CONSTITUTION.md README.md biome.json .dockerignore ./
COPY Dockerfile ./
# The build stage already compiled dist; `npm test` would rerun tsc through `pretest`.
RUN node --test dist/*.test.js dist/**/*.test.js scripts/*.test.mjs
RUN npm run lint
RUN npm run format:check

FROM docker:29.10.1-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25 AS docker-cli

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /opt/grom
COPY --from=production-deps /opt/grom/package.json /opt/grom/package-lock.json /opt/grom/.npmrc ./
COPY --from=production-deps /opt/grom/node_modules ./node_modules
COPY --from=runtime-payload /opt/grom/dist ./dist
COPY LICENSE NOTICE ./
COPY migrations ./migrations
COPY schemas/context-manifest.v1.schema.json ./schemas/context-manifest.v1.schema.json
COPY schemas/context-manifest.v4.schema.json ./schemas/context-manifest.v4.schema.json
COPY schemas/finding-location.v1.schema.json ./schemas/finding-location.v1.schema.json
COPY schemas/grom-config.v1.schema.json ./schemas/grom-config.v1.schema.json
COPY schemas/grom-report.v1.schema.json ./schemas/grom-report.v1.schema.json
COPY schemas/issue-analysis.v1.schema.json ./schemas/issue-analysis.v1.schema.json
COPY schemas/issue-specification.v2.schema.json ./schemas/issue-specification.v2.schema.json
COPY schemas/local-review.v1.schema.json ./schemas/local-review.v1.schema.json
COPY schemas/plan-review.v1.schema.json ./schemas/plan-review.v1.schema.json
COPY schemas/queue-diagnosis.v1.schema.json ./schemas/queue-diagnosis.v1.schema.json
COPY schemas/review.v5.schema.json ./schemas/review.v5.schema.json
# Last, so a version bump does not invalidate the apt and dependency layers above.
LABEL org.opencontainers.image.title="GROM" org.opencontainers.image.version="0.26.1" org.opencontainers.image.source="https://github.com/onecraft-ai/grom" org.opencontainers.image.licenses="Apache-2.0"
USER node
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve"]

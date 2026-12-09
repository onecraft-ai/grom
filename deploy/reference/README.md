# Reference Deployment Runbook

This directory provides a reference Docker Compose deployment for self-hosting GROM.

## Host Layout & Permissions

Use a dedicated host root (for example `/srv/grom`):

- `config/`, `secrets/`, and `state/` directories: mode `0700`
- `.env`, `config/repositories.json`, GitHub App private key (`.pem`), and webhook secret: mode `0600`. `.env` holds the provider API keys; never commit it.
- `GROM_HOST_STATE_PATH` must match inside and outside the coordinator container (for example `/srv/grom/state:/srv/grom/state`) because sibling analysis and provider containers mount snapshot and auth directories using the host path.

## Setup & Verification

1. Copy this directory to `/srv/grom`, create `config`, `secrets`, `state/backups`, and `state/logs` (plus `state/codex-home` / `state/claude-home` only for providers explicitly set to `credential: subscription`).
2. Pull the pinned release images. Starting with `v0.17.0`, the first release published to GHCR, the GitHub Release notes of each version list the digest of each published image (for an unreleased checkout, or a version whose GitHub Release is not published yet, [build the images from source](../../docs/self-hosting.md#building-from-source-or-pre-release-checkout) instead); pull the ones you use explicitly, because the coordinator starts provider containers with `--pull never` and only uses images that are already present locally. Releases after `v0.17.0` also publish the Claude Messages provider image, needed only with `engine.providers.claude.runtime: messages_api`:

   ```sh
   docker pull ghcr.io/onecraft-ai/grom@sha256:<digest>
   docker pull ghcr.io/onecraft-ai/grom-codex@sha256:<digest>
   docker pull ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest>
   ```

3. Copy `.env.example` to `.env`, set `GROM_UID=$(id -u)`, `GROM_GID=$(id -g)`, `DOCKER_GID` (group ID of `/var/run/docker.sock`), `GROM_GITHUB_APP_ID`, `GROM_IMAGE=ghcr.io/onecraft-ai/grom@sha256:<digest>`, and `GROM_CODEX_IMAGE=ghcr.io/onecraft-ai/grom-codex@sha256:<digest>` (provider images must be pinned by digest; tags are rejected). `grom.example.yaml` enables both providers with `credential: api_key`, so also set `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`; `api_key` is the recommended mode for this shared GitHub App deployment. For Claude, the alternative is an operator-controlled Anthropic-compatible gateway: switch Claude to `credential: gateway` and set `ANTHROPIC_BASE_URL` plus a gateway-issued `ANTHROPIC_AUTH_TOKEN`. On the default `agent_sdk` runtime, `ANTHROPIC_CUSTOM_HEADERS` can add gateway-specific headers on top of the token but does not replace it: without a token the startup auth probe fails and `grom serve` leaves Claude out of routing. On the `messages_api` runtime, an `x-api-key` or `authorization` header in `ANTHROPIC_CUSTOM_HEADERS` can replace the token, and `CLAUDE_CODE_OAUTH_TOKEN` does not authenticate it. `credential: subscription` (with `GROM_CODEX_HOME` / `GROM_CLAUDE_HOME`; not available with Claude `runtime: messages_api`) remains an existing option that must be set explicitly, because an omitted `credential` resolves to `api_key`, but here pull request events from collaborators trigger inference against the mounted provider profile; read [`docs/compliance.md`](../../docs/compliance.md) and the provider's current terms before configuring it. Disable an unused provider in `config/grom.yaml`.
4. Optional, Claude provider only. `grom.example.yaml` keeps Claude on the default `agent_sdk` runtime, which needs the `grom-claude` image built locally. With `runtime: messages_api`, skip this step and set `GROM_CLAUDE_IMAGE` to the pinned `ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest>` reference from step 2 instead; `GROM_CLAUDE_IMAGE` must match the configured runtime, and `doctor` reports `claude_runtime_mismatch` when it does not. `grom-claude` is never published as a prebuilt image because it installs the proprietary `@anthropic-ai/claude-agent-sdk` (see `NOTICE`). Point `GROM_CLAUDE_CONTEXT` at an absolute path to a local GROM checkout or at the pinned source commit named in the Release notes, then put the printed `sha256:...` image ID into `GROM_CLAUDE_IMAGE`:

   ```sh
   GROM_CLAUDE_CONTEXT=https://github.com/onecraft-ai/grom.git#<40-char-sha> \
     docker compose -f compose.claude.yaml --profile claude build claude-image
   docker image inspect --format '{{.Id}}' grom-claude:0.27.0
   ```
5. Copy `grom.example.yaml` to `config/grom.yaml` and `repositories.example.json` to `config/repositories.json` (replace the `REPLACE` placeholders with your real numeric `installationId` and `repositoryId`). The example enables both providers: without a Claude image for the configured runtime, set `engine.providers.claude.enabled: false` in `config/grom.yaml`. Place the GitHub App private key and webhook secret at the paths declared in `.env`.
6. Validate and start:

```sh
docker compose run --rm --no-deps coordinator validate
docker compose up -d
curl --fail http://127.0.0.1:8787/healthz
docker compose run --rm --no-deps coordinator doctor
```

For `credential: api_key`, `doctor` checks inside each enabled provider image that the provider CLI loaded the key and reports `verification: "local_configuration"` with `authenticated: null`. It never calls the provider API, so it does not prove that a key is valid, has credit, or can access the configured models.

### Enable GROM Queue

Set `queue.enabled: true` in `config/grom.yaml`. Each repository in `config/repositories.json` opts in separately by setting `queue.enabled: true` in `.grom/grom.yaml` on its default branch. GROM reads the file at the exact base SHA. Repositories with disabled policy stay dormant: a conditional default-branch head read returning `304` reuses cached policy, and a push to the default branch wakes the runner to check again.

Existing deployments can keep the optional, deprecated `GROM_QUEUE_REPO_OWNER` and `GROM_QUEUE_REPO_NAME` pair during the [migration to multiple repositories](../../docs/self-hosting.md#migrating-from-the-single-repository-filter). It restricts the hosted queue to one repository and logs `queue.config_deprecated` at startup when the instance queue is enabled.

## Day-2 Operations

Always run administrative commands in one-shot containers instead of `docker compose exec`, so the configured entrypoint, UID/GID, and environment apply consistently:

```sh
curl --fail http://127.0.0.1:8787/healthz
docker compose run --rm --no-deps coordinator doctor
docker compose run --rm --no-deps coordinator explain-config
docker compose run --rm --no-deps coordinator report --since 7d --format markdown
docker compose run --rm --no-deps coordinator report --since 7d --format json --refresh-feedback
docker compose run --rm --no-deps coordinator support-bundle --run <run-id>
docker compose run --rm --no-deps coordinator backup --output /srv/grom/state/backups/grom-<timestamp>.sqlite
docker compose run --rm --no-deps coordinator restore --input /srv/grom/state/backups/<file>.sqlite --database /srv/grom/state/restore-check.sqlite
docker compose logs --no-color --since 1h coordinator | jq -R 'fromjson? // empty'
jq -R 'fromjson? // empty' /srv/grom/state/logs/grom.jsonl
```

For queue diagnostics, use the same one-shot service:

```sh
docker compose run --rm --no-deps coordinator queue report --since 12h --repo owner/name
docker compose run --rm --no-deps coordinator queue replay --verify --repo owner/name
```

See [Queue CLI Commands](../../README.md#queue-cli-commands) for all options and how the commands handle an omitted `--repo`.

### Graceful Upgrades & Config Changes

`docker compose stop coordinator` aborts any in-flight run as `cancelled` (`shutdown`) after the container stop grace period; interrupted runs are not automatically re-queued. Wait for zero active runs before upgrading or replacing `config/grom.yaml`:

```sh
until docker compose run --rm --no-deps coordinator report --since 24h --format json |
  jq -e '.runs.active == 0' > /dev/null; do sleep 30; done
docker compose stop coordinator
docker compose up -d
```

When tightening configuration schema keys for a new release, validate a staged config against the new image first (`-e GROM_CONFIG_PATH=/etc/grom/grom.yaml.next`), stop the coordinator, swap `config/grom.yaml`, and start again.

### Upgrading from `0.17.0` or Earlier (`credential` Default Change)

Up to and including `0.17.0`, an omitted `engine.providers.<provider>.credential` resolved to `subscription`; later releases resolve it to `api_key`. An instance is affected when a provider runs from `GROM_CODEX_HOME` or `GROM_CLAUDE_HOME` and either `config/grom.yaml` omits `credential` for it or `.env` leaves `GROM_CONFIG_PATH` unset. With `GROM_CONFIG_PATH` unset the coordinator runs on built-in defaults and does not read `config/grom.yaml` at all: such an instance must also create an instance YAML (`version: 1` with `engine.providers.<provider>.credential: subscription`) and point `GROM_CONFIG_PATH` to that file inside the coordinator container (`/etc/grom/grom.yaml` in this layout); otherwise the new image stays on `api_key`.

Do not add `credential` to the live `config/grom.yaml` while the old image is still running: `0.16.0` validates it against a closed schema that rejects `engine.providers.codex.credential`. Stage the change and switch the configuration together with the image:

1. Write the updated configuration, with `credential: subscription` set explicitly for each affected provider, to `config/grom.yaml.next`.
2. Pull the new coordinator image and validate the staged copy against it while the old coordinator keeps running:

   ```sh
   docker pull ghcr.io/onecraft-ai/grom@sha256:<new-digest>
   GROM_IMAGE=ghcr.io/onecraft-ai/grom@sha256:<new-digest> \
     docker compose run --rm --no-deps -e GROM_CONFIG_PATH=/etc/grom/grom.yaml.next coordinator validate
   ```

3. Wait for zero active runs and stop the coordinator, as in [Graceful Upgrades & Config Changes](#graceful-upgrades--config-changes).
4. Swap the staged copy in (`mv config/grom.yaml.next config/grom.yaml`), set `GROM_IMAGE` to the new image in `.env` and, if it was unset, `GROM_CONFIG_PATH=/etc/grom/grom.yaml`, then run `docker compose up -d`.

Without the explicit value, or with `GROM_CONFIG_PATH` still unset, the new image treats the provider as `api_key`: without the key in `.env`, `validate` fails and `grom serve` keeps `/healthz` up but leaves the provider out of routing; with the key already in `.env`, the provider switches to billed API-key calls, and Codex becomes subject to the `quota.unreadable.*` limits (by default `12` invocations per repository and per instance in 24 hours). Also remove `credential` from any target repository's `.grom/grom.yaml` that repeats `credential: subscription` without a matching instance value: `validate` does not see repository files, and such a file is rejected when a run resolves it. Details: [`docs/self-hosting.md`](../../docs/self-hosting.md#upgrading-from-0170-or-earlier-credential-default-change).

### Backups & Restore

`restore` always writes to a new database path and never overwrites a live database. To activate a restored copy, stop the coordinator, point `GROM_DATABASE_PATH` to the restored file, start the coordinator, and run `doctor`. Do not run an older coordinator image against a database migrated by a newer version; always take a backup before upgrading across schema migrations.

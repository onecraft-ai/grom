# Self-Hosting Guide

This guide walks through setting up GROM from the released container images to your first live GitHub pull request review. The host needs Docker only: no repository clone and no Node.js.

GROM runs on your own infrastructure and has no external SaaS control plane of its own. For inference, the analysis context is sent to the AI provider or gateway you configure; GROM itself runs no model inference.

Two outbound paths are separate, and only one of them is yours to restrict (see [`SECURITY.md`](../SECURITY.md)):

- **Egress from your host.** The provider control-plane container runs on a Docker `bridge` network, and GROM does not confine its outbound connections to the provider's address. Host firewall rules and an outbound proxy allowlist (`HTTPS_PROXY`) govern the connections that leave your host, and you configure them. With the default Claude `agent_sdk` runtime, Claude's `WebFetch` belongs here: the Claude CLI retrieves the page from inside the provider container.
- **Provider-side web search.** Codex's `web_search: "live"` and Claude's `WebSearch` are executed by the AI provider on the provider's side, and so are both server tools of the Claude `messages_api` runtime, `web_search_20250305` and `web_fetch_20250910`. Those requests originate from the provider's infrastructure, not from your host, so your firewall and proxy rules do not constrain which sites the provider reaches.

> **Release images start with `0.17.0`.** `0.17.0` is the first release published to GHCR: each GitHub Release from `0.17.0` on publishes the coordinator and Codex provider images, releases after `0.17.0` also the Claude Messages provider image, and the notes list their pinned `sha256` digests. `0.16.0` predates that workflow and has no GHCR images. For an unreleased checkout, or a version whose GitHub Release is not published yet, build the images first as described in [Building from Source (or Pre-Release Checkout)](#building-from-source-or-pre-release-checkout) and use `grom:local` wherever this guide names `ghcr.io/onecraft-ai/grom@sha256:<digest>`.

## Upgrading the merge queue to 0.29.0

Stop the coordinator and take a consistent backup of `grom-queue.sqlite` before starting the new image. Queue migration 0009 stores head sightings for command validation and tracks checks that may still need withdrawal. Earlier binaries cannot open the migrated ledger. Keep the matching image and backup together. If the new writer has already processed deliveries or landed changes, reconcile those effects before restoring an older snapshot.

Update JSON consumers to `grom-queue-report.v2`. The report retains observed batch outcomes and removes historical workflow costs, scenario projections and the closed-list watermark.

## Prerequisites

- **OS:** Linux host (Docker Engine / Docker Compose v2)
- **Node.js:** not needed to run GROM; `26.x` (`>=26 <27`) only for developing from a source checkout (see [`CONTRIBUTING.md`](../CONTRIBUTING.md))
- **Public HTTPS endpoint:** Reverse proxy (Caddy, Nginx, or Cloudflare Tunnel) forwarding `POST /webhooks/github` to `127.0.0.1:8787`
- **Provider credentials:** An OpenAI API key (`OPENAI_API_KEY`, Codex) and/or an Anthropic API key (`ANTHROPIC_API_KEY`, Claude). For Claude, an operator-controlled Anthropic-compatible gateway (`credential: gateway`) is the alternative, and `engine.providers.claude.runtime` selects between the default `agent_sdk` runtime and the `messages_api` runtime. Read [`compliance.md`](compliance.md) before choosing a credential mode; all modes are described in [`providers.md`](providers.md).

## 1. Create the GitHub App

GROM acts on GitHub as a private GitHub App. The recommended path lets `grom init --github-app` register the App through GitHub's [App Manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest), so you confirm one page on GitHub instead of filling the App form by hand. Creating the App manually remains a supported alternative.

Whichever path you take, the App ends up with these permissions and events (the manifest sets them for you):

- **Repository permissions:**
  - **Issues:** Read & write
  - **Pull requests:** Read & write
  - **Checks:** Read & write
  - **Contents:** Read & write (allows GROM to resolve its own inline review threads via `resolveReviewThread` and allows GROM Queue to push `grom-queue/*` branches and land batches on the target branch. Analysis tokens use `contents: read`.)
  - **Metadata:** Read-only
  - **Commit statuses (`statuses`):** Read-only
  - **Actions (`actions`):** Read-only
  - *(Optional)* **Organization Projects:** Read & write (only if using ProjectV2 `Size` recommendations). The manifest does not request it; add it in the App settings if you need it.
  - *(Optional)* **Workflows:** Read & write (only if the instance sets `queue.workflowChanges: isolated`, so active mode can land pull requests that change `.github/workflows/`; see [workflow changes](configuration.md#workflow-changes)). The manifest does not request it; add it in the App settings and accept it on the installation.
- **Subscribe to events:**
  - `Issues`
  - `Issue comment`
  - `Pull request`
  - `Sub-issues`
  - `Issue dependencies`
  - `pull_request_review` (Pull request review)
  - `check_run` (Check run)
  - `check_suite` (Check suite)
  - `status` (Status)
  - `push` (Push)

### Recommended: Register the App from a Manifest

`init --github-app` first scaffolds the instance directory exactly like plain `init` (step 2), then registers the App. Run it from the released coordinator image (see the note at the top for unreleased checkouts). The browser runs outside the container, so publish the callback port on the host's loopback (`-p 127.0.0.1:8788:8788`), let the server bind all interfaces inside the container (`--bind-host 0.0.0.0`), and keep the browser-facing port with `--public-port`:

```sh
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/grom
docker run --rm --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:8788:8788 \
  -v /srv/grom:/out \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  init --directory /out --host-state-path /srv/grom/data \
  --github-app --bind-host 0.0.0.0 --port 8788 --public-port 8788 \
  --webhook-url https://your-domain.example/webhooks/github
```

On a host with Node.js 26 and a built GROM checkout (`node dist/cli.js` in place of `grom`), no port options are needed: the server binds `127.0.0.1` on an ephemeral port.

```sh
grom init --directory ./grom-instance --github-app --webhook-url https://grom.example.com/webhooks/github
```

1. GROM prints a start URL `http://127.0.0.1:<port>/start/<token>` to stderr. Open it in a browser signed in to GitHub. The link is scoped to this run rather than to one request: reloading it or going back to it before you confirm on GitHub keeps working, and it stops working once the single-use `state` callback completes or the listener closes (success, failure, `--timeout-ms`, or an interrupt). If that browser runs on another machine than the Docker host, forward the port first, for example `ssh -L 8788:127.0.0.1:8788 <docker-host>`; if the local end of the tunnel uses a different port, pass that port as `--public-port`.
2. GitHub shows the App it is about to create. GitHub App names are globally unique: if the default `grom-reviewer` is taken, edit the name on this page (or pass `--name`). After you confirm, GitHub redirects back to `http://127.0.0.1:<port>/callback`, GROM exchanges the temporary code for the App credentials, and exits.
3. Install the App: open `<htmlUrl>/installations/new` (the App's **Install App** page) and select the account or organization and the repositories GROM should serve.

The command writes `secrets/github-app.pem` and `secrets/github-webhook-secret` (mode `0600`) and creates `.env` (mode `0600`) from `.env.example` with `GROM_GITHUB_APP_ID` filled in. An existing `.env` is left untouched; the command then tells you to set `GROM_GITHUB_APP_ID` there yourself. Stdout receives one JSON line without secrets: `{ directory, appId, slug, htmlUrl, webhookConfigured, secretFiles, envFile, nextSteps }`.

`--webhook-url` is the public URL of the instance's `/webhooks/github` endpoint. Without it, the App is created with an inactive placeholder webhook (`webhookConfigured: false`): once the reverse proxy is in place, set the webhook URL and activate the webhook in the App settings.

The command is non-destructive. It refuses to start if `secrets/github-app.pem` or `secrets/github-webhook-secret` already exists, or if the instance directory, `secrets/`, or `.env` is a symlink; there is no `--force`. The instance directory and `secrets/` are checked again right before each file is written, every file is created exclusively with mode `0600`, and a write that fails midway removes the files this run created or names the partial file it could not remove. Only a client that knows the start token of this run gets the manifest form, the callback `state` is accepted once, requests whose `Host` is anything other than `127.0.0.1:<public-port>` (plain `127.0.0.1` for port `80`, as browsers send it) are rejected, and secrets never appear on stdout or stderr. GitHub requires the whole flow to finish within one hour; GROM gives up earlier, after `--timeout-ms`.

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `--host-state-path <host-path>` | `<directory>/data` | Host path of `data/`, as for plain `init` (step 2) |
| `--org <slug>` | personal account | Register the App under this organization |
| `--name <app-name>` | `grom-reviewer` | App name; also editable on the GitHub confirmation page |
| `--url <homepage-url>` | `https://github.com/onecraft-ai/grom` | App homepage URL |
| `--webhook-url <https-url>` | inactive placeholder | Public URL of the instance's `/webhooks/github` endpoint |
| `--bind-host 127.0.0.1\|0.0.0.0` | `127.0.0.1` | Interface of the temporary callback server; use `0.0.0.0` only inside a container |
| `--port <1..65535>` | ephemeral | Port the callback server binds |
| `--public-port <1..65535>` | the bound port | Port the browser uses on `127.0.0.1` |
| `--timeout-ms <ms>` | `600000` (ten minutes) | How long GROM waits for the flow to complete |

Exit codes: `0` success, `1` runtime failure, `2` usage error.

### Alternative: Create the App Manually

In your GitHub organization or personal account settings (**Developer settings → GitHub Apps → New GitHub App**):

1. **Webhook URL:** `https://your-domain.example/webhooks/github`
2. **Webhook secret:** Generate a strong random secret (`openssl rand -hex 32`).
3. Set the repository permissions and events listed above, and keep the App private.
4. Generate and download the **Private Key (`.pem`)**, note the **App ID**, and install the App on your target repositories. `grom discover-repos` (step 4) looks up the installation and repository IDs for you.

Then run plain `init` as described in step 2 and place the key and the webhook secret in `secrets/`.

## 2. Initialize the Deployment Directory

If you registered the App with `--github-app` in step 1, `init` has already scaffolded the directory, written both secret files, and created `.env`: skip the `init` command and the secret placement below and only apply the permissions (the `.env` line keeps the `.env` it created). Plain `init` never overwrites existing files, so running it again is harmless.

Otherwise, create the instance directory owned by the operating user, then run `init` from the released coordinator image with that directory mounted at `/out` (or copy [`deploy/reference/`](../deploy/reference/README.md) from the repository instead). Copy the pinned reference `ghcr.io/onecraft-ai/grom@sha256:<digest>` from the notes of the [GitHub Release](https://github.com/onecraft-ai/grom/releases); the same image is also tagged `ghcr.io/onecraft-ai/grom:<version>` (for example `:0.24.1` for release `v0.24.1`), but only the digest is immutable:

```sh
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/grom
docker run --rm --user "$(id -u):$(id -g)" \
  -v /srv/grom:/out \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  init --directory /out --host-state-path /srv/grom/data
```

`init` writes `config/grom.yaml`, `config/repositories.json`, `.env.example`, `compose.yaml`, and `compose.claude.yaml`, creates `config/`, `secrets/`, and `data/{codex-home,claude-home,backups,logs}`, and never overwrites existing files. Inside the container it sees the directory only as `/out`, so `--host-state-path` supplies the host path of `data/`: `.env.example` gets `GROM_HOST_STATE_PATH=/srv/grom/data` plus the database, log, and provider-home paths derived from it.

The state path is written unquoted into `.env` and mounted with the short `source:target` syntax, so it must be an absolute path free of whitespace, control characters, and `$ : , ' " \ #`. `init` refuses any other path before creating anything; the same rule applies to `<directory>/data` when `init` runs without `--host-state-path`.

Set strict host permissions so only the coordinator user owns secrets and state:

```sh
cd /srv/grom
[ -e .env ] || cp .env.example .env   # keeps the .env created by --github-app
chmod 0700 config secrets data data/codex-home data/claude-home data/backups data/logs
chmod 0600 .env config/repositories.json
```

`data/codex-home` and `data/claude-home` stay empty unless the instance configuration sets `credential: subscription` explicitly for a provider: an omitted `credential` resolves to `api_key`, which is also what `init` writes, and in `api_key` mode the coordinator mounts no provider home. `subscription` is not recommended for a shared GitHub App; see [`compliance.md`](compliance.md).

For a manually created App, place its `.pem` key at `./secrets/github-app.pem` and the webhook secret at `./secrets/github-webhook-secret` with mode `0600`.

> **Important:** `GROM_HOST_STATE_PATH` must be identical inside and outside the coordinator container (e.g. `/srv/grom/data:/srv/grom/data` or `/srv/grom/state:/srv/grom/state`), because the coordinator mounts snapshots and auth directories into sibling Docker containers using host paths.

## 3. Pull the Container Images

Each release publishes multi-arch images (`linux/amd64`, `linux/arm64`) to GHCR, each with an SBOM and provenance attestations: the coordinator `ghcr.io/onecraft-ai/grom`, the Codex provider `ghcr.io/onecraft-ai/grom-codex` (if using Codex; it also executes compute runs when Codex is selected), and, in releases after `0.17.0`, the Claude Messages provider `ghcr.io/onecraft-ai/grom-claude-messages` (if using Claude with `engine.providers.claude.runtime: messages_api`; it also executes compute runs when Claude is selected). The GitHub Release notes of the version list the pinned digests. Pull the images you use explicitly: the coordinator starts provider and compute containers with `--pull never`, so these images must already be present on the host.

```sh
docker pull ghcr.io/onecraft-ai/grom@sha256:<digest>
docker pull ghcr.io/onecraft-ai/grom-codex@sha256:<digest>
docker pull ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest>
```

Optionally verify the provenance attestations with the GitHub CLI:

```sh
gh attestation verify oci://ghcr.io/onecraft-ai/grom@sha256:<digest> --repo onecraft-ai/grom
gh attestation verify oci://ghcr.io/onecraft-ai/grom-codex@sha256:<digest> --repo onecraft-ai/grom
gh attestation verify oci://ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest> --repo onecraft-ai/grom
```

### Claude Provider Image (local build)

The Claude provider has two runtimes, and `GROM_CLAUDE_IMAGE` must point to the image of the configured one. With `runtime: messages_api`, use the published `grom-claude-messages` image above and skip this section. The default `agent_sdk` runtime needs `grom-claude`, which GROM does not distribute: `docker/claude.Dockerfile` installs `@anthropic-ai/claude-agent-sdk`, which Anthropic distributes under proprietary terms (see [`NOTICE`](../NOTICE)). If you use Claude with `agent_sdk`, build the image on the host with the `compose.claude.yaml` generated by `init`. `GROM_CLAUDE_CONTEXT` has no default: set it to the pinned Git URL of the release source commit (named in the Release notes) or to an absolute path to a local GROM checkout.

```sh
cd /srv/grom
GROM_CLAUDE_CONTEXT=https://github.com/onecraft-ai/grom.git#<40-char-sha> \
  docker compose -f compose.claude.yaml --profile claude build claude-image
docker image inspect --format '{{.Id}}' grom-claude:0.30.0
```

The build tags `grom-claude:0.30.0`; pin the printed `sha256:...` image ID in `GROM_CLAUDE_IMAGE`. The Claude image also executes compute runs when Claude is selected.

### Building from Source (or Pre-Release Checkout)

For forks, air-gapped hosts, any unreleased commit, or a version whose GitHub Release is not published yet, build every image from a GROM checkout instead (Docker and Git only; the Dockerfiles are multi-stage):

```sh
git clone https://github.com/onecraft-ai/grom.git
cd grom

# 1. Coordinator image
docker build -t grom:local .

# 2. Codex provider image (if using Codex)
docker build -f docker/codex.Dockerfile -t grom-codex:local .

# 3. Claude provider image (if using Claude with the default agent_sdk runtime)
docker build -f docker/claude.Dockerfile -t grom-claude:0.30.0 .

# 3b. Claude Messages provider image (if using Claude with runtime: messages_api)
docker build -f docker/claude-messages.Dockerfile -t grom-claude-messages:local .
```

Run `init` from the local coordinator image (add the `--github-app` options and `-p 127.0.0.1:8788:8788` from step 1 to register the App the same way) and set `GROM_IMAGE=grom:local` in `.env`:

```sh
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/grom
docker run --rm --user "$(id -u):$(id -g)" \
  -v /srv/grom:/out \
  grom:local \
  init --directory /out --host-state-path /srv/grom/data
```

List the provider image IDs to pin in `.env`:

```sh
docker images --no-trunc --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep '^grom-'
```

Use the full `sha256:...` value (or `<repo>@sha256:...`) for `GROM_CODEX_IMAGE` / `GROM_CLAUDE_IMAGE`; provider images are never accepted by tag.

## 4. Configure `.env` and `config/repositories.json`

`init` already filled `GROM_HOST_STATE_PATH`, `GROM_DATABASE_PATH`, and `GROM_LOG_DIRECTORY` from `--host-state-path`. In `.env`, fill:
- `GROM_UID=$(id -u)`, `GROM_GID=$(id -g)`
- `DOCKER_GID=$(stat -c '%g' /var/run/docker.sock)` (Linux)
- `GROM_GITHUB_APP_ID` (already filled when `init --github-app` created `.env`)
- `OPENAI_API_KEY` for Codex and, once Claude is enabled, `ANTHROPIC_API_KEY` (the generated `config/grom.yaml` sets `credential: api_key` for both providers). Keep `.env` at mode `0600` and never commit it; the provider bills API-key usage per token.
- `GROM_IMAGE=ghcr.io/onecraft-ai/grom@sha256:...` from the Release notes, or `grom:local` when built from source (required: the generated `compose.yaml` has no default image and refuses to start while it is empty)
- `GROM_CODEX_IMAGE=ghcr.io/onecraft-ai/grom-codex@sha256:...` (a digest reference; tags are rejected. Comment out the Codex variables if running Claude-only)
- `GROM_CLAUDE_IMAGE=sha256:...`, the local image ID of `grom-claude:0.30.0` for the default `agent_sdk` runtime, or `ghcr.io/onecraft-ai/grom-claude-messages@sha256:...` from the Release notes for `runtime: messages_api` (optional; leave commented if running Codex-only)
- `GROM_CODEX_HOME` / `GROM_CLAUDE_HOME` only for a provider explicitly set to `credential: subscription` (not available with `runtime: messages_api`), or `ANTHROPIC_BASE_URL` plus a gateway-issued `ANTHROPIC_AUTH_TOKEN` (optionally supplemented by `ANTHROPIC_CUSTOM_HEADERS`, which does not replace the token) for Claude `credential: gateway`; with `runtime: messages_api`, an `x-api-key` or `authorization` header in `ANTHROPIC_CUSTOM_HEADERS` can take the place of the token, and `CLAUDE_CODE_OAUTH_TOKEN` does not authenticate that runtime

`config/repositories.json` lists the repositories GROM serves: at least 1 repository of one App installation (one instance serves exactly one installation). Generate it from the App's actual installation with `grom discover-repos`, run from the coordinator image once `GROM_GITHUB_APP_ID` is set in `.env` and the key is in `secrets/github-app.pem`:

```sh
docker run --rm --user "$(id -u):$(id -g)" \
  -v /srv/grom:/out \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  discover-repos --directory /out --output /out/config/repositories.json --force
```

From a built GROM checkout the same command is:

```sh
grom discover-repos --directory ./grom-instance --output ./grom-instance/config/repositories.json --force
```

`discover-repos` needs only the App ID and the App private key. With `--directory <dir>` it reads them from `<dir>/.env`, in Compose `.env` syntax (single- or double-quoted values and `#` comments, including `VALUE # comment`), and `<dir>/secrets/github-app.pem` (the Compose path `/run/secrets/github-app.pem` in `.env` is mapped to `<dir>/secrets/github-app.pem`); `--app-id <id>` and `--private-key-path <path>` set them explicitly, and without either it falls back to `GROM_GITHUB_APP_ID` and `GROM_GITHUB_APP_PRIVATE_KEY_PATH` in the environment. The key must be a regular file with mode `0600`, not a symlink.

It lists the App's installations and uses the only one. With several installations it fails and lists `installationId (account)` pairs: pass `--installation-id <id>` to choose one. With none it tells you to install the App first. Only `User` and `Organization` installations are supported; an enterprise installation is refused before any token is requested. It then lists the repositories that installation can access, using an installation token restricted to `metadata: read`, and refuses to use a token GitHub issued with any other permission. `--repo <owner/name>` (repeatable or comma-separated) narrows the result.

Without `--output`, the formatted registry JSON goes to stdout. `--output <file>` writes it with mode `0600` and refuses to overwrite an existing file unless `--force` is given; the scaffolded `config/repositories.json` is a placeholder, so the first run needs `--force`. `--force` replaces the file atomically: the complete registry is written to a temporary file next to it and renamed over it, so a failed write leaves the previous registry intact. A symlink target or a symlinked parent directory is always refused. Any GitHub API or pagination failure, including a `Link` header that cannot be parsed, aborts without partial output, and the result always passes the same validation the coordinator applies at start. Exit codes: `0` success, `1` runtime failure, `2` usage error.

To write the file by hand instead, use this format:

```json
{
  "version": 1,
  "repositories": [
    {
      "installationId": "12345678",
      "repositoryId": "987654321",
      "owner": "your-org",
      "name": "your-repo"
    }
  ]
}
```

### Merge Queue

1. Set `queue.enabled: true` in the instance's `config/grom.yaml` and list the repositories in `config/repositories.json`.
2. Set `queue.enabled: true` in each participating repository's `.grom/grom.yaml` on its default branch. GROM reads the file at the exact base SHA. Start in `shadow` mode to observe the queue. The [queue configuration](configuration.md#merge-queue-participation) describes the requirements for `canary` and `active`.
3. Configure the required CI workflows to run on `push` to `grom-queue/**` so they test the speculative batch commits. Check workflow filters as well as branch triggers.
4. Before enabling `active` mode, add the GitHub App to the target branch ruleset bypass list so it can push the verified batch directly to the target branch.
5. Monitor queue throughput and latency with `grom queue report --since 12h --repo owner/name` and verify SQLite ledger parity anytime with `grom queue replay --verify --repo owner/name`. In Compose, pass the same arguments after `docker compose run --rm --no-deps grom`. See [Queue CLI Commands](../README.md#queue-cli-commands) for all options and the behavior when `--repo` is omitted.

Registered repositories that leave the queue disabled stay dormant. GROM conditionally polls their default-branch heads and reuses the saved `.grom/grom.yaml` policy on `304 Not Modified`. A default-branch push wakes the runner to check the exact-base policy again.

#### Reclaiming Queue Ledger Space

The queue ledger keeps delivery IDs, digests, and metadata for redelivery and PR head history.
Delivery payloads keep the fields used to parse queue commands or check push refs. Migration
`0007` reduces existing payloads on the first writer startup, including old processed and ignored
deliveries. Newly created ledgers enable `PRAGMA auto_vacuum = INCREMENTAL`, and `grom serve`
periodically runs `incremental_vacuum` and `wal_checkpoint(TRUNCATE)` maintenance while running.

For existing pre-0.24.1 databases created with `auto_vacuum = NONE`, SQLite reuses freed pages
internally without shrinking the file on disk until a one-time `VACUUM` switches the mode. To
compact an existing ledger and switch it to incremental auto-vacuum during a maintenance window
(after taking a backup and stopping the writer and readers), run the following and check that the
first value returned by each checkpoint is zero:

```sh
sqlite3 /absolute/path/to/copy/queue/grom-queue.sqlite \
  'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA auto_vacuum = INCREMENTAL; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);'
GROM_HOST_STATE_PATH=/absolute/path/to/copy grom queue replay --verify
```

`VACUUM` needs temporary disk space. Use the same offline procedure for the running instance's
ledger during a maintenance window, after taking a backup.

#### Migrating from the Single-Repository Filter

The optional pair `GROM_QUEUE_REPO_OWNER` and `GROM_QUEUE_REPO_NAME` still limits the hosted queue to one repository. An enabled instance logs `queue.config_deprecated` when it sees the filter.

1. Before removing either variable, audit `.grom/grom.yaml` on the default branch of every repository in `config/repositories.json`. Confirm that only intended repositories opt in and that each resolves to the intended mode. For an older registration that supplies only a repository ID, add a named entry to `config/repositories.json` with the same repository ID and its installation ID.
2. Back up `state/queue/grom-queue.sqlite` (`<GROM_HOST_STATE_PATH>/queue/grom-queue.sqlite`) using SQLite's online backup facility or a consistent filesystem copy after stopping the coordinator, including any remaining WAL file. Record a scoped report for each repository with existing history and verify it with `grom queue replay --verify --repo <id>`. When `queue.advisor.enabled` is used, diagnosis records are stored in a separate SQLite file (`state/queue/grom-queue-advisor.sqlite`) so `grom-queue.sqlite` keeps zero-coupling rollback compatibility.
3. Remove both variables from `.env` and recreate the coordinator with the updated environment. Keep the existing state volume. Use scoped reports and replay again to verify that each repository's existing history is still readable and replay has zero mismatches.
4. Verify a second repository in its intended `shadow` or `active` mode. With an opted-in PR, confirm a shadow assembly in the scoped report or verify exact-candidate CI and landing for an active queue. Check that the first repository still reports independently.

## 5. Validate, Start & Verify

Run configuration checks in one-shot containers before starting the daemon (note: the Compose service is named `grom` when generated by `grom init`, or `coordinator` when copying `deploy/reference/compose.yaml`):

```sh
docker compose run --rm --no-deps grom validate
docker compose run --rm --no-deps grom explain-config
docker compose up -d
curl --fail http://127.0.0.1:8787/healthz
docker compose run --rm --no-deps grom doctor
```

A healthy `doctor` check confirms:
- GitHub App identity and required installation permissions (`issues:write`, `pull_requests:write`, `checks:write`, `contents:write`, `metadata:read`, `statuses:read`, `actions:read`)
- Repository authority and default branch resolution
- When the instance queue is enabled for registered repositories, valid queue settings, a writable mirror directory or one that can be created under state, and Git 2.38 or newer
- When the instance sets `queue.workflowChanges: isolated`, the `workflows:write` installation permission
- SQLite quick check and zero foreign-key violations
- Enabled provider image availability and auth/quota status; for `credential: api_key`, and for both credentials of the Claude `messages_api` runtime, only that the provider inside the image loaded the credential (`verification: "local_configuration"`, `authenticated: null`), not that it is valid or has credit or model access
- That `GROM_CLAUDE_IMAGE` fits `engine.providers.claude.runtime`, by its `org.onecraft-ai.grom.claude-runtime` label: a failure names `claude_image_missing`, `claude_image_inspect_failed`, `claude_runtime_mismatch`, or `claude_auth_unavailable`

Open a test PR in a registered repository: GROM should react with `👀` (when `acknowledgementReaction: eyes`), publish a Review and `grom/review` Check on the exact head SHA, and update them on a subsequent push.

## 6. Operations, Backups & Troubleshooting

- **Reports:** `docker compose run --rm --no-deps grom report --since 7d --format markdown` (or `--format json --refresh-feedback`)
- **Run diagnostics:** `docker compose run --rm --no-deps grom support-bundle --run <run-id>`
- **Backups:** `docker compose run --rm --no-deps grom backup --output /srv/grom/data/backups/grom-$(date +%Y%m%d).sqlite`
- **Restore check:** `docker compose run --rm --no-deps grom restore --input <backup> --database /srv/grom/data/restore-check.sqlite` (never overwrites a live DB)
- **Logs:** `docker compose logs --no-color --since 1h` or `jq -R 'fromjson? // empty' /srv/grom/data/logs/grom.jsonl`
- **Graceful upgrades:** Wait until `report --since 24h --format json | jq -e '.runs.active == 0'` before running `docker compose stop`, since interrupting an in-flight run marks it `cancelled` (`shutdown`).

### Webhook Proxy TLS Baseline

Terminate public webhook HTTPS with **Caddy 2.10 or newer** (built with Go 1.24+), which enables hybrid post-quantum key exchange (`X25519MLKEM768`) by default:

- **Do not pin `curves` or `ciphers` manually:** Go's `crypto/tls` does not expose TLS 1.3 cipher suite overrides, and setting `curves` disables future Go TLS defaults.
- **Do not force minimum TLS 1.3:** keeping TLS 1.2 fallback avoids breaking webhook delivery from older HTTP clients while modern peers negotiate TLS 1.3 + `X25519MLKEM768`.
- **Verify negotiated group:**

  ```sh
  openssl s_client -connect <host>:443 -groups X25519MLKEM768 -brief
  ```

Measured container TLS baseline (Node `26.14.0` / OpenSSL `3.5.9`, Debian Trixie `git 2.47.3` / `libgnutls30t64 3.8.9`, `@anthropic-ai/claude-agent-sdk 0.3.337`, `@openai/codex 0.174.0`):

| Client / Stack | Endpoint | TLS Version | Negotiated Group | Cipher |
| --- | --- | --- | --- | --- |
| Coordinator (`Node 26.14.0` / `OpenSSL 3.5.9`) | `api.github.com:443` | `TLSv1.3` | `X25519` | `TLS_AES_128_GCM_SHA256` |
| Coordinator (`git 2.47.3` / `libcurl` + `libgnutls30t64 3.8.9`) | `github.com:443` | `TLSv1.3` | Not exposed in `GIT_CURL_VERBOSE` | `ECDHE_RSA_AES_128_GCM_SHA256` (`libcurl`/`GnuTLS` log) |
| Claude image (`Node 26.14.0` / `OpenSSL 3.5.9`, `NODE_EXTRA_CA_CERTS` / `SSL_CERT_FILE`) | `api.anthropic.com:443` | `TLSv1.3` | `X25519MLKEM768` | `TLS_AES_256_GCM_SHA384` |
| Codex image (`Node 26.14.0` / `OpenSSL 3.5.9` probe; Codex CLI uses its native TLS stack) | `api.openai.com:443` | `TLSv1.3` | `X25519MLKEM768` (Node/OpenSSL probe) | `TLS_AES_256_GCM_SHA384` |
| Webhook reverse proxy (`Caddy v2.11.4`, verified via `openssl s_client -groups X25519MLKEM768`) | `<webhook-host>:443` | `TLSv1.3` | `X25519MLKEM768` | `TLS_AES_128_GCM_SHA256` |

### Secret Rotation, State Encryption & Host Administration

- **Zero-downtime GitHub App private key rotation:**
  1. Generate and add a secondary private key in the GitHub App settings (do not delete the active key yet).
  2. Atomically replace `secrets/github-app.pem` with the new RSA (>= 2048-bit) key at mode `0600`.
  3. Wait for zero active runs (`runs.active == 0`), restart the coordinator (`docker compose restart coordinator` or `grom`), and confirm `doctor` and `/healthz` report `ready: true`.
  4. Revoke the old private key in the GitHub App settings.
- **Coordinated `github-webhook-secret` rotation:**
  1. Generate a new high-entropy secret, update the webhook secret in the GitHub App settings and in `secrets/github-webhook-secret` (mode `0600`) together during a quiet window (`runs.active == 0`), and restart the coordinator.
  2. Trigger or inspect a recent webhook delivery in GitHub App → Advanced → Recent Deliveries to confirm `2xx` responses.
- **Full-state disk encryption (`AES-256`):**
  - Place the entire `GROM_HOST_STATE_PATH` directory on an `AES-256`-encrypted volume (LUKS2 / cloud disk encryption with customer- or platform-managed keys). This protects SQLite + WAL files, `backups/`, `logs/`, provider homes (`codex-home/`, `claude-home/`), and transient `git-credentials` / repository checkouts at rest.
  - Periodically verify backup integrity on an encrypted disk with `grom restore --input <backup> --database <temp-path>` (never overwriting the live database).
- **Host SSH administration:**
  - Use **OpenSSH 9.9 or 10+** on both server and operator workstations (`mlkem768x25519-sha256` key exchange enabled by default) with `Ed25519` host and user keys.

### Upgrading to `0.23.0`

Existing `grom-config.v1` instance and repository configurations continue to work without changes using safe built-in defaults (`defaultGromConfig`).

- **Optional `"unlimited"` opt-out:** Operators can remove quota or token ceilings by setting `"unlimited"` on `quota.unreadable.maxInvocationsPerInstance`, `quota.unreadable.maxInvocationsPerRepository`, `review.budgets.maxWeightedTokens`, or `triage.budgets.deep.maxWeightedTokens`.
- **Analysis container resources (`sandbox.*`):** Tune `sandbox.memoryBytes`, `sandbox.cpus`, `sandbox.pidsLimit`, `sandbox.tmpBytes`, `sandbox.workspaceBytes`, and `sandbox.maxStdoutBufferBytes` in the instance configuration (instance-only; repository configs cannot override them).
- **Queue policies (`queue.*`):** Operators and repositories can now tune `queue.batch.{maxBypass,agingStepMs}`, `queue.lanes.includeDefaultBarriers`, `queue.speculation.{maxWaitMs,missingCheckWaitMs,siblingTransitionGraceMs,speculativeAttempts}`, `queue.landing.fastPathAttempts`, and `queue.poller.maxPages` (see [`configuration.md`](configuration.md)).
- **Operational environment variables:** Set `GROM_WEBHOOK_MAX_BODY_BYTES` (default `26214400` / 25 MiB) to adjust the webhook body limit, or raise `GROM_LOG_MAX_FILE_MIB`, `GROM_LOG_MAX_FILES`, and `GROM_LOG_MAX_TOTAL_MIB` without arbitrary upper caps (these rotation settings also apply to the queue flight recorder).
- **Schema compatibility:** [`schemas/grom-config.v1.schema.json`](../schemas/grom-config.v1.schema.json) is closed (`additionalProperties: false`), so upgrade the coordinator image before adding any new `0.23.0` YAML keys.

### Upgrading from `0.17.0` or Earlier (`credential` Default Change)

Up to and including `0.17.0`, an omitted `engine.providers.<provider>.credential` resolved to `subscription`. Later releases resolve it to `api_key` for both Codex and Claude. An explicit `credential: subscription`, `credential: api_key`, or Claude `credential: gateway` behaves as before, so instances generated by `grom init` or copied from `deploy/reference/grom.example.yaml` (both write `credential: api_key`) need no change.

**Who is affected:** an instance that runs a provider from a mounted provider home, typically with `GROM_CODEX_HOME` or `GROM_CLAUDE_HOME` set in `.env`, without an explicit `credential: subscription` for that provider. That covers two setups:

- **`GROM_CONFIG_PATH` points to an instance YAML that omits `credential`** for the provider.
- **`GROM_CONFIG_PATH` is unset.** The coordinator then runs on built-in defaults and reads no instance YAML at all, not even an existing `config/grom.yaml` (`explain-config` reports `provenance.instance` as `built-in defaults`). Such an instance must also create an instance YAML and point `GROM_CONFIG_PATH` to that file inside the coordinator container; otherwise the new image stays on `api_key`.

Do not add `credential` to the live configuration while the old image is still running: instance YAML is validated against the closed schema of the release that reads it, and `0.16.0` rejects `engine.providers.codex.credential` as an unknown key. Stage the change and switch the configuration together with the image:

1. Write the updated configuration to a staged copy, `config/grom.yaml.next`: a copy of the live `config/grom.yaml` with the mode set explicitly for each affected provider. If `GROM_CONFIG_PATH` was unset, there is no live file to copy; the block below is a complete instance YAML that keeps every other setting on built-in defaults:

   ```yaml
   version: 1
   engine:
     providers:
       codex:
         credential: subscription
       claude:
         credential: subscription # only if Claude runs from GROM_CLAUDE_HOME
   ```

2. Pull the new coordinator image and validate the staged copy against it while the old coordinator keeps running. The generated and reference layouts mount `./config` at `/etc/grom`; with another layout, use a path that the coordinator container can read:

   ```sh
   docker pull ghcr.io/onecraft-ai/grom@sha256:<new-digest>
   GROM_IMAGE=ghcr.io/onecraft-ai/grom@sha256:<new-digest> \
     docker compose run --rm --no-deps -e GROM_CONFIG_PATH=/etc/grom/grom.yaml.next grom validate
   ```

3. Wait for zero active runs and stop the coordinator:

   ```sh
   until docker compose run --rm --no-deps grom report --since 24h --format json |
     jq -e '.runs.active == 0' > /dev/null; do sleep 30; done
   docker compose stop
   ```

4. Swap the staged copy in, then in `.env` set `GROM_IMAGE` to the new image and, if it was unset, `GROM_CONFIG_PATH=/etc/grom/grom.yaml`. Start the coordinator and confirm the resolved mode:

   ```sh
   mv config/grom.yaml.next config/grom.yaml
   # edit .env here: GROM_IMAGE, plus GROM_CONFIG_PATH if it was unset
   docker compose up -d
   docker compose run --rm --no-deps grom explain-config |
     jq '.provenance.instance, (.effective.engine.providers | {codex: .codex.credential, claude: .claude.credential})'
   ```

   The output must name the instance YAML path, not `built-in defaults`, and show `subscription` for each affected provider.

If the instance is upgraded without the explicit value, or with `GROM_CONFIG_PATH` still unset, the new coordinator treats the provider as `api_key`:

- **No API key in `.env`:** `grom validate` fails with `Codex api_key credential requires OPENAI_API_KEY` (or `Claude api_key credential requires ANTHROPIC_API_KEY`). `grom serve` still starts and `/healthz` still answers, but it logs `provider_unavailable` and leaves that provider out of routing.
- **API key already in `.env`:** the provider switches to API-key calls billed to that key, and the mounted home is no longer used. Codex then no longer reads the ChatGPT quota, so the `quota.unreadable.*` limits apply to it: by default `12` invocations per repository and `12` per instance in a 24-hour window (`86400000` ms). Claude is subject to these limits in every mode.

**Check repository configuration too.** `credential` is instance-owned, and a repository `.grom/grom.yaml` that names a different value than the instance is rejected (`/engine/providers/<provider>/credential repository credential cannot override instance`), including for a disabled provider. A repository file that repeated `credential: subscription` used to match the omitted instance value; after the upgrade it is rejected unless the instance sets the same value. Check `.grom/grom.yaml` on the default branch and on the base branches of open pull requests in every registered repository, and remove `credential` from it or match the instance configuration. `grom validate` reads only the instance configuration, so it does not catch this: the rejection appears when a run resolves the repository configuration at its exact base revision. For a local test-drive, `grom review-local --credential subscription` selects the credential for that run only; a repository file that repeats `credential: subscription` still needs an instance configuration with the same value passed through `--config`.

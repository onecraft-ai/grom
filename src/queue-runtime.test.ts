import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { loadQueueConfig } from "./queue-config.js";
import { type QueueFetchInput, QueueGitMirror } from "./queue-git-mirror.js";
import { openHostedQueueRuntime, serveQueue } from "./queue-runtime.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

test("queue serve exits nonzero for missing repository", () => {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const result = spawnSync(process.execPath, [cli, "queue", "serve"], {
    encoding: "utf8",
    env: { ...process.env, GROM_QUEUE_GITHUB_APP_ID: "2", GROM_QUEUE_REPO_NAME: "" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid or missing GROM_QUEUE_REPO_NAME/u);
});

test("queue serve drains an in-flight request and releases the writer lock on SIGTERM", {
  timeout: 10_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "queue-shadow-shutdown-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const keyPath = join(root, "queue.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const preloader = String.raw`
    globalThis.fetch = async (target, init) => {
      if (!String(target).endsWith("/access_tokens") || init.method !== "POST") {
        throw new Error("unexpected request");
      }
      process.stdout.write("token pending\n");
      const keepAlive = setInterval(() => {}, 1000);
      try {
        await new Promise((resolve) => init.signal.addEventListener("abort", resolve, { once: true }));
        init.signal.throwIfAborted();
      } finally {
        clearInterval(keepAlive);
      }
    };
  `;
  const child = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(preloader)}`, cli, "queue", "serve"],
    {
      env: {
        ...process.env,
        GROM_QUEUE_GITHUB_APP_ID: "2",
        GROM_GITHUB_APP_ID: "1",
        GROM_QUEUE_GITHUB_INSTALLATION_ID: "3",
        GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
        GROM_HOST_STATE_PATH: root,
        GROM_QUEUE_REPO_OWNER: "fixture",
        GROM_QUEUE_REPO_NAME: "sample",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let stdout = "";
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    if (stdout.includes("token pending")) child.kill("SIGTERM");
  });
  const [code, signal] = await once(child, "close");
  assert.match(stdout, /token pending/u, stderr);
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  const reopened = await openQueueRepository(join(root, "queue", "grom-queue.sqlite"));
  await reopened.close();
});

test("hosted queue starts only when a repository is configured and requires both coordinates", async () => {
  const app = { appId: "7", installationId: "8", privateKeyPath: join(tmpdir(), "queue.pem") };
  assert.equal(await openHostedQueueRuntime(app, {}), undefined);
  const state = { GROM_HOST_STATE_PATH: tmpdir() };
  await assert.rejects(
    openHostedQueueRuntime(app, { ...state, GROM_QUEUE_REPO_OWNER: "fixture" }),
    /missing GROM_QUEUE_REPO_NAME/u,
  );
  await assert.rejects(
    openHostedQueueRuntime(app, { ...state, GROM_QUEUE_REPO_NAME: "sample" }),
    /missing GROM_QUEUE_REPO_OWNER/u,
  );
});

for (const scenario of ["standalone", "hosted", "hosted_without_node"] as const) {
  test(`queue runtime starts with the expected capabilities: ${scenario}`, {
    timeout: 10_000,
  }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "queue-runtime-test-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const credentials = join(root, "queue", "git-credentials", "100");
    for (const name of ["fetch-stale", "push-stale"]) {
      const stale = join(credentials, name);
      await mkdir(stale, { recursive: true });
      await writeFile(join(stale, "git-credentials"), "fixture");
    }
    const keyPath = join(root, "queue.pem");
    const configPath = join(root, "grom.yaml");
    const yaml =
      "version: 1\nqueue:\n  enabled: true\n  mode: active\n  checkRun:\n    enabled: true\n";
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    await writeFile(configPath, yaml);
    const previousPath = process.env.GROM_CONFIG_PATH;
    process.env.GROM_CONFIG_PATH = configPath;
    t.after(() => {
      if (previousPath === undefined) delete process.env.GROM_CONFIG_PATH;
      else process.env.GROM_CONFIG_PATH = previousPath;
    });

    const env = {
      GROM_HOST_STATE_PATH: root,
      GROM_QUEUE_REPO_OWNER: "fixture",
      GROM_QUEUE_REPO_NAME: "sample",
      GROM_QUEUE_GITHUB_APP_ID: "2",
      GROM_QUEUE_GITHUB_INSTALLATION_ID: "3",
      GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    };
    const base = "a".repeat(40);
    const configReads: string[] = [];
    const tokenExchanges: { path: string; body: unknown }[] = [];
    const mutations: string[] = [];
    const requestedMirror = Promise.withResolvers<void>();
    const controller = new AbortController();
    const repoPath = "/repos/fixture/sample";
    const stop = Promise.withResolvers<never>();
    t.mock.method(QueueGitMirror.prototype, "fetch", async (input: QueueFetchInput) => {
      assert.deepEqual(input.base, { ref: "main", sha: base });
      requestedMirror.resolve();
      return { status: "fetched" };
    });
    t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      const target = new URL(input);
      if (target.pathname.endsWith("/access_tokens")) {
        const body = JSON.parse(String(init?.body)) as {
          permissions: Record<string, string>;
        };
        tokenExchanges.push({ path: target.pathname, body });
        if (Object.values(body.permissions).includes("write")) {
          mutations.push("write token");
        }
        return Response.json(
          {
            token: "fixture-token",
            permissions: body.permissions,
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      if (init?.method !== "GET") mutations.push(`${init?.method} ${target.pathname}`);
      const path = target.pathname.slice(repoPath.length);
      switch (path) {
        case "":
          return Response.json({
            id: 100,
            full_name: "fixture/sample",
            default_branch: "main",
            ...(scenario === "hosted_without_node" ? {} : { node_id: "fixture-node" }),
          });
        case "/contents/.grom/grom.yaml":
          configReads.push(target.searchParams.get("ref") ?? "");
          return Response.json({
            type: "file",
            encoding: "base64",
            content: Buffer.from(yaml).toString("base64"),
            sha: "b".repeat(40),
          });
        case "/branches/main":
          return Response.json({ commit: { sha: base }, protection: { enabled: false } });
        case "/pulls":
        case "/rules/branches/main":
          return Response.json([]);
        default:
          throw new Error(`Unexpected fixture endpoint: ${target.pathname}`);
      }
    });

    if (scenario === "standalone") {
      const running = serveQueue(loadQueueConfig(env), controller.signal);
      try {
        await Promise.race([requestedMirror.promise, running]);
      } finally {
        controller.abort();
        await running;
      }
    } else {
      const host = await openHostedQueueRuntime(
        { appId: "7", installationId: "8", privateKeyPath: keyPath },
        env,
      );
      assert.ok(host);
      try {
        host.start((error) => stop.reject(error));
        await Promise.race([requestedMirror.promise, stop.promise]);
      } finally {
        await host.close();
      }
    }

    assert.deepEqual(configReads, scenario === "standalone" ? [] : [base]);
    const tokenPath = `/app/installations/${scenario === "standalone" ? "3" : "8"}/access_tokens`;
    assert.deepEqual(tokenExchanges, [
      { path: tokenPath, body: { permissions: { metadata: "read" } } },
      {
        path: tokenPath,
        body: {
          repository_ids: [100],
          permissions: {
            metadata: "read",
            contents: "read",
            pull_requests: "read",
            checks: "read",
            statuses: "read",
            actions: "read",
          },
        },
      },
    ]);
    assert.deepEqual(mutations, []);
    assert.deepEqual(await readdir(credentials), []);
    const database = new Database(join(root, "queue", "grom-queue.sqlite"), { readonly: true });
    try {
      const row = database.prepare("SELECT detail_json FROM poll_cycles").get() as {
        detail_json: string;
      };
      assert.ok(row);
      const detail = JSON.parse(row.detail_json);
      assert.equal(detail.queuePolicy, scenario === "standalone" ? "shadow" : "active");
      assert.equal(detail.landingReady, scenario === "hosted" ? true : undefined);
      assert.equal(
        detail.queueModeDegraded,
        scenario === "hosted_without_node" ? "runner_unavailable" : undefined,
      );
    } finally {
      database.close();
    }
  });
}

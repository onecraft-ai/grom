import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadQueueConfig } from "./queue-config.js";

test("configuration requires a repository and durable paths", () => {
  const root = tmpdir();
  const env = {
    GROM_QUEUE_REPO_OWNER: "fixture",
    GROM_QUEUE_REPO_NAME: "sample",
    GROM_QUEUE_GITHUB_APP_ID: "2",
    GROM_QUEUE_GITHUB_INSTALLATION_ID: "3",
    GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: join(root, "queue.pem"),
    GROM_HOST_STATE_PATH: root,
  };
  assert.deepEqual(loadQueueConfig(env), {
    owner: "fixture",
    name: "sample",
    appId: "2",
    installationId: "3",
    privateKeyPath: join(root, "queue.pem"),
    statePath: root,
    mirrorDirectory: join(root, "queue", "mirrors"),
    pollIntervalMs: 60_000,
    reconcileIntervalMs: 600_000,
    webhookDebounceMs: 5_000,
    webhookMaxDebounceMs: 30_000,
    webhookGapMs: 900_000,
  });
  assert.throws(() => loadQueueConfig({ ...env, GROM_HOST_STATE_PATH: "relative" }), /absolute/u);
});

test("configuration shares the GROM GitHub App and keeps Queue overrides for the pilot", () => {
  const root = tmpdir();
  const product = {
    GROM_QUEUE_REPO_OWNER: "fixture",
    GROM_QUEUE_REPO_NAME: "sample",
    GROM_GITHUB_APP_ID: "7",
    GROM_GITHUB_INSTALLATION_ID: "8",
    GROM_GITHUB_APP_PRIVATE_KEY_PATH: join(root, "grom.pem"),
    GROM_HOST_STATE_PATH: root,
  };
  const shared = loadQueueConfig(product);
  assert.equal(shared.appId, "7");
  assert.equal(shared.installationId, "8");
  assert.equal(shared.privateKeyPath, join(root, "grom.pem"));

  const sameApp = loadQueueConfig({ ...product, GROM_QUEUE_GITHUB_APP_ID: "7" });
  assert.equal(sameApp.appId, "7");

  const pilot = loadQueueConfig({
    ...product,
    GROM_QUEUE_GITHUB_APP_ID: "2",
    GROM_QUEUE_GITHUB_INSTALLATION_ID: "3",
    GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: join(root, "queue.pem"),
  });
  assert.deepEqual(
    [pilot.appId, pilot.installationId, pilot.privateKeyPath],
    ["2", "3", join(root, "queue.pem")],
  );

  assert.throws(
    () => loadQueueConfig({ ...product, GROM_GITHUB_APP_ID: undefined }),
    /missing GROM_GITHUB_APP_ID/u,
  );
  assert.throws(
    () => loadQueueConfig({ ...product, GROM_QUEUE_GITHUB_INSTALLATION_ID: "0" }),
    /GROM_QUEUE_GITHUB_INSTALLATION_ID/u,
  );
  assert.throws(
    () => loadQueueConfig({ ...product, GROM_GITHUB_APP_PRIVATE_KEY_PATH: "relative.pem" }),
    /GROM_GITHUB_APP_PRIVATE_KEY_PATH must be an absolute path/u,
  );
});

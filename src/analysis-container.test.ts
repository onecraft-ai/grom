import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AnalysisContainerNotStartedError,
  type AnalysisContainerRequest,
  analysisContainerCreateArguments,
  analysisContainerMemoryBytes,
  analysisContainerProcessFloorBytes,
  analysisContainerTmpBytes,
  dockerCallDiagnostic,
  maxAnalysisWorkspaceBytes,
  resolveTrustedDockerExecutable,
  runAnalysisContainer,
  settleOwnedContainers,
} from "./analysis-container.js";

const localDockerPath = "/usr/local/bin/docker";
const systemDockerPath = "/usr/bin/docker";
const missingDockerEntry = Object.assign(new Error("Docker entry is missing"), { code: "ENOENT" });
const trustedDockerFile = { isFile: () => true, mode: 0o755, uid: 0 };

test("Linux uses the system Docker CLI when the local entry is absent", () => {
  const probes: string[] = [];
  const executable = resolveTrustedDockerExecutable("linux", {
    lstatSync: (path) => {
      probes.push(path);
      if (path === localDockerPath) throw missingDockerEntry;
      return { isSymbolicLink: () => false, mode: 0o755, uid: 0 };
    },
    realpathSync: (path) => path,
    statSync: () => trustedDockerFile,
  });
  assert.equal(executable, systemDockerPath);
  assert.deepEqual(probes, [localDockerPath, systemDockerPath]);
});

test("Linux rejects an untrusted local Docker CLI without probing the system entry", () => {
  assert.throws(
    () =>
      resolveTrustedDockerExecutable("linux", {
        lstatSync: (path) => {
          assert.equal(path, localDockerPath);
          return { isSymbolicLink: () => false, mode: 0o775, uid: 0 };
        },
        realpathSync: (path) => path,
        statSync: () => ({ ...trustedDockerFile, mode: 0o775 }),
      }),
    {
      name: AnalysisContainerNotStartedError.name,
      message: "Docker CLI must be a trusted non-writable regular file",
    },
  );
});

test("Linux rejects a dangling local Docker symlink without probing the system entry", () => {
  assert.throws(
    () =>
      resolveTrustedDockerExecutable("linux", {
        lstatSync: (path) => {
          assert.equal(path, localDockerPath);
          return { isSymbolicLink: () => true, mode: 0o777, uid: 0 };
        },
        realpathSync: () => {
          throw missingDockerEntry;
        },
        statSync: () => assert.fail("Cannot stat an unresolved target"),
      }),
    missingDockerEntry,
  );
});

test("Linux refuses to start when both Docker CLI entries are absent", () => {
  const probes: string[] = [];
  assert.throws(
    () =>
      resolveTrustedDockerExecutable("linux", {
        lstatSync: (path) => {
          probes.push(path);
          throw missingDockerEntry;
        },
        realpathSync: () => assert.fail("Cannot resolve a missing entry"),
        statSync: () => assert.fail("Cannot stat a missing entry"),
      }),
    AnalysisContainerNotStartedError,
  );
  assert.deepEqual(probes, [localDockerPath, systemDockerPath]);
});

test("macOS does not fall back to the system Docker CLI when /usr/local/bin/docker is absent", () => {
  const probes: string[] = [];
  assert.throws(
    () =>
      resolveTrustedDockerExecutable("darwin", {
        lstatSync: (path) => {
          probes.push(path);
          throw missingDockerEntry;
        },
        realpathSync: () => assert.fail("Cannot resolve a missing entry"),
        statSync: () => assert.fail("Cannot stat a missing entry"),
      }),
    AnalysisContainerNotStartedError,
  );
  assert.deepEqual(probes, [localDockerPath]);
});

test("Linux does not fall back on non-ENOENT lstat errors and rejects untrusted system Docker", () => {
  const permissionDenied = Object.assign(new Error("Permission denied"), { code: "EACCES" });
  assert.throws(
    () =>
      resolveTrustedDockerExecutable("linux", {
        lstatSync: (path) => {
          assert.equal(path, localDockerPath);
          throw permissionDenied;
        },
        realpathSync: () => assert.fail("Cannot resolve a failed lstat"),
        statSync: () => assert.fail("Cannot stat a failed lstat"),
      }),
    permissionDenied,
  );
  for (const [label, realpath, stat] of [
    ["non-root owner", systemDockerPath, { ...trustedDockerFile, uid: 1000 }],
    ["wrong basename", "/usr/bin/podman", trustedDockerFile],
    ["group-writable", systemDockerPath, { ...trustedDockerFile, mode: 0o775 }],
  ] as const) {
    assert.throws(
      () =>
        resolveTrustedDockerExecutable("linux", {
          lstatSync: (path) => {
            if (path === localDockerPath) throw missingDockerEntry;
            return { isSymbolicLink: () => false, mode: stat.mode, uid: stat.uid };
          },
          realpathSync: () => realpath,
          statSync: () => stat,
        }),
      AnalysisContainerNotStartedError,
      label,
    );
  }
});

function request(maxBytes: number, snapshotPath: string) {
  return {
    image: `grom-compute@sha256:${"a".repeat(64)}`,
    snapshotPath,
    command: ["/bin/sh", "-lc", "true"],
    environmentSource: {},
    allowedEnvironmentNames: [],
    forbiddenCredentialValues: [],
    timeoutMs: 1_000,
    maxOutputBytes: 1_024,
    writableWorkspace: { maxBytes },
  } as const;
}

// A workspace tmpfs counts against the container's memory cgroup. Reject a size near the memory
// limit before launch to avoid an OOM kill during analysis.
test("a writable workspace larger than the analysis container can hold is refused before start", async () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-workspace-limit-"));
  try {
    assert.equal(
      maxAnalysisWorkspaceBytes + analysisContainerTmpBytes + analysisContainerProcessFloorBytes,
      analysisContainerMemoryBytes,
    );
    await assert.rejects(
      runAnalysisContainer(request(maxAnalysisWorkspaceBytes + 1, directory)),
      (error: unknown) =>
        error instanceof AnalysisContainerNotStartedError &&
        error.message === "analysis writable workspace limit is invalid",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fakeDocker(listings: readonly ({ ids: readonly string[] } | { failure: string })[]) {
  let clock = 0;
  let calls = 0;
  const removed: string[] = [];
  return {
    removed,
    elapsed: () => clock,
    docker: {
      list: (timeoutMs: number) => {
        const listing = listings[Math.min(calls, listings.length - 1)];
        calls += 1;
        assert.ok(listing !== undefined);
        if (!("ids" in listing)) clock += timeoutMs;
        return "ids" in listing
          ? { ok: true as const, ids: listing.ids }
          : { ok: false as const, diagnostic: listing.failure };
      },
      remove: (id: string) => {
        removed.push(id);
      },
      sleep: (ms: number) => {
        clock += ms;
      },
      now: () => clock,
    },
  };
}

// GitHub treats a webhook as failed after 10 seconds without a response, and cleanup can block the
// event loop.
test("cleanup against a hanging docker gives up within the webhook response window", () => {
  const { docker, elapsed } = fakeDocker([
    { failure: "status=none signal=sigterm code=etimedout" },
  ]);
  assert.throws(() => settleOwnedContainers(docker), /analysis container cleanup failed/u);
  assert.ok(elapsed() < 10_000, `cleanup blocked for ${String(elapsed())} ms`);
});

// A hung docker container ls during cleanup can discard a completed review.
test("a single failed ownership listing during cleanup does not fail a finished run", () => {
  const { docker, removed } = fakeDocker([
    { failure: "status=none signal=sigterm code=etimedout" },
    { ids: ["c".repeat(64)] },
    { ids: [] },
  ]);
  settleOwnedContainers(docker);
  assert.deepEqual(removed, ["c".repeat(64)]);
});

test("cleanup that never confirms removal fails with the docker call diagnostic", () => {
  const { docker } = fakeDocker([{ failure: "status=none signal=sigterm code=etimedout" }]);
  assert.throws(
    () => settleOwnedContainers(docker),
    (error: unknown) =>
      error instanceof Error &&
      !(error instanceof AnalysisContainerNotStartedError) &&
      error.message ===
        "analysis container cleanup failed: status=none signal=sigterm code=etimedout",
  );
});

test("a container that outlives every removal request fails cleanup with its count", () => {
  const { docker, removed } = fakeDocker([{ ids: ["d".repeat(64)] }]);
  assert.throws(
    () => settleOwnedContainers(docker),
    /^Error: analysis container cleanup failed: remaining=1$/u,
  );
  assert.ok(removed.length > 1);
  assert.ok(removed.every((id) => id === "d".repeat(64)));
});

test("a removal that failed once is requested again while the container stays listed", () => {
  const { docker, removed } = fakeDocker([
    { ids: ["e".repeat(64)] },
    { ids: ["e".repeat(64)] },
    { ids: [] },
  ]);
  settleOwnedContainers(docker);
  assert.deepEqual(removed, ["e".repeat(64), "e".repeat(64)]);
});

test("cleanup after creation used up its budget still removes the created container", () => {
  const { docker, removed } = fakeDocker([{ ids: ["f".repeat(64)] }, { ids: [] }]);
  settleOwnedContainers(docker, -1);
  assert.deepEqual(removed, ["f".repeat(64)]);
});

test("cleanup past its creation budget blocks for at most one docker call", () => {
  const { docker, elapsed } = fakeDocker([
    { failure: "status=none signal=sigterm code=etimedout" },
  ]);
  assert.throws(() => settleOwnedContainers(docker, -1), /analysis container cleanup failed/u);
  assert.ok(elapsed() <= 5_000, `cleanup blocked for ${String(elapsed())} ms`);
});

test("a docker call diagnostic separates a timeout from a daemon refusal", () => {
  assert.equal(
    dockerCallDiagnostic({
      status: null,
      signal: "SIGTERM",
      error: Object.assign(new Error("spawnSync docker ETIMEDOUT"), { code: "ETIMEDOUT" }),
    }),
    "status=none signal=sigterm code=etimedout",
  );
  assert.equal(dockerCallDiagnostic({ status: 1, signal: null }), "status=1 signal=none code=none");
});

function providerRequest(
  snapshotPath: string,
  providerControlPlane: NonNullable<AnalysisContainerRequest["providerControlPlane"]>,
  allowedEnvironmentNames: readonly string[],
): AnalysisContainerRequest {
  return {
    image: `grom-provider@sha256:${"b".repeat(64)}`,
    snapshotPath,
    command: ["node", "/opt/grom/dist/engines/claude-auth-runner.js", "api_key"],
    environmentSource: {},
    allowedEnvironmentNames,
    forbiddenCredentialValues: [],
    timeoutMs: 1_000,
    maxOutputBytes: 1_024,
    providerControlPlane,
  };
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}

function passedEnvironment(args: readonly string[]): string[] {
  return args.flatMap((argument, index) => (args[index - 1] === "--env" ? [argument] : []));
}

function mounts(args: readonly string[]): string[] {
  return args.flatMap((argument, index) => (args[index - 1] === "--mount" ? [argument] : []));
}

// API-key planes authenticate from an allowlisted variable: they reach the provider over the
// network but never see a host credential directory or run as the controller identity.
for (const plane of [
  { kind: "claude_api_key", key: "ANTHROPIC_API_KEY" },
  { kind: "codex_api_key", key: "OPENAI_API_KEY" },
] as const) {
  test(`the ${plane.kind} control plane gets network but no credential mount`, () => {
    const directory = mkdtempSync(join(tmpdir(), "grom-api-key-plane-"));
    try {
      const args = analysisContainerCreateArguments(
        providerRequest(directory, { kind: plane.kind }, [plane.key, "HTTPS_PROXY"]),
        "owner",
        true,
      );
      assert.equal(valueAfter(args, "--network"), "bridge");
      assert.equal(valueAfter(args, "--user"), "65532:65532");
      assert.equal(args.includes("--read-only"), true);
      assert.deepEqual(mounts(args), [
        `type=bind,src=${realpathSync(directory)},dst=/workspace,readonly`,
      ]);
      assert.deepEqual(passedEnvironment(args), [plane.key, "HTTPS_PROXY"]);
      assert.equal(
        args.some((argument) => /CLAUDE_CONFIG_DIR|CODEX_HOME|NODE_EXTRA_CA_CERTS/u.test(argument)),
        false,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test(`the ${plane.kind} control plane refuses a writable workspace`, () => {
    const directory = mkdtempSync(join(tmpdir(), "grom-api-key-plane-"));
    try {
      assert.throws(
        () =>
          analysisContainerCreateArguments(
            {
              ...providerRequest(directory, { kind: plane.kind }, [plane.key]),
              writableWorkspace: { maxBytes: 1024 * 1024 },
            },
            "owner",
            false,
          ),
        (error: unknown) =>
          error instanceof AnalysisContainerNotStartedError &&
          error.message === "provider control plane cannot receive a writable workspace",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("offline compute containers keep no network", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-compute-plane-"));
  try {
    const args = analysisContainerCreateArguments(request(1024 * 1024, directory), "owner", false);
    assert.equal(valueAfter(args, "--network"), "none");
    assert.deepEqual(passedEnvironment(args), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an unknown provider control plane kind is refused before start", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-unknown-plane-"));
  try {
    const plane = { kind: "openai_gateway" } as unknown as NonNullable<
      AnalysisContainerRequest["providerControlPlane"]
    >;
    assert.throws(
      () => analysisContainerCreateArguments(providerRequest(directory, plane, []), "owner", false),
      (error: unknown) =>
        error instanceof AnalysisContainerNotStartedError &&
        error.message === "analysis provider control plane is invalid",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("larger operator-configured container resources flow into Docker create arguments", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-large-resources-"));
  try {
    const largeResources = {
      memoryBytes: 4 * 1024 * 1024 * 1024,
      cpus: 4,
      pidsLimit: 2048,
      tmpBytes: 256 * 1024 * 1024,
      workspaceBytes: 2 * 1024 * 1024 * 1024,
      maxStdoutBufferBytes: 128 * 1024 * 1024,
    };
    const args = analysisContainerCreateArguments(
      {
        ...request(2 * 1024 * 1024 * 1024, directory),
        resources: largeResources,
      },
      "owner",
      false,
    );
    assert.equal(valueAfter(args, "--memory"), `${String(largeResources.memoryBytes)}b`);
    assert.equal(valueAfter(args, "--cpus"), "4");
    assert.equal(valueAfter(args, "--pids-limit"), "2048");
    const tmpfsMounts = args.flatMap((argument, index) =>
      args[index - 1] === "--tmpfs" ? [argument] : [],
    );
    assert.equal(
      tmpfsMounts.some(
        (mount) => mount.startsWith("/workspace:") && mount.includes("size=2147483648"),
      ),
      true,
    );
    assert.equal(
      tmpfsMounts.some((mount) => mount.startsWith("/tmp:") && mount.includes("size=268435456")),
      true,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("container resources whose tmpfs mounts and process floor exceed memory are refused before start", () => {
  const directory = mkdtempSync(join(tmpdir(), "grom-invalid-cgroup-"));
  try {
    assert.throws(
      () =>
        analysisContainerCreateArguments(
          {
            ...request(1024 * 1024, directory),
            resources: {
              memoryBytes: 512 * 1024 * 1024,
              cpus: 1,
              pidsLimit: 512,
              tmpBytes: 128 * 1024 * 1024,
              workspaceBytes: 384 * 1024 * 1024,
              maxStdoutBufferBytes: 64 * 1024 * 1024,
            },
          },
          "owner",
          false,
        ),
      (error: unknown) =>
        error instanceof AnalysisContainerNotStartedError &&
        error.message === "analysis container tmpfs mounts and process floor exceed memory limit",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const workspace = process.cwd();
assert.equal(workspace.includes(","), false, "workspace path cannot contain a comma");

const modeArg = process.argv.find((arg) => arg.startsWith("--mode="));
const mode = modeArg === undefined ? "all" : modeArg.slice("--mode=".length);
if (mode !== "all" && mode !== "isolation" && mode !== "claude-sdk") {
  throw new Error(`unsupported mode: ${mode}`);
}

const dockerfile = `FROM docker:29.10.1-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25 AS docker_cli
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
COPY --from=docker_cli /usr/local/bin/docker /usr/local/bin/docker
`;
const build = spawnSync("docker", ["build", "--quiet", "-"], {
  encoding: "utf8",
  input: dockerfile,
  stdio: ["pipe", "pipe", "inherit"],
});
assert.equal(build.status, 0, "failed to build the pinned security acceptance runner");
const runnerImage = build.stdout.trim();
assert.match(runnerImage, /^sha256:[a-f0-9]{64}$/);

let claudeImageTag;
if (mode === "all" || mode === "claude-sdk") {
  claudeImageTag = `grom-claude:acceptance-${String(process.pid)}-${String(Date.now())}`;
  const claudeBuild = spawnSync(
    "docker",
    ["build", "--progress=plain", "-t", claudeImageTag, "-f", "docker/claude.Dockerfile", "."],
    {
      stdio: "inherit",
    },
  );
  assert.equal(claudeBuild.status, 0, "failed to build docker/claude.Dockerfile on host");
}

try {
  const pattern =
    mode === "isolation"
      ? "^analysis container(?!: grom-claude)"
      : mode === "claude-sdk"
        ? "^analysis container: grom-claude"
        : "analysis container";
  const envArgs = [
    "--env",
    "GROM_SECURITY_CONTAINER_ACCEPTANCE=1",
    "--env",
    `GROM_SECURITY_HOST_UID=${String(process.getuid())}`,
    "--env",
    `GROM_SECURITY_HOST_GID=${String(process.getgid())}`,
  ];
  if (claudeImageTag !== undefined) {
    envArgs.push("--env", `GROM_SECURITY_CLAUDE_IMAGE=${claudeImageTag}`);
  }

  const run = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      ...envArgs,
      "--mount",
      `type=bind,src=${workspace},dst=${workspace}`,
      "--mount",
      "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock",
      "--workdir",
      workspace,
      runnerImage,
      "node",
      "--test",
      `--test-name-pattern=${pattern}`,
      "dist/security-acceptance.test.js",
    ],
    { stdio: "inherit" },
  );
  assert.equal(run.status, 0, "security container acceptance failed");
} finally {
  if (claudeImageTag !== undefined) {
    spawnSync("docker", ["rmi", claudeImageTag], { stdio: "inherit" });
  }
}

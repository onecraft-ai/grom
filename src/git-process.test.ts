import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  execFileAsync,
  git,
  gitArguments,
  gitEnvironment,
  gitFailure,
  splitNul,
  withTemporaryGitCredentials,
} from "./git-process.js";

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "grom-git-process-"));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("splitNul drops only the trailing terminator and keeps empty inner fields", () => {
  assert.deepEqual(splitNul(""), []);
  assert.deepEqual(splitNul("a\0"), ["a"]);
  assert.deepEqual(splitNul("a\0b"), ["a", "b"]);
  assert.deepEqual(splitNul("a\0\0b\0"), ["a", "", "b"]);
  assert.deepEqual(splitNul("path with\ttab\0"), ["path with\ttab"]);
});

test("git environment isolates configuration and prompts under the given home", () => {
  const environment = gitEnvironment("/isolated/home");
  assert.deepEqual(environment, {
    PATH: process.env.PATH,
    HOME: "/isolated/home",
    XDG_CONFIG_HOME: "/isolated/home",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  });
});

test("git arguments always pin the repository through --git-dir", () => {
  assert.deepEqual(gitArguments("/repo.git", ["rev-parse", "HEAD"]), [
    "--git-dir=/repo.git",
    "rev-parse",
    "HEAD",
  ]);
});

test("git runs against a bare repository and reports failures by subcommand only", async () => {
  await withDirectory(async (directory) => {
    const repositoryPath = join(directory, "objects.git");
    await execFileAsync("git", ["init", "--bare", repositoryPath], {
      env: gitEnvironment(directory),
    });
    const bare = await git(repositoryPath, ["rev-parse", "--is-bare-repository"]);
    assert.equal(bare.trim(), "true");
    const failing = ["-c", "core.secret=value", "rev-parse", "--verify", "missing^{commit}"];
    await assert.rejects(
      git(repositoryPath, failing),
      (error: Error & { code?: unknown; operatorDiagnostic?: string }) => {
        assert.equal(error.message, "git rev-parse failed (128)");
        assert.equal(error.code, 128);
        assert.ok(error.operatorDiagnostic !== undefined && error.operatorDiagnostic.length <= 200);
        assert.doesNotMatch(error.message, /core\.secret/u);
        return true;
      },
    );
  });
});

test("git failure passes aborts through and keeps a stderr tail", () => {
  const abort = Object.assign(new Error("aborted"), { code: "ABORT_ERR" });
  assert.equal(gitFailure(["fetch"], abort), abort);
  const failure = gitFailure(["--no-pager", "Weird Command"], {
    code: "ENOENT",
    stderr: `${"x".repeat(300)}cause`,
  }) as Error & { code?: unknown; operatorDiagnostic?: string };
  assert.equal(failure.message, "git command failed (ENOENT)");
  assert.equal(failure.code, "ENOENT");
  assert.equal(failure.operatorDiagnostic?.length, 200);
  assert.ok(failure.operatorDiagnostic?.endsWith("cause"));
});

test("temporary credentials exist owner-only during the run and are removed on failure", async () => {
  await withDirectory(async (directory) => {
    const credentialsPath = join(directory, "git-credentials");
    const input = { root: directory, owner: "octo", name: "repo", token: "tok/en+value" };
    const result = await withTemporaryGitCredentials(input, async (credentialArguments) => {
      assert.deepEqual(credentialArguments, [
        "-c",
        `credential.helper=store --file=${credentialsPath}`,
        "-c",
        "credential.useHttpPath=true",
      ]);
      assert.equal(statSync(credentialsPath).mode & 0o777, 0o600);
      assert.equal(
        readFileSync(credentialsPath, "utf8"),
        "https://x-access-token:tok%2Fen%2Bvalue@github.com/octo/repo.git\n",
      );
      return "fetched";
    });
    assert.equal(result, "fetched");
    assert.equal(existsSync(credentialsPath), false);

    await assert.rejects(
      withTemporaryGitCredentials(input, async () => {
        throw new Error("fetch failed");
      }),
      /fetch failed/,
    );
    assert.equal(existsSync(credentialsPath), false);
  });
});

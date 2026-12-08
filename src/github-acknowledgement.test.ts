import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubRestApi } from "./github-publication.js";
import {
  acknowledgeGitHubWork,
  acknowledgementTargetForDelivery,
} from "./github-acknowledgement.js";

class ReactionApi implements GitHubRestApi {
  readonly reactions: Array<Record<string, unknown>> = [];
  readonly paths: string[] = [];

  async request(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<unknown> {
    this.paths.push(`${method} ${path}`);
    if (method === "GET" && path.endsWith("/reactions?content=eyes&per_page=100")) {
      return structuredClone(this.reactions);
    }
    if (method === "POST" && path.endsWith("/reactions")) {
      assert.deepEqual(body, { content: "eyes" });
      const reaction = {
        id: 41,
        content: "eyes",
        user: { login: "grom-app[bot]" },
      };
      this.reactions.push(reaction);
      return structuredClone(reaction);
    }
    throw new Error(`unexpected GitHub request: ${method} ${path}`);
  }
}

test("acknowledges an issue or pull request body once with the App-owned eyes reaction", async () => {
  const api = new ReactionApi();
  const input = {
    api,
    appSlug: "grom-app",
    owner: "maintainer",
    repository: "grom",
    target: { kind: "subject" as const, number: 4 },
  };

  assert.deepEqual(await acknowledgeGitHubWork(input), {
    disposition: "created",
    reactionId: "41",
  });
  assert.deepEqual(await acknowledgeGitHubWork(input), {
    disposition: "existing",
    reactionId: "41",
  });
  assert.equal(api.reactions.length, 1);
});

test("acknowledges the exact manual command comment instead of the pull request body", async () => {
  const api = new ReactionApi();

  await acknowledgeGitHubWork({
    api,
    appSlug: "grom-app",
    owner: "maintainer",
    repository: "grom",
    target: { kind: "comment", id: "5000000001" },
  });

  assert.deepEqual(api.paths, [
    "GET /repos/maintainer/grom/issues/comments/5000000001/reactions?content=eyes&per_page=100",
    "POST /repos/maintainer/grom/issues/comments/5000000001/reactions",
  ]);
});

test("manual review and triage deliveries target their exact command comment", () => {
  assert.deepEqual(
    acknowledgementTargetForDelivery({
      eventName: "issue_comment",
      subjectNumber: 7,
      payload: { comment: { id: 5000000001 } },
    }),
    { kind: "comment", id: "5000000001" },
  );
  assert.deepEqual(
    acknowledgementTargetForDelivery({ eventName: "issues", subjectNumber: 7, payload: {} }),
    { kind: "subject", number: 7 },
  );
});

test("acknowledgement scans past page 1 when >100 eyes reactions exist", async () => {
  const paths: string[] = [];
  const api: GitHubRestApi = {
    async request(method, path) {
      paths.push(`${method} ${path}`);
      if (
        method === "GET" &&
        path === "/repos/maintainer/grom/issues/7/reactions?content=eyes&per_page=100"
      ) {
        return Array.from({ length: 100 }, (_, index) => ({
          id: 1000 + index,
          content: "eyes",
          user: { login: `user-${String(index)}` },
        }));
      }
      if (
        method === "GET" &&
        path === "/repos/maintainer/grom/issues/7/reactions?content=eyes&per_page=100&page=2"
      ) {
        return [
          {
            id: 4242,
            content: "eyes",
            user: { login: "grom-app[bot]" },
          },
        ];
      }
      throw new Error(`unexpected GitHub request: ${method} ${path}`);
    },
  };

  assert.deepEqual(
    await acknowledgeGitHubWork({
      api,
      appSlug: "grom-app",
      owner: "maintainer",
      repository: "grom",
      target: { kind: "subject", number: 7 },
    }),
    { disposition: "existing", reactionId: "4242" },
  );
  assert.deepEqual(paths, [
    "GET /repos/maintainer/grom/issues/7/reactions?content=eyes&per_page=100",
    "GET /repos/maintainer/grom/issues/7/reactions?content=eyes&per_page=100&page=2",
  ]);
});

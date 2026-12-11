import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parsePullRequestStack, stackLayerTrunk } from "./pull-request-stack.js";

const baseSha = "1".repeat(40);
const trunkTipSha = "6".repeat(40);

test("pull request stack parses from REST and webhook payloads, including a null base SHA", () => {
  assert.equal(parsePullRequestStack({ number: 1 }), null);
  assert.equal(parsePullRequestStack({ number: 1, stack: null }), null);
  const rest = {
    number: 12,
    base: { ref: "layer-1", sha: baseSha },
    stack: { id: 901, number: 4, position: 2, size: 3, base: { ref: "main", sha: trunkTipSha } },
  };
  assert.deepEqual(parsePullRequestStack(rest), {
    number: 4,
    position: 2,
    size: 3,
    base: { ref: "main", sha: trunkTipSha },
  });
  const webhookPayload = {
    action: "synchronize",
    number: 12,
    pull_request: { ...rest, stack: { ...rest.stack, base: { ref: "release/1.x", sha: null } } },
  };
  assert.deepEqual(parsePullRequestStack(webhookPayload.pull_request), {
    number: 4,
    position: 2,
    size: 3,
    base: { ref: "release/1.x", sha: null },
  });
  for (const stack of [
    { number: 4, position: 4, size: 3, base: { ref: "main", sha: null } },
    { number: 4, position: 0, size: 3, base: { ref: "main", sha: null } },
    { number: 4, position: 1, size: 3, base: { ref: "", sha: null } },
    { number: 4, position: 1, size: 3, base: { ref: "main", sha: "not-a-sha" } },
    { number: 4, position: 1, size: 3 },
    "stack",
  ]) {
    assert.throws(() => parsePullRequestStack({ stack }), /GitHub pull request stack/u);
  }
});

// Pull request bodies recorded from live GitHub REST responses on 2026-12-11: a two-layer stack in
// a private repository (lower-layer branch name neutralized) and an open three-layer sandbox stack.
// The `stack` objects are verbatim.
function recordedPullRequest(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join("fixtures", "github-pull-request-stack", `${name}.json`), "utf8"),
  ) as Record<string, unknown>;
}

test("recorded GitHub stack responses parse into the documented stack fields", () => {
  const upper = recordedPullRequest("rest-layer-2-of-2");
  const bottom = recordedPullRequest("rest-bottom-1-of-2");
  const open = recordedPullRequest("rest-open-layer-2-of-3");
  assert.deepEqual(parsePullRequestStack(upper), {
    number: 1109,
    position: 2,
    size: 2,
    base: { ref: "main", sha: null },
  });
  assert.deepEqual(parsePullRequestStack(open), {
    number: 4,
    position: 2,
    size: 3,
    base: { ref: "main", sha: "6f633f437915da7de74e926382c5c82bf7adfac4" },
  });
  const baseRef = (pullRequest: Record<string, unknown>) =>
    String((pullRequest.base as { ref: string }).ref);
  assert.equal(stackLayerTrunk(parsePullRequestStack(upper), baseRef(upper)), "main");
  assert.equal(stackLayerTrunk(parsePullRequestStack(open), baseRef(open)), "main");
  assert.equal(stackLayerTrunk(parsePullRequestStack(bottom), baseRef(bottom)), null);
});

test("only a layer whose base branch is not the trunk has a stack trunk", () => {
  const stack = { number: 4, position: 2, size: 3, base: { ref: "main", sha: null } };
  assert.equal(stackLayerTrunk(null, "main"), null);
  assert.equal(stackLayerTrunk({ ...stack, position: 1 }, "main"), null);
  assert.equal(stackLayerTrunk(stack, "layer-1"), "main");
});

import assert from "node:assert/strict";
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

test("only a layer whose base branch is not the trunk has a stack trunk", () => {
  const stack = { number: 4, position: 2, size: 3, base: { ref: "main", sha: null } };
  assert.equal(stackLayerTrunk(null, "main"), null);
  assert.equal(stackLayerTrunk({ ...stack, position: 1 }, "main"), null);
  assert.equal(stackLayerTrunk(stack, "layer-1"), "main");
});

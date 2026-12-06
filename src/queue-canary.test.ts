import assert from "node:assert/strict";
import { test } from "node:test";
import { parseGromConfig, resolveGromConfig } from "./grom-config.js";
import { QueueCanary, type QueueRefPublisher } from "./queue-canary.js";
import { createQueueCanary } from "./queue-command.js";

const sha = "a".repeat(40);
const build = { name: "build", appId: 7 };
const batch = {
  lane: "api",
  batchId: "7",
  candidateSha: sha,
  missingDeadlineMs: 100,
  staleAtMs: 200,
};

class RefPublisher implements QueueRefPublisher {
  readonly refs = new Map<string, string>([["refs/heads/main", sha]]);
  readonly deleted: string[] = [];

  async create(ref: string, candidateSha: string): Promise<void> {
    assert.ok(!this.refs.has(ref));
    this.refs.set(ref, candidateSha);
  }

  async delete(ref: string, expectedSha: string): Promise<void> {
    if (!this.refs.has(ref)) return;
    if (this.refs.get(ref) !== expectedSha) throw new Error("Ref changed");
    this.refs.delete(ref);
    this.deleted.push(ref);
  }
}

test("the queue command can construct a controller only for enabled, resolved canary policy", () => {
  const publisher = new RefPublisher();
  const config = (mode: string, enabled = true) =>
    parseGromConfig(`version: 1\nqueue:\n  enabled: ${enabled}\n  mode: ${mode}\n`);
  const active = config("active");
  const canary = config("canary");
  const narrow = parseGromConfig(
    "version: 1\nqueue:\n  enabled: true\n  mode: canary\n  batch:\n    maxSize: 1\n",
  );
  const controller = createQueueCanary(resolveGromConfig(active, narrow).config.queue, publisher);
  assert.ok(controller);
  const candidates = [1, 2].map((prNumber) => ({
    prNumber,
    changedPaths: [`src/api/${prNumber}.ts`],
    priority: 0,
    enqueuedAtMs: 0,
    bypassCount: 0,
  }));
  assert.deepEqual(controller.planBatch(candidates, { nowMs: 0, agingStepMs: 1 }).members, [
    candidates[0],
  ]);
  for (const [instance, repository] of [
    [active, active],
    [canary, config("shadow")],
    [canary, config("canary", false)],
    [canary, undefined],
  ] as const) {
    assert.equal(
      createQueueCanary(resolveGromConfig(instance, repository).config.queue, publisher),
      null,
    );
  }
});

test("canary publishes the exact candidate and cleans completed, superseded and stale refs", async () => {
  const publisher = new RefPublisher();
  const canary = new QueueCanary(publisher);
  const completed = await canary.publish(batch);
  const superseded = await canary.publish({ ...batch, batchId: "8", lane: "services/a" });
  const stale = await canary.publish({ ...batch, batchId: "9", lane: "/" });
  const active = await canary.publish({ ...batch, batchId: "10", staleAtMs: 300 });
  assert.equal(completed, "refs/heads/grom-queue/api/batch-7");
  assert.equal(superseded, "refs/heads/grom-queue/services%2Fa/batch-8");
  assert.equal(stale, "refs/heads/grom-queue/%2F/batch-9");
  assert.equal(publisher.refs.get(completed), sha);

  const observation = {
    sha,
    complete: true,
    checks: [{ ...build, conclusion: "success" }],
  } as const;
  assert.deepEqual(canary.evaluate(completed, [build], observation, 99), { status: "passed" });
  assert.throws(() => canary.evaluate(completed, [build], observation, 99), /inactive/);
  canary.supersede(superseded);
  assert.throws(() => canary.evaluate(superseded, [build], observation, 99), /inactive/);
  await canary.cleanup(199);
  assert.deepEqual(publisher.deleted, [completed, superseded]);

  assert.throws(() => canary.evaluate(stale, [build], observation, 200), /stale/);
  await canary.cleanup(200);
  assert.deepEqual(publisher.deleted, [completed, superseded, stale]);
  assert.deepEqual([...publisher.refs.keys()], ["refs/heads/main", active]);
});

test("a canary ref stays active for a retry of the same candidate after an infra failure", async () => {
  const publisher = new RefPublisher();
  const canary = new QueueCanary(publisher);
  const ref = await canary.publish(batch);
  const evaluateAttempt = (conclusion: "timed_out" | "success", nowMs: number) =>
    canary.evaluate(
      ref,
      [build],
      { sha, complete: true, checks: [{ ...build, conclusion }] },
      nowMs,
    );

  assert.deepEqual(evaluateAttempt("timed_out", 98), {
    status: "infra_failure",
    reason: "timed_out",
  });
  await canary.cleanup(98);
  assert.equal(publisher.refs.get(ref), sha);
  assert.deepEqual(evaluateAttempt("success", 99), { status: "passed" });
  assert.throws(() => evaluateAttempt("success", 99), /inactive/);
  await canary.cleanup(99);
  assert.deepEqual(publisher.deleted, [ref]);
});

test("a missing required check becomes terminal at the deadline and the ref can be cleaned", async () => {
  const publisher = new RefPublisher();
  const canary = new QueueCanary(publisher);
  const ref = await canary.publish(batch);
  const observation = {
    sha,
    complete: true,
    checks: [{ ...build, appId: 8, conclusion: "success" }],
  } as const;
  assert.deepEqual(canary.evaluate(ref, [build], observation, 99), {
    status: "pending",
    reason: "check_never_reported",
  });
  await canary.cleanup(99);
  assert.equal(publisher.refs.get(ref), sha);
  assert.deepEqual(canary.evaluate(ref, [build], observation, 100), {
    status: "checks_missing",
    reason: "check_never_reported",
  });
  await canary.cleanup(100);
  assert.equal(publisher.refs.has(ref), false);
});

test("cleanup preserves a changed ref and can be called again after a failed delete", async () => {
  const publisher = new RefPublisher();
  const canary = new QueueCanary(publisher);
  const ref = await canary.publish(batch);
  const changedSha = "b".repeat(40);
  publisher.refs.set(ref, changedSha);
  canary.supersede(ref);
  await assert.rejects(canary.cleanup(0), AggregateError);
  assert.equal(publisher.refs.get(ref), changedSha);

  publisher.refs.delete(ref);
  await canary.cleanup(0);
  assert.equal(await canary.publish(batch), ref);
});

test("cleanup deletes later refs even when an earlier delete fails", async () => {
  const publisher = new RefPublisher();
  const canary = new QueueCanary(publisher);
  const changed = await canary.publish(batch);
  const laterBatch = { ...batch, batchId: "8" };
  const later = await canary.publish(laterBatch);
  const changedSha = "b".repeat(40);
  publisher.refs.set(changed, changedSha);
  canary.supersede(changed);
  canary.supersede(later);

  await assert.rejects(canary.cleanup(0), (error: unknown) => {
    assert.deepEqual(publisher.deleted, [later]);
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [new Error("Ref changed")]);
    return true;
  });
  assert.equal(publisher.refs.get(changed), changedSha);
  assert.equal(await canary.publish(laterBatch), later);
});

test("publication reserves each ref during creation and tracks ambiguous failures for cleanup", async () => {
  const remote = new RefPublisher();
  const canary = new QueueCanary({
    async create(ref, candidateSha) {
      await remote.create(ref, candidateSha);
      throw new Error("Response lost");
    },
    delete: (ref, expectedSha) => remote.delete(ref, expectedSha),
  });

  const published = canary.publish(batch);
  const rejected = assert.rejects(published, /Response lost/);
  await assert.rejects(canary.publish(batch), /already tracked/);
  await rejected;
  await canary.cleanup(0);
  assert.deepEqual([...remote.refs.keys()], ["refs/heads/main"]);
});

test("malformed batch identity, candidate or deadlines never reach the publisher", async () => {
  const publisher = new RefPublisher();
  const canary = new QueueCanary(publisher);
  await assert.rejects(canary.publish({ ...batch, batchId: "../main" }), /Invalid/);
  await assert.rejects(canary.publish({ ...batch, lane: "" }), /Invalid/);
  await assert.rejects(canary.publish({ ...batch, candidateSha: "main" }), /Invalid/);
  await assert.rejects(canary.publish({ ...batch, staleAtMs: 100 }), /Invalid/);
  assert.deepEqual([...publisher.refs.keys()], ["refs/heads/main"]);
});

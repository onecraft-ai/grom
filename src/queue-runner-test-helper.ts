import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFileAsync, gitEnvironment } from "./git-process.js";
import { defaultGromConfig } from "./grom-config.js";
import { ActiveQueueRunner } from "./queue-active-runner.js";
import { CanaryQueueRunner } from "./queue-canary-runner.js";
import type { QueueRefPublisher } from "./queue-ephemeral-ref.js";
import { createQueueFlightRecorder } from "./queue-flight-recorder.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { QueueGitHubPoller } from "./queue-github-poller.js";
import type { QueueLandingOutcome } from "./queue-landing.js";
import {
  createGitHubQueueLandingObserver,
  createGitQueueRefPush,
  QueueEphemeralRefPublisher,
  QueueLander,
  type QueueRefUpdate,
} from "./queue-landing.js";
import { QueueRunner } from "./queue-runner.js";
import { QueueCheckRunSync, type QueuePolicy } from "./queue-runtime-policy.js";
import { ShadowQueueRunner } from "./queue-shadow-runner.js";
import { QueueSpeculation } from "./queue-speculation.js";
import { verifyQueueReplay } from "./queue-state-machine.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

type RunnerOptions = Omit<ConstructorParameters<typeof QueueRunner>[0], "modes" | "queuePolicy"> & {
  readonly queuePolicy?: ConstructorParameters<typeof QueueRunner>[0]["queuePolicy"];
  readonly lander?: Pick<QueueLander, "reconcile" | "selectFastPath" | "land">;
  readonly refPublisher?: QueueRefPublisher;
  readonly onLanding?: (outcome: QueueLandingOutcome) => void;
};

export function makeTestQueueRunner(options: RunnerOptions) {
  const { lander, onLanding } = options;
  const shadow = new ShadowQueueRunner(options);
  const queuePolicy = options.queuePolicy ?? {
    resolve: async () => ({ ...defaultGromConfig.queue, enabled: true, mode: "shadow" as const }),
  };
  if (lander === undefined) return new QueueRunner({ ...options, queuePolicy, modes: { shadow } });

  const refPublisher = options.refPublisher ?? {
    async create() {
      assert.fail("Unexpected publication");
    },
    async delete() {
      assert.fail("Unexpected deletion");
    },
  };
  const speculation = new QueueSpeculation({ ...options, refPublisher });
  return new QueueRunner({
    ...options,
    queuePolicy,
    modes: {
      shadow,
      canary: new CanaryQueueRunner(speculation, options.repository),
      active: new ActiveQueueRunner({
        ...options,
        lander,
        speculation,
        ...(onLanding && { onLanding }),
      }),
    },
    speculation,
    landingReconciler: lander,
  });
}

const speculativeScenarios = [
  "land",
  "receipt",
  "land_prefix",
  "preempt",
  "opt_out",
  "bisect",
  "interaction",
  "retry",
  "missing",
  "ref_publish_failed",
  "shadow_downgrade",
  "disabled_downgrade",
  "canary_to_active",
  "mode_retry_cap",
  "receipt_shadow",
  "receipt_disabled",
] as const;

export function speculativeQueueScenario(scenario: (typeof speculativeScenarios)[number]): void {
  test(`hosted speculative queue: ${scenario}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "queue-speculation-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const work = join(root, "work");
    const remote = join(root, "remote.git");
    const env = {
      ...gitEnvironment(root),
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    const runGit = async (directory: string, ...args: string[]) =>
      (
        await execFileAsync("git", ["-C", directory, ...args], { env, encoding: "utf8" })
      ).stdout.trim();
    await mkdir(work);
    await runGit(work, "init", "--initial-branch=main");
    await runGit(work, "commit", "--allow-empty", "-m", "base");
    const base = await runGit(work, "rev-parse", "HEAD");
    const heads = new Map<number, string>();
    for (const number of [1, 2]) {
      await runGit(work, "switch", "-c", `pull-${number}`, base);
      await mkdir(join(work, "src"), { recursive: true });
      await writeFile(join(work, "src", `feature-${number}.ts`), `pull ${number}\n`);
      await runGit(work, "add", ".");
      await runGit(work, "commit", "-m", `pull ${number}`);
      heads.set(number, await runGit(work, "rev-parse", "HEAD"));
    }
    await runGit(work, "switch", "main");
    await runGit(work, "commit", "--allow-empty", "-m", "new base");
    const advancedBase = await runGit(work, "rev-parse", "HEAD");
    await runGit(work, "clone", "--bare", ".", remote);
    const target = "refs/heads/main";
    const zero = "0".repeat(40);
    const updates: QueueRefUpdate[] = [];
    const losesReceipt =
      scenario === "receipt" || scenario === "receipt_shadow" || scenario === "receipt_disabled";
    let loseLandingResponse = losesReceipt;
    let losePublicationResponse = scenario === "ref_publish_failed";
    let receiptUnavailable = false;
    let failDeletion = scenario === "ref_publish_failed";
    const seenAtDeletion: (string | undefined)[] = [];
    const refReads: string[] = [];
    const readRef = (ref: string) => runGit(remote, "rev-parse", "--verify", ref).catch(() => null);
    const transport = {
      readRef(ref: string) {
        refReads.push(ref);
        if (ref === target && receiptUnavailable) return Promise.resolve(null);
        return readRef(ref);
      },
      async updateRef(update: QueueRefUpdate) {
        updates.push(update);
        const { ref, afterOid, beforeOid } = update;
        if ((await readRef(ref)) !== beforeOid) return { status: "refused" } as const;
        if (afterOid === zero) {
          seenAtDeletion.push(batchFor(beforeOid)?.state);
          if (failDeletion) {
            failDeletion = false;
            throw new Error("Transient ref deletion failure");
          }
        }
        await (afterOid === zero
          ? runGit(remote, "update-ref", "-d", ref, beforeOid)
          : runGit(remote, "update-ref", ref, afterOid, beforeOid));
        if (ref === target && loseLandingResponse) {
          loseLandingResponse = false;
          throw new Error("Landing response lost");
        }
        return { status: "updated" } as const;
      },
    };
    let now = Date.parse("2026-03-01T10:00:00Z");
    const repositoryId = 54;
    const repoPath = "/repos/fixture/sample";
    const checks = new Map([...heads.values()].map((head) => [head, "success"]));
    const optedIn = new Set([1, 2]);
    let merged = false;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const api = new QueueGitHubPoller({
      appId: "90",
      installationId: "94",
      privateKey,
      now: () => now,
      fetch: async (targetUrl) => {
        const url = new URL(String(targetUrl));
        if (url.pathname.endsWith("/access_tokens")) {
          return Response.json(
            {
              token: "fixture-token",
              permissions: { metadata: "read", contents: "read", pull_requests: "read" },
              expires_at: new Date(now + 3_600_000).toISOString(),
            },
            { status: 201 },
          );
        }
        const path = url.pathname.slice(repoPath.length);
        if (path === "") return Response.json({});
        if (path === "/branches/main") {
          return Response.json({
            commit: { sha: await readRef(target) },
            protection: { enabled: false },
          });
        }
        if (path === "/rules/branches/main") {
          return Response.json([
            {
              type: "required_status_checks",
              parameters: { required_status_checks: [{ context: "build", integration_id: 7 }] },
            },
          ]);
        }
        if (path === "/pulls") {
          return Response.json(
            [...heads.keys()].map((number) => ({
              number,
              updated_at: new Date(now).toISOString(),
            })),
          );
        }
        const pull = /^\/pulls\/(\d+)$/u.exec(path);
        if (pull !== null) {
          const number = Number(pull[1]);
          return Response.json({
            number,
            state: merged ? "closed" : "open",
            draft: false,
            mergeable: true,
            mergeable_state: "behind",
            labels: optedIn.has(number) ? [{ name: "queue" }] : [],
            head: { sha: heads.get(number), repo: { id: repositoryId } },
            base: { ref: "main", sha: await readRef(target), repo: { id: repositoryId } },
            merged_at: merged ? new Date(now).toISOString() : null,
            merge_commit_sha: merged ? await readRef(target) : null,
          });
        }
        const check = /^\/commits\/([0-9a-f]{40})\/check-runs$/u.exec(path);
        if (check?.[1] !== undefined) {
          const conclusion = checks.get(check[1]);
          return Response.json({
            check_runs:
              conclusion === undefined
                ? []
                : [
                    {
                      id: 1,
                      head_sha: check[1],
                      name: "build",
                      app: { id: 7 },
                      status: conclusion === "pending" ? "in_progress" : "completed",
                      conclusion: conclusion === "pending" ? null : conclusion,
                      started_at: null,
                      completed_at: null,
                    },
                  ],
          });
        }
        if (/^\/commits\/[0-9a-f]{40}\/statuses$/u.test(path)) return Response.json([]);
        if (path === "/actions/runs") return Response.json({ workflow_runs: [] });
        throw new Error(`Unexpected fixture endpoint: ${path}`);
      },
    });
    const database = join(root, "queue.sqlite");
    let repository = await openQueueRepository(database);
    t.after(() => repository.close());
    const flight = createQueueFlightRecorder({
      directory: join(root, "logs"),
      maxFileBytes: 1024 ** 2,
      maxFiles: 3,
      maxTotalBytes: 3 * 1024 ** 2,
    });
    t.after(() => flight.close());
    const mirror = await QueueGitMirror.open(root, repositoryId);
    const push = createGitQueueRefPush({
      repositoryPath: mirror.path,
      owner: "fixture",
      name: "sample",
      tokens: { token: async () => "fixture-token" },
      remote,
    });
    const publications: QueueRefUpdate[] = [];
    const refPublisher = new QueueEphemeralRefPublisher(transport, {
      push: async (update) => {
        publications.push(update);
        const result = await push(update);
        if (losePublicationResponse) {
          losePublicationResponse = false;
          throw new Error("Publication response lost");
        }
        return result;
      },
    });
    const observer = createGitHubQueueLandingObserver(api, repoPath);
    const createLander = () =>
      new QueueLander({
        repositoryId: String(repositoryId),
        ledger: repository,
        transport,
        observer: {
          ...observer,
          async member(prNumber) {
            const headSha = heads.get(prNumber);
            assert.ok(headSha);
            return {
              open: true,
              draft: false,
              headSha,
              baseRef: "main",
              approvalsSatisfied: true,
              writeApprovalOnHead: true,
            };
          },
          contains: (descendant, ancestor) =>
            runGit(remote, "merge-base", "--is-ancestor", ancestor, descendant).then(
              () => true,
              () => false,
            ),
        },
        now: () => now,
      });
    const checkWrites: string[] = [];
    const checkRuns = new QueueCheckRunSync(async ({ prNumber, state }) => {
      checkWrites.push(`${prNumber}:${state}`);
      return { status: "created", checkRunId: String(prNumber) };
    });
    let enabled = true;
    let mode: QueuePolicy["mode"] = "shadow";
    let mirrorReads = 0;
    const makeRunner = () =>
      makeTestQueueRunner({
        owner: "fixture",
        name: "sample",
        repositoryId,
        targetRef: "main",
        api,
        repository,
        mirror,
        flight,
        mirrorTransport: async () => {
          mirrorReads++;
          return { remote };
        },
        recentClosedMs: 600_000,
        now: () => now,
        queuePolicy: {
          resolve: async () => ({
            ...defaultGromConfig.queue,
            enabled,
            mode,
            checkRun: { enabled: true },
          }),
        },
        refPublisher,
        checkRuns,
        lander: createLander(),
      });
    let runner = makeRunner();
    const cycle = () => runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    const batchFor = (oid: string) =>
      [...repository.loadSnapshot().batches.values()].find((batch) => batch.batchSha === oid);
    await cycle();
    assert.equal(publications.length, 0);
    assert.equal(updates.length, 0);
    assert.equal(checkWrites.length, 0);

    mode =
      scenario === "interaction" ||
      scenario === "canary_to_active" ||
      scenario === "preempt" ||
      scenario === "opt_out" ||
      scenario === "bisect" ||
      scenario === "retry" ||
      scenario === "missing"
        ? "canary"
        : "active";
    await cycle();
    const [first] = publications;
    assert.ok(first);
    assert.match(first.ref, /^refs\/heads\/grom-queue\/.+\/batch-/u);
    assert.equal(first.beforeOid, zero);
    assert.equal(await readRef(first.ref), first.afterOid);
    const batch = batchFor(first.afterOid);
    if (scenario === "ref_publish_failed") {
      assert.equal(batch?.state, "cancelled");
      assert.equal(batch?.failureReason, "ref_publish_failed");
      assert.deepEqual(seenAtDeletion, ["testing"]);

      // Reopen the ledger to prove cleanup can resume from a terminal batch after a restart.
      await repository.close();
      repository = await openQueueRepository(database);
      runner = makeRunner();
      now += 1_000;
      await cycle();
      assert.equal(await readRef(first.ref), null);
      assert.deepEqual(seenAtDeletion, ["testing", "cancelled"]);
      const second = publications[1];
      assert.ok(second);
      assert.notEqual(second.ref, first.ref);
      assert.equal(await readRef(second.ref), second.afterOid);
      assert.equal(batchFor(second.afterOid)?.baseSha, advancedBase);
      assert.equal(batchFor(second.afterOid)?.state, "testing");
      assert.deepEqual(
        batchFor(second.afterOid)?.members.map(({ itemId }) => itemId),
        batch?.members.map(({ itemId }) => itemId),
      );
      assert.deepEqual(verifyQueueReplay(repository).mismatches, []);
      await repository.close();
      repository = await openQueueRepository(database);
      runner = makeRunner();
      const readsBeforeRestart = refReads.filter((ref) => ref === first.ref).length;
      await cycle();
      assert.equal(refReads.filter((ref) => ref === first.ref).length, readsBeforeRestart);
      return;
    }
    assert.equal(batch?.state, "testing");
    assert.equal(batch?.simulated, false);
    assert.deepEqual(
      batch?.members.map(({ prHeadSha }) => prHeadSha),
      [...heads.values()],
    );
    assert.deepEqual(checkWrites, ["1:testing", "2:testing"]);
    assert.equal(await readRef(target), advancedBase);
    assert.equal(updates.length, 0);

    // A new runner with the same SQLite ledger polls the exact SHA without pushing again.
    runner = makeRunner();
    checks.set(first.afterOid, "pending");
    await cycle();
    assert.equal(batchFor(first.afterOid)?.state, "testing");
    assert.equal(publications.length, 1);
    assert.deepEqual(checkWrites, ["1:testing", "2:testing"]);
    assert.equal(updates.length, 0);

    if (scenario === "shadow_downgrade" || scenario === "disabled_downgrade") {
      if (scenario === "shadow_downgrade") mode = "shadow";
      else enabled = false;
      const before = repository.loadSnapshot().batches.size;
      const readsBeforeDisable = mirrorReads;
      await cycle();
      if (!enabled) {
        assert.equal(repository.loadSnapshot().batches.size, before);
        assert.equal(mirrorReads, readsBeforeDisable);
      }
      assert.equal(batchFor(first.afterOid)?.state, "superseded");
      assert.equal(batchFor(first.afterOid)?.failureReason, "queue_mode_changed");
      assert.equal(await readRef(first.ref), first.afterOid);
      assert.equal(updates.length, 0);
      assert.equal(publications.length, 1);
      assert.deepEqual(checkWrites, ["1:testing", "2:testing"]);
      await cycle();
      assert.equal(updates.length, 0);

      enabled = true;
      mode = "active";
      await cycle();
      assert.equal(await readRef(first.ref), null);
      assert.deepEqual(seenAtDeletion, ["superseded"]);
      assert.deepEqual(verifyQueueReplay(repository).mismatches, []);
      return;
    } else if (scenario === "mode_retry_cap") {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const published = publications.at(-1);
        assert.ok(published);
        mode = "shadow";
        await cycle();
        assert.equal(batchFor(published.afterOid)?.failureReason, "queue_mode_changed");
        assert.equal(await readRef(published.ref), published.afterOid);
        mode = "active";
        now += 1_000;
        await cycle();
        assert.equal(publications.length, Math.min(3, attempt + 1));
        assert.equal(await readRef(published.ref), null);
      }
      assert.equal(new Set(publications.map(({ ref }) => ref)).size, 3);
    } else if (scenario === "canary_to_active") {
      mode = "active";
      await cycle();
      assert.equal(batchFor(first.afterOid)?.state, "superseded");
      assert.equal(batchFor(first.afterOid)?.failureReason, "queue_mode_changed");
      assert.equal(await readRef(first.ref), null);
      assert.deepEqual(seenAtDeletion, ["testing"]);
      assert.equal(publications.length, 2);
    } else if (scenario === "land" || losesReceipt) {
      checks.set(first.afterOid, "success");
      await cycle();
      if (losesReceipt) {
        assert.equal(batchFor(first.afterOid)?.state, "receipt_pending");
        assert.equal(await readRef(first.ref), first.afterOid);
        // Model the merged pull requests disappearing from GitHub after the target is advanced.
        merged = true;
        if (scenario === "receipt_shadow") mode = "shadow";
        if (scenario === "receipt_disabled") enabled = false;
        runner = makeRunner();
        if (scenario !== "receipt") {
          receiptUnavailable = true;
          await cycle();
          assert.equal(batchFor(first.afterOid)?.state, "receipt_pending");
          assert.equal(updates.length, 1);
          receiptUnavailable = false;
        }
        await cycle();
        if (scenario !== "receipt") {
          assert.equal(batchFor(first.afterOid)?.state, "landed");
          assert.equal(await readRef(first.ref), first.afterOid);
          assert.equal(updates.length, 1);
          assert.deepEqual(seenAtDeletion, []);
          assert.deepEqual(checkWrites, ["1:testing", "2:testing"]);
          enabled = true;
          mode = "canary";
          await cycle();
          assert.equal(await readRef(first.ref), null);
          assert.deepEqual(seenAtDeletion, ["landed"]);
          assert.deepEqual(verifyQueueReplay(repository).mismatches, []);
          return;
        }
      }
      assert.equal(batchFor(first.afterOid)?.state, "landed");
      assert.deepEqual(updates, [
        { ref: target, beforeOid: advancedBase, afterOid: first.afterOid, force: false },
        { ref: first.ref, beforeOid: first.afterOid, afterOid: zero, force: true },
      ]);
      assert.equal(await readRef(target), first.afterOid);
      assert.deepEqual(seenAtDeletion, [scenario === "receipt" ? "receipt_pending" : "landing"]);
    } else if (scenario === "preempt" || scenario === "opt_out") {
      if (scenario === "preempt") await runGit(remote, "update-ref", target, base, advancedBase);
      else optedIn.delete(2);
      await cycle();
      assert.equal(batchFor(first.afterOid)?.state, "superseded");
      assert.equal(
        batchFor(first.afterOid)?.failureReason,
        scenario === "preempt" ? "base_moved" : "member_withdrawn",
      );
      assert.deepEqual(seenAtDeletion, ["testing"]);
    } else if (scenario === "missing") {
      checks.delete(first.afterOid);
      now += 11 * 60_000;
      await cycle();
      assert.equal(batchFor(first.afterOid)?.state, "checks_missing");
      assert.equal(batchFor(first.afterOid)?.failureReason, "check_never_reported");
      for (let attempt = 2; attempt <= 3; attempt++) {
        await cycle();
        assert.equal(publications.length, attempt);
        const next = publications[attempt - 1];
        assert.ok(next);
        assert.notEqual(next.ref, first.ref);
        assert.equal(batchFor(next.afterOid)?.baseSha, advancedBase);
        assert.equal(batchFor(next.afterOid)?.state, "testing");
        now += 11 * 60_000;
        await cycle();
        assert.equal(batchFor(next.afterOid)?.state, "checks_missing");
      }
      await cycle();
      assert.equal(publications.length, 3);
    } else {
      checks.set(first.afterOid, scenario === "retry" ? "timed_out" : "failure");
      await cycle();
      const second = publications[1];
      assert.ok(second);
      assert.notEqual(second.afterOid, first.afterOid);
      assert.equal(await readRef(second.ref), second.afterOid);
      const child = batchFor(second.afterOid);
      assert.equal(child?.baseSha, advancedBase);
      assert.equal(child?.parentBatchId, batch?.id);
      assert.equal(child?.state, "testing");
      assert.deepEqual(
        child?.members.map(({ prHeadSha }) => prHeadSha),
        scenario === "retry" ? [...heads.values()] : [heads.get(1)],
      );
      assert.ok(updates.every(({ ref }) => ref !== target));
      if (scenario === "retry") {
        checks.set(second.afterOid, "timed_out");
        await cycle();
        await cycle();
        assert.equal(batchFor(second.afterOid)?.failureReason, "timed_out");
        assert.equal(await readRef(second.ref), null);
        assert.equal(publications.length, 2);
      } else if (scenario === "land_prefix") {
        checks.set(second.afterOid, "success");
        await cycle();
        assert.equal(await readRef(target), second.afterOid);
        assert.equal(await readRef(second.ref), null);
        assert.equal(batchFor(second.afterOid)?.state, "landed");
        assert.equal(
          [...repository.loadSnapshot().items.values()].find(({ prNumber }) => prNumber === 2)
            ?.state,
          "queued",
        );
      } else if (scenario === "interaction") {
        checks.set(second.afterOid, "success");
        await cycle();
        const suffix = publications[2];
        assert.ok(suffix);
        assert.deepEqual(
          batchFor(suffix.afterOid)?.members.map(({ prHeadSha }) => prHeadSha),
          [heads.get(2)],
        );
        checks.set(suffix.afterOid, "success");
        await cycle();
        assert.equal(batchFor(second.afterOid)?.state, "passed");
        assert.equal(batchFor(suffix.afterOid)?.failureReason, "interaction");
        assert.equal(await readRef(target), advancedBase);
        assert.equal(await readRef(suffix.ref), null);
      } else {
        checks.set(second.afterOid, "failure");
        await cycle();
        assert.equal(batchFor(second.afterOid)?.failureReason, "required_check_failed");
        assert.equal(await readRef(second.ref), null);
        assert.equal(publications.length, 2);
        assert.equal(
          [...repository.loadSnapshot().items.values()].find(({ prNumber }) => prNumber === 2)
            ?.state,
          "queued",
        );
      }
    }
    assert.equal(await readRef(first.ref), null);
    assert.ok(updates.some(({ ref, afterOid }) => ref === first.ref && afterOid === zero));
    assert.deepEqual(verifyQueueReplay(repository).mismatches, []);
  });
}

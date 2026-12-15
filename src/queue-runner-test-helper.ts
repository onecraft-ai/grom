import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { execFileAsync, gitEnvironment } from "./git-process.js";
import { defaultGromConfig, parseGromConfig, resolveGromConfig } from "./grom-config.js";
import { ActiveQueueRunner } from "./queue-active-runner.js";
import { CanaryQueueRunner } from "./queue-canary-runner.js";
import type { QueueRefPublisher } from "./queue-ephemeral-ref.js";
import { createQueueFlightRecorder } from "./queue-flight-recorder.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { QueueGitHubPoller } from "./queue-github-poller.js";
import type { QueueLandingMemberState, QueueLandingOutcome } from "./queue-landing.js";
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
import { speculativeQueueAttemptKinds } from "./queue-state-machine.js";
import { buildQueueReport } from "./storage/queue-report-storage.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

type RunnerOptions = Omit<ConstructorParameters<typeof QueueRunner>[0], "modes" | "queuePolicy"> & {
  readonly queuePolicy?: ConstructorParameters<typeof QueueRunner>[0]["queuePolicy"];
  readonly lander?: Pick<QueueLander, "reconcile" | "selectFastPath" | "land">;
  readonly refPublisher?: QueueRefPublisher;
  readonly workflowRefPublisher?: QueueRefPublisher;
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
  const speculation = new QueueSpeculation({
    ...options,
    refPublisher,
    ...(options.workflowRefPublisher === undefined
      ? {}
      : { workflowRefPublisher: options.workflowRefPublisher }),
  });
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
  "fast_land",
  "fast_opt_out",
  "speculative_opt_out",
  "workflow",
  "workflow_isolated",
  "workflow_isolated_behind",
  "workflow_isolated_canary",
  "workflow_isolated_mixed",
  "workflow_barrier",
  "workflow_barrier_no_required_reviews",
  "workflow_barrier_batch",
  "workflow_barrier_bound",
  "workflow_barrier_behind",
  "workflow_barrier_failed",
  "workflow_barrier_moved",
  "workflow_barrier_block",
  "workflow_barrier_unapproved",
  "workflow_barrier_refused_approval",
  "workflow_barrier_refused_mergeability",
  "workflow_barrier_exhausted",
  "workflow_barrier_refused_behind",
  "workflow_barrier_refused_checks",
  "workflow_barrier_transient_approvals",
  "workflow_barrier_transient_ancestry",
  "workflow_barrier_transient_token",
  "workflow_barrier_transient_mergeability",
  "workflow_barrier_sticky_reviews",
  "workflow_barrier_sticky_permission",
  "workflow_barrier_sticky_ci",
  "workflow_barrier_unreadable_first",
  "workflow_barrier_no_revival",
  "workflow_barrier_matrix_closed",
  "workflow_barrier_matrix_retargeted",
  "workflow_barrier_matrix_unlabeled",
  "workflow_barrier_matrix_tip_moved",
  "workflow_barrier_matrix_mirror_unavailable",
  "workflow_barrier_matrix_pull_unreadable",
  "workflow_barrier_matrix_restart",
  "unsupported_rule",
  "conflicting_suite",
  "hung",
  "receipt",
  "land_prefix",
  "preempt",
  "opt_out",
  "bisect",
  "bisect_eight",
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
  "confirm_flake",
  "confirm_evict",
  "confirm_missing",
  "confirm_infra",
  "min_wait",
  "min_wait_full",
  "pipeline_active",
  "pipeline_restart",
  "pipeline_failure",
  "pipeline_reorder",
  "pipeline_head_changed",
  "pipeline_passed_head_changed",
  "pipeline_predecessor_regressed",
  "pipeline_base_moved",
  "pipeline_suffix_failure",
] as const;

const minWaitSeconds = 300;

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
    const workflow = scenario.startsWith("workflow");
    // A workflow change (pull request 1) next to an ordinary change behind the base (2).
    const barrier = scenario.startsWith("workflow_barrier");
    // Both the instance and the repository opt in to isolated workflow landings.
    const isolatedWorkflows =
      scenario.startsWith("workflow_isolated") ||
      (barrier && scenario !== "workflow_barrier_block");
    const mixed = scenario === "workflow_isolated_mixed";
    const behindIsolated = scenario === "workflow_isolated_behind";
    const twoPulls = mixed || barrier;
    const fast =
      scenario === "fast_land" ||
      scenario === "fast_opt_out" ||
      (workflow && !twoPulls && !behindIsolated);
    const largeBatch = scenario === "bisect_eight";
    const pipeline = scenario.startsWith("pipeline_");
    // Singleton batches with the failed-singleton confirmation opted in.
    const confirms = scenario.startsWith("confirm_");
    const prCount = largeBatch ? 8 : pipeline ? 3 : fast || behindIsolated ? 1 : 2;
    const heads = new Map<number, string>();
    for (let number = 1; number <= prCount; number++) {
      await runGit(work, "switch", "-c", `pull-${number}`, base);
      const directory =
        workflow && (!twoPulls || number === 1)
          ? ".github/workflows"
          : pipeline
            ? `src/lane-${number}`
            : "src";
      await mkdir(join(work, directory), { recursive: true });
      await writeFile(join(work, directory, `feature-${number}.txt`), `pull ${number}\n`);
      await runGit(work, "add", ".");
      await runGit(work, "commit", "-m", `pull ${number}`);
      heads.set(number, await runGit(work, "rev-parse", "HEAD"));
    }
    await runGit(work, "switch", "main");
    if (!fast) {
      await runGit(work, "commit", "--allow-empty", "-m", "new base");
    }
    const advancedBase = await runGit(work, "rev-parse", "HEAD");
    if (twoPulls && scenario !== "workflow_barrier_behind") {
      // The workflow change is current with the base, so only its own fast path may land it.
      await runGit(work, "rebase", "--quiet", "main", "pull-1");
      heads.set(1, await runGit(work, "rev-parse", "HEAD"));
      await runGit(work, "switch", "main");
    }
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
    let failDependentDeletion = scenario === "pipeline_failure";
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
          if (failDependentDeletion && ref === publications[1]?.ref) {
            failDependentDeletion = false;
            throw new Error("Transient dependent ref deletion failure");
          }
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
    const optedIn = new Set(heads.keys());
    if (scenario === "pipeline_reorder") optedIn.delete(1);
    if (barrier) {
      // The workflow change's required checks are still running, except where they already failed.
      checks.set(
        heads.get(1) ?? "",
        scenario === "workflow_barrier_failed" ? "failure" : "pending",
      );
      // These scenarios opt the workflow change in only once a batch is under test.
      if (
        scenario === "workflow_barrier_batch" ||
        scenario.startsWith("workflow_barrier_refused") ||
        scenario.startsWith("workflow_barrier_transient") ||
        scenario.startsWith("workflow_barrier_sticky") ||
        scenario.startsWith("workflow_barrier_matrix") ||
        scenario === "workflow_barrier_exhausted"
      ) {
        optedIn.delete(1);
      }
    }
    // The target branch requires one approving review in the barrier scenarios, so the approval
    // rule that the landing enforces also decides whether the workflow change may hold the target.
    const requiredReviews = barrier && scenario !== "workflow_barrier_no_required_reviews";
    // Pull requests whose exact head a write holder approved.
    const approved = new Set(heads.keys());
    // Without a required review, the workflow change holds even though no write holder approved
    // it, as when only a GitHub App code owner reviews.
    if (
      scenario === "workflow_barrier_unapproved" ||
      scenario === "workflow_barrier_no_required_reviews"
    ) {
      approved.delete(1);
    }
    // GitHub reads that fail for a while: the workflow change's reviews, the reviewer's
    // permission, the workflow change's head checks.
    let failReviews = scenario === "workflow_barrier_unreadable_first";
    let failPermission = false;
    let failHeadChecks = false;
    let failMirror = false;
    const failPulls = new Set<number>();
    const retargeted = new Set<number>();
    // Live landing reads that differ from what the poller observed.
    const landingMember = new Map<number, Partial<QueueLandingMemberState>>();
    if (scenario === "workflow_barrier_refused_approval") {
      landingMember.set(1, { approvalsSatisfied: false });
    }
    if (scenario === "workflow_barrier_refused_mergeability") {
      landingMember.set(1, { mergeable: false, mergeableState: "dirty" });
    }
    if (scenario === "workflow_barrier_transient_approvals") {
      landingMember.set(1, { approvalsSatisfied: null });
    }
    if (scenario === "workflow_barrier_transient_mergeability") {
      landingMember.set(1, { mergeable: null, mergeableState: "unknown" });
    }
    let merged = false;
    const closedPulls = new Set<number>();
    let ruleType: string | null = scenario === "fast_land" ? "required_linear_history" : null;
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
            ...(ruleType === null ? [] : [{ type: ruleType }]),
            ...(requiredReviews
              ? [{ type: "pull_request", parameters: { required_approving_review_count: 1 } }]
              : []),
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
        if (pull !== null && failPulls.has(Number(pull[1]))) {
          return Response.json({}, { status: 502 });
        }
        if (pull !== null) {
          const number = Number(pull[1]);
          return Response.json({
            number,
            state: merged || closedPulls.has(number) ? "closed" : "open",
            draft: false,
            // GitHub has not computed mergeability for the mixed scenario's workflow change yet.
            mergeable: mixed && number === 1 ? null : true,
            mergeable_state: fast ? "clean" : "behind",
            labels: optedIn.has(number) ? [{ name: "queue" }] : [],
            head: { sha: heads.get(number), repo: { id: repositoryId } },
            base: {
              ref: retargeted.has(number) ? "release" : "main",
              sha: await readRef(target),
              repo: { id: repositoryId },
            },
            merged_at: merged ? new Date(now).toISOString() : null,
            merge_commit_sha: merged ? await readRef(target) : null,
          });
        }
        const reviews = /^\/pulls\/(\d+)\/reviews$/u.exec(path);
        if (reviews?.[1] === "1" && failReviews) return Response.json({}, { status: 502 });
        if (reviews !== null) {
          const number = Number(reviews[1]);
          return Response.json(
            approved.has(number)
              ? [
                  {
                    id: number,
                    state: "APPROVED",
                    user: { id: 501, login: "writer", type: "User" },
                    commit_id: heads.get(number),
                  },
                ]
              : [],
          );
        }
        if (path === "/collaborators/writer/permission" && failPermission) {
          return Response.json({}, { status: 502 });
        }
        if (path === "/collaborators/writer/permission") {
          return Response.json({ permission: "write", user: { id: 501, login: "writer" } });
        }
        const check = /^\/commits\/([0-9a-f]{40})\/check-runs$/u.exec(path);
        if (failHeadChecks && check?.[1] === heads.get(1)) {
          return Response.json({}, { status: 502 });
        }
        if (check?.[1] !== undefined) {
          const conclusion = checks.get(check[1]);
          const run = (id: number, suite: number, result: string) => ({
            id,
            check_suite: { id: suite },
            head_sha: check[1],
            name: "build",
            app: { id: 7 },
            status: result === "pending" ? "in_progress" : "completed",
            conclusion: result === "pending" ? null : result,
            started_at: null,
            completed_at: null,
          });
          return Response.json({
            check_runs:
              conclusion === undefined
                ? []
                : conclusion === "conflicting_suite"
                  ? [run(1, 11, "failure"), run(2, 22, "success")]
                  : [run(1, 11, conclusion)],
          });
        }
        if (/^\/commits\/[0-9a-f]{40}\/statuses$/u.test(path)) return Response.json([]);
        if (path === "/actions/runs") return Response.json({ workflow_runs: [] });
        throw new Error(`Unexpected fixture endpoint: ${path}`);
      },
    });
    await mkdir(join(root, "queue"));
    const database = join(root, "queue", "grom-queue.sqlite");
    let repository = await openQueueRepository(database);
    const recordIntent = t.mock.method(
      repository,
      "recordOutboxIntent",
      repository.recordOutboxIntent.bind(repository),
    );
    const observePollCycles = () =>
      t.mock.method(repository, "recordPollCycle", repository.recordPollCycle.bind(repository));
    let pollCycles = observePollCycles();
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
      credentialDirectory: mirror.credentialDirectory,
      owner: "fixture",
      name: "sample",
      tokens: { token: async () => "fixture-token" },
      remote,
    });
    const publications: QueueRefUpdate[] = [];
    const workflowPublications: QueueRefUpdate[] = [];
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
    const workflowRefPublisher = new QueueEphemeralRefPublisher(transport, {
      push: async (update) => {
        workflowPublications.push(update);
        return push(update);
      },
    });
    const observer = createGitHubQueueLandingObserver(api, repoPath);
    const workflowWrites: QueueRefUpdate[] = [];
    let runner: QueueRunner;
    let landingChecks = 0;
    const createLander = () =>
      new QueueLander({
        repositoryId: String(repositoryId),
        ledger: repository,
        transport,
        observer: {
          ...observer,
          async checks(oid) {
            const observed = await observer.checks(oid);
            // The landing gate sees a required check of the workflow change fail.
            const result =
              scenario === "workflow_barrier_refused_checks" && oid === heads.get(1)
                ? {
                    ...observed,
                    checks: observed.checks.map((check) => ({
                      ...check,
                      conclusion: "failure" as const,
                    })),
                  }
                : observed;
            landingChecks++;
            if (scenario === "fast_opt_out" && landingChecks === 2) optedIn.delete(1);
            if (
              scenario === "speculative_opt_out" &&
              oid !== heads.get(1) &&
              oid !== heads.get(2)
            ) {
              optedIn.delete(2);
            }
            return result;
          },
          async member(prNumber) {
            const headSha = heads.get(prNumber);
            assert.ok(headSha);
            return {
              open: true,
              draft: false,
              headSha,
              baseRef: "main",
              mergeable: true,
              mergeableState: "clean",
              approvalsSatisfied: true,
              ...landingMember.get(prNumber),
            };
          },
          contains: async (descendant, ancestor) => {
            if (descendant === heads.get(1)) {
              if (scenario === "workflow_barrier_transient_ancestry") {
                throw new Error("GitHub compare is unavailable");
              }
              if (scenario === "workflow_barrier_refused_behind") return false;
            }
            return runGit(remote, "merge-base", "--is-ancestor", ancestor, descendant).then(
              () => true,
              () => false,
            );
          },
          linearHistory: (baseSha, headSha) =>
            runGit(remote, "rev-list", "--merges", `${baseSha}..${headSha}`).then(
              (mergeCommits) => mergeCommits === "",
              () => null,
            ),
        },
        now: () => now,
        verifyAuthority: (request) => runner.verifyLandingAuthority(request),
        openWorkflowLanding: async () => {
          if (scenario === "workflow_barrier_transient_token") {
            throw new Error("GitHub token endpoint answered 502");
          }
          return {
            updateRef: (update) => {
              workflowWrites.push(update);
              return transport.updateRef(update);
            },
          };
        },
      });
    const checkWrites: string[] = [];
    const landedHeads: string[] = [];
    let failLandingCheck = scenario === "receipt";
    const checkRuns = new QueueCheckRunSync(async ({ prNumber, state, headSha, reasonCode }) => {
      if (state === "landed" && failLandingCheck) throw new Error("Check publication unavailable");
      const reason = (workflow || confirms) && reasonCode !== undefined ? `:${reasonCode}` : "";
      checkWrites.push(`${prNumber}:${state}${reason}`);
      if (state === "landed") landedHeads.push(headSha);
      return { status: "created", checkRunId: String(prNumber) };
    });
    let enabled = true;
    let mode: QueuePolicy["mode"] = "shadow";
    let mirrorReads = 0;
    const landingOutcomes: QueueLandingOutcome[] = [];
    const batchPolicy = largeBatch
      ? resolveGromConfig(
          parseGromConfig("version: 1\nqueue:\n  batch:\n    maxSize: 16\n"),
          parseGromConfig("version: 1\nqueue:\n  batch:\n    minSize: 8\n    maxSize: 8\n"),
        ).config.queue.batch
      : defaultGromConfig.queue.batch;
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
          if (failMirror) throw new Error("Mirror transport is unavailable");
          return { remote };
        },
        landingLookbackMs: 600_000,
        now: () => now,
        queuePolicy: {
          resolve: async () => ({
            ...defaultGromConfig.queue,
            enabled,
            mode,
            batch: pipeline
              ? { ...defaultGromConfig.queue.batch, minSize: 1, maxSize: 1, minWaitSeconds: 0 }
              : batchPolicy,
            checkRun: { enabled: true },
            workflowChanges: isolatedWorkflows ? "isolated" : "block",
            ...(confirms && {
              batch: { ...defaultGromConfig.queue.batch, minSize: 1, maxSize: 1 },
              speculation: { ...defaultGromConfig.queue.speculation, confirmFailedSingleton: true },
            }),
            // Two pull requests share the lane: a minimum of three leaves the batch undersized.
            ...(scenario === "min_wait" && {
              batch: {
                ...defaultGromConfig.queue.batch,
                minSize: 3,
                maxSize: 3,
                minWaitSeconds,
              },
            }),
            ...(scenario === "min_wait_full" && {
              batch: {
                ...defaultGromConfig.queue.batch,
                minSize: 2,
                maxSize: 3,
                minWaitSeconds,
              },
            }),
          }),
        },
        refPublisher,
        workflowRefPublisher,
        checkRuns,
        lander: createLander(),
        onLanding: (outcome) => landingOutcomes.push(outcome),
      });
    runner = makeRunner();
    const cycle = () => runner.cycle(false, { http200: 0, http304: 0, httpErr: 0 });
    const batchFor = (oid: string) =>
      [...repository.loadSnapshot(String(repositoryId)).batches.values()].find(
        (batch) => batch.batchSha === oid,
      );
    await cycle();
    assert.equal(publications.length, 0);
    assert.equal(updates.length, 0);
    assert.equal(checkWrites.length, 0);

    mode =
      (pipeline && scenario !== "pipeline_active") ||
      scenario === "interaction" ||
      scenario === "canary_to_active" ||
      scenario === "preempt" ||
      scenario === "opt_out" ||
      scenario === "bisect" ||
      largeBatch ||
      scenario === "retry" ||
      scenario === "missing" ||
      scenario === "min_wait" ||
      scenario === "min_wait_full" ||
      scenario === "workflow_isolated_canary"
        ? "canary"
        : "active";
    await cycle();
    if (pipeline) {
      const [first, second] = publications;
      assert.ok(first);
      assert.ok(second);
      assert.equal(publications.length, 2);
      const prefix = batchFor(first.afterOid);
      const suffix = batchFor(second.afterOid);
      assert.ok(prefix);
      assert.ok(suffix);
      assert.equal(prefix.state, "testing");
      assert.equal(suffix.state, "testing");
      assert.equal(suffix.baseSha, advancedBase);
      assert.equal(suffix.parentBatchId, null);
      assert.deepEqual(suffix.predecessor, { batchId: prefix.id, candidateSha: first.afterOid });
      assert.equal(await runGit(remote, "rev-parse", `${second.afterOid}^1`), first.afterOid);
      const firstNumber = scenario === "pipeline_reorder" ? 2 : 1;
      const secondNumber = firstNumber + 1;
      assert.deepEqual(
        prefix.members.map(({ prHeadSha }) => prHeadSha),
        [heads.get(firstNumber)],
      );
      assert.deepEqual(
        suffix.members.map(({ prHeadSha }) => prHeadSha),
        [heads.get(secondNumber)],
      );
      assert.deepEqual(
        (await runGit(remote, "ls-tree", "-r", "--name-only", second.afterOid)).split("\n"),
        [
          `src/lane-${firstNumber}/feature-${firstNumber}.txt`,
          `src/lane-${secondNumber}/feature-${secondNumber}.txt`,
        ],
      );
      assert.equal(await readRef(first.ref), first.afterOid);
      assert.equal(await readRef(second.ref), second.afterOid);
      if (scenario === "pipeline_active") {
        checks.set(first.afterOid, "success");
        checks.set(second.afterOid, "success");
        await cycle();
        assert.equal(await readRef(target), first.afterOid);
        const promoted = batchFor(second.afterOid);
        assert.equal(promoted?.baseSha, first.afterOid);
        assert.equal(promoted?.predecessor, undefined);
        await cycle();
        assert.equal(await readRef(target), second.afterOid);
        assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
        return;
      }

      const restart = async () => {
        await repository.close();
        repository = await openQueueRepository(database);
        runner = makeRunner();
        await runner.finishInterruptedAttempts();
        now += 1_000;
      };
      await runGit(
        mirror.path,
        "update-ref",
        `refs/grom-queue/batch/${suffix.id}`,
        second.afterOid,
      );
      await restart();
      assert.equal(await runGit(mirror.path, "for-each-ref", "refs/grom-queue/batch/"), "");
      checks.set(first.afterOid, "pending");
      checks.set(second.afterOid, "success");
      await cycle();
      assert.equal(batchFor(first.afterOid)?.state, "testing");
      assert.equal(batchFor(second.afterOid)?.state, "testing");
      assert.equal(publications.length, 2);

      if (scenario === "pipeline_base_moved") {
        await runGit(remote, "update-ref", target, base, advancedBase);
      }
      if (scenario === "pipeline_reorder") optedIn.add(1);
      if (scenario === "pipeline_failure") checks.set(first.afterOid, "failure");
      if (
        scenario === "pipeline_restart" ||
        scenario === "pipeline_passed_head_changed" ||
        scenario === "pipeline_predecessor_regressed" ||
        scenario === "pipeline_suffix_failure"
      ) {
        checks.set(second.afterOid, "pending");
        checks.set(first.afterOid, "success");
        await cycle();
        assert.equal(batchFor(first.afterOid)?.state, "passed");
        assert.equal(await readRef(first.ref), null);
        assert.equal(batchFor(second.afterOid)?.state, "testing");
        assert.equal(await readRef(second.ref), second.afterOid);
        await restart();
      }
      if (scenario === "pipeline_head_changed" || scenario === "pipeline_passed_head_changed") {
        await runGit(work, "switch", `pull-${firstNumber}`);
        await runGit(work, "commit", "--allow-empty", "-m", "updated predecessor");
        const head = await runGit(work, "rev-parse", "HEAD");
        await runGit(
          remote,
          "fetch",
          work,
          `+refs/heads/pull-${firstNumber}:refs/heads/pull-${firstNumber}`,
        );
        heads.set(firstNumber, head);
        checks.set(head, "success");
      }
      if (scenario === "pipeline_predecessor_regressed") {
        checks.set(first.afterOid, "failure");
        checks.set(second.afterOid, "success");
      }
      if (scenario === "pipeline_suffix_failure") checks.set(second.afterOid, "failure");
      if (scenario === "pipeline_restart") checks.set(second.afterOid, "success");
      await cycle();
      const suffixReason =
        scenario === "pipeline_base_moved"
          ? "base_moved"
          : scenario === "pipeline_suffix_failure"
            ? "required_check_failed"
            : scenario === "pipeline_restart"
              ? null
              : "predecessor_invalidated";
      assert.equal(batchFor(second.afterOid)?.failureReason, suffixReason);
      assert.equal(
        batchFor(second.afterOid)?.state,
        scenario === "pipeline_restart"
          ? "passed"
          : scenario === "pipeline_suffix_failure"
            ? "cancelled"
            : "superseded",
      );
      if (scenario === "pipeline_failure") {
        assert.equal(await readRef(second.ref), second.afterOid);
        assert.equal(batchFor(first.afterOid)?.failureReason, "required_check_failed");
        assert.ok(repository.getPendingRef(String(repositoryId), suffix.id));
        await restart();
        await cycle();
      }
      if (scenario === "pipeline_reorder") {
        assert.equal(batchFor(first.afterOid)?.failureReason, "queue_reordered");
        await cycle();
        const reordered = publications[2];
        assert.ok(reordered);
        assert.equal(batchFor(reordered.afterOid)?.members[0]?.prHeadSha, heads.get(1));
      }
      if (scenario === "pipeline_suffix_failure") {
        await cycle();
        const standalone = publications[2];
        assert.ok(standalone);
        assert.equal(batchFor(standalone.afterOid)?.members[0]?.prHeadSha, heads.get(2));
        assert.equal(await runGit(remote, "rev-parse", `${standalone.afterOid}^1`), advancedBase);
      }
      assert.equal(await readRef(first.ref), null);
      assert.equal(await readRef(second.ref), null);
      assert.equal(repository.getPendingRef(String(repositoryId), suffix.id), undefined);
      assert.equal(await runGit(mirror.path, "for-each-ref", "refs/grom-queue/batch/"), "");
      assert.equal(await readRef(target), scenario === "pipeline_base_moved" ? base : advancedBase);
      assert.ok(updates.every(({ ref }) => ref !== target));
      const { stdout } = await execFileAsync(
        process.execPath,
        [fileURLToPath(new URL("./cli.js", import.meta.url)), "queue", "replay", "--verify"],
        { env: { ...process.env, GROM_HOST_STATE_PATH: root } },
      );
      assert.match(stdout, /0 mismatches/u);
      return;
    }
    if (scenario === "min_wait") {
      const eligibleAt = () =>
        [...repository.loadSnapshot(String(repositoryId)).items.values()]
          .filter(({ state }) => state === "queued")
          .map(({ eligibleAtMs }) => eligibleAtMs);
      const becameEligibleAtMs = now;
      const deadline = becameEligibleAtMs + minWaitSeconds * 1_000;
      const batchesBefore = repository.loadSnapshot(String(repositoryId)).batches.size;
      const waiting = () => {
        assert.equal(publications.length, 0);
        assert.equal(runner.wakeAtMs, deadline);
        assert.deepEqual(eligibleAt(), [becameEligibleAtMs, becameEligibleAtMs]);
        assert.equal(repository.loadSnapshot(String(repositoryId)).batches.size, batchesBefore);
      };
      waiting();

      // Cycles triggered by unrelated webhook chatter recompute the same deadline.
      for (let chatter = 0; chatter < 3; chatter++) {
        now += 30_000;
        await cycle();
        waiting();
      }

      // A restarted process reads the same anchor from the ledger instead of starting over.
      await repository.close();
      repository = await openQueueRepository(database);
      runner = makeRunner();
      assert.equal(runner.wakeAtMs, null);
      now += 30_000;
      await cycle();
      waiting();

      now = deadline - 1;
      await cycle();
      waiting();

      // No GitHub fact changes between these cycles: time alone starts the undersized batch.
      now = deadline;
      await cycle();
      assert.equal(runner.wakeAtMs, null);
      assert.equal(publications.length, 1);
      const started = publications[0];
      assert.ok(started);
      assert.equal(batchFor(started.afterOid)?.state, "testing");
      assert.deepEqual(
        batchFor(started.afterOid)?.members.map(({ prHeadSha }) => prHeadSha),
        [...heads.values()],
      );
      assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
      return;
    }
    if (scenario === "min_wait_full") {
      // The batch reached its minimum, so it starts in the first writable cycle without a wait.
      assert.equal(runner.wakeAtMs, null);
      assert.equal(publications.length, 1);
      const started = publications[0];
      assert.ok(started);
      assert.equal(batchFor(started.afterOid)?.state, "testing");
      assert.deepEqual(
        batchFor(started.afterOid)?.members.map(({ prHeadSha }) => prHeadSha),
        [...heads.values()],
      );
      return;
    }
    if (behindIsolated) {
      // Behind-base local workflow PRs are assembled and tested as isolated speculative singletons.
      assert.equal(publications.length, 0);
      assert.equal(workflowPublications.length, 1);
      const published = workflowPublications[0];
      assert.ok(published);
      assert.match(published.ref, /^refs\/heads\/grom-queue\/workflow_isolated\/batch-/u);
      assert.deepEqual(checkWrites, ["1:testing:workflow_isolated"]);
      checks.set(published.afterOid, "success");
      now += 1_000;
      await cycle();
      assert.equal(await readRef(target), published.afterOid);
      assert.equal(workflowWrites.length, 1);
      assert.equal(await readRef(published.ref), null);
      assert.deepEqual(checkWrites, ["1:testing:workflow_isolated", "1:landed:workflow_isolated"]);
      const [receipt, ...others] = repository.listLandedOutbox(String(repositoryId), target);
      assert.deepEqual(others, []);
      assert.equal(receipt?.newSha, published.afterOid);
      assert.deepEqual(JSON.parse(receipt?.payloadJson ?? "null"), {
        mode: "speculative",
        path: "workflow_isolated",
        members: [{ prNumber: 1, headSha: heads.get(1) }],
      });
      return;
    }
    if (fast) {
      const isolatedLanding = scenario === "workflow_isolated";
      const lands = scenario === "fast_land" || isolatedLanding;
      const expected = lands ? heads.get(1) : advancedBase;
      assert.equal(await readRef(target), expected);
      assert.equal(publications.length, 0);
      assert.equal(updates.length, lands ? 1 : 0);
      // Only the isolated workflow landing ever uses the workflow-capable write.
      assert.equal(workflowWrites.length, isolatedLanding ? 1 : 0);
      if (lands) {
        assert.deepEqual(checkWrites, [
          isolatedLanding ? "1:landed:workflow_isolated" : "1:landed",
        ]);
        assert.deepEqual(landedHeads, [expected]);
        assert.deepEqual(repository.listTrackedChecks(String(repositoryId), "main"), []);
        if (isolatedLanding) {
          const [receipt, ...others] = repository.listLandedOutbox(String(repositoryId), target);
          assert.deepEqual(others, []);
          assert.equal(receipt?.newSha, expected);
          assert.deepEqual(JSON.parse(receipt?.payloadJson ?? "null"), {
            mode: "fast_path",
            path: "workflow_isolated",
            members: [{ prNumber: 1, headSha: expected }],
          });
        }
        merged = true;
        await cycle();
        assert.equal(await runGit(mirror.path, "for-each-ref", "refs/grom-queue/pull/"), "");
      } else {
        assert.equal(recordIntent.mock.callCount(), 0);
        if (scenario === "workflow" || scenario === "workflow_isolated_canary") {
          assert.deepEqual(checkWrites, ["1:blocked:workflow_permission_required"]);
          assert.equal(landingChecks, 0);
        } else {
          assert.equal(landingChecks, 2);
        }
      }
      return;
    }
    const cycleDetail = () => pollCycles.mock.calls.at(-1)?.arguments[0].detail ?? {};
    const maxWaitMs = defaultGromConfig.queue.speculation.maxWaitMs;
    if (barrier) {
      const head1 = heads.get(1);
      const head2 = heads.get(2);
      assert.ok(head1 && head2);
      const writesFor = (prNumber: number) =>
        checkWrites.filter((write) => write.startsWith(`${prNumber}:`));
      // Once the hold ends, the ordinary change gets its speculative batch on the current base.
      const released = (expectedBase: string) => {
        const [only, ...rest] = publications;
        assert.ok(only);
        assert.deepEqual(rest, []);
        assert.equal(batchFor(only.afterOid)?.baseSha, expectedBase);
        assert.deepEqual(
          batchFor(only.afterOid)?.members.map(({ prHeadSha }) => prHeadSha),
          [head2],
        );
        const recorded = cycleDetail().workflowBarrier as { held?: unknown[] } | undefined;
        assert.deepEqual(recorded?.held ?? [], []);
      };
      // While the hold lasts, nothing lands and no batch starts, and the held change says why.
      const holding = async (headSha: string) => {
        assert.equal(publications.length, 0);
        assert.equal(await readRef(target), advancedBase);
        assert.deepEqual(cycleDetail().workflowBarrier, {
          baseSha: advancedBase,
          held: [{ prNumber: 1, headSha, untilMs: barrierUntil }],
        });
        assert.equal(writesFor(2).at(-1), "2:queued:workflow_barrier");
      };
      // One window per pull request and target tip, opened by the first cycle that held it.
      const barrierUntil = Date.parse("2026-03-01T10:00:00Z") + maxWaitMs;
      // The workflow change opts in, green, while a batch of the ordinary change is under test.
      const greenWhileBatchTests = async () => {
        const [testing] = publications;
        assert.ok(testing);
        optedIn.add(1);
        checks.set(head1, "success");
        checks.set(testing.afterOid, "success");
        now += 1_000;
        await cycle();
        return testing;
      };
      // A barrier member that cannot land at this head stops holding: the green batch lands.
      const releasedOnRefusal = async (testingSha: string, reason: string) => {
        assert.equal(await readRef(target), testingSha);
        assert.deepEqual(workflowWrites, []);
        assert.deepEqual(cycleDetail().workflowBarrier, {
          baseSha: advancedBase,
          held: [],
          released: [{ prNumber: 1, headSha: head1, reason }],
        });
      };
      switch (scenario) {
        case "workflow_barrier_block":
        case "workflow_barrier_failed":
          // No hold with `block`, and none for a workflow change whose required check failed.
          released(advancedBase);
          assert.deepEqual(writesFor(1), [
            scenario === "workflow_barrier_failed"
              ? "1:blocked:required_check_failed"
              : "1:queued:required_check_pending",
          ]);
          return;
        case "workflow_barrier_behind":
          // A local workflow PR behind the base waits for its own checks to finish before entering
          // isolated speculation, without holding a barrier on the current tip.
          released(advancedBase);
          assert.deepEqual(writesFor(1), ["1:queued:required_check_pending"]);
          return;
        case "workflow_barrier_unapproved":
          // A label alone never holds the target: the branch's approval rule must be satisfied.
          released(advancedBase);
          assert.deepEqual(writesFor(1), ["1:blocked:missing_approval"]);
          return;
        case "workflow_barrier_unreadable_first":
          // The first hold on a tip needs readable, positive facts: unreadable reviews admit none.
          released(advancedBase);
          return;
        case "workflow_barrier_matrix_closed":
        case "workflow_barrier_matrix_retargeted":
        case "workflow_barrier_matrix_unlabeled":
        case "workflow_barrier_matrix_tip_moved":
        case "workflow_barrier_matrix_mirror_unavailable":
        case "workflow_barrier_matrix_pull_unreadable":
        case "workflow_barrier_matrix_restart": {
          // From a hold over a green batch, each row perturbs one fact for a cycle. A row either
          // keeps the barrier (the batch stays `passed`, nothing lands) or definitely ends it.
          const [testing] = publications;
          assert.ok(testing);
          optedIn.add(1);
          checks.set(testing.afterOid, "success");
          now += 1_000;
          await cycle();
          assert.deepEqual(
            (cycleDetail().workflowBarrier as { held: { prNumber: number }[] }).held.map(
              ({ prNumber }) => prNumber,
            ),
            [1],
          );
          assert.equal(batchFor(testing.afterOid)?.state, "passed");
          let externalTip: string | undefined;
          const row = scenario.slice("workflow_barrier_matrix_".length);
          const holds = ["mirror_unavailable", "pull_unreadable", "restart"];
          if (row === "closed") closedPulls.add(1);
          if (row === "retargeted") retargeted.add(1);
          if (row === "unlabeled") optedIn.delete(1);
          if (row === "mirror_unavailable") failMirror = true;
          if (row === "pull_unreadable") failPulls.add(1);
          if (row === "tip_moved") {
            await runGit(work, "commit", "--allow-empty", "-m", "external push");
            externalTip = await runGit(work, "rev-parse", "HEAD");
            await runGit(remote, "fetch", work, "+refs/heads/main:refs/heads/main");
          }
          if (row === "restart") {
            await repository.close();
            repository = await openQueueRepository(database);
            pollCycles = observePollCycles();
            runner = makeRunner();
            failReviews = true;
          }
          now += 1_000;
          await cycle();
          const heldNow = () =>
            (
              (cycleDetail().workflowBarrier as { held: { prNumber: number }[] } | undefined)
                ?.held ?? []
            ).map(({ prNumber }) => prNumber);
          if (holds.includes(row)) {
            assert.deepEqual(heldNow(), [1], row);
            assert.equal(batchFor(testing.afterOid)?.state, "passed", row);
            assert.equal(await readRef(target), advancedBase, row);
            return;
          }
          assert.deepEqual(heldNow(), [], row);
          if (externalTip !== undefined) {
            // An external push moves the tip: the workflow change is behind (staying queued for
            // isolated speculation once checks finish), and the green batch is stale.
            assert.equal(await readRef(target), externalTip);
            assert.deepEqual(writesFor(1).at(-1), "1:queued:required_check_pending");
            now += 1_000;
            await cycle();
            assert.equal(batchFor(testing.afterOid)?.state, "superseded");
          } else {
            assert.equal(await readRef(target), testing.afterOid, row);
          }
          // A released hold never comes back on unreadable facts alone.
          failPulls.add(1);
          now += 1_000;
          await cycle();
          assert.deepEqual(heldNow(), [], row);
          return;
        }
        case "workflow_barrier_sticky_reviews":
        case "workflow_barrier_sticky_permission":
        case "workflow_barrier_sticky_ci": {
          const [testing] = publications;
          assert.ok(testing);
          optedIn.add(1);
          checks.set(testing.afterOid, "success");
          now += 1_000;
          await cycle();
          // The workflow change, still running CI, holds the green batch in `passed`.
          const heldUntil = now + maxWaitMs;
          const held = (unreadable: boolean) => ({
            baseSha: advancedBase,
            held: [
              {
                prNumber: 1,
                headSha: head1,
                untilMs: heldUntil,
                ...(unreadable ? { unreadable: true } : {}),
              },
            ],
          });
          assert.deepEqual(cycleDetail().workflowBarrier, held(false));
          assert.equal(batchFor(testing.afterOid)?.state, "passed");
          if (scenario === "workflow_barrier_sticky_reviews") failReviews = true;
          if (scenario === "workflow_barrier_sticky_permission") failPermission = true;
          if (scenario === "workflow_barrier_sticky_ci") failHeadChecks = true;
          // Unreadable admission facts keep the hold in the same window, and nothing lands.
          for (let round = 0; round < 2; round++) {
            now += 1_000;
            await cycle();
            assert.deepEqual(cycleDetail().workflowBarrier, held(true));
            assert.equal(batchFor(testing.afterOid)?.state, "passed");
            assert.equal(await readRef(target), advancedBase);
          }
          // A definite negative releases it: the approval is gone, or the check failed.
          failReviews = false;
          failPermission = false;
          failHeadChecks = false;
          if (scenario === "workflow_barrier_sticky_ci") checks.set(head1, "failure");
          else approved.delete(1);
          now += 1_000;
          await cycle();
          assert.equal(await readRef(target), testing.afterOid);
          // Once released, unreadable facts alone never bring the hold back on that tip.
          if (scenario === "workflow_barrier_sticky_ci") {
            checks.set(head1, "pending");
            failHeadChecks = true;
          } else {
            failReviews = true;
          }
          now += 1_000;
          await cycle();
          assert.deepEqual((cycleDetail().workflowBarrier as { held: unknown[] }).held, []);
          return;
        }
        case "workflow_barrier_transient_approvals":
        case "workflow_barrier_transient_ancestry":
        case "workflow_barrier_transient_token":
        case "workflow_barrier_transient_mergeability": {
          const testing = await greenWhileBatchTests();
          // The window opened in the cycle that first held the target.
          const heldUntil = now + maxWaitMs;
          const skipped = {
            workflow_barrier_transient_approvals: "not_ready:approvals_unreadable",
            workflow_barrier_transient_ancestry: "ancestry_unreadable",
            workflow_barrier_transient_token: "not_ready:workflow_permission_unavailable",
            workflow_barrier_transient_mergeability: "mergeability_pending",
          }[scenario];
          // An unreadable or transient refusal keeps the hold; only its window bounds it.
          for (let round = 0; round < 2; round++) {
            assert.deepEqual(
              (cycleDetail().landing as { skipped?: unknown } | undefined)?.skipped,
              [{ prNumber: 1, reason: skipped }],
            );
            assert.equal(batchFor(testing.afterOid)?.state, "passed");
            assert.equal(await readRef(target), advancedBase);
            assert.deepEqual(cycleDetail().workflowBarrier, {
              baseSha: advancedBase,
              held: [{ prNumber: 1, headSha: head1, untilMs: heldUntil }],
            });
            now += 1_000;
            await cycle();
          }
          return;
        }
        case "workflow_barrier_refused_behind":
        case "workflow_barrier_refused_checks":
        case "workflow_barrier_refused_approval":
        case "workflow_barrier_refused_mergeability": {
          const testing = await greenWhileBatchTests();
          // The barrier held the green batch and offered the fast path to the workflow change,
          // which was refused for a reason of its own.
          assert.equal(batchFor(testing.afterOid)?.state, "passed");
          assert.equal(await readRef(target), advancedBase);
          now += 1_000;
          await cycle();
          await releasedOnRefusal(
            testing.afterOid,
            {
              workflow_barrier_refused_behind: "behind_base",
              workflow_barrier_refused_checks: "required_check_failed",
              workflow_barrier_refused_approval: "blocked:missing_approval",
              workflow_barrier_refused_mergeability: "merge_conflict",
            }[scenario],
          );
          return;
        }
        case "workflow_barrier_exhausted": {
          // Every fast-path attempt of this head on this tip was already refused by GitHub.
          const digest = createHash("sha256")
            .update(JSON.stringify([String(repositoryId), "main", advancedBase, 1, head1]))
            .digest("hex");
          for (let attempt = 1; attempt <= 3; attempt++) {
            const batchId = `fast-path-${digest}-${attempt}`;
            const intentId = `land:${String(repositoryId)}:${batchId}`;
            repository.recordOutboxIntent({
              id: intentId,
              repositoryId: String(repositoryId),
              batchId,
              kind: "land_ref",
              targetRef: target,
              expectedOldSha: advancedBase,
              newSha: head1,
              payloadJson: "{}",
              createdAtMs: now,
            });
            assert.ok(
              repository.resolveOutbox(
                String(repositoryId),
                intentId,
                "rejected",
                now,
                advancedBase,
              ),
            );
          }
          const testing = await greenWhileBatchTests();
          await releasedOnRefusal(testing.afterOid, "attempts_exhausted");
          return;
        }
        case "workflow_barrier_batch": {
          const [testing] = publications;
          assert.ok(testing);
          optedIn.add(1);
          checks.set(testing.afterOid, "success");
          now += 1_000;
          await cycle();
          // The green batch is held in `passed` instead of landing while the workflow change runs CI.
          assert.equal(batchFor(testing.afterOid)?.state, "passed");
          assert.equal(await readRef(target), advancedBase);
          assert.deepEqual(cycleDetail().speculativeLanding, {
            status: "held",
            reason: "workflow_barrier",
            batchId: batchFor(testing.afterOid)?.id,
            barrier: [1],
          });
          assert.equal(writesFor(2).at(-1), "2:queued:workflow_barrier");
          checks.set(head1, "success");
          now += 1_000;
          await cycle();
          // The workflow change lands first, alone; the held batch is now stale and never lands.
          assert.equal(await readRef(target), head1);
          assert.deepEqual(
            workflowWrites.map(({ afterOid }) => afterOid),
            [head1],
          );
          now += 1_000;
          await cycle();
          assert.equal(batchFor(testing.afterOid)?.state, "superseded");
          assert.ok(updates.every(({ afterOid }) => afterOid !== testing.afterOid));
          return;
        }
      }
      await holding(head1);
      switch (scenario) {
        case "workflow_barrier":
        case "workflow_barrier_no_required_reviews": {
          checks.set(head1, "success");
          now += 1_000;
          await cycle();
          // The hold ends when the workflow change lands through its own fast path.
          assert.equal(await readRef(target), head1);
          assert.deepEqual(
            workflowWrites.map(({ afterOid }) => afterOid),
            [head1],
          );
          assert.equal(publications.length, 0);
          closedPulls.add(1);
          now += 1_000;
          await cycle();
          released(head1);
          return;
        }
        case "workflow_barrier_no_revival": {
          // A definite negative (the approval is gone) releases the hold and a batch starts.
          approved.delete(1);
          now += 1_000;
          await cycle();
          assert.deepEqual((cycleDetail().workflowBarrier as { held: unknown[] }).held, []);
          assert.equal(publications.length, 1);
          // Unreadable reviews later never bring the released hold back on the same tip.
          approved.add(1);
          failReviews = true;
          now += 1_000;
          await cycle();
          assert.deepEqual((cycleDetail().workflowBarrier as { held: unknown[] }).held, []);
          assert.equal(await readRef(target), advancedBase);
          return;
        }
        case "workflow_barrier_bound":
          // A restart-safe bound: the ledger's first holding cycle on this tip plus maxWaitMs.
          assert.equal(runner.wakeAtMs, barrierUntil);
          await repository.close();
          repository = await openQueueRepository(database);
          pollCycles = observePollCycles();
          runner = makeRunner();
          now = barrierUntil - 1;
          await cycle();
          await holding(head1);
          now = barrierUntil;
          await cycle();
          assert.equal(publications.length, 1);
          assert.deepEqual(
            batchFor(publications[0]?.afterOid ?? "")?.members.map(({ prHeadSha }) => prHeadSha),
            [head2],
          );
          assert.deepEqual(cycleDetail().workflowBarrier, {
            baseSha: advancedBase,
            held: [],
            expired: [{ prNumber: 1, headSha: head1 }],
          });
          return;
        case "workflow_barrier_moved": {
          // Pushing new heads to the same pull request never extends its window on this tip.
          await runGit(work, "switch", "pull-1");
          await writeFile(join(work, ".github/workflows", "feature-1.txt"), "pull 1 again\n");
          await runGit(work, "commit", "-am", "pull 1 again");
          const moved = await runGit(work, "rev-parse", "HEAD");
          await runGit(remote, "fetch", work, "+refs/heads/pull-1:refs/heads/pull-1");
          heads.set(1, moved);
          checks.set(moved, "pending");
          now += 60_000;
          await cycle();
          await holding(moved);
          now = barrierUntil;
          await cycle();
          assert.equal(publications.length, 1);
          assert.deepEqual(
            batchFor(publications[0]?.afterOid ?? "")?.members.map(({ prHeadSha }) => prHeadSha),
            [head2],
          );
          assert.deepEqual(cycleDetail().workflowBarrier, {
            baseSha: advancedBase,
            held: [],
            expired: [{ prNumber: 1, headSha: moved }],
          });
          return;
        }
      }
      assert.fail(`Unhandled barrier scenario ${scenario}`);
    }
    if (mixed) {
      // The workflow change waits for GitHub's mergeability: it holds nothing and never joins
      // a speculative batch.
      assert.deepEqual(cycleDetail().workflowBarrier, { baseSha: advancedBase, held: [] });
      assert.equal(publications.length, 1);
      const [only] = publications;
      assert.ok(only);
      assert.deepEqual(
        batchFor(only.afterOid)?.members.map(({ prHeadSha }) => prHeadSha),
        [heads.get(2)],
      );
      assert.deepEqual(
        (await runGit(remote, "ls-tree", "-r", "--name-only", only.afterOid)).split("\n"),
        ["src/feature-2.txt"],
      );
      assert.ok(updates.every(({ ref }) => ref !== target));
      assert.equal(workflowWrites.length, 0);
      assert.ok(checkWrites.includes("1:queued"), checkWrites.join(","));
      return;
    }
    const [first] = publications;
    assert.ok(first);
    assert.match(first.ref, /^refs\/heads\/grom-queue\/.+\/batch-/u);
    assert.equal(first.beforeOid, zero);
    assert.equal(await readRef(first.ref), first.afterOid);
    const batch = batchFor(first.afterOid);
    if (confirms) {
      const items = (prNumber: number) =>
        [...repository.loadSnapshot(String(repositoryId)).items.values()]
          .filter((item) => item.prNumber === prNumber)
          .sort((left, right) => left.generation - right.generation);
      const fates = (prNumber: number) =>
        items(prNumber).map(({ state, terminalReason }) => `${state}:${terminalReason}`);
      const kinds = speculativeQueueAttemptKinds;
      const batches = () => [...repository.loadSnapshot(String(repositoryId)).batches.values()];
      const confirmed = () => batches().filter((entry) => entry.attemptKind === kinds.confirm);
      const writesFor = (prNumber: number) =>
        checkWrites.filter((write) => write.startsWith(`${prNumber}:`));
      const telemetry = () => {
        const report = buildQueueReport({ databasePath: database, since: "1d", asOfMs: now + 1 });
        const { ci } = report.observed;
        return [ci.speculative_flakes, ci.speculative_confirmed_failures];
      };
      assert.equal(batch?.state, "testing");
      assert.equal(batch?.attemptKind, kinds.initial);
      assert.deepEqual(
        batch?.members.map(({ prHeadSha }) => prHeadSha),
        [heads.get(1)],
      );
      assert.deepEqual(writesFor(1), ["1:testing"]);

      if (scenario === "confirm_missing" || scenario === "confirm_infra") {
        // Neither outcome is a verdict about the member, so neither is confirmed nor blamed.
        const missing = scenario === "confirm_missing";
        if (missing) {
          checks.delete(first.afterOid);
          now += 11 * 60_000;
        } else {
          checks.set(first.afterOid, "timed_out");
          now += 60_000;
        }
        await cycle();
        await cycle();
        const ended = batchFor(first.afterOid);
        assert.equal(ended?.state, missing ? "checks_missing" : "cancelled");
        assert.equal(ended?.failureReason, missing ? "check_never_reported" : "timed_out");
        const next = publications[2];
        assert.ok(next);
        assert.notEqual(next.afterOid, first.afterOid);
        const retried = batchFor(next.afterOid)?.attemptKind;
        assert.equal(retried, missing ? kinds.initial : kinds.retry);
        assert.equal(publications.length, missing ? 4 : 3);
        assert.deepEqual(confirmed(), []);
        assert.ok(items(1).every(({ state }) => state !== "evicted"));
        assert.ok(writesFor(1).every((write) => !write.startsWith("1:evicted")));
        assert.deepEqual(telemetry(), [0, 0]);
        assert.equal(await readRef(target), advancedBase);
        assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
        return;
      }

      // Red: the member is not blamed yet; one fresh commit of the same tree is tested.
      checks.set(first.afterOid, "failure");
      now += 60_000;
      await cycle();
      const second = publications[2];
      assert.ok(second);
      assert.equal(publications.length, 3);
      assert.notEqual(second.afterOid, first.afterOid);
      assert.notEqual(second.ref, first.ref);
      assert.equal(await readRef(first.ref), null);
      assert.equal(await readRef(second.ref), second.afterOid);
      assert.equal(batchFor(first.afterOid)?.state, "cancelled");
      assert.equal(batchFor(first.afterOid)?.failureReason, "required_check_failed");
      const confirmation = batchFor(second.afterOid);
      assert.equal(confirmation?.attemptKind, kinds.confirm);
      assert.equal(confirmation?.parentBatchId, batch?.id);
      assert.equal(confirmation?.baseSha, advancedBase);
      assert.equal(confirmation?.treeSha, batch?.treeSha);
      assert.equal(confirmation?.state, "testing");
      assert.deepEqual(
        confirmation?.members.map(({ prHeadSha }) => prHeadSha),
        [heads.get(1)],
      );
      assert.deepEqual(fates(1), ["batched:null"]);
      assert.deepEqual(writesFor(1), ["1:testing", "1:testing:confirming_failure"]);
      assert.equal(await readRef(target), advancedBase);
      assert.deepEqual(telemetry(), [0, 0]);

      if (scenario === "confirm_flake") {
        // Red -> green: the exact confirmed commit lands and the first failure is a flake.
        checks.set(second.afterOid, "success");
        now += 60_000;
        await cycle();
        assert.equal(await readRef(target), second.afterOid);
        assert.equal(await readRef(second.ref), null);
        assert.equal(batchFor(second.afterOid)?.state, "landed");
        assert.deepEqual(
          updates.filter(({ ref }) => ref === target),
          [{ ref: target, beforeOid: advancedBase, afterOid: second.afterOid, force: false }],
        );
        assert.deepEqual(fates(1), ["landed:batch_landed"]);
        assert.deepEqual(writesFor(1), [
          "1:testing",
          "1:testing:confirming_failure",
          "1:landed:flake_confirmed",
        ]);
        assert.deepEqual(landedHeads, [heads.get(1)]);
        assert.deepEqual(telemetry(), [1, 0]);
        assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
        return;
      }

      // Red -> red: the member is evicted with an explicit reason and nothing lands.
      checks.set(second.afterOid, "failure");
      now += 60_000;
      await cycle();
      assert.equal(batchFor(second.afterOid)?.state, "cancelled");
      assert.equal(batchFor(second.afterOid)?.failureReason, "required_check_failed");
      assert.equal(await readRef(second.ref), null);
      assert.equal(await readRef(target), advancedBase);
      assert.equal(publications.length, 3);
      assert.deepEqual(fates(1), ["evicted:singleton_failure_confirmed"]);
      assert.equal(writesFor(1).at(-1), "1:evicted:singleton_failure_confirmed");
      assert.deepEqual(telemetry(), [0, 1]);

      // The same head stays out while the queue moves on to the next pull request.
      now += 60_000;
      await cycle();
      const third = publications[3];
      assert.ok(third);
      assert.deepEqual(
        batchFor(third.afterOid)?.members.map(({ prHeadSha }) => prHeadSha),
        [heads.get(2)],
      );

      // A base advance supersedes the batch under test but never re-admits the evicted head.
      await runGit(work, "commit", "--allow-empty", "-m", "newer base");
      const newerBase = await runGit(work, "rev-parse", "HEAD");
      await runGit(work, "push", remote, "main");
      for (let poll = 0; poll < 3; poll++) {
        now += 60_000;
        await cycle();
      }
      assert.equal(await readRef(target), newerBase);
      assert.equal(batchFor(third.afterOid)?.failureReason, "base_moved");
      const rebased = batches().filter(({ baseSha }) => baseSha === newerBase);
      const rebasedMembers = rebased.flatMap(({ members }) => members);
      assert.ok(rebased.length > 0);
      assert.ok(rebasedMembers.every(({ prHeadSha }) => prHeadSha === heads.get(2)));
      assert.deepEqual(fates(1), ["evicted:singleton_failure_confirmed", "observed:null"]);
      assert.equal(writesFor(1).at(-1), "1:evicted:singleton_failure_confirmed");
      assert.equal(confirmed().length, 1);
      assert.deepEqual(telemetry(), [0, 1]);
      assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
      return;
    }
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
      assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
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
    const testingWrites = [...heads.keys()].map((prNumber) => `${prNumber}:testing`);
    assert.deepEqual(checkWrites, testingWrites);
    assert.equal(await readRef(target), advancedBase);
    assert.equal(updates.length, 0);

    // A new runner with the same SQLite ledger polls the exact SHA without pushing again.
    runner = makeRunner();
    checks.set(first.afterOid, "pending");
    await cycle();
    assert.equal(batchFor(first.afterOid)?.state, "testing");
    assert.equal(publications.length, 1);
    assert.deepEqual(checkWrites, testingWrites);
    assert.equal(updates.length, 0);

    if (largeBatch) {
      let parentId = null;
      const members = [...heads];
      // The leading PR fails candidate CI on the advanced base, so each investigated prefix fails.
      for (const [depth, size] of [8, 4, 2, 1].entries()) {
        const published = publications[depth];
        assert.ok(published);
        assert.equal(publications.length, depth + 1);
        const attempt = batchFor(published.afterOid);
        assert.ok(attempt);
        assert.equal(attempt.state, "testing");
        assert.equal(attempt.parentBatchId, parentId);
        assert.equal(attempt.depth, depth);
        assert.equal(attempt.baseSha, advancedBase);
        const expected = members.slice(0, size);
        assert.deepEqual(
          attempt.members.map(({ prHeadSha }) => prHeadSha),
          expected.map(([, headSha]) => headSha),
        );
        const paths = (
          await runGit(remote, "ls-tree", "-r", "--name-only", published.afterOid)
        ).split("\n");
        assert.deepEqual(
          paths,
          expected.map(([number]) => `src/feature-${number}.txt`),
        );
        checks.set(published.afterOid, paths.includes("src/feature-1.txt") ? "failure" : "success");
        await cycle();
        assert.equal(batchFor(published.afterOid)?.state, size === 1 ? "cancelled" : "split");
        assert.equal(batchFor(published.afterOid)?.failureReason, "required_check_failed");
        assert.equal(await readRef(published.ref), null);
        parentId = attempt.id;
      }
      assert.equal(publications.length, 4);
      assert.equal(await readRef(target), advancedBase);

      const { observed } = buildQueueReport({
        databasePath: database,
        since: "1h",
        asOfMs: now + 1,
      });
      assert.deepEqual(
        observed.assembly.by_member_count.filter(({ member_count }) => member_count >= 4),
        [4, 8].map((member_count) => ({
          member_count,
          batches: 1,
          clean: 1,
          conflicts: 0,
          technical_errors: 0,
        })),
      );
      assert.deepEqual(observed.ci.speculative_ci_failure_rate, {
        numerator: 4,
        denominator: 4,
        value: 1,
      });

      const { stdout } = await execFileAsync(
        process.execPath,
        [
          fileURLToPath(new URL("./cli.js", import.meta.url)),
          "queue",
          "replay",
          "--verify",
          "--repo",
          String(repositoryId),
        ],
        { encoding: "utf8", env: { ...process.env, GROM_HOST_STATE_PATH: root } },
      );
      assert.match(stdout, /[1-9]\d* events, [1-9]\d* transitions, 0 mismatches/u);
      return;
    }

    if (scenario === "shadow_downgrade" || scenario === "disabled_downgrade") {
      if (scenario === "shadow_downgrade") mode = "shadow";
      else enabled = false;
      const before = repository.loadSnapshot(String(repositoryId)).batches.size;
      const readsBeforeDisable = mirrorReads;
      await cycle();
      if (!enabled) {
        assert.equal(repository.loadSnapshot(String(repositoryId)).batches.size, before);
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
      assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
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
    } else if (
      scenario === "speculative_opt_out" ||
      scenario === "unsupported_rule" ||
      scenario === "conflicting_suite" ||
      scenario === "hung"
    ) {
      if (scenario === "unsupported_rule") ruleType = "required_signatures";
      if (scenario === "hung") now += 60 * 60_000;
      else checks.set(first.afterOid, scenario === "conflicting_suite" ? scenario : "success");
      await cycle();
      assert.equal(await readRef(target), advancedBase);
      assert.equal(await readRef(first.ref), null);
      assert.ok(updates.every(({ ref }) => ref !== target));
      const reason =
        scenario === "hung"
          ? "timed_out"
          : scenario === "conflicting_suite"
            ? "ambiguous_check_result"
            : undefined;
      if (reason !== undefined) assert.equal(batchFor(first.afterOid)?.failureReason, reason);
      assert.equal(recordIntent.mock.callCount(), 0);
      if (scenario === "unsupported_rule") {
        assert.deepEqual(landingOutcomes, [
          {
            status: "blocked",
            reason: "unsupported_ruleset_rule",
            ruleType: "required_signatures",
          },
        ]);
      }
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
          assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
          return;
        }
        // The landing succeeded, but the final check failed before an outage longer than the
        // normal replay window. Recovery must publish the checks without landing twice.
        assert.equal(batchFor(first.afterOid)?.state, "landed");
        assert.deepEqual(checkWrites, ["1:testing", "2:testing"]);
        failLandingCheck = false;
        now += 15 * 60_000;
        runner = makeRunner();
        await cycle();
      }
      assert.equal(batchFor(first.afterOid)?.state, "landed");
      assert.deepEqual(updates, [
        { ref: target, beforeOid: advancedBase, afterOid: first.afterOid, force: false },
        { ref: first.ref, beforeOid: first.afterOid, afterOid: zero, force: true },
      ]);
      assert.equal(await readRef(target), first.afterOid);
      assert.deepEqual(checkWrites, ["1:testing", "2:testing", "1:landed", "2:landed"]);
      assert.deepEqual(landedHeads, [...heads.values()]);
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
          [...repository.loadSnapshot(String(repositoryId)).items.values()].find(
            ({ prNumber }) => prNumber === 2,
          )?.state,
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
          [...repository.loadSnapshot(String(repositoryId)).items.values()].find(
            ({ prNumber }) => prNumber === 2,
          )?.state,
          "queued",
        );
      }
    }
    assert.equal(await readRef(first.ref), null);
    assert.ok(updates.some(({ ref, afterOid }) => ref === first.ref && afterOid === zero));
    assert.deepEqual(repository.verifyReplay(String(repositoryId)).mismatches, []);
  });
}

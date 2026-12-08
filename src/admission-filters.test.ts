import assert from "node:assert/strict";
import test from "node:test";
import { matchAutomaticAdmissionFilter } from "./admission-filters.js";

test("automatic filter conditions are AND, values are OR, and manual review bypasses", () => {
  const filters = [
    {
      id: "generated",
      reason: "generated preview",
      titles: ["Preview *"],
      labels: ["generated", "preview"],
    },
  ];
  const metadata = {
    title: "Preview docs",
    headRef: "bot/docs",
    labels: ["preview"],
    authorType: "Bot",
    eventReason: "synchronize",
  };
  assert.deepEqual(matchAutomaticAdmissionFilter(filters, metadata, false), {
    filterId: "generated",
    reason: "generated preview",
  });
  assert.equal(
    matchAutomaticAdmissionFilter(filters, { ...metadata, labels: ["human"] }, false),
    null,
  );
  assert.equal(matchAutomaticAdmissionFilter(filters, metadata, true), null);
});

test("glob matching is case-insensitive, treats regex metacharacters literally, and is linear-time", () => {
  const filters = [
    {
      id: "literal-meta",
      reason: "literal regex chars",
      titles: ["[v1.0]+ (beta)? *"],
      headRefs: ["FEAT/*"],
    },
  ];
  assert.deepEqual(
    matchAutomaticAdmissionFilter(
      filters,
      {
        title: "[V1.0]+ (BETA)? release",
        headRef: "feat/new-ui",
        labels: [],
        authorType: "User",
        eventReason: "opened",
      },
      false,
    ),
    { filterId: "literal-meta", reason: "literal regex chars" },
  );
  assert.equal(
    matchAutomaticAdmissionFilter(
      filters,
      {
        title: "v100 beta release",
        headRef: "feat/new-ui",
        labels: [],
        authorType: "User",
        eventReason: "opened",
      },
      false,
    ),
    null,
  );

  // Adversarial *-heavy pattern that would cause catastrophic backtracking in naive RegExp.
  const adversarialFilters = [
    {
      id: "adversarial",
      reason: "redos guard",
      titles: [`${"*a".repeat(25)}*b`],
    },
  ];
  const startMs = performance.now();
  const matched = matchAutomaticAdmissionFilter(
    adversarialFilters,
    {
      title: `${"a".repeat(2000)}c`,
      headRef: "main",
      labels: [],
      authorType: "User",
      eventReason: "opened",
    },
    false,
  );
  const elapsedMs = performance.now() - startMs;
  assert.equal(matched, null);
  assert.ok(elapsedMs < 100, `expected linear-time glob match, took ${String(elapsedMs)}ms`);
});

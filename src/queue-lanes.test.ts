import assert from "node:assert/strict";
import test from "node:test";
import { partitionQueueLanes } from "./queue-lanes.js";

test("components join transitively and do not depend on input order", () => {
  const items = [
    { prNumber: 1, changedPaths: ["src/api/a.ts"] },
    { prNumber: 2, changedPaths: ["packages/ui/a.ts", "src/api/b.ts"] },
    { prNumber: 3, changedPaths: ["packages/ui/b.ts", "services/jobs/a.ts"] },
    { prNumber: 4, changedPaths: ["services/jobs/b.ts"] },
    { prNumber: 5, changedPaths: ["services/billing/a.ts"] },
    { prNumber: 6, changedPaths: ["README.md"] },
  ];
  const lanes = partitionQueueLanes(items);
  assert.deepEqual(
    lanes.map(({ key, items }) => [key, items.map(({ prNumber }) => prNumber)]),
    [
      ["/", [6]],
      ["packages/ui", [1, 2, 3, 4]],
      ["services/billing", [5]],
    ],
  );
  assert.deepEqual(partitionQueueLanes([...items].reverse()), lanes);
});

test("longest segment-aligned prefix wins and directory/file overlaps stay together", () => {
  const items = [
    { prNumber: 1, changedPaths: ["app/feature/a.ts"] },
    { prNumber: 2, changedPaths: ["app/feature-extra/b.ts"] },
    { prNumber: 3, changedPaths: ["apps/worker/a.ts"] },
    { prNumber: 4, changedPaths: ["folder"] },
    { prNumber: 5, changedPaths: ["folder/child/a.ts"] },
  ];
  const lanes = partitionQueueLanes(items, {
    prefixes: [
      { prefix: "app/feature", key: "feature" },
      { prefix: "app", key: "product" },
    ],
  });
  assert.deepEqual(
    lanes.map(({ key, items }) => [key, items.map(({ prNumber }) => prNumber)]),
    [
      ["/", [4, 5]],
      ["apps/worker", [3]],
      ["feature", [1]],
      ["product", [2]],
    ],
  );
});

test("barriers are global and never bridge ordinary diagnostic lanes", () => {
  const barriers = [
    ["package.json"],
    ["packages/ui/pnpm-lock.yaml"],
    [".grom/settings.yml"],
    [".github/workflows/check.yml"],
    [".github/.hidden/check.yml"],
    ["packages/.hidden/Cargo.lock"],
    ["Dockerfile.release"],
    ["tsconfig.build.json"],
    ["CODEOWNERS"],
    ["modules/ops/override.flag", "src/api/a.ts", "src/store/a.ts"],
    ["src/bad\uFFFDname"],
    ["/absolute/path"],
    ["src/../file"],
    null,
  ].map((changedPaths, index) => ({ prNumber: index + 3, changedPaths }));
  const lanes = partitionQueueLanes(
    [
      { prNumber: 1, changedPaths: ["src/api/a.ts"] },
      { prNumber: 2, changedPaths: ["src/store/a.ts", "packages/ui/package.json"] },
      ...barriers,
    ],
    { barrierGlobs: ["modules/**/override.flag"] },
  );
  assert.deepEqual(
    lanes.filter(({ barrier }) => barrier),
    [{ key: "global", barrier: true, items: barriers }],
  );
  assert.equal(lanes.filter(({ barrier }) => !barrier).length, 2);
});

test("the barrier ID is distinct from an ordinary lane at depth one", () => {
  const lanes = partitionQueueLanes(
    [
      { prNumber: 1, changedPaths: ["global/handler.ts"] },
      { prNumber: 2, changedPaths: ["package.json"] },
    ],
    { depth: 1 },
  );
  assert.deepEqual(
    lanes.map(({ key, barrier }) => [key, barrier]),
    [
      ["global/", false],
      ["global", true],
    ],
  );
});

test("two-segment paths share their containing directory lane", () => {
  const items = [
    { prNumber: 1, changedPaths: ["src/one.ts"] },
    { prNumber: 2, changedPaths: ["src/two.ts"] },
  ];
  assert.deepEqual(partitionQueueLanes(items), [{ key: "src", barrier: false, items }]);
});

test("barrier globs match root and nested dot paths with exact casing", () => {
  const items = [
    { prNumber: 1, changedPaths: [".toolrc"] },
    { prNumber: 2, changedPaths: ["tools/.hidden/.Build"] },
    { prNumber: 3, changedPaths: ["tools/.hidden/.build"] },
    { prNumber: 4, changedPaths: ["tools/.Build"] },
  ];
  const lanes = partitionQueueLanes(items, { barrierGlobs: ["tools/**/.Buil?"] });
  assert.deepEqual(
    lanes.map(({ barrier, items }) => [barrier, items.map(({ prNumber }) => prNumber)]),
    [
      [false, [3]],
      [true, [1, 2, 4]],
    ],
  );
});

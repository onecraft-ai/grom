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

test("directory keys respect path segments and directory/file overlaps stay together", () => {
  const items = [
    { prNumber: 1, changedPaths: ["app/feature/a.ts"] },
    { prNumber: 2, changedPaths: ["app/feature-extra/b.ts"] },
    { prNumber: 3, changedPaths: ["apps/worker/a.ts"] },
    { prNumber: 4, changedPaths: ["folder"] },
    { prNumber: 5, changedPaths: ["folder/child/a.ts"] },
  ];
  const lanes = partitionQueueLanes(items);
  assert.deepEqual(
    lanes.map(({ key, items }) => [key, items.map(({ prNumber }) => prNumber)]),
    [
      ["/", [4, 5]],
      ["app/feature", [1]],
      ["app/feature-extra", [2]],
      ["apps/worker", [3]],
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
  const reasons = [
    ["barrier_glob", "package.json"],
    ["lockfile", "packages/ui/pnpm-lock.yaml"],
    ["barrier_directory", ".grom/settings.yml"],
    ["barrier_directory", ".github/workflows/check.yml"],
    ["barrier_directory", ".github/.hidden/check.yml"],
    ["lockfile", "packages/.hidden/Cargo.lock"],
    ["barrier_glob", "Dockerfile.release"],
    ["barrier_glob", "tsconfig.build.json"],
    ["barrier_glob", "CODEOWNERS"],
    ["barrier_glob", "modules/ops/override.flag"],
    ["invalid_path", "src/bad�name"],
    ["invalid_path", "/absolute/path"],
    ["invalid_path", "src/../file"],
    ["paths_unavailable", null],
  ].map(([reason, matchedPath], index) => ({ prNumber: index + 3, reason, matchedPath }));
  assert.deepEqual(
    lanes.filter(({ barrier }) => barrier),
    [{ key: "global", barrier: true, items: barriers, barrierReasons: reasons }],
  );
  assert.equal(lanes.filter(({ barrier }) => !barrier).length, 2);
  assert.ok(lanes.every(({ barrier, barrierReasons }) => barrier || !barrierReasons));
});

test("barrier diagnostics report the first offending path and its first matching rule", () => {
  const lanes = partitionQueueLanes([
    { prNumber: 9, changedPaths: ["src/a.ts", ".github/CODEOWNERS", "../escape"] },
    { prNumber: 8, changedPaths: [".grom/grom.yaml"] },
    { prNumber: 7, changedPaths: ["src/a.ts", "src//b.ts", "yarn.lock"] },
    { prNumber: 6, changedPaths: ["tools/yarn.lock"] },
  ]);
  assert.deepEqual(lanes.find(({ barrier }) => barrier)?.barrierReasons, [
    { prNumber: 6, reason: "lockfile", matchedPath: "tools/yarn.lock" },
    { prNumber: 7, reason: "invalid_path", matchedPath: "src//b.ts" },
    { prNumber: 8, reason: "barrier_directory", matchedPath: ".grom/grom.yaml" },
    { prNumber: 9, reason: "barrier_directory", matchedPath: ".github/CODEOWNERS" },
  ]);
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

test("includeDefaultBarriers false disables built-in barriers while preserving custom barrierGlobs", () => {
  const items = [
    { prNumber: 1, changedPaths: ["package-lock.json"] },
    { prNumber: 2, changedPaths: [".grom/grom.yaml"] },
    { prNumber: 3, changedPaths: ["config/settings.json"] },
    { prNumber: 4, changedPaths: ["db/migrations/001.sql"] },
    { prNumber: 5, changedPaths: ["../escape.ts"] },
  ];
  const lanes = partitionQueueLanes(items, {
    includeDefaultBarriers: false,
    barrierGlobs: ["db/migrations/**"],
  });
  assert.deepEqual(
    lanes.map(({ key, barrier, items: laneItems }) => [
      key,
      barrier,
      laneItems.map(({ prNumber }) => prNumber),
    ]),
    [
      [".grom", false, [2]],
      ["/", false, [1]],
      ["config", false, [3]],
      ["global", true, [4, 5]],
    ],
  );
  assert.deepEqual(lanes.find((l) => l.barrier)?.barrierReasons, [
    { prNumber: 4, reason: "barrier_glob", matchedPath: "db/migrations/001.sql" },
    { prNumber: 5, reason: "invalid_path", matchedPath: "../escape.ts" },
  ]);
});

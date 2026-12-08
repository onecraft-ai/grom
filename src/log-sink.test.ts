import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  composeLogSinks,
  createRotatingFileSink,
  loadLogFileOptions,
  loadLogRotationOptions,
} from "./log-sink.js";

function withDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "grom-log-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const fixedNow = (): Date => new Date("2026-08-08T12:00:00.000Z");

test("log file options default to a bounded directory under the host state root", () => {
  withDirectory((state) => {
    assert.deepEqual(loadLogFileOptions({ GROM_HOST_STATE_PATH: state }), {
      directory: join(state, "logs"),
      maxFileBytes: 32 * 1024 * 1024,
      maxFiles: 16,
      maxTotalBytes: 512 * 1024 * 1024,
    });
  });
});

test("log file sink stays disabled without a resolvable directory", () => {
  withDirectory((state) => {
    assert.equal(loadLogFileOptions({}), undefined);
    assert.equal(
      loadLogFileOptions({ GROM_HOST_STATE_PATH: state, GROM_LOG_FILE_ENABLED: "false" }),
      undefined,
    );
  });
});

test("log file options reject values outside their documented bounds", () => {
  withDirectory((state) => {
    assert.throws(
      () => loadLogFileOptions({ GROM_HOST_STATE_PATH: state, GROM_LOG_MAX_FILE_MIB: "0" }),
      /GROM_LOG_MAX_FILE_MIB/,
    );
    assert.throws(
      () => loadLogFileOptions({ GROM_HOST_STATE_PATH: state, GROM_LOG_MAX_FILES: "1" }),
      /GROM_LOG_MAX_FILES/,
    );
    assert.throws(() => loadLogFileOptions({ GROM_LOG_DIRECTORY: "relative/logs" }), /absolute/);
    for (const directory of [join(state, "snapshots"), join(state, "snapshots", "logs")]) {
      assert.throws(
        () =>
          loadLogFileOptions({
            GROM_HOST_STATE_PATH: state,
            GROM_LOG_DIRECTORY: directory,
          }),
        /outside the analysis snapshot parent/,
      );
    }
    assert.throws(
      () => loadLogFileOptions({ GROM_HOST_STATE_PATH: state, GROM_LOG_FILE_ENABLED: "1" }),
      /GROM_LOG_FILE_ENABLED/,
    );
    assert.throws(
      () =>
        loadLogFileOptions({
          GROM_HOST_STATE_PATH: state,
          GROM_LOG_MAX_FILE_MIB: "32",
          GROM_LOG_MAX_TOTAL_MIB: "32",
        }),
      /at least twice/,
    );
  });
});

test("log directory outside the host state root is rejected", () => {
  withDirectory((state) => {
    assert.throws(
      () =>
        loadLogFileOptions({
          GROM_HOST_STATE_PATH: state,
          GROM_LOG_DIRECTORY: join(tmpdir(), "elsewhere", "logs"),
        }),
      /GROM_HOST_STATE_PATH/,
    );
  });
});

// A symlink can place logs under snapshot cleanup despite passing a string comparison. Startup then
// deletes the directory while the log descriptor keeps writing to an unlinked inode.
test("a log directory reaching the snapshot parent through a symlink is rejected", () => {
  withDirectory((directory) => {
    mkdirSync(join(directory, "snapshots", "logs"), { recursive: true, mode: 0o700 });
    symlinkSync(join(directory, "snapshots", "logs"), join(directory, "logs"));
    assert.throws(
      () =>
        loadLogFileOptions({
          GROM_HOST_STATE_PATH: directory,
          GROM_LOG_DIRECTORY: join(directory, "logs"),
        }),
      /outside the analysis snapshot parent/,
    );
  });
});

// The sink creates the log directory, so validation must allow a path that does not exist yet.
test("a log directory that does not exist yet is accepted inside the state root", () => {
  withDirectory((directory) => {
    assert.equal(
      loadLogFileOptions({
        GROM_HOST_STATE_PATH: directory,
        GROM_LOG_DIRECTORY: join(directory, "logs"),
      })?.directory,
      join(directory, "logs"),
    );
  });
});

test("sink appends one line per record with owner-only permissions", () => {
  withDirectory((directory) => {
    const sink = createRotatingFileSink({
      directory: join(directory, "logs"),
      maxFileBytes: 1024,
      maxFiles: 4,
      maxTotalBytes: 4096,
      now: fixedNow,
    });
    sink.write('{"event":"server.start"}');
    sink.write('{"event":"server.stop"}');
    sink.close();
    const path = join(directory, "logs", "grom.jsonl");
    assert.equal(readFileSync(path, "utf8"), '{"event":"server.start"}\n{"event":"server.stop"}\n');
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });
});

test("sink rotates on size and preserves every line across the archive", () => {
  withDirectory((directory) => {
    const logs = join(directory, "logs");
    let tick = 0;
    const sink = createRotatingFileSink({
      directory: logs,
      maxFileBytes: 40,
      maxFiles: 8,
      maxTotalBytes: 4096,
      now: () => new Date(Date.UTC(2026, 7, 8, 12, 0, tick++)),
    });
    const lines = Array.from({ length: 6 }, (_, index) => `{"n":${index}}`);
    for (const line of lines) sink.write(line);
    sink.close();

    const files = readdirSync(logs).sort();
    assert.ok(files.length > 1, "rotation produced at least one archive");
    for (const file of files) {
      assert.ok(statSync(join(logs, file)).size <= 40, `${file} stays within the file cap`);
    }
    const archives = files.filter((name) => name !== "grom.jsonl");
    const restored = [...archives, "grom.jsonl"]
      .map((name) => readFileSync(join(logs, name), "utf8"))
      .join("")
      .trimEnd()
      .split("\n");
    assert.deepEqual(restored, lines);
  });
});

test("rotation prunes the oldest archives and leaves foreign files alone", () => {
  withDirectory((directory) => {
    const logs = join(directory, "logs");
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    writeFileSync(join(logs, "README.txt"), "keep me");
    let tick = 0;
    const sink = createRotatingFileSink({
      directory: logs,
      maxFileBytes: 20,
      maxFiles: 3,
      maxTotalBytes: 4096,
      now: () => new Date(Date.UTC(2026, 7, 8, 12, 0, tick++)),
    });
    for (let index = 0; index < 10; index += 1) sink.write(`{"n":${index}}`);
    sink.close();

    const files = readdirSync(logs).sort();
    assert.ok(files.includes("README.txt"), "foreign files are never pruned");
    const managed = files.filter((name) => name.endsWith(".jsonl"));
    assert.equal(managed.length, 3);
    assert.ok(managed.includes("grom.jsonl"));
  });
});

test("rotation enforces the total byte ceiling", () => {
  withDirectory((directory) => {
    const logs = join(directory, "logs");
    let tick = 0;
    const sink = createRotatingFileSink({
      directory: logs,
      maxFileBytes: 20,
      maxFiles: 32,
      maxTotalBytes: 60,
      now: () => new Date(Date.UTC(2026, 7, 8, 12, 0, tick++)),
    });
    for (let index = 0; index < 12; index += 1) sink.write(`{"n":${index}}`);
    sink.close();

    const total = readdirSync(logs)
      .map((name) => statSync(join(logs, name)).size)
      .reduce((sum, size) => sum + size, 0);
    assert.ok(total <= 60, `directory holds ${String(total)} bytes`);
  });
});

test("restart appends to the current file instead of rotating", () => {
  withDirectory((directory) => {
    const logs = join(directory, "logs");
    const first = createRotatingFileSink({
      directory: logs,
      maxFileBytes: 1024,
      maxFiles: 4,
      maxTotalBytes: 4096,
      now: fixedNow,
    });
    first.write('{"n":1}');
    first.close();
    const second = createRotatingFileSink({
      directory: logs,
      maxFileBytes: 1024,
      maxFiles: 4,
      maxTotalBytes: 4096,
      now: fixedNow,
    });
    second.write('{"n":2}');
    second.close();

    assert.deepEqual(readdirSync(logs), ["grom.jsonl"]);
    assert.equal(readFileSync(join(logs, "grom.jsonl"), "utf8"), '{"n":1}\n{"n":2}\n');
  });
});

test("a custom file stem rotates its own stream without touching the default stream", () => {
  withDirectory((directory) => {
    const logs = join(directory, "logs");
    const options = { directory: logs, maxFileBytes: 20, maxFiles: 2, maxTotalBytes: 4096 };
    let tick = 0;
    const now = (): Date => new Date(Date.UTC(2026, 7, 8, 12, 0, tick++));
    const review = createRotatingFileSink({ ...options, now });
    for (let index = 0; index < 4; index += 1) review.write(`{"r":${index}}`);
    review.close();
    const reviewFiles = readdirSync(logs).sort();

    const queue = createRotatingFileSink({ ...options, now, fileStem: "grom-queue" });
    for (let index = 0; index < 6; index += 1) queue.write(`{"q":${index}}`);
    queue.close();

    const files = readdirSync(logs).sort();
    const queueFiles = files.filter((name) => name.startsWith("grom-queue"));
    assert.deepEqual(
      files.filter((name) => !name.startsWith("grom-queue")),
      reviewFiles,
      "queue pruning never removes default stream files",
    );
    assert.equal(queueFiles.length, 2);
    assert.ok(queueFiles.includes("grom-queue.jsonl"));
    assert.ok(queueFiles.every((name) => /^grom-queue(?:-[0-9TZ.-]+)?\.jsonl$/u.test(name)));
    assert.equal(readFileSync(join(logs, "grom-queue.jsonl"), "utf8"), '{"q":4}\n{"q":5}\n');
  });
});

test("an invalid file stem is rejected before any file is created", () => {
  withDirectory((directory) => {
    const logs = join(directory, "logs");
    for (const fileStem of ["", "grom-1", "../grom", "Grom", "grom-", "grom--queue"]) {
      assert.throws(
        () =>
          createRotatingFileSink({
            directory: logs,
            maxFileBytes: 1024,
            maxFiles: 4,
            maxTotalBytes: 4096,
            fileStem,
          }),
        /log file stem/,
        fileStem,
      );
    }
    assert.throws(() => statSync(logs), /ENOENT/);
  });
});

test("an unwritable directory degrades the sink once instead of throwing", () => {
  withDirectory((directory) => {
    const logs = join(directory, "logs");
    const failures: unknown[] = [];
    const sink = createRotatingFileSink({
      directory: logs,
      maxFileBytes: 20,
      maxFiles: 4,
      maxTotalBytes: 4096,
      now: fixedNow,
      onFailure: (error) => failures.push(error),
    });
    sink.write('{"n":1}');
    rmSync(logs, { recursive: true, force: true });
    sink.write(`{"n":${"2".repeat(40)}}`);
    sink.write('{"n":3}');
    sink.close();
    assert.equal(failures.length, 1, "the operator is told exactly once");
  });
});

test("start failure is loud because the state root is the coordinator's own directory", () => {
  withDirectory((directory) => {
    const blocker = join(directory, "blocker");
    writeFileSync(blocker, "not a directory");
    assert.throws(() =>
      createRotatingFileSink({
        directory: join(blocker, "logs"),
        maxFileBytes: 1024,
        maxFiles: 4,
        maxTotalBytes: 4096,
        now: fixedNow,
      }),
    );
  });
});

test("composed sinks are independent so one failure cannot silence the other", () => {
  const delivered: string[] = [];
  const sink = composeLogSinks([
    () => {
      throw new Error("disk is gone");
    },
    (line) => delivered.push(line),
  ]);
  assert.doesNotThrow(() => sink("line"));
  assert.deepEqual(delivered, ["line"]);
});

test("same-millisecond rotations keep the newest archives when pruning", () => {
  withDirectory((directory) => {
    const logs = join(directory, "logs");
    const fixed = (): Date => new Date(Date.UTC(2026, 7, 8, 12, 0, 0));
    const sink = createRotatingFileSink({
      directory: logs,
      maxFileBytes: 8,
      maxFiles: 3,
      maxTotalBytes: 4096,
      now: fixed,
    });
    for (let index = 0; index < 6; index += 1) sink.write(`{"q":${index}}`);
    sink.close();
    const archives = readdirSync(logs)
      .filter((name) => name !== "grom.jsonl")
      .sort();
    const contents = archives.map((name) => readFileSync(join(logs, name), "utf8")).join("");
    assert.equal(archives.length, 2);
    assert.ok(contents.includes('{"q":3}') && contents.includes('{"q":4}'));
    assert.ok(!contents.includes('{"q":0}'));
  });
});

test("log rotation settings allow operator values above legacy clamps while keeping structural floors", () => {
  withDirectory((state) => {
    assert.deepEqual(
      loadLogFileOptions({
        GROM_HOST_STATE_PATH: state,
        GROM_LOG_MAX_FILE_MIB: "512",
        GROM_LOG_MAX_FILES: "128",
        GROM_LOG_MAX_TOTAL_MIB: "16384",
      }),
      {
        directory: join(state, "logs"),
        maxFileBytes: 512 * 1024 * 1024,
        maxFiles: 128,
        maxTotalBytes: 16384 * 1024 * 1024,
      },
    );
    assert.deepEqual(
      loadLogRotationOptions({
        GROM_LOG_MAX_FILE_MIB: "1024",
        GROM_LOG_MAX_FILES: "200",
        GROM_LOG_MAX_TOTAL_MIB: "32768",
      }),
      {
        maxFileBytes: 1024 * 1024 * 1024,
        maxFiles: 200,
        maxTotalBytes: 32768 * 1024 * 1024,
      },
    );
  });
});

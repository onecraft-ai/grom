#!/usr/bin/env node

const help = `GROM

Usage:
  grom [options]
  grom serve
  grom init --directory <path> [--host-state-path <host-path>]
  grom init --directory <path> --github-app [--host-state-path <host-path>]
      [--org <slug>] [--name <app-name>] [--url <homepage-url>]
      [--webhook-url <https-url>] [--bind-host 127.0.0.1|0.0.0.0] [--port <port>]
      [--public-port <port>] [--timeout-ms <ms>]
  grom discover-repos [--directory <path>] [--app-id <id>] [--private-key-path <path>]
      [--installation-id <id>] [--repo <owner/name>] [--output <file>] [--force]
  grom validate
  grom explain-config
  grom doctor
  grom report [--since <Nh|Nd>] [--format markdown|json] [--refresh-feedback]
  grom support-bundle --run <id>
  grom backup --output <file>
  grom restore --input <file> --database <new-path>
  grom queue report --since <duration> [--json] [--repo <owner/name|id>]...
  grom queue replay --verify [--repo <owner/name|id>]
  grom queue plan <mirror-path> <base-sha> <pr-number>=<head-sha>...
  grom review-plan --plan-file <path> [--repo <path>] [--base <ref>]
  grom review-local <base> [<head>] [--head <rev> | --staged | --working-tree [--include-untracked]] [--repo-root <path>]
      [--engine codex|claude] [--credential api_key|subscription|gateway]
      [--codex-profile <dir>] [--lock-wait <seconds>] [--model <id>]
      [--effort low|medium|high|xhigh] [--config <path>] [--format markdown|json]
      [--language en|ru] [--task-file <path>] [--author-notes-file <path>]
      [--artifact <path>]... [--prior-review <path>]
      [--memory-mb <n>] [--cpus <n>] [--pids-limit <n>]
      [--image <ref>] [--compute-image <ref>] [--pull] [--repository <owner/name>]

Options:
  -h, --help     Show help
  -v, --version  Show version
`;

const args = process.argv.slice(2);
const [firstArg] = args;
const isHelp = firstArg === undefined || (args.length === 1 && ["-h", "--help"].includes(firstArg));
const isVersion = args.length === 1 && ["-v", "--version"].includes(firstArg ?? "");
const unsupportedMutationCommands = new Set(["autofix", "code-change", "fix", "merge", "push"]);

const initUsage = "Usage: grom init --directory <path> [--host-state-path <host-path>]\n";
const initFlags: ReadonlySet<string> = new Set(["--directory", "--host-state-path"]);

function parseInitArguments(values: readonly string[]): {
  readonly directory: string;
  readonly options: { readonly hostStatePath?: string };
} | null {
  const parsed = new Map<string, string>();
  for (let index = 0; index < values.length; index += 1) {
    const token = values[index] ?? "";
    const separator = token.indexOf("=");
    const name = separator === -1 ? token : token.slice(0, separator);
    if (!initFlags.has(name) || parsed.has(name)) return null;
    let value: string | undefined;
    if (separator === -1) {
      index += 1;
      value = values[index];
      if (value?.startsWith("--")) return null;
    } else {
      value = token.slice(separator + 1);
    }
    if (!value) return null;
    parsed.set(name, value);
  }
  const directory = parsed.get("--directory");
  if (directory === undefined) return null;
  const hostStatePath = parsed.get("--host-state-path");
  return { directory, options: hostStatePath === undefined ? {} : { hostStatePath } };
}

function parseNamedArguments(
  values: readonly string[],
  names: readonly string[],
): Readonly<Record<string, string>> | null {
  if (values.length !== names.length * 2) return null;
  const result: Record<string, string> = {};
  for (let index = 0; index < values.length; index += 2) {
    const name = values[index];
    const value = values[index + 1];
    if (
      name === undefined ||
      value === undefined ||
      !names.includes(name) ||
      result[name] !== undefined
    )
      return null;
    result[name] = value;
  }
  return names.every((name) => result[name]?.length) ? result : null;
}

function parseReportArguments(values: readonly string[]): {
  readonly since: string;
  readonly format: "markdown" | "json";
  readonly refreshFeedback: boolean;
} | null {
  let since = "7d";
  let format: "markdown" | "json" = "markdown";
  let refreshFeedback = false;
  const seen = new Set<string>();
  for (let index = 0; index < values.length; index += 1) {
    const option = values[index];
    if (option === "--refresh-feedback") {
      if (refreshFeedback) return null;
      refreshFeedback = true;
      continue;
    }
    if ((option !== "--since" && option !== "--format") || seen.has(option)) return null;
    const value = values[index + 1];
    if (value === undefined || value.startsWith("--")) return null;
    seen.add(option);
    if (option === "--since") since = value;
    else if (value === "markdown" || value === "json") format = value;
    else return null;
    index += 1;
  }
  return { since, format, refreshFeedback };
}

if (isHelp) {
  process.stdout.write(help);
} else if (isVersion) {
  const { GROM_VERSION } = await import("./version.js");
  process.stdout.write(`${GROM_VERSION}\n`);
} else if (firstArg === "serve") {
  if (args.length !== 1) {
    process.stderr.write("Usage: grom serve\n");
    process.exitCode = 2;
  } else {
    try {
      const { loadServeConfiguration, startGromServe } = await import("./serve.js");
      const running = await startGromServe(loadServeConfiguration());
      await new Promise<void>((resolve) => {
        const stop = (): void => resolve();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      await running.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      process.stderr.write(`Serve failed: ${message}\n`);
      process.exitCode = 1;
    }
  }
} else if (firstArg === "init" && args.slice(1).some((value) => ["--help", "-h"].includes(value))) {
  const { githubAppInitUsage } = await import("./github-app-manifest.js");
  process.stdout.write(`${initUsage}${githubAppInitUsage}`);
} else if (firstArg === "init" && args.includes("--github-app")) {
  const githubAppInit = await import("./github-app-manifest.js");
  const parsed = githubAppInit.parseGitHubAppInitArguments(args.slice(1));
  if (parsed === null) {
    process.stderr.write(githubAppInit.githubAppInitUsage);
    process.exitCode = 2;
  } else {
    process.exitCode = await githubAppInit.runGitHubAppInit(parsed);
  }
} else if (firstArg === "init") {
  const parsed = parseInitArguments(args.slice(1));
  if (parsed === null) {
    process.stderr.write(initUsage);
    process.exitCode = 2;
  } else {
    try {
      const { initializeGrom } = await import("./init.js");
      const result = initializeGrom(parsed.directory, parsed.options);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      process.stderr.write(`Init failed: ${message}\n`);
      process.exitCode = 1;
    }
  }
} else if (["validate", "explain-config", "doctor"].includes(firstArg)) {
  if (args.length !== 1) {
    process.stderr.write(`Usage: grom ${firstArg}\n`);
    process.exitCode = 2;
  } else {
    try {
      const operations = await import("./operator.js");
      const result =
        firstArg === "validate"
          ? operations.validateConfiguration()
          : firstArg === "explain-config"
            ? operations.explainConfiguration()
            : await operations.runDoctor();
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      process.stderr.write(
        `${firstArg} failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
      );
      process.exitCode = 1;
    }
  }
} else if (firstArg === "support-bundle") {
  const parsed = parseNamedArguments(args.slice(1), ["--run"]);
  if (parsed === null) {
    process.stderr.write("Usage: grom support-bundle --run <id>\n");
    process.exitCode = 2;
  } else {
    try {
      const { createSupportBundle } = await import("./operator.js");
      process.stdout.write(`${JSON.stringify(createSupportBundle(parsed["--run"] as string))}\n`);
    } catch (error) {
      process.stderr.write(
        `support-bundle failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
      );
      process.exitCode = 1;
    }
  }
} else if (firstArg === "report") {
  const parsed = parseReportArguments(args.slice(1));
  if (parsed === null) {
    process.stderr.write(
      "Usage: grom report [--since <Nh|Nd>] [--format markdown|json] [--refresh-feedback]\n",
    );
    process.exitCode = 2;
  } else {
    try {
      const [{ createReport }, { parseReportDuration }] = await Promise.all([
        import("./operator.js"),
        import("./report.js"),
      ]);
      const output = await createReport({
        sinceMs: parseReportDuration(parsed.since),
        format: parsed.format,
        refreshFeedback: parsed.refreshFeedback,
      });
      process.stdout.write(`${output}\n`);
    } catch (error) {
      process.stderr.write(
        `report failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
      );
      process.exitCode = 1;
    }
  }
} else if (firstArg === "backup" || firstArg === "restore") {
  const names = firstArg === "backup" ? ["--output"] : ["--input", "--database"];
  const parsed = parseNamedArguments(args.slice(1), names);
  if (parsed === null) {
    process.stderr.write(
      firstArg === "backup"
        ? "Usage: grom backup --output <file>\n"
        : "Usage: grom restore --input <file> --database <new-path>\n",
    );
    process.exitCode = 2;
  } else {
    try {
      const operations = await import("./operator.js");
      const result =
        firstArg === "backup"
          ? await operations.backupDatabase(parsed["--output"] as string)
          : await operations.restoreDatabase(
              parsed["--input"] as string,
              parsed["--database"] as string,
            );
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (error) {
      process.stderr.write(
        `${firstArg} failed: ${error instanceof Error ? error.message : "unknown error"}\n`,
      );
      process.exitCode = 1;
    }
  }
} else if (firstArg === "queue") {
  const { runQueueCommand } = await import("./queue-command.js");
  process.exitCode = await runQueueCommand(args.slice(1));
} else if (firstArg === "review-plan") {
  const reviewPlan = await import("./review-plan.js");
  const parsed = reviewPlan.parseReviewPlanArguments(args.slice(1));
  if (parsed === "help") {
    process.stdout.write(reviewPlan.reviewPlanUsage);
  } else if (parsed === null) {
    process.stderr.write(reviewPlan.reviewPlanUsage);
    process.exitCode = 2;
  } else {
    process.exitCode = await reviewPlan.runReviewPlan(parsed);
  }
} else if (firstArg === "review-local") {
  const reviewLocal = await import("./review-local.js");
  const parsed = reviewLocal.parseReviewLocalArguments(args.slice(1));
  if (parsed === "help") {
    process.stdout.write(reviewLocal.reviewLocalUsage);
  } else if (parsed === null) {
    process.stderr.write(reviewLocal.reviewLocalUsage);
    process.exitCode = 2;
  } else {
    process.exitCode = await reviewLocal.runReviewLocal(parsed);
  }
} else if (firstArg === "discover-repos") {
  const discoverRepos = await import("./discover-repos.js");
  const parsed = discoverRepos.parseDiscoverReposArguments(args.slice(1));
  if (parsed === "help") {
    process.stdout.write(discoverRepos.discoverReposUsage);
  } else if (parsed === null) {
    process.stderr.write(discoverRepos.discoverReposUsage);
    process.exitCode = 2;
  } else {
    process.exitCode = await discoverRepos.runDiscoverRepos(parsed);
  }
} else if (unsupportedMutationCommands.has(firstArg)) {
  process.stderr.write(`Unsupported mutating command: ${firstArg}\n`);
  process.exitCode = 3;
} else {
  process.stderr.write(`Unknown argument: ${firstArg}\n`);
  process.exitCode = 2;
}

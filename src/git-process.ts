import { execFile } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);

export function gitArguments(
  repositoryPath: string,
  argumentsValue: readonly string[],
): readonly string[] {
  return [`--git-dir=${repositoryPath}`, ...argumentsValue];
}

// A promisified `execFile` failure arrives as `Command failed: <full command>\n<stderr>`, and the
// snapshot command line exceeds the journal entry limit, so the operator only saw a fragment of it.
// The command is useless to them, so the subcommand and exit code go out, while stderr goes into
// `operatorDiagnostic` as a tail: `sanitizeText` truncates from the head, and git's cause is at the end.
const gitDiagnosticLimit = 200;

function gitSubcommand(argumentsValue: readonly string[]): string {
  for (let index = 0; index < argumentsValue.length; index += 1) {
    const value = argumentsValue[index] as string;
    if (value === "-c") index += 1;
    else if (!value.startsWith("-")) return /^[a-z][a-z-]{0,31}$/u.test(value) ? value : "command";
  }
  return "command";
}

export function gitFailure(argumentsValue: readonly string[], error: unknown): unknown {
  const record = error as { readonly code?: unknown; readonly signal?: unknown; stderr?: unknown };
  if (record.code === "ABORT_ERR") return error;
  const status = record.code ?? record.signal ?? "unknown";
  const failure: Error & {
    code?: unknown;
    signal?: unknown;
    operatorDiagnostic?: string;
  } = new Error(`git ${gitSubcommand(argumentsValue)} failed (${String(status)})`, {
    cause: error,
  });
  // `sanitizeError` fills the machine-readable `error.code` only from the error property: without
  // copying it over, a string code like `ENOENT` would remain just a word inside the message text.
  if (record.code !== undefined) failure.code = record.code;
  if (record.signal !== undefined) failure.signal = record.signal;
  const stderr = typeof record.stderr === "string" ? record.stderr.trim() : "";
  if (stderr.length > 0) failure.operatorDiagnostic = stderr.slice(-gitDiagnosticLimit);
  return failure;
}

export function gitEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: home,
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

export async function git(
  repositoryPath: string,
  argumentsValue: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly maxBuffer?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<string> {
  try {
    const result = await execFileAsync("git", gitArguments(repositoryPath, argumentsValue), {
      encoding: "utf8",
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      env: options.env ?? gitEnvironment(dirname(repositoryPath)),
      signal: options.signal,
    });
    return result.stdout;
  } catch (error) {
    throw gitFailure(argumentsValue, error);
  }
}

export function splitNul(value: string): string[] {
  const fields = value.split("\0");
  if (fields.at(-1) === "") fields.pop();
  return fields;
}

// The installation token lives only in an owner-only file inside the single-use root for the
// duration of `run`; git reads it through the `store` helper, so it never appears in argv or a
// remote URL, and the file is removed even when the fetch fails.
export async function withTemporaryGitCredentials<T>(
  input: {
    readonly root: string;
    readonly owner: string;
    readonly name: string;
    readonly token: string;
  },
  run: (credentialArguments: readonly string[]) => Promise<T>,
): Promise<T> {
  const credentialsPath = join(input.root, "git-credentials");
  writeFileSync(
    credentialsPath,
    `https://x-access-token:${encodeURIComponent(input.token)}@github.com/${input.owner}/${input.name}.git\n`,
    { mode: 0o600, flag: "wx" },
  );
  try {
    // Git evaluates the helper through a shell.
    const helperPath = /^[\w./-]+$/u.test(credentialsPath)
      ? credentialsPath
      : `'${credentialsPath.replaceAll("'", "'\\''")}'`;
    return await run([
      "-c",
      `credential.helper=store --file=${helperPath}`,
      "-c",
      "credential.useHttpPath=true",
    ]);
  } finally {
    rmSync(credentialsPath, { force: true });
  }
}

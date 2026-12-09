import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import {
  type AnalysisContainerRequest,
  type AnalysisContainerResources,
  type AnalysisContainerResult,
  maxAnalysisWorkspaceBytes,
  runAnalysisContainer,
} from "./analysis-container.js";
import type {
  CodexDynamicToolResult,
  CodexDynamicToolSpec,
} from "./engines/codex-app-server-client.js";
import type { JsonValue, LocalReviewArtifact } from "./engines/contract.js";
import type { GitDiffStore } from "./git-review-source.js";
import type { TrustedEvidenceObservation } from "./review-policy.js";

export interface RepositoryToolBrokerOptions {
  readonly runId: string;
  readonly headSha: string;
  readonly sourcePath: string;
  readonly image: string;
  readonly knownSecrets: readonly string[];
  readonly diffStore?: GitDiffStore;
  readonly operatorArtifacts?: readonly LocalReviewArtifact[];
  readonly commandTimeoutMs: number;
  readonly maxCommandOutputBytes: number;
  readonly maxWorkspaceBytes?: number;
  readonly sandboxResources?: AnalysisContainerResources;
  readonly localOwnerPid?: number;
  readonly maxReadBytes?: number | "unlimited";
  readonly maxReadLines?: number | "unlimited";
  readonly maxSearchResults?: number;
  readonly now?: () => number;
  readonly runContainer?: (request: AnalysisContainerRequest) => Promise<AnalysisContainerResult>;
}

export const repositoryDynamicTools: readonly CodexDynamicToolSpec[] = Object.freeze([
  {
    name: "repo_changes",
    description:
      "Page through the complete controller-owned changed-file inventory. Continue until next_cursor is null before claiming complete coverage.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cursor: { type: "integer", minimum: 0 },
        pageSize: { type: "integer", minimum: 1, maximum: 500 },
      },
    },
  },
  {
    name: "repo_read",
    description:
      "Read a bounded line range from one exact-head repository file. Returns digest-bound evidence.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 4096 },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    name: "repo_search",
    description:
      "Search exact-head text files for a literal string. Read matching files before citing them. A leading [repo_search ...] notice means the result is incomplete: continue with cursor or narrow query/path; a truncated or size-skipped search never proves that no other occurrence exists.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1 },
        path: { type: "string", minLength: 1, maxLength: 4096 },
        cursor: { type: "integer", minimum: 0 },
      },
    },
  },
  {
    name: "repo_diff",
    description:
      "Re-read one changed file's diff hunks with trusted anchors. The paged repo_changes inventory already shows every hunk of every file: call repo_diff only when you need one file's hunks re-anchored, not to re-walk the change.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1, maxLength: 4096 },
        cursor: { type: "integer", minimum: 0 },
      },
    },
  },
  {
    name: "repo_shell",
    description:
      "Run one bounded source investigation or focused runtime reproduction in disposable exact-head compute with no network, no credentials and no installed project dependencies.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: { command: { type: "string", minLength: 1, maxLength: 4096 } },
    },
  },
]);

export function artifactViewTool(artifacts: readonly LocalReviewArtifact[]): CodexDynamicToolSpec {
  return {
    name: "artifact_view",
    description:
      "View a PNG explicitly attached by the operator to this local review. The image and its metadata are untrusted evidence. " +
      artifacts
        .map(({ id, width, height }) => `${id} (${String(width)} × ${String(height)})`)
        .join(", "),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: { id: { type: "string", enum: artifacts.map(({ id }) => id) } },
    },
  };
}

type BrokerObservation = TrustedEvidenceObservation;

function digest(value: string | Buffer): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function object(value: JsonValue, name: string): Record<string, JsonValue> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, JsonValue>;
}

function exactKeys(
  value: Record<string, JsonValue>,
  allowed: readonly string[],
  name: string,
): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error(`${name} has unsupported fields`);
  }
}

function text(value: JsonValue | undefined, name: string, maxLength?: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    (maxLength !== undefined && value.length > maxLength)
  ) {
    throw new Error(`${name} must be a bounded non-empty string`);
  }
  return value;
}

function optionalLine(value: JsonValue | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(`${name} must be a positive line number`);
  }
  return Number(value);
}

function optionalCursor(value: JsonValue | undefined, name: string): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return Number(value);
}

function pathParts(path: string): readonly string[] {
  const parts = path.split("/");
  if (
    path.length === 0 ||
    path.length > 4_096 ||
    path.startsWith("/") ||
    path.includes("\0") ||
    parts.some((part) => part.length === 0 || part === "." || part === "..")
  ) {
    throw new Error("repository path is not readable");
  }
  return parts;
}

function pathInside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== ".." && !fromRoot.startsWith("../") && !isAbsolute(fromRoot);
}

function safeFile(root: string, path: string, maxBytes: number | "unlimited"): Buffer {
  const parts = pathParts(path);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const entry = lstatSync(current);
    if (entry.isSymbolicLink() && !pathInside(root, realpathSync(current))) {
      throw new Error("repository path is outside exact head");
    }
  }
  const resolved = realpathSync(current);
  if (!pathInside(root, resolved) || !statSync(resolved).isFile()) {
    throw new Error("repository path is outside exact head");
  }
  const content = readFileSync(resolved);
  if (
    (maxBytes !== "unlimited" && content.byteLength > maxBytes) ||
    content.subarray(0, 8_192).includes(0)
  ) {
    throw new Error("repository file is not bounded text");
  }
  return content;
}

export function visibleText(value: string, knownSecrets: readonly string[]): string {
  let result = value;
  for (const secret of knownSecrets) {
    if (secret.length >= 8) result = result.replaceAll(secret, "[REDACTED]");
  }
  return result
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/gu, "[REDACTED PEM]")
    .replace(
      /\b(?:gh[opsu]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu,
      "[REDACTED TOKEN]",
    );
}

function normalizedEvidenceText(value: string): string {
  return value.replaceAll("\r\n", "\n").trimEnd();
}

function completionContentIdentity(value: string): string | undefined {
  const content = normalizedEvidenceText(value);
  if (content.length === 0) return undefined;
  return digest(content);
}

function deliveredDiffContent(value: string): string {
  return value
    .split("\n")
    .flatMap((line) => {
      if (
        line.startsWith("diff --git ") ||
        line.startsWith("index ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ ") ||
        line.startsWith("@@ ") ||
        line === "\\ No newline at end of file"
      ) {
        return [];
      }
      return line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")
        ? [line.slice(1)]
        : [line];
    })
    .join("\n");
}

function walk(
  root: string,
  current: string,
  maxBytes: number | "unlimited",
): { readonly files: readonly string[]; readonly skippedLargePaths: readonly string[] } {
  const files: string[] = [];
  const skippedLargePaths: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const absolute = join(current, entry.name);
    const path = relative(root, absolute);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const nested = walk(root, absolute, maxBytes);
      files.push(...nested.files);
      skippedLargePaths.push(...nested.skippedLargePaths);
    } else if (entry.isFile()) {
      if (maxBytes === "unlimited" || statSync(absolute).size <= maxBytes) files.push(path);
      else skippedLargePaths.push(path);
    }
  }
  files.sort();
  skippedLargePaths.sort();
  return { files, skippedLargePaths };
}

export class RepositoryToolBroker {
  readonly #options: RepositoryToolBrokerOptions;
  readonly #sourcePath: string;
  readonly #maxReadBytes: number | "unlimited";
  readonly #maxReadLines: number | "unlimited";
  readonly #maxSearchResults: number;
  readonly #now: () => number;
  readonly #runContainer: NonNullable<RepositoryToolBrokerOptions["runContainer"]>;
  readonly #viewedArtifactIds = new Set<string>();
  #indexedFiles?: ReturnType<typeof walk>;

  constructor(options: RepositoryToolBrokerOptions) {
    this.#options = options;
    this.#sourcePath = realpathSync(options.sourcePath);
    this.#maxReadBytes = options.maxReadBytes ?? 1024 * 1024;
    this.#maxReadLines = options.maxReadLines ?? 1_000;
    this.#maxSearchResults = options.maxSearchResults ?? 100;
    this.#now = options.now ?? Date.now;
    this.#runContainer = options.runContainer ?? runAnalysisContainer;
    if (!statSync(this.#sourcePath).isDirectory()) throw new Error("exact-head source is invalid");
  }

  async execute(input: {
    readonly callId: string;
    readonly tool: string;
    readonly arguments: JsonValue;
    readonly signal?: AbortSignal;
  }): Promise<CodexDynamicToolResult> {
    if (input.callId.length === 0 || input.callId.length > 180) {
      throw new Error("tool call id is invalid");
    }
    if (input.tool === "artifact_view") return this.#artifact(input.callId, input.arguments);
    if (input.tool === "repo_changes") return this.#changes(input.callId, input.arguments);
    if (input.tool === "repo_read") return this.#read(input.callId, input.arguments);
    if (input.tool === "repo_search") return this.#search(input.callId, input.arguments);
    if (input.tool === "repo_diff") return this.#diff(input.callId, input.arguments);
    if (input.tool === "repo_shell") {
      return await this.#command(input.callId, input.arguments, input.signal);
    }
    throw new Error(`unsupported repository tool: ${input.tool}`);
  }

  #observation(input: {
    readonly callId: string;
    readonly provenanceClass: TrustedEvidenceObservation["provenanceClass"];
    readonly source: string;
    readonly contentDigest: string;
    readonly support: TrustedEvidenceObservation["support"];
    readonly exitStatus?: number;
  }): BrokerObservation {
    return Object.freeze({
      runId: this.#options.runId,
      headSha: this.#options.headSha,
      evidenceId: `tool:${input.callId}`,
      provenanceClass: input.provenanceClass,
      source: input.source,
      contentDigest: input.contentDigest,
      support: input.support,
      retrievedAtMs: this.#now(),
      ...(input.exitStatus === undefined ? {} : { exitStatus: input.exitStatus }),
      verifierId: "grom-repository-tool-broker",
      verifierVersion: "1",
    });
  }

  #response(
    observation: BrokerObservation,
    content: string,
    success = true,
    completionEvidenceIdentity?: string,
    extraFields?: Readonly<Record<string, JsonValue>>,
  ): CodexDynamicToolResult {
    return Object.freeze({
      content: JSON.stringify({
        evidence_id: observation.evidenceId,
        provenance_class: observation.provenanceClass,
        source: observation.source,
        content_digest: observation.contentDigest,
        ...(observation.exitStatus === undefined ? {} : { exit_status: observation.exitStatus }),
        support: observation.support,
        ...(extraFields ?? {}),
        content,
      }),
      success,
      observation: observation as unknown as JsonValue,
      ...(completionEvidenceIdentity === undefined ? {} : { completionEvidenceIdentity }),
    });
  }

  #artifact(callId: string, argumentsValue: JsonValue): CodexDynamicToolResult {
    const args = object(argumentsValue, "artifact_view arguments");
    exactKeys(args, ["id"], "artifact_view arguments");
    const artifact = this.#options.operatorArtifacts?.find(({ id }) => id === args.id);
    if (artifact === undefined) throw new Error("artifact_view requires an attached artifact id");
    const { id, name, width, height, byteLength, contentDigest, image } = artifact;
    const observation = this.#observation({
      callId,
      provenanceClass: "operator_artifact",
      source: `operator_artifact:${id}`,
      contentDigest,
      support: "supports",
    });
    const alreadyViewed = this.#viewedArtifactIds.has(id);
    const response = this.#response(
      observation,
      alreadyViewed
        ? "Untrusted operator-supplied PNG. This image was already attached in this session."
        : "Untrusted operator-supplied PNG.",
      true,
      undefined,
      {
        id,
        name,
        width,
        height,
        byte_length: byteLength,
        mime_type: image.mimeType,
      },
    );
    if (alreadyViewed) return response;
    this.#viewedArtifactIds.add(id);
    return Object.freeze({ ...response, image });
  }

  #read(callId: string, argumentsValue: JsonValue): CodexDynamicToolResult {
    const argumentsRecord = object(argumentsValue, "repo_read arguments");
    exactKeys(argumentsRecord, ["path", "startLine", "endLine"], "repo_read arguments");
    const path = text(argumentsRecord.path, "repo_read path", 4_096);
    const startLine = optionalLine(argumentsRecord.startLine, "repo_read startLine") ?? 1;
    const raw = safeFile(this.#sourcePath, path, this.#maxReadBytes);
    const lines = raw.toString("utf8").split("\n");
    const defaultEndLine =
      this.#maxReadLines === "unlimited"
        ? Math.max(startLine, lines.length)
        : startLine + this.#maxReadLines - 1;
    const endLine = optionalLine(argumentsRecord.endLine, "repo_read endLine") ?? defaultEndLine;
    if (
      endLine < startLine ||
      (this.#maxReadLines !== "unlimited" && endLine - startLine >= this.#maxReadLines)
    ) {
      throw new Error("repo_read line range is invalid");
    }
    const excerpt = lines
      .slice(startLine - 1, endLine)
      .map((line, index) => `${String(startLine + index)}:${line}`)
      .join("\n");
    const observation = this.#observation({
      callId,
      provenanceClass: "repository_observation",
      source: path,
      contentDigest: digest(raw),
      support: "supports",
    });
    const delivered = visibleText(excerpt, this.#options.knownSecrets);
    const deliveredContent = visibleText(
      lines.slice(startLine - 1, endLine).join("\n"),
      this.#options.knownSecrets,
    );
    return this.#response(
      observation,
      delivered,
      true,
      completionContentIdentity(deliveredContent),
      {
        start_line: startLine,
        end_line: Math.min(endLine, lines.length),
        total_lines: lines.length,
        next_start_line: endLine < lines.length ? endLine + 1 : null,
      },
    );
  }

  #search(callId: string, argumentsValue: JsonValue): CodexDynamicToolResult {
    const argumentsRecord = object(argumentsValue, "repo_search arguments");
    exactKeys(argumentsRecord, ["query", "path", "cursor"], "repo_search arguments");
    const query = text(argumentsRecord.query, "repo_search query");
    const prefix =
      argumentsRecord.path === undefined
        ? ""
        : text(argumentsRecord.path, "repo_search path", 4_096);
    if (prefix !== "") pathParts(prefix);
    const cursor = optionalCursor(argumentsRecord.cursor, "repo_search cursor");
    const matches: string[] = [];
    const collectLimit = cursor + this.#maxSearchResults + 1;
    if (this.#indexedFiles === undefined) {
      this.#indexedFiles = walk(this.#sourcePath, this.#sourcePath, this.#maxReadBytes);
    }
    const indexed = this.#indexedFiles;
    const inScope = (path: string): boolean =>
      prefix === "" || path === prefix || path.startsWith(`${prefix}/`);
    const files = indexed.files.filter(inScope);
    const skippedLargePaths = indexed.skippedLargePaths.filter(inScope);
    const skippedLargeFiles = skippedLargePaths.length;
    for (const path of files) {
      const raw = readFileSync(join(this.#sourcePath, path));
      if (raw.subarray(0, 8_192).includes(0)) continue;
      for (const [index, line] of raw.toString("utf8").split("\n").entries()) {
        if (!line.includes(query)) continue;
        matches.push(`${path}:${String(index + 1)}:${line}`);
        if (matches.length >= collectLimit) break;
      }
      if (matches.length >= collectLimit) break;
    }
    const pageMatches = matches.slice(cursor, cursor + this.#maxSearchResults);
    const nextCursor =
      matches.length > cursor + this.#maxSearchResults ? cursor + this.#maxSearchResults : null;
    // A silently truncated search is indistinguishable from proven absence: under invariant 19 a class
    // is exhausted precisely by searching, so incompleteness is stated explicitly, not implied.
    const notices: string[] = [];
    if (nextCursor !== null) {
      notices.push(
        `[repo_search truncated at ${String(this.#maxSearchResults)} matches (cursor=${String(cursor)}, nextCursor=${String(nextCursor)}): results are incomplete and prove no absence; call again with cursor=${String(nextCursor)} or narrow query or path]`,
      );
    }
    if (skippedLargeFiles > 0) {
      notices.push(
        `[repo_search skipped ${String(skippedLargeFiles)} file${skippedLargeFiles === 1 ? "" : "s"} over ${String(this.#maxReadBytes)} bytes (${skippedLargePaths.join(", ")}): ${skippedLargeFiles === 1 ? "its" : "their"} contents were not searched]`,
      );
    }
    const result = visibleText([...notices, ...pageMatches].join("\n"), this.#options.knownSecrets);
    const observation = this.#observation({
      callId,
      provenanceClass: "repository_observation",
      source: `repo_search:${digest(JSON.stringify({ query, prefix, ...(cursor === 0 ? {} : { cursor }) }))}`,
      contentDigest: digest(result),
      support: "supports",
    });
    return this.#response(observation, result, true, undefined, {
      cursor,
      next_cursor: nextCursor,
      nextCursor,
      ...(skippedLargeFiles === 0
        ? {}
        : {
            omissions: skippedLargePaths.map((filePath) => ({
              path: filePath,
              reason: "exceeds_max_read_bytes",
              max_read_bytes: this.#maxReadBytes,
            })),
          }),
    });
  }

  #changes(callId: string, argumentsValue: JsonValue): CodexDynamicToolResult {
    const argumentsRecord = object(argumentsValue, "repo_changes arguments");
    exactKeys(argumentsRecord, ["cursor", "pageSize"], "repo_changes arguments");
    const cursor = argumentsRecord.cursor === undefined ? 0 : Number(argumentsRecord.cursor);
    const pageSize =
      argumentsRecord.pageSize === undefined ? 200 : Number(argumentsRecord.pageSize);
    const store = this.#options.diffStore;
    if (store === undefined) throw new Error("trusted Git review artifacts are unavailable");
    const page = store.changes(cursor, pageSize);
    const content = JSON.stringify({
      inventory_digest: page.inventoryDigest,
      total: page.total,
      cursor: page.cursor,
      next_cursor: page.nextCursor,
      files: page.files,
    });
    const observation = this.#observation({
      callId,
      provenanceClass: "repository_observation",
      source: `repo_changes:${page.inventoryDigest}:cursor:${String(page.cursor)}`,
      contentDigest: digest(content),
      support: "supports",
    });
    return this.#response(observation, content);
  }

  #diff(callId: string, argumentsValue: JsonValue): CodexDynamicToolResult {
    const argumentsRecord = object(argumentsValue, "repo_diff arguments");
    exactKeys(argumentsRecord, ["path", "cursor"], "repo_diff arguments");
    const path = text(argumentsRecord.path, "repo_diff path", 4_096);
    pathParts(path);
    const cursor = argumentsRecord.cursor === undefined ? 0 : Number(argumentsRecord.cursor);
    const store = this.#options.diffStore;
    if (store === undefined) throw new Error("trusted Git review artifacts are unavailable");
    const page = store.diff(path, cursor);
    const result = visibleText(
      JSON.stringify({
        path: page.path,
        inventory_digest: page.inventoryDigest,
        diff_digest: page.diffDigest,
        cursor: page.cursor,
        next_cursor: page.nextCursor,
        content: page.content,
        content_base64: page.contentBase64,
      }),
      this.#options.knownSecrets,
    );
    const observation = this.#observation({
      callId,
      provenanceClass: "repository_observation",
      source: `repo_diff:${page.diffDigest}:path:${path}:cursor:${String(page.cursor)}`,
      contentDigest: digest(result),
      support: "supports",
    });
    return this.#response(
      observation,
      result,
      true,
      page.content.length === 0
        ? undefined
        : completionContentIdentity(
            visibleText(deliveredDiffContent(page.content), this.#options.knownSecrets),
          ),
    );
  }

  async #command(
    callId: string,
    argumentsValue: JsonValue,
    signal?: AbortSignal,
  ): Promise<CodexDynamicToolResult> {
    const argumentsRecord = object(argumentsValue, "repo_shell arguments");
    exactKeys(argumentsRecord, ["command"], "repo_shell arguments");
    const command = text(argumentsRecord.command, "repo_shell command", 4_096);
    const result = await this.#runContainer({
      image: this.#options.image,
      snapshotPath: this.#sourcePath,
      command: ["/bin/sh", "-lc", command],
      environmentSource: process.env,
      allowedEnvironmentNames: [],
      forbiddenCredentialValues: this.#options.knownSecrets,
      timeoutMs: this.#options.commandTimeoutMs,
      maxOutputBytes: this.#options.maxCommandOutputBytes,
      allowExecutableTemp: true,
      writableWorkspace: {
        maxBytes:
          this.#options.maxWorkspaceBytes ??
          this.#options.sandboxResources?.workspaceBytes ??
          maxAnalysisWorkspaceBytes,
      },
      ...(this.#options.sandboxResources === undefined
        ? {}
        : { resources: this.#options.sandboxResources }),
      ...(this.#options.localOwnerPid === undefined
        ? {}
        : { localOwnerPid: this.#options.localOwnerPid }),
      ...(signal === undefined ? {} : { signal }),
    });
    const output = visibleText(
      [`stdout:\n${result.stdout}`, `stderr:\n${result.stderr}`].join("\n"),
      this.#options.knownSecrets,
    );
    const source = `repo_shell:${digest(command)}`;
    const observation = this.#observation({
      callId,
      provenanceClass: "local_experiment",
      source,
      contentDigest: digest(output),
      support:
        result.outcome === "completed" || result.outcome === "failed" ? "supports" : "unavailable",
      ...(result.exitCode === null ? {} : { exitStatus: result.exitCode }),
    });
    return this.#response(
      observation,
      output,
      result.outcome === "completed" || result.outcome === "failed",
    );
  }
}

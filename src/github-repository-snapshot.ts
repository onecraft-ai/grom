import { digestJson } from "./engines/contract.js";
import type { GitHubRestApi } from "./github-publication.js";
import { GitHubRestError } from "./github-publication.js";
import type { GromConfig } from "./grom-config.js";
import { parseGromConfig, resolveGromConfig } from "./grom-config.js";
import {
  type InstructionManifest,
  type InstructionSnapshot,
  resolveInstructionManifest,
  type SnapshotTreeEntry,
} from "./instruction-manifest.js";

function record(value: unknown, name: string): Record<string, unknown> {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error(`GitHub ${name} is invalid`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`GitHub ${name} is invalid`);
  return value;
}

function treeEntries(response: Record<string, unknown>, prefix = ""): readonly SnapshotTreeEntry[] {
  if (!Array.isArray(response.tree)) throw new Error("GitHub repository tree is invalid");
  return response.tree.map((value) => {
    const entry = record(value, "tree entry");
    const type = entry.type;
    if (type !== "blob" && type !== "tree") throw new Error("GitHub tree entry type is invalid");
    const mode = entry.mode;
    if (
      (type === "tree" && mode !== "040000") ||
      (type === "blob" && mode !== "100644" && mode !== "100755" && mode !== "120000")
    ) {
      throw new Error("GitHub tree entry mode is invalid");
    }
    const path = string(entry.path, "tree path");
    return {
      path: prefix.length === 0 ? path : `${prefix}/${path}`,
      type,
      sha: string(entry.sha, "tree entry SHA"),
      mode: mode as SnapshotTreeEntry["mode"],
    };
  });
}

async function requestTree(input: {
  readonly api: GitHubRestApi;
  readonly repositoryPath: string;
  readonly treeSha: string;
  readonly recursive: boolean;
}): Promise<Record<string, unknown>> {
  const response = record(
    await input.api.request(
      "GET",
      `${input.repositoryPath}/git/trees/${encodeURIComponent(input.treeSha)}${input.recursive ? "?recursive=1" : ""}`,
    ),
    "repository tree",
  );
  if (string(response.sha, "repository tree SHA") !== input.treeSha) {
    throw new Error("GitHub repository tree SHA changed");
  }
  return response;
}

async function expandTree(input: {
  readonly api: GitHubRestApi;
  readonly repositoryPath: string;
  readonly treeSha: string;
  readonly prefix: string;
}): Promise<readonly SnapshotTreeEntry[]> {
  const recursive = await requestTree({ ...input, recursive: true });
  if (recursive.truncated !== true) return treeEntries(recursive, input.prefix);
  return expandDirectTree(input);
}

async function expandDirectTree(input: {
  readonly api: GitHubRestApi;
  readonly repositoryPath: string;
  readonly treeSha: string;
  readonly prefix: string;
}): Promise<readonly SnapshotTreeEntry[]> {
  const direct = await requestTree({ ...input, recursive: false });
  if (direct.truncated === true) throw new Error("GitHub repository tree is truncated");
  const entries = treeEntries(direct, input.prefix);
  const expanded: SnapshotTreeEntry[] = [];
  for (const entry of entries) {
    expanded.push(entry);
    if (entry.type === "tree") {
      expanded.push(
        ...(await expandTree({
          api: input.api,
          repositoryPath: input.repositoryPath,
          treeSha: entry.sha,
          prefix: entry.path,
        })),
      );
    }
  }
  return expanded;
}

function contentPath(repositoryPath: string, path: string, baseSha: string): string {
  return `${repositoryPath}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(baseSha)}`;
}

function decodeFile(
  value: unknown,
  path: string,
): { readonly blobSha: string; readonly content: string } {
  const response = record(value, "repository content");
  if (response.type !== "file" || response.encoding !== "base64") {
    throw new Error(`GitHub repository content ${path} is not a base64 file`);
  }
  const encoded = string(response.content, "repository content").replace(/\s/g, "");
  const content = Buffer.from(encoded, "base64").toString("utf8");
  return { blobSha: string(response.sha, "blob SHA"), content };
}

export class GitHubRepositorySnapshot implements InstructionSnapshot {
  readonly baseSha: string;
  readonly tree: readonly SnapshotTreeEntry[];
  readonly #api: GitHubRestApi;
  readonly #repositoryPath: string;

  private constructor(options: {
    readonly api: GitHubRestApi;
    readonly repositoryPath: string;
    readonly baseSha: string;
    readonly tree: readonly SnapshotTreeEntry[];
  }) {
    this.#api = options.api;
    this.#repositoryPath = options.repositoryPath;
    this.baseSha = options.baseSha;
    this.tree = options.tree;
  }

  static async create(options: {
    readonly api: GitHubRestApi;
    readonly owner: string;
    readonly name: string;
    readonly baseSha: string;
  }): Promise<GitHubRepositorySnapshot> {
    const repositoryPath = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.name)}`;
    const response = record(
      await options.api.request(
        "GET",
        `${repositoryPath}/git/trees/${encodeURIComponent(options.baseSha)}?recursive=1`,
      ),
      "repository tree",
    );
    const tree =
      response.truncated === true
        ? await expandDirectTree({
            api: options.api,
            repositoryPath,
            treeSha: string(response.sha, "repository tree SHA"),
            prefix: "",
          })
        : treeEntries(response);
    return new GitHubRepositorySnapshot({
      api: options.api,
      repositoryPath,
      baseSha: options.baseSha,
      tree,
    });
  }

  async read(path: string): Promise<{ readonly blobSha: string; readonly content: string }> {
    return decodeFile(
      await this.#api.request("GET", contentPath(this.#repositoryPath, path, this.baseSha)),
      path,
    );
  }
}

// A disabled workflow is detected with a single read before checkout and context loading: a failure
// there would otherwise have to be published in a repository where GROM is disabled.
export async function resolveGitHubRepositoryConfig(input: {
  readonly api: GitHubRestApi;
  readonly owner: string;
  readonly name: string;
  readonly baseSha: string;
  readonly instanceConfig: Partial<GromConfig>;
}): Promise<GromConfig> {
  const path = ".grom/grom.yaml";
  let response: unknown;
  try {
    response = await input.api.request(
      "GET",
      contentPath(
        `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}`,
        path,
        input.baseSha,
      ),
    );
  } catch (error) {
    if (!(error instanceof GitHubRestError && error.status === 404)) throw error;
  }
  // The tree snapshot does not treat a directory in place of the file as config; same here.
  const repositoryConfig =
    response === undefined || Array.isArray(response)
      ? { version: 1 as const }
      : parseGromConfig(decodeFile(response, path).content);
  return resolveGromConfig(input.instanceConfig, repositoryConfig).config;
}

export interface GitHubRepositoryEnvironment {
  readonly config: GromConfig;
  readonly configurationDigest: string;
  readonly instructionManifest: InstructionManifest;
  readonly instructionManifestDigest: string;
  readonly promptOverrides: Readonly<
    Partial<Record<"review" | "triage" | "specification", string>>
  >;
  readonly templateOverrides: Readonly<Partial<Record<"review" | "triage", string>>>;
  readonly sourcesAdvisory?: string;
  readonly contextFiles: readonly {
    readonly kind: "codeowners" | "dependency";
    readonly path: string;
    readonly content: string;
    readonly contentDigest: string;
  }[];
  readonly contextOmissions?: readonly {
    readonly subject: string;
    readonly reason: string;
    readonly material: boolean;
  }[];
}

export async function readSourcesAdvisory(
  snapshot: InstructionSnapshot,
): Promise<string | undefined> {
  const sourcesEntry = snapshot.tree.find(({ path }) => path === ".grom/sources.md");
  if (sourcesEntry === undefined) return undefined;
  if (sourcesEntry.type !== "blob" || sourcesEntry.mode === "120000") {
    throw new Error(".grom/sources.md must be a regular exact-base file");
  }
  return (await snapshot.read(".grom/sources.md")).content;
}

export async function resolveRepositoryEnvironment(input: {
  readonly snapshot: InstructionSnapshot;
  readonly changedPaths?: readonly string[];
  readonly instanceConfig?: Partial<GromConfig>;
  readonly maxContextBytes?: number | "unlimited";
}): Promise<GitHubRepositoryEnvironment> {
  const { snapshot } = input;
  const paths = new Set(
    snapshot.tree.filter(({ type }) => type === "blob").map(({ path }) => path),
  );
  const gromConfigEntry = snapshot.tree.find(({ path }) => path === ".grom/grom.yaml");
  if (gromConfigEntry !== undefined && gromConfigEntry.mode === "120000") {
    throw new Error(".grom/grom.yaml must be a regular exact-base file");
  }
  const repositoryConfig = paths.has(".grom/grom.yaml")
    ? parseGromConfig((await snapshot.read(".grom/grom.yaml")).content)
    : { version: 1 as const };
  const resolved = resolveGromConfig(input.instanceConfig, repositoryConfig);
  const instructions = await resolveInstructionManifest({
    snapshot,
    ...(input.changedPaths === undefined ? {} : { changedPaths: input.changedPaths }),
    explicitRoots: resolved.config.instructions.roots,
  });
  const promptOverrides: Partial<Record<"review" | "triage" | "specification", string>> = {};
  for (const name of ["review", "triage", "specification"] as const) {
    const path = `.grom/prompts/${name}.md`;
    if (paths.has(path)) {
      promptOverrides[name] = (await snapshot.read(path)).content;
    }
  }
  const templateOverrides: Partial<Record<"review" | "triage", string>> = {};
  for (const name of ["review", "triage"] as const) {
    const path = `.grom/templates/${name}.md`;
    if (paths.has(path)) {
      templateOverrides[name] = (await snapshot.read(path)).content;
    }
  }
  const sourcesAdvisory = await readSourcesAdvisory(snapshot);
  const contextFiles: Array<{
    kind: "codeowners" | "dependency";
    path: string;
    content: string;
    contentDigest: string;
  }> = [];
  const contextOmissions: Array<{
    subject: string;
    reason: string;
    material: boolean;
  }> = [];
  const candidates = [
    { kind: "codeowners" as const, paths: [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] },
    {
      kind: "dependency" as const,
      paths: [
        "package.json",
        "package-lock.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "go.mod",
        "go.sum",
        "Cargo.toml",
        "Cargo.lock",
        "pyproject.toml",
        "poetry.lock",
        "requirements.txt",
      ],
    },
  ];
  const maxContextBytes = input.maxContextBytes ?? 64 * 1024;
  let contextBytes = 0;
  for (const candidate of candidates) {
    for (const path of candidate.paths) {
      if (!paths.has(path)) continue;
      const content = (await snapshot.read(path)).content;
      const bytes = Buffer.byteLength(content);
      if (maxContextBytes !== "unlimited" && contextBytes + bytes > maxContextBytes) {
        const budgetLabel =
          maxContextBytes === 64 * 1024 ? "64 KiB" : `${String(maxContextBytes)} byte`;
        contextOmissions.push({
          subject: path,
          reason: `Skipped because the ${budgetLabel} supplemental repository context budget was exhausted.`,
          material: input.changedPaths?.includes(path) ?? false,
        });
        continue;
      }
      contextBytes += bytes;
      contextFiles.push({
        kind: candidate.kind,
        path,
        content,
        contentDigest: digestJson(content),
      });
    }
  }
  return Object.freeze({
    config: resolved.config,
    configurationDigest: resolved.digest,
    instructionManifest: instructions.manifest,
    instructionManifestDigest: instructions.digest,
    promptOverrides: Object.freeze(promptOverrides),
    templateOverrides: Object.freeze(templateOverrides),
    ...(sourcesAdvisory === undefined ? {} : { sourcesAdvisory }),
    contextFiles: Object.freeze(contextFiles.map((entry) => Object.freeze(entry))),
    contextOmissions: Object.freeze(contextOmissions.map((entry) => Object.freeze(entry))),
  });
}

export async function resolveGitHubRepositoryEnvironment(input: {
  readonly api: GitHubRestApi;
  readonly owner: string;
  readonly name: string;
  readonly baseSha: string;
  readonly changedPaths?: readonly string[];
  readonly instanceConfig?: Partial<GromConfig>;
  readonly maxContextBytes?: number | "unlimited";
}): Promise<GitHubRepositoryEnvironment> {
  const snapshot = await GitHubRepositorySnapshot.create(input);
  return await resolveRepositoryEnvironment({
    snapshot,
    ...(input.changedPaths === undefined ? {} : { changedPaths: input.changedPaths }),
    ...(input.instanceConfig === undefined ? {} : { instanceConfig: input.instanceConfig }),
    ...(input.maxContextBytes === undefined ? {} : { maxContextBytes: input.maxContextBytes }),
  });
}

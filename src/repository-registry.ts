import { readFileSync, statSync } from "node:fs";

export interface RepositoryRegistration {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly owner: string;
  readonly name: string;
}

export interface RepositoryRegistry {
  readonly version: 1;
  readonly repositories: readonly RepositoryRegistration[];
}

function decimal(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) {
    throw new Error(`${path} must be a positive decimal string`);
  }
  return value;
}

function slug(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(value)) {
    throw new Error(`${path} must be a GitHub owner or repository name`);
  }
  return value;
}

export function parseRepositoryRegistry(text: string): RepositoryRegistry {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("repository registry must be valid JSON");
  }
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("repository registry must be an object");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1) {
    throw new Error("repository registry version must be 1");
  }
  if (Object.keys(record).sort().join("\0") !== "repositories\0version") {
    throw new Error("repository registry v1 has unknown or missing fields");
  }
  if (!Array.isArray(record.repositories) || record.repositories.length < 1) {
    throw new Error("repository registry must contain at least 1 repository");
  }
  const scopes = new Set<string>();
  const names = new Set<string>();
  const repositories = record.repositories.map((entry, index): RepositoryRegistration => {
    if (entry === null || Array.isArray(entry) || typeof entry !== "object") {
      throw new Error(`repositories[${String(index)}] must be an object`);
    }
    const candidate = entry as Record<string, unknown>;
    const keys = Object.keys(candidate).sort().join("\0");
    if (keys !== "installationId\0name\0owner\0repositoryId") {
      throw new Error(`repositories[${String(index)}] has unknown or missing fields`);
    }
    const repository = Object.freeze({
      installationId: decimal(
        candidate.installationId,
        `repositories[${String(index)}].installationId`,
      ),
      repositoryId: decimal(candidate.repositoryId, `repositories[${String(index)}].repositoryId`),
      owner: slug(candidate.owner, `repositories[${String(index)}].owner`),
      name: slug(candidate.name, `repositories[${String(index)}].name`),
    });
    const scope = `${repository.installationId}:${repository.repositoryId}`;
    const fullName = `${repository.owner.toLocaleLowerCase("en-US")}/${repository.name.toLocaleLowerCase("en-US")}`;
    if (scopes.has(scope) || names.has(fullName))
      throw new Error("repository registry contains a duplicate scope or name");
    scopes.add(scope);
    names.add(fullName);
    return repository;
  });
  const installationIds = new Set(repositories.map(({ installationId }) => installationId));
  if (installationIds.size !== 1) {
    throw new Error("the GROM runtime supports one GitHub App installation per instance");
  }
  return Object.freeze({
    version: 1,
    repositories: Object.freeze(repositories),
  });
}

export function loadRepositoryRegistry(path: string): RepositoryRegistry {
  const metadata = statSync(path);
  if (!metadata.isFile()) throw new Error("repository registry must be a regular file");
  if ((metadata.mode & 0o777) !== 0o600) throw new Error("repository registry must have mode 0600");
  return parseRepositoryRegistry(readFileSync(path, "utf8"));
}

export function repositoryScopeKey(
  input: Pick<RepositoryRegistration, "installationId" | "repositoryId">,
): string {
  return `${input.installationId}:${input.repositoryId}`;
}

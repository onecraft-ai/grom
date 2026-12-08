import assert from "node:assert/strict";
import test from "node:test";
import { parseRepositoryRegistry, repositoryScopeKey } from "./repository-registry.js";

test("repository registry accepts distinct repositories in one installation", () => {
  const registry = parseRepositoryRegistry(
    JSON.stringify({
      version: 1,
      repositories: [
        {
          installationId: "10",
          repositoryId: "20",
          owner: "acme",
          name: "service",
        },
        { installationId: "10", repositoryId: "21", owner: "acme", name: "worker" },
      ],
    }),
  );
  assert.equal(registry.repositories.length, 2);
  assert.equal(
    repositoryScopeKey(registry.repositories[1] as NonNullable<(typeof registry.repositories)[1]>),
    "10:21",
  );
});

test("repository registry rejects cross-installation and duplicate authority", () => {
  assert.throws(
    () =>
      parseRepositoryRegistry(
        JSON.stringify({
          version: 1,
          repositories: [
            { installationId: "10", repositoryId: "20", owner: "acme", name: "a" },
            { installationId: "11", repositoryId: "21", owner: "acme", name: "b" },
          ],
        }),
      ),
    /one GitHub App installation/,
  );
  assert.throws(
    () =>
      parseRepositoryRegistry(
        JSON.stringify({
          version: 1,
          repositories: [
            { installationId: "10", repositoryId: "20", owner: "acme", name: "a" },
            { installationId: "10", repositoryId: "20", owner: "acme", name: "b" },
          ],
        }),
      ),
    /duplicate/,
  );
});

test("repository registry accepts one installation without product-specific assertions", () => {
  const registry = parseRepositoryRegistry(
    JSON.stringify({
      version: 1,
      repositories: [
        { installationId: "10", repositoryId: "20", owner: "maintainer", name: "grom" },
      ],
    }),
  );
  assert.equal(registry.repositories[0]?.owner, "maintainer");
  assert.equal(registry.repositories[0]?.name, "grom");
});

test("repository registry accepts more than 500 repositories and requires at least 1", () => {
  assert.throws(
    () => parseRepositoryRegistry(JSON.stringify({ version: 1, repositories: [] })),
    /at least 1 repository/,
  );

  const repositories = Array.from({ length: 550 }, (_, index) => ({
    installationId: "10",
    repositoryId: String(index + 1),
    owner: "acme",
    name: `repo-${String(index).padStart(3, "0")}`,
  }));
  const registry = parseRepositoryRegistry(JSON.stringify({ version: 1, repositories }));
  assert.equal(registry.repositories.length, 550);
  assert.equal(registry.repositories[549]?.repositoryId, "550");
});

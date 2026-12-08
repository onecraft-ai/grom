import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubReviewContextApi } from "./github-publication.js";
import {
  applyProjectSize,
  loadProjectMetadataPolicy,
  loadProjectSizeBinding,
} from "./project-size.js";

class ProjectApi implements GitHubReviewContextApi {
  currentValue: string | null = null;
  mutations = 0;
  mutationErrors = false;
  fields: readonly string[] = ["size"];

  async request(method: "GET" | "POST" | "PATCH" | "PUT", path: string): Promise<unknown> {
    assert.equal(method, "GET");
    assert.equal(path, `/repos/acme/grom/contents/.grom/project.yaml?ref=${"a".repeat(40)}`);
    const manifest = `
version: 1
project: { key: grom, organization: acme, number: 3 }
repositories: { members: [grom] }
metadata:
  apply: { mode: apply, fields: [${this.fields.join(", ")}] }
  project:
    size: { field: Size, options: { small: S, large: L } }
`;
    return {
      type: "file",
      encoding: "base64",
      content: Buffer.from(manifest).toString("base64"),
    };
  }

  async requestText(): Promise<string> {
    throw new Error("unexpected text request");
  }

  async requestGraphql(query: string): Promise<unknown> {
    if (query.includes("GromProjectManifest")) {
      return {
        data: {
          organization: {
            projectV2: {
              id: "PVT_grom",
              number: 3,
              closed: false,
              fields: {
                nodes: [
                  {
                    id: "F_size",
                    name: "Size",
                    options: [
                      { id: "O_small", name: "S" },
                      { id: "O_large", name: "L" },
                    ],
                  },
                ],
              },
            },
          },
        },
      };
    }
    if (query.includes("GromIssueProjectItem")) {
      return {
        data: {
          repository: {
            issue: {
              projectItems: {
                nodes: [
                  {
                    id: "PVTI_grom",
                    project: { id: "PVT_grom" },
                    fieldValues: {
                      nodes:
                        this.currentValue === null
                          ? []
                          : [{ name: this.currentValue, field: { name: "Size" } }],
                    },
                  },
                ],
              },
            },
          },
        },
      };
    }
    if (query.includes("GromSetProjectField")) {
      if (this.mutationErrors) return { errors: [{ message: "denied" }] };
      this.mutations += 1;
      this.currentValue = "S";
      return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_grom" } } } };
    }
    throw new Error("unexpected GraphQL request");
  }
}

async function binding(api: ProjectApi) {
  return loadProjectSizeBinding({
    api,
    owner: "acme",
    repository: "grom",
    issueNumber: 150,
    baseSha: "a".repeat(40),
  });
}

test("Size-only opt-in applies an empty ProjectV2 field exactly once", async () => {
  const api = new ProjectApi();
  const project = await binding(api);
  assert.ok(project);

  assert.deepEqual(
    await applyProjectSize({
      api,
      owner: "acme",
      repository: "grom",
      issueNumber: 150,
      binding: project,
      option: "small",
    }),
    { status: "applied", option: "small" },
  );
  assert.deepEqual(
    await applyProjectSize({
      api,
      owner: "acme",
      repository: "grom",
      issueNumber: 150,
      binding: project,
      option: "small",
    }),
    { status: "preserved", option: "small", currentValue: "S" },
  );
  assert.equal(api.mutations, 1);
});

test("Size-only opt-in preserves a human value and rejects unknown vocabulary", async () => {
  const api = new ProjectApi();
  api.currentValue = "L";
  const project = await binding(api);
  assert.ok(project);

  assert.deepEqual(
    await applyProjectSize({
      api,
      owner: "acme",
      repository: "grom",
      issueNumber: 150,
      binding: project,
      option: "small",
    }),
    { status: "preserved", option: "small", currentValue: "L" },
  );
  assert.deepEqual(
    await applyProjectSize({
      api,
      owner: "acme",
      repository: "grom",
      issueNumber: 150,
      binding: project,
      option: "medium",
    }),
    { status: "invalid_option", option: "medium" },
  );
  assert.equal(api.mutations, 0);
});

test("Size-only opt-in never reports applied for a GraphQL error", async () => {
  const api = new ProjectApi();
  api.mutationErrors = true;
  const project = await binding(api);
  assert.ok(project);
  await assert.rejects(
    applyProjectSize({
      api,
      owner: "acme",
      repository: "grom",
      issueNumber: 150,
      binding: project,
      option: "small",
    }),
    /project Size mutation failed/u,
  );
  assert.equal(api.mutations, 0);
});

test("metadata apply with any field besides Size is not opted in", async () => {
  const api = new ProjectApi();
  api.fields = ["priority"];
  let privilegedApiRequested = false;
  assert.equal(
    await loadProjectSizeBinding({
      api,
      projectApi: () => {
        privilegedApiRequested = true;
        return api;
      },
      owner: "acme",
      repository: "grom",
      issueNumber: 150,
      baseSha: "a".repeat(40),
    }),
    null,
  );
  assert.equal(privilegedApiRequested, false);
  assert.equal(api.mutations, 0);
});

test("labels opt-in does not require a ProjectV2 Size binding", async () => {
  const api = new ProjectApi();
  api.fields = ["labels"];
  assert.deepEqual(
    await loadProjectMetadataPolicy({
      api,
      owner: "acme",
      repository: "grom",
      baseSha: "a".repeat(40),
    }),
    { labelsEnabled: true, sizeEnabled: false },
  );
});

test("project.yaml manifest over 64 KiB loads cleanly", async () => {
  const baseApi = new ProjectApi();
  const paddingComment = `# ${"x".repeat(70 * 1024)}\n`;
  const largeApi: GitHubReviewContextApi = {
    async request(method, path) {
      assert.equal(method, "GET");
      const base = (await baseApi.request(method, path)) as { content: string };
      const text = paddingComment + Buffer.from(base.content, "base64").toString("utf8");
      assert.ok(Buffer.byteLength(text) > 64 * 1024);
      return {
        type: "file",
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      };
    },
    requestText: baseApi.requestText.bind(baseApi),
    requestGraphql: baseApi.requestGraphql.bind(baseApi),
  };
  const project = await loadProjectSizeBinding({
    api: largeApi,
    owner: "acme",
    repository: "grom",
    issueNumber: 150,
    baseSha: "a".repeat(40),
  });
  assert.ok(project);
  assert.equal(project.projectKey, "grom");
});

test("paginates fields, >20 projectItems, and fieldValues past page 1 without overwriting existing Size", async () => {
  const baseApi = new ProjectApi();
  let mutations = 0;
  const paginatedApi: GitHubReviewContextApi = {
    request: (method, path) => {
      if (method === "DELETE") throw new Error("unexpected DELETE");
      return baseApi.request(method, path);
    },
    requestText: () => baseApi.requestText(),
    async requestGraphql(query, variables) {
      if (query.includes("GromProjectManifest")) {
        const after = (variables as { fieldsAfter?: string | null })?.fieldsAfter ?? null;
        if (after === null) {
          return {
            data: {
              organization: {
                projectV2: {
                  id: "PVT_grom",
                  number: 3,
                  closed: false,
                  fields: {
                    nodes: Array.from({ length: 100 }, (_, i) => ({
                      id: `F_${String(i)}`,
                      name: `Other-${String(i)}`,
                      options: [],
                    })),
                    pageInfo: { hasNextPage: true, endCursor: "fields-p2" },
                  },
                },
              },
            },
          };
        }
        assert.equal(after, "fields-p2");
        return {
          data: {
            organization: {
              projectV2: {
                id: "PVT_grom",
                number: 3,
                closed: false,
                fields: {
                  nodes: [
                    {
                      id: "F_size",
                      name: "Size",
                      options: [
                        { id: "O_small", name: "S" },
                        { id: "O_large", name: "L" },
                      ],
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        };
      }
      if (query.includes("GromIssueProjectItem")) {
        const after = (variables as { itemsAfter?: string | null })?.itemsAfter ?? null;
        if (after === null) {
          return {
            data: {
              repository: {
                issue: {
                  projectItems: {
                    nodes: Array.from({ length: 21 }, (_, i) => ({
                      id: `PVTI_other_${String(i)}`,
                      project: { id: `PVT_other_${String(i)}` },
                      fieldValues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                    })),
                    pageInfo: { hasNextPage: true, endCursor: "items-p2" },
                  },
                },
              },
            },
          };
        }
        assert.equal(after, "items-p2");
        return {
          data: {
            repository: {
              issue: {
                projectItems: {
                  nodes: [
                    {
                      id: "PVTI_grom",
                      project: { id: "PVT_grom" },
                      fieldValues: {
                        nodes: [{ name: "OtherVal", field: { name: "Status" } }],
                        pageInfo: { hasNextPage: true, endCursor: "fv-p2" },
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        };
      }
      if (query.includes("GromProjectItemFieldValues")) {
        assert.deepEqual(variables, { itemId: "PVTI_grom", valuesAfter: "fv-p2" });
        return {
          data: {
            node: {
              fieldValues: {
                nodes: [{ name: "L", field: { name: "Size" } }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      }
      if (query.includes("GromSetProjectField")) {
        mutations += 1;
        throw new Error("should not overwrite existing Size past page 1");
      }
      throw new Error(`unexpected GraphQL query: ${query}`);
    },
  };

  const project = await loadProjectSizeBinding({
    api: paginatedApi,
    owner: "acme",
    repository: "grom",
    issueNumber: 150,
    baseSha: "a".repeat(40),
  });
  assert.ok(project);
  assert.equal(project.itemId, "PVTI_grom");
  assert.equal(project.currentValue, "L");

  const result = await applyProjectSize({
    api: paginatedApi,
    owner: "acme",
    repository: "grom",
    issueNumber: 150,
    binding: project,
    option: "small",
  });
  assert.deepEqual(result, { status: "preserved", option: "small", currentValue: "L" });
  assert.equal(mutations, 0);
});

import { parse } from "yaml";
import type { GitHubReviewContextApi } from "./github-publication.js";
import { GitHubRestError } from "./github-publication.js";

export interface ProjectSizeBinding {
  readonly projectKey: string;
  readonly organization: string;
  readonly projectNumber: number;
  readonly projectId: string;
  readonly itemId: string;
  readonly fieldId: string;
  readonly fieldName: string;
  readonly options: Readonly<Record<string, { readonly id: string; readonly name: string }>>;
  readonly currentValue: string | null;
}

export interface ProjectSizeResult {
  readonly status: "applied" | "preserved" | "not_configured" | "invalid_option" | "unavailable";
  readonly option?: string;
  readonly currentValue?: string;
}

interface ProjectMetadataPolicy {
  readonly labelsEnabled: boolean;
  readonly sizeEnabled: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && !Array.isArray(value) && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function nodes(value: unknown): readonly Record<string, unknown>[] {
  const source = record(value)?.nodes;
  return Array.isArray(source) ? source.map(record).filter((item) => item !== null) : [];
}

function decodeManifest(value: unknown): unknown {
  const file = record(value);
  if (file?.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
    throw new Error("project Size manifest response is invalid");
  }
  const text = Buffer.from(file.content.replaceAll("\n", ""), "base64").toString("utf8");
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error("project Size manifest is too large");
  return parse(text);
}

async function loadManifest(input: {
  readonly api: GitHubReviewContextApi;
  readonly owner: string;
  readonly repository: string;
  readonly baseSha: string;
}): Promise<Record<string, unknown> | null> {
  try {
    return record(
      decodeManifest(
        await input.api.request(
          "GET",
          `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}/contents/.grom/project.yaml?ref=${encodeURIComponent(input.baseSha)}`,
        ),
      ),
    );
  } catch (error) {
    if (error instanceof GitHubRestError && error.status === 404) return null;
    throw error;
  }
}

export async function loadProjectMetadataPolicy(input: {
  readonly api: GitHubReviewContextApi;
  readonly owner: string;
  readonly repository: string;
  readonly baseSha: string;
}): Promise<ProjectMetadataPolicy | null> {
  const manifest = await loadManifest(input);
  const apply = record(record(manifest?.metadata)?.apply);
  const configuredMembers = record(manifest?.repositories)?.members;
  const members: readonly unknown[] = Array.isArray(configuredMembers) ? configuredMembers : [];
  const fields = Array.isArray(apply?.fields) ? apply.fields : [];
  if (
    manifest?.version !== 1 ||
    apply?.mode !== "apply" ||
    !members.includes(input.repository) ||
    fields.some((field) => field !== "size" && field !== "labels")
  ) {
    return null;
  }
  return Object.freeze({
    labelsEnabled: fields.includes("labels"),
    sizeEnabled: fields.includes("size"),
  });
}

export async function loadProjectSizeBinding(input: {
  readonly api: GitHubReviewContextApi;
  readonly projectApi?: () => GitHubReviewContextApi;
  readonly owner: string;
  readonly repository: string;
  readonly issueNumber: number;
  readonly baseSha: string;
}): Promise<ProjectSizeBinding | null> {
  const manifest = await loadManifest(input);
  const project = record(manifest?.project);
  const repositories = record(manifest?.repositories);
  const metadata = record(manifest?.metadata);
  const apply = record(metadata?.apply);
  const projectMetadata = record(metadata?.project);
  const size = record(projectMetadata?.size);
  const fields = Array.isArray(apply?.fields) ? apply.fields : [];
  const members = Array.isArray(repositories?.members) ? repositories.members : [];
  if (
    manifest?.version !== 1 ||
    apply?.mode !== "apply" ||
    !fields.includes("size") ||
    fields.some((field) => field !== "size" && field !== "labels") ||
    !members.includes(input.repository) ||
    typeof project?.key !== "string" ||
    typeof project.organization !== "string" ||
    !Number.isSafeInteger(project.number) ||
    typeof size?.field !== "string" ||
    record(size.options) === null
  ) {
    return null;
  }
  const projectApi = input.projectApi?.() ?? input.api;
  let projectId: string | null = null;
  const allFields: Record<string, unknown>[] = [];
  let fieldsAfter: string | null = null;
  for (;;) {
    const dictionary = record(
      await projectApi.requestGraphql(
        `query GromProjectManifest($organization: String!, $number: Int!, $fieldsAfter: String) {
          organization(login: $organization) { projectV2(number: $number) {
            id number closed fields(first: 100, after: $fieldsAfter) {
              nodes { ... on ProjectV2SingleSelectField {
                id name options { id name }
              } }
              pageInfo { hasNextPage endCursor }
            }
          } }
        }`,
        { organization: project.organization, number: project.number, fieldsAfter },
        { owner: input.owner, name: input.repository },
      ),
    );
    const currentProjectNode = record(record(record(dictionary?.data)?.organization)?.projectV2);
    if (
      currentProjectNode === null ||
      currentProjectNode.closed === true ||
      typeof currentProjectNode.id !== "string"
    ) {
      throw new Error("project Size authority is unavailable");
    }
    projectId = currentProjectNode.id;
    const fieldsConnection = record(currentProjectNode.fields);
    allFields.push(...nodes(fieldsConnection));
    const pageInfo = record(fieldsConnection?.pageInfo);
    if (pageInfo?.hasNextPage !== true) break;
    if (typeof pageInfo.endCursor !== "string" || pageInfo.endCursor.length === 0) {
      throw new Error("project Size fields pagination cursor is missing");
    }
    fieldsAfter = pageInfo.endCursor;
  }
  if (projectId === null) throw new Error("project Size authority is unavailable");
  const matchingFields = allFields.filter((field) => field.name === size.field);
  const field = matchingFields[0];
  const fieldId = field?.id;
  if (matchingFields.length !== 1 || field === undefined || typeof fieldId !== "string") {
    throw new Error("project Size field is ambiguous");
  }
  const authoritativeOptions = nodes({ nodes: field?.options });
  const configuredOptions = record(size.options) ?? {};
  const options: Record<string, { readonly id: string; readonly name: string }> = {};
  for (const [key, name] of Object.entries(configuredOptions)) {
    if (typeof name !== "string") throw new Error("project Size option is invalid");
    const matches = authoritativeOptions.filter((option) => option.name === name);
    if (matches.length !== 1 || typeof matches[0]?.id !== "string") {
      throw new Error("project Size option is not authoritative");
    }
    options[key] = { id: matches[0].id, name };
  }
  const itemState = await observeProjectItem(
    projectApi,
    input.owner,
    input.repository,
    input.issueNumber,
  );
  const items = itemState.filter((item) => record(item.project)?.id === projectId);
  if (items.length !== 1 || typeof items[0]?.id !== "string") {
    throw new Error("project Size item is unavailable or ambiguous");
  }
  const values = nodes(record(items[0]?.fieldValues));
  const current = values.find((value) => record(value.field)?.name === size.field)?.name;
  return Object.freeze({
    projectKey: project.key,
    organization: project.organization,
    projectNumber: Number(project.number),
    projectId,
    itemId: items[0].id,
    fieldId,
    fieldName: size.field,
    options: Object.freeze(options),
    currentValue: typeof current === "string" ? current : null,
  });
}

async function observeProjectItem(
  api: GitHubReviewContextApi,
  owner: string,
  repository: string,
  issueNumber: number,
): Promise<readonly Record<string, unknown>[]> {
  const allItems: Record<string, unknown>[] = [];
  let itemsAfter: string | null = null;
  for (;;) {
    const value = record(
      await api.requestGraphql(
        `query GromIssueProjectItem($owner: String!, $repository: String!, $issue: Int!, $itemsAfter: String) {
          repository(owner: $owner, name: $repository) { issue(number: $issue) {
            projectItems(first: 100, after: $itemsAfter) {
              nodes { id project { id } fieldValues(first: 100) {
                nodes { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } } }
                pageInfo { hasNextPage endCursor }
              } }
              pageInfo { hasNextPage endCursor }
            }
          } }
        }`,
        { owner, repository, issue: issueNumber, itemsAfter },
        { owner, name: repository },
      ),
    );
    const itemsConnection = record(
      record(record(record(value?.data)?.repository)?.issue)?.projectItems,
    );
    for (const item of nodes(itemsConnection)) {
      allItems.push(await hydrateFieldValues(api, owner, repository, item));
    }
    const pageInfo = record(itemsConnection?.pageInfo);
    if (pageInfo?.hasNextPage !== true) break;
    if (typeof pageInfo.endCursor !== "string" || pageInfo.endCursor.length === 0) {
      throw new Error("project Size items pagination cursor is missing");
    }
    itemsAfter = pageInfo.endCursor;
  }
  return allItems;
}

async function hydrateFieldValues(
  api: GitHubReviewContextApi,
  owner: string,
  repository: string,
  item: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const fieldValuesConnection = record(item.fieldValues);
  const pageInfo = record(fieldValuesConnection?.pageInfo);
  if (pageInfo?.hasNextPage !== true) return item;
  if (
    typeof item.id !== "string" ||
    typeof pageInfo.endCursor !== "string" ||
    pageInfo.endCursor.length === 0
  ) {
    throw new Error("project Size fieldValues pagination cursor is missing");
  }
  const allValues = [...nodes(fieldValuesConnection)];
  let valuesAfter: string = pageInfo.endCursor;
  for (;;) {
    const response = record(
      await api.requestGraphql(
        `query GromProjectItemFieldValues($itemId: ID!, $valuesAfter: String) {
          node(id: $itemId) { ... on ProjectV2Item {
            fieldValues(first: 100, after: $valuesAfter) {
              nodes { ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } } }
              pageInfo { hasNextPage endCursor }
            }
          } }
        }`,
        { itemId: item.id, valuesAfter },
        { owner, name: repository },
      ),
    );
    const nextConnection = record(record(record(response?.data)?.node)?.fieldValues);
    allValues.push(...nodes(nextConnection));
    const nextPageInfo = record(nextConnection?.pageInfo);
    if (nextPageInfo?.hasNextPage !== true) break;
    if (typeof nextPageInfo.endCursor !== "string" || nextPageInfo.endCursor.length === 0) {
      throw new Error("project Size fieldValues pagination cursor is missing");
    }
    valuesAfter = nextPageInfo.endCursor;
  }
  return { ...item, fieldValues: { nodes: allValues } };
}

export async function applyProjectSize(input: {
  readonly api: GitHubReviewContextApi;
  readonly owner: string;
  readonly repository: string;
  readonly issueNumber: number;
  readonly binding: ProjectSizeBinding | null;
  readonly option: string | undefined;
}): Promise<ProjectSizeResult> {
  if (input.binding === null || input.option === undefined) return { status: "not_configured" };
  const option = input.binding.options[input.option];
  if (option === undefined) return { status: "invalid_option", option: input.option };
  const items = await observeProjectItem(
    input.api,
    input.owner,
    input.repository,
    input.issueNumber,
  );
  const item = items.filter(
    (candidate) => record(candidate.project)?.id === input.binding?.projectId,
  );
  if (item.length !== 1 || item[0]?.id !== input.binding.itemId) return { status: "unavailable" };
  const current = nodes(record(item[0].fieldValues)).find(
    (value) => record(value.field)?.name === input.binding?.fieldName,
  )?.name;
  if (typeof current === "string") {
    return { status: "preserved", option: input.option, currentValue: current };
  }
  const mutation = record(
    await input.api.requestGraphql(
      `mutation GromSetProjectField($project: ID!, $item: ID!, $field: ID!, $option: String!) {
        updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item,
          fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } }
      }`,
      {
        project: input.binding.projectId,
        item: input.binding.itemId,
        field: input.binding.fieldId,
        option: option.id,
      },
      { owner: input.owner, name: input.repository },
    ),
  );
  if (Array.isArray(mutation?.errors) && mutation.errors.length > 0) {
    throw new Error("project Size mutation failed");
  }
  const updatedId = record(
    record(record(mutation?.data)?.updateProjectV2ItemFieldValue)?.projectV2Item,
  )?.id;
  if (updatedId !== input.binding.itemId) throw new Error("project Size mutation is unconfirmed");
  return { status: "applied", option: input.option };
}

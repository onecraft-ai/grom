import { readFileSync } from "node:fs";
import type { JsonValue } from "./contract.js";

export const canonicalReviewSchema: JsonValue = JSON.parse(
  readFileSync(new URL("../../schemas/review.v5.schema.json", import.meta.url), "utf8"),
) as JsonValue;

export const modelReviewSchema: JsonValue = (() => {
  const schema = structuredClone(canonicalReviewSchema) as {
    properties: Record<string, JsonValue>;
  } & Record<string, JsonValue>;
  const coverage = schema.properties.coverage as {
    properties: Record<string, JsonValue>;
    required: string[];
  } & Record<string, JsonValue>;
  coverage.required = coverage.required.filter(
    (name) => !["context_manifest_digest", "inventory_digest"].includes(name),
  );
  delete coverage.properties.context_manifest_digest;
  delete coverage.properties.inventory_digest;
  delete schema.$id;
  return schema as JsonValue;
})();
export const canonicalFindingLocationSchema: JsonValue = JSON.parse(
  readFileSync(new URL("../../schemas/finding-location.v1.schema.json", import.meta.url), "utf8"),
) as JsonValue;
export const canonicalTriageSchema: unknown = JSON.parse(
  readFileSync(new URL("../../schemas/issue-analysis.v1.schema.json", import.meta.url), "utf8"),
);
export const canonicalIssueSpecificationSchema: unknown = JSON.parse(
  readFileSync(
    new URL("../../schemas/issue-specification.v2.schema.json", import.meta.url),
    "utf8",
  ),
);

function dereferenceOutputSchema(value: JsonValue, root: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map((item) => dereferenceOutputSchema(item, root));
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, JsonValue>;
  const reference = record.$ref;
  if (typeof reference === "string") {
    let target: JsonValue;
    let targetRoot = root;
    if (reference.startsWith("#/$defs/")) {
      const definitions = (root as Record<string, JsonValue>).$defs;
      const name = reference.slice("#/$defs/".length);
      if (definitions === null || typeof definitions !== "object" || Array.isArray(definitions)) {
        throw new Error("review output schema definitions are invalid");
      }
      const definition = (definitions as Record<string, JsonValue>)[name];
      if (definition === undefined) {
        throw new Error(`review output schema definition is missing: ${name}`);
      }
      target = definition;
    } else if (reference === "urn:grom:schema:finding-location:v1") {
      target = canonicalFindingLocationSchema;
      targetRoot = canonicalFindingLocationSchema;
    } else {
      throw new Error(`unsupported review output schema reference: ${reference}`);
    }
    const siblings = Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== "$ref"),
    ) as Record<string, JsonValue>;
    const resolved = dereferenceOutputSchema(target, targetRoot);
    if (resolved === null || typeof resolved !== "object" || Array.isArray(resolved))
      return resolved;
    return { ...(resolved as Record<string, JsonValue>), ...siblings };
  }
  return Object.fromEntries(
    Object.entries(record)
      .filter(([key]) => !["$schema", "$id", "$defs"].includes(key))
      .map(([key, item]) => [key, dereferenceOutputSchema(item, root)]),
  ) as JsonValue;
}

export const canonicalAgenticReviewOutputSchema = dereferenceOutputSchema(
  modelReviewSchema,
  modelReviewSchema,
);

// The final turn does not repeat findings: the coordinator assembles them from typed submit_finding calls.
export const canonicalAgenticReviewTurnOutputSchema: JsonValue = (() => {
  const schema = structuredClone(canonicalAgenticReviewOutputSchema) as {
    properties: Record<string, JsonValue>;
    required: string[];
  } & Record<string, JsonValue>;
  delete schema.properties.findings;
  schema.required = schema.required.filter((name) => name !== "findings");
  return schema as JsonValue;
})();

export const canonicalIssueAnalysisOutputSchema = dereferenceOutputSchema(
  canonicalTriageSchema as JsonValue,
  canonicalTriageSchema as JsonValue,
);
export const canonicalIssueSpecificationOutputSchema = dereferenceOutputSchema(
  canonicalIssueSpecificationSchema as JsonValue,
  canonicalIssueSpecificationSchema as JsonValue,
);

const planReviewSchema = JSON.parse(
  readFileSync(new URL("../../schemas/plan-review.v1.schema.json", import.meta.url), "utf8"),
) as { readonly $defs: { readonly success: { readonly properties: Record<string, JsonValue> } } };

export const canonicalPlanReviewSchema: JsonValue = planReviewSchema;
export const planReviewTurnOutputSchema: JsonValue = (() => {
  const { schema_version, status, base_sha, usage, diagnostics, ...properties } =
    planReviewSchema.$defs.success.properties;
  return dereferenceOutputSchema(
    {
      type: "object",
      additionalProperties: false,
      required: Object.keys(properties),
      properties,
    },
    canonicalPlanReviewSchema,
  );
})();

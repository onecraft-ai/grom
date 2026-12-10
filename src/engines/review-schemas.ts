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
// prior_finding_statuses uses an OpenAI-strict and Claude-compatible coordinate/handle shape so
// the model can reference P1..Pn handles and exact-head paths without copying 64-hex hashes.
export const canonicalAgenticReviewTurnOutputSchema: JsonValue = (() => {
  const schema = structuredClone(canonicalAgenticReviewOutputSchema) as {
    properties: Record<string, JsonValue>;
    required: string[];
  } & Record<string, JsonValue>;
  delete schema.properties.findings;
  schema.required = schema.required.filter((name) => name !== "findings");
  schema.properties.prior_finding_statuses = {
    type: "array",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["fingerprint", "status", "reason", "path", "evidence"],
      properties: {
        fingerprint: { type: "string", minLength: 1 },
        status: {
          type: "string",
          enum: ["fixed", "still_open", "withdrawn", "not_examined"],
        },
        reason: { type: ["string", "null"] },
        path: { type: ["string", "null"] },
        evidence: {
          type: ["array", "null"],
          items: {
            type: "object",
            additionalProperties: false,
            required: ["claim", "source", "content_digest"],
            properties: {
              claim: { type: "string", minLength: 1 },
              source: { type: "string", minLength: 1 },
              content_digest: { type: ["string", "null"] },
            },
          },
        },
      },
    },
  };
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

export const canonicalPlanReviewSchema: JsonValue = JSON.parse(
  readFileSync(new URL("../../schemas/plan-review.v1.schema.json", import.meta.url), "utf8"),
) as JsonValue;

const planReviewSuccessProperties = (
  canonicalPlanReviewSchema as {
    readonly $defs: { readonly success: { readonly properties: Record<string, JsonValue> } };
  }
).$defs.success.properties;
const planReviewVerdictEnum = (planReviewSuccessProperties.verdict as { readonly enum: JsonValue })
  .enum;
const planReviewFindingProperties = (
  planReviewSuccessProperties.findings as {
    readonly items: { readonly properties: Record<string, JsonValue> };
  }
).items.properties;

// Written directly in the OpenAI-strict and Claude subset so no provider rewriter is needed.
export const planReviewTurnOutputSchema: JsonValue = {
  type: "object",
  additionalProperties: false,
  required: [
    "verdict",
    "findings",
    "missing_prerequisites",
    "open_questions",
    "scope_assessment",
    "unverified_claims",
  ],
  properties: {
    verdict: {
      type: "string",
      enum: planReviewVerdictEnum,
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "category", "target_section_or_path", "evidence", "recommendation"],
        properties: {
          severity: {
            type: "string",
            enum: (planReviewFindingProperties.severity as { readonly enum: JsonValue }).enum,
          },
          category: {
            type: "string",
            enum: (planReviewFindingProperties.category as { readonly enum: JsonValue }).enum,
          },
          target_section_or_path: { type: "string", minLength: 1 },
          evidence: {
            type: "array",
            minItems: 1,
            items: {
              anyOf: [
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["kind", "path", "start_line", "end_line"],
                  properties: {
                    kind: { type: "string", const: "repository" },
                    path: { type: "string", minLength: 1 },
                    start_line: { type: "integer", minimum: 1 },
                    end_line: { type: "integer", minimum: 1 },
                  },
                },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["kind", "start_line", "end_line"],
                  properties: {
                    kind: { type: "string", enum: ["plan", "task"] },
                    start_line: { type: "integer", minimum: 1 },
                    end_line: { type: "integer", minimum: 1 },
                  },
                },
              ],
            },
          },
          recommendation: { type: "string", minLength: 1 },
        },
      },
    },
    missing_prerequisites: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    open_questions: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    scope_assessment: { type: "string", minLength: 1 },
    unverified_claims: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
  },
};

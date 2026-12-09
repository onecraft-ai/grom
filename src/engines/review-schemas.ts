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

// 100 * 4 anyOf variants = 400 enum values (well below OpenAI's 1,000 total enum-value cap and
// 120 KB schema size cap; 100 * 71 chars = 7,100 chars per enum, below the 15,000-char limit).
export const priorFindingFingerprintEnumLimit = 100;
const sha256FingerprintPattern = /^sha256:[0-9a-f]{64}$/u;

export function extractPriorFindingFingerprints(promptContent: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(promptContent);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const priorFindings = (parsed as Record<string, unknown>).prior_findings;
  if (!Array.isArray(priorFindings)) return [];
  const fingerprints: string[] = [];
  const seen = new Set<string>();
  for (const item of priorFindings) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const fp = (item as Record<string, unknown>).fingerprint;
    if (typeof fp === "string" && sha256FingerprintPattern.test(fp) && !seen.has(fp)) {
      seen.add(fp);
      fingerprints.push(fp);
    }
  }
  return fingerprints;
}

function narrowFingerprintProperty(item: JsonValue, fingerprints: readonly string[]): void {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return;
  const props = (item as Record<string, JsonValue>).properties;
  if (props === null || typeof props !== "object" || Array.isArray(props)) return;
  const propsRecord = props as Record<string, JsonValue>;
  if ("fingerprint" in propsRecord) {
    propsRecord.fingerprint = { type: "string", enum: [...fingerprints] };
  }
}

export function withPriorFindingFingerprintEnum(
  schema: JsonValue,
  fingerprints: readonly string[],
): JsonValue {
  if (fingerprints.length === 0 || fingerprints.length > priorFindingFingerprintEnumLimit) {
    return schema;
  }
  const cloned = structuredClone(schema);
  if (cloned === null || typeof cloned !== "object" || Array.isArray(cloned)) return cloned;
  const properties = (cloned as Record<string, JsonValue>).properties;
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
    return cloned;
  }
  const priorStatuses = (properties as Record<string, JsonValue>).prior_finding_statuses;
  if (priorStatuses === null || typeof priorStatuses !== "object" || Array.isArray(priorStatuses)) {
    return cloned;
  }
  const items = (priorStatuses as Record<string, JsonValue>).items;
  if (items === null || typeof items !== "object" || Array.isArray(items)) return cloned;
  const variants = (items as Record<string, JsonValue>).anyOf;
  if (Array.isArray(variants)) {
    for (const variant of variants) narrowFingerprintProperty(variant, fingerprints);
  } else {
    narrowFingerprintProperty(items, fingerprints);
  }
  return cloned;
}

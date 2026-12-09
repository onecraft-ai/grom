import { digestJson } from "./engines/contract.js";
import type { ReviewFindingV5 } from "./review-validation.js";

export type ReducedFindingLocation =
  | {
      readonly type: "diff";
      readonly path: string;
      readonly side: "LEFT" | "RIGHT";
      readonly line: number;
    }
  | { readonly type: "file"; readonly path: string; readonly line: number }
  | { readonly type: "pull_request"; readonly field: string }
  | { readonly type: "repository"; readonly rule: string };

export function reducedFindingLocation(
  location: ReviewFindingV5["location"] | ReducedFindingLocation,
): ReducedFindingLocation {
  return location.type === "diff"
    ? { type: location.type, path: location.path, side: location.side, line: location.line }
    : location.type === "file"
      ? { type: location.type, path: location.path, line: location.line }
      : location.type === "pull_request"
        ? { type: location.type, field: location.field }
        : { type: location.type, rule: location.rule };
}

export function parseReducedFindingLocation(value: string): ReducedFindingLocation | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const location = parsed as Record<string, unknown>;
  if (
    location.type === "diff" &&
    typeof location.path === "string" &&
    (location.side === "LEFT" || location.side === "RIGHT") &&
    Number.isSafeInteger(location.line)
  ) {
    return {
      type: "diff",
      path: location.path,
      side: location.side,
      line: location.line as number,
    };
  }
  if (
    location.type === "file" &&
    typeof location.path === "string" &&
    Number.isSafeInteger(location.line)
  ) {
    return { type: "file", path: location.path, line: location.line as number };
  }
  if (location.type === "pull_request" && typeof location.field === "string") {
    return { type: "pull_request", field: location.field };
  }
  if (location.type === "repository" && typeof location.rule === "string") {
    return { type: "repository", rule: location.rule };
  }
  return null;
}

// Key for merging passes: the same category at the same code location is usually one defect,
// however two passes phrase it. That is exactly why prose is not part of the key.
// The key does not cap the number of findings: the union compares key multiplicity across passes
// and keeps the largest, so two different defects at one location reported by one pass both
// survive the union. Reported by different passes, they collapse: nothing tells them apart.
// A line of the new file version is one location, whether a pass referenced it via diff RIGHT or via file.
export function findingUnionKey(finding: ReviewFindingV5): string {
  const { location } = finding;
  return reducedFindingPointKey(
    finding.category,
    location.type === "diff" && location.side === "RIGHT"
      ? { type: "file", path: location.path, line: location.line }
      : reducedFindingLocation(location),
  );
}

// A finding's area is its category plus file: neither line numbers nor prose are reproducible
// across runs. A finding outside a file stays a point.
export function findingScopeKey(
  category: ReviewFindingV5["category"],
  location: ReviewFindingV5["location"] | ReducedFindingLocation,
): string {
  const reduced = reducedFindingLocation(location);
  return reduced.type === "diff" || reduced.type === "file"
    ? `${category}\u0000${reduced.path}`
    : reducedFindingPointKey(category, reduced);
}

export function reducedFindingPointKey(
  category: ReviewFindingV5["category"],
  location: ReducedFindingLocation,
): string {
  return digestJson({ category, location });
}

export function normalizedFindingFingerprint<
  T extends Pick<ReviewFindingV5, "category" | "location" | "body">,
>(input: {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly finding: T;
}): string {
  return digestJson({
    installationId: input.installationId,
    repositoryId: input.repositoryId,
    subjectNumber: input.subjectNumber,
    category: input.finding.category,
    location: reducedFindingLocation(input.finding.location),
    claim: input.finding.body
      .normalize("NFKC")
      .toLocaleLowerCase("en-US")
      .replace(/\s+/gu, " ")
      .trim(),
  });
}

import type { AdmissionFilter } from "./grom-config.js";

interface AdmissionMetadata {
  readonly title: string;
  readonly headRef: string | null;
  readonly labels: readonly string[];
  readonly authorType: string;
  readonly eventReason: string;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && !Array.isArray(value) && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

export function extractAdmissionMetadata(
  payload: Readonly<Record<string, unknown>>,
  eventReason: string,
): AdmissionMetadata {
  const subject = object(payload.pull_request ?? payload.issue);
  const labels = Array.isArray(subject.labels)
    ? subject.labels
        .map((label) => object(label).name)
        .filter((name): name is string => typeof name === "string")
    : [];
  const headRef = object(subject.head).ref;
  const title = subject.title;
  const authorType = object(subject.user).type;
  return {
    title: typeof title === "string" ? title : "",
    headRef: typeof headRef === "string" ? headRef : null,
    labels,
    authorType: typeof authorType === "string" ? authorType : "Unknown",
    eventReason,
  };
}

function matchGlob(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase();
  const s = value.toLowerCase();
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && p[pi] === s[si]) {
      pi++;
      si++;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") {
    pi++;
  }
  return pi === p.length;
}

function any(patterns: readonly string[] | undefined, values: readonly string[]): boolean {
  if (patterns === undefined) return true;
  return patterns.some((pattern) => values.some((value) => matchGlob(pattern, value)));
}

export function matchAutomaticAdmissionFilter(
  filters: readonly AdmissionFilter[],
  metadata: AdmissionMetadata,
  manual: boolean,
): { readonly filterId: string; readonly reason: string } | null {
  if (manual) return null;
  for (const filter of filters) {
    if (
      any(filter.titles, [metadata.title]) &&
      any(filter.headRefs, metadata.headRef === null ? [] : [metadata.headRef]) &&
      any(filter.labels, metadata.labels) &&
      any(filter.authorTypes, [metadata.authorType]) &&
      any(filter.eventReasons, [metadata.eventReason])
    ) {
      return { filterId: filter.id, reason: filter.reason };
    }
  }
  return null;
}

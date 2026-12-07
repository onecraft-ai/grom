export interface QueueRefPublisher {
  // Bound to one verified repository and its reserved queue namespace.
  // Create without replacing an existing ref.
  create(ref: string, candidateSha: string): Promise<void>;
  // Delete only if the current ref still points at expectedSha. An absent ref is already clean.
  delete(ref: string, expectedSha: string): Promise<void>;
}

export function queueEphemeralRef(lane: string, batchId: string): string {
  if (lane.length === 0 || !lane.isWellFormed() || !/^[a-zA-Z0-9_-]+$/u.test(batchId)) {
    throw new Error("Invalid queue lane or batch ID");
  }
  // Lane keys are path prefixes, including "/" for the repository root.
  const segment = encodeURIComponent(lane).replace(
    /[.*~]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `refs/heads/grom-queue/${segment}/batch-${batchId}`;
}

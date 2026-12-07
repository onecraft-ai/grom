import assert from "node:assert/strict";
import test from "node:test";
import { queueEphemeralRef } from "./queue-ephemeral-ref.js";

test("ephemeral ref encoding keeps lane keys in a single ref segment", () => {
  assert.equal(queueEphemeralRef("/", "7"), "refs/heads/grom-queue/%2F/batch-7");
  assert.equal(
    queueEphemeralRef("services/a", "batch_8"),
    "refs/heads/grom-queue/services%2Fa/batch-batch_8",
  );
  assert.equal(queueEphemeralRef("a..*~", "9"), "refs/heads/grom-queue/a%2E%2E%2A%7E/batch-9");
});

test("ephemeral refs reject malformed lane and batch identities", () => {
  assert.throws(() => queueEphemeralRef("", "7"), /Invalid/u);
  assert.throws(() => queueEphemeralRef("\ud800", "7"), /Invalid/u);
  assert.throws(() => queueEphemeralRef("api", "../main"), /Invalid/u);
});

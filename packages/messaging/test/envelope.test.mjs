import { test } from "node:test";
import assert from "node:assert/strict";
import { createMessageEnvelope, epicCommentMarker } from "../src/index.mjs";

test("message envelope + epic marker", () => {
  const env = createMessageEnvelope({
    orgId: "org",
    epicId: "epic",
    workstreamId: "ws",
    sender: { agentId: "a1", runId: "r1", model: "mock" },
    recipients: ["a2"],
    type: "handoff",
    summary: "ready",
  });
  assert.equal(env.schemaVersion, 1);
  assert.match(env.eventId, /^evt_/);
  assert.equal(epicCommentMarker(env.eventId), `<!-- seos:event:${env.eventId} -->`);
});

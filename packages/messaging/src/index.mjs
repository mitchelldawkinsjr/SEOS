import { randomUUID } from "node:crypto";

export function createMessageEnvelope({
  orgId,
  epicId,
  workstreamId,
  sender,
  recipients,
  type,
  summary,
  visibility = "epic_and_inbox",
  priority = "actionable",
  correlationId,
  causationId,
  evidence = [],
  requiresAck = false,
}) {
  return {
    schemaVersion: 1,
    eventId: `evt_${randomUUID().replace(/-/g, "")}`,
    orgId,
    epicId,
    workstreamId,
    sender,
    recipients,
    type,
    visibility,
    priority,
    correlationId: correlationId || null,
    causationId: causationId || null,
    createdAt: new Date().toISOString(),
    summary,
    evidence,
    requiresAck,
  };
}

export function epicCommentMarker(eventId) {
  return `<!-- seos:event:${eventId} -->`;
}

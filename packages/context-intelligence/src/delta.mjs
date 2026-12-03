/**
 * Event-delta delivery: only unseen relevant events beyond ACK high-water (E24).
 * Gaps are tracked separately; duplicates never create extra wakes.
 */
export function selectDeltaEvents({
  events,
  ackCursor = 0,
  gapEventIds = [],
  recipientAgentId,
  workstreamId,
  materialTypes = [
    "handoff",
    "decision_approved",
    "decision_proposed",
    "blocker",
    "unblocked",
    "contract_change",
    "review_verdict",
    "completed",
    "question",
    "reply",
  ],
}) {
  const gapSet = new Set(gapEventIds);
  const out = [];
  const seen = new Set();

  for (const ev of events) {
    if (seen.has(ev.id)) continue;
    seen.add(ev.id);

    const seq = ev.sequence ?? 0;
    const inGap = gapSet.has(ev.id);
    if (!inGap && seq <= ackCursor) continue;

    const addressed =
      !recipientAgentId ||
      ev.payload?.recipientAgentId === recipientAgentId ||
      (Array.isArray(ev.recipients) && ev.recipients.includes(recipientAgentId));

    const workstreamMatch =
      !workstreamId || !ev.workstreamId || ev.workstreamId === workstreamId;

    const material = materialTypes.includes(ev.type);
    if ((addressed || material) && workstreamMatch && (addressed || material)) {
      // Prefer recipient-targeted or material epic events
      if (addressed || material) out.push(ev);
    }
  }
  return out;
}

export function advanceAckCursor(delivered, previousCursor = 0) {
  const sorted = [...delivered]
    .filter((e) => typeof e.sequence === "number")
    .sort((a, b) => a.sequence - b.sequence);
  let cursor = previousCursor;
  const gaps = [];
  for (const ev of sorted) {
    if (ev.sequence === cursor + 1) cursor = ev.sequence;
    else if (ev.sequence > cursor + 1) {
      for (let s = cursor + 1; s < ev.sequence; s++) gaps.push(`gap_seq_${s}`);
      cursor = ev.sequence;
    }
  }
  return { ackCursor: cursor, gapEventIds: gaps };
}

import { randomUUID } from "node:crypto";

/**
 * Transport-neutral mock adapter implementing the SEOS execution contract.
 * Never calls real providers.
 */
export function createMockAdapter({ now = () => new Date().toISOString() } = {}) {
  const runs = new Map();
  const byCorrelation = new Map();

  return {
    name: "mock",
    async capabilities() {
      return {
        idempotentStart: true,
        lookup: true,
        nativeDispatchInbox: true,
        messageAck: true,
        explicitModelAccount: true,
        sandbox: true,
        tokenBreakdown: true,
        quota: true,
        cancellation: true,
        context: {
          getSessionState: true,
          resumeWithDelta: true,
          requestCompaction: false,
          setWarmingPolicy: false,
        },
        warmingDefault: false,
      };
    },

    async discoverProjects() {
      return [{ id: "proj_mock", name: "Mock Project" }];
    },

    async start(intent, correlationId) {
      if (byCorrelation.has(correlationId)) {
        return byCorrelation.get(correlationId);
      }
      const runRef = `run_${randomUUID()}`;
      const sessionRef = intent?.resumeSessionRef || `sess_${randomUUID()}`;
      const record = {
        runRef,
        sessionRef,
        correlationId,
        state: "running",
        intent,
        events: [],
        usage: [],
        createdAt: now(),
      };
      runs.set(runRef, record);
      byCorrelation.set(correlationId, {
        ok: true,
        runRef,
        sessionRef,
        state: "running",
      });
      return byCorrelation.get(correlationId);
    },

    async lookup(correlationId) {
      const hit = byCorrelation.get(correlationId);
      if (!hit) return { ok: false, code: "not_found" };
      return { ok: true, ...hit };
    },

    async getRun(runRef) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      return { ok: true, run };
    },

    async sendMessage(runRef, deliveryId, message) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      if (run._deliveries?.has(deliveryId)) {
        return { ok: true, duplicate: true };
      }
      run._deliveries = run._deliveries || new Set();
      run._deliveries.add(deliveryId);
      run.events.push({ type: "message", deliveryId, message, at: now() });
      if (run.state === "parked") run.state = "running";
      return { ok: true, duplicate: false, woke: true };
    },

    async resume(runRef) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      run.state = "running";
      return {
        ok: true,
        kind: "resumed_same_session",
        runRef,
        sessionRef: run.sessionRef,
      };
    },

    async cancel(runRef) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      run.state = "terminal";
      return { ok: true };
    },

    async park(runRef) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      run.state = "parked";
      return { ok: true };
    },

    async readEvents(runRef, cursor = 0) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      const slice = run.events.slice(cursor);
      return { ok: true, events: slice, nextCursor: run.events.length };
    },

    async readUsage(runRef, cursor = 0) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      return {
        ok: true,
        observations: run.usage.slice(cursor),
        nextCursor: run.usage.length,
      };
    },

    async getArtifacts(runRef) {
      const run = runs.get(runRef);
      if (!run) return { ok: false, code: "not_found" };
      return { ok: true, artifacts: [] };
    },

    /** Test helper: emit synthetic usage */
    emitUsage(runRef, observation) {
      const run = runs.get(runRef);
      if (!run) throw new Error("not found");
      run.usage.push(observation);
    },
  };
}

/**
 * Durable correlation → runRef ledger for E12 (SEOS-owned).
 * Upstream Cezar v0.20.0 accepts correlationId but does not index or idempotize it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";

export function createFileCorrelationStore(filePath) {
  if (!filePath) {
    const mem = new Map();
    return {
      kind: "memory",
      get(correlationId) {
        return mem.get(String(correlationId)) || null;
      },
      set(correlationId, record) {
        mem.set(String(correlationId), record);
      },
    };
  }

  mkdirSync(dirname(filePath), { recursive: true });

  function load() {
    if (!existsSync(filePath)) return {};
    try {
      return JSON.parse(readFileSync(filePath, "utf8") || "{}");
    } catch {
      return {};
    }
  }

  function save(data) {
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    renameSync(tmp, filePath);
  }

  return {
    kind: "file",
    path: filePath,
    get(correlationId) {
      const data = load();
      return data[String(correlationId)] || null;
    },
    set(correlationId, record) {
      const data = load();
      data[String(correlationId)] = {
        ...record,
        updatedAt: new Date().toISOString(),
      };
      save(data);
    },
  };
}

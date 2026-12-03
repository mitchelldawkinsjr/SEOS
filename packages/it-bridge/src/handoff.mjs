import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import {
  epicPageId,
  itPageUrl,
  launchPageId,
  workerPageId,
  workstreamPageId,
} from "./ids.mjs";

export function defaultHandoffPath(env = process.env) {
  if (env.SEOS_IT_HANDOFF_PATH) return env.SEOS_IT_HANDOFF_PATH;
  return join(homedir(), ".seos", "it-handoff.json");
}

/**
 * Write latest Mac-worker / launch context for agents + It boards.
 * Non-blocking side channel — never required for claim/complete.
 */
export function writeHandoff(payload, { path = defaultHandoffPath(), env = process.env } = {}) {
  const now = new Date().toISOString();
  const launchId = payload.launchId || payload.id || null;
  const epicId = payload.epicId || null;
  const workstreamId = payload.workstreamId || null;
  const workerId = payload.workerId || null;
  const record = {
    updatedAt: now,
    ...payload,
    pages: {
      launch: launchId ? itPageUrl(launchPageId(launchId), env.SEOS_IT_BASE_URL) : null,
      epic: epicId ? itPageUrl(epicPageId(epicId), env.SEOS_IT_BASE_URL) : null,
      workstream: workstreamId
        ? itPageUrl(workstreamPageId(workstreamId), env.SEOS_IT_BASE_URL)
        : null,
      worker: workerId ? itPageUrl(workerPageId(workerId), env.SEOS_IT_BASE_URL) : null,
    },
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return { path, record };
}

export function readHandoff({ path = defaultHandoffPath() } = {}) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

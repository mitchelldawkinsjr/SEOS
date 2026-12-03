import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  epicPageId,
  itPageUrl,
  launchPageId,
  sanitizeSlugPart,
  workerPageId,
  workstreamPageId,
} from "./ids.mjs";
import { renderBoardHtml } from "./template.mjs";

export function resolveItBin(env = process.env) {
  if (env.SEOS_IT_BIN) return env.SEOS_IT_BIN;
  const homeBin = join(homedir(), ".it", "bin", process.platform === "win32" ? "it.exe" : "it");
  if (existsSync(homeBin)) return homeBin;
  return "it";
}

export function boardOutDir(env = process.env) {
  return env.SEOS_IT_BOARD_DIR || join(homedir(), ".seos", "it-boards");
}

export function resolvePageId(kind, id) {
  switch (kind) {
    case "launch":
      return launchPageId(id);
    case "epic":
      return epicPageId(id);
    case "workstream":
      return workstreamPageId(id);
    case "worker":
      return workerPageId(id);
    default:
      return `seos-${sanitizeSlugPart(kind)}-${sanitizeSlugPart(id)}`;
  }
}

/**
 * Write board HTML and optionally publish with `it create`.
 */
export function publishBoard(
  input = {},
  { env = process.env, publish = true, open = true, take = false } = {},
) {
  const kind = String(input.kind || "launch");
  const id = String(input.id || input.launchId || input.epicId || input.workstreamId || input.workerId || "");
  if (!id) {
    return { ok: false, code: "missing_id", message: "id required" };
  }
  const pageId = input.pageId || resolvePageId(kind, id);
  const title =
    input.title ||
    (kind === "launch"
      ? `SEOS launch ${id.slice(0, 18)}`
      : kind === "epic"
        ? `SEOS epic ${id.slice(0, 18)}`
        : kind === "worker"
          ? `SEOS worker ${id}`
          : `SEOS ${kind} ${id.slice(0, 18)}`);

  const html = renderBoardHtml({
    kind,
    title,
    epicId: input.epicId,
    workstreamId: input.workstreamId,
    workstreamKey: input.workstreamKey,
    launchId: input.launchId || (kind === "launch" ? id : undefined),
    workerId: input.workerId || (kind === "worker" ? id : undefined),
    state: input.state,
    consoleUrl: input.consoleUrl,
    summary: input.summary,
    extra: input.extra,
  });

  const outDir = boardOutDir(env);
  mkdirSync(outDir, { recursive: true });
  const filePath = join(outDir, `${pageId}.html`);
  writeFileSync(filePath, html, "utf8");

  const state = {
    status: "Board published from SEOS",
    kind,
    epicId: input.epicId || null,
    workstreamId: input.workstreamId || null,
    workstreamKey: input.workstreamKey || null,
    launchId: input.launchId || (kind === "launch" ? id : null),
    workerId: input.workerId || (kind === "worker" ? id : null),
    state: input.state || null,
    summary: input.summary || "",
    note: "",
    decided: null,
  };
  const statePath = join(outDir, `${pageId}.state.json`);
  writeFileSync(statePath, `${JSON.stringify(state)}\n`, "utf8");

  const localUrl = itPageUrl(pageId, env.SEOS_IT_BASE_URL);
  const result = {
    ok: true,
    pageId,
    filePath,
    statePath,
    url: localUrl,
    published: false,
    it: null,
  };

  if (!publish) return result;

  const bin = resolveItBin(env);
  const args = [
    "create",
    title,
    "--id",
    pageId,
    "--file",
    filePath,
    "--state-file",
    statePath,
  ];
  // --take only works inside an agent conversation; plain terminal must omit it.
  if (take || env.SEOS_IT_TAKE === "1") args.push("--take");
  if (open) args.push("--open");

  const proc = spawnSync(bin, args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

  let parsed = null;
  const stdout = String(proc.stdout || "").trim();
  const stderr = String(proc.stderr || "").trim();
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = { raw: stdout };
    }
  }

  if (proc.error || proc.status !== 0) {
    result.ok = false;
    result.code = "it_create_failed";
    result.message =
      proc.error?.message ||
      parsed?.error?.message ||
      stderr ||
      `it create exited ${proc.status}`;
    result.it = { status: proc.status, stdout, stderr, parsed };
    // File still written — console can link; agent can retry publish.
    result.ok = true;
    result.published = false;
    return result;
  }

  result.published = true;
  result.it = parsed;
  if (parsed?.url) result.url = parsed.url;
  return result;
}

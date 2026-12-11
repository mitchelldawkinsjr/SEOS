import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LOCAL_SOURCE = "seos-local";
export const MANIFEST = join(".seos", "plane.json");
const STATE_GROUP = { backlog: "backlog", todo: "unstarted", in_progress: "started", done: "completed", cancelled: "cancelled" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The checkout's GitHub repo from its remotes; null if none, error if remotes disagree. */
export function githubRemote(dir, exec = execFileSync) {
  let out = "";
  try {
    out = exec("git", ["-C", dir, "remote", "-v"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
  const repos = new Set();
  for (const m of out.matchAll(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s/g)) repos.add(m[1].toLowerCase());
  if (repos.size > 1) throw new Error(`ambiguous GitHub remotes (${[...repos].join(", ")}); run \`seos plane import --repo <owner/name>\` instead`);
  return [...repos][0] || null;
}

/** Validates a parsed manifest; returns it or throws with every problem listed. */
export function validateManifest(m) {
  const errs = [];
  if (m?.version !== 1) errs.push("version must be 1");
  if (!UUID.test(m?.project_id || "")) errs.push("project_id must be a UUID (run `seos plane local init`)");
  if (!m?.name) errs.push("name is required");
  if (!/^[A-Z][A-Z0-9]{1,11}$/.test(m?.identifier || "")) errs.push("identifier must be 2–12 capital letters/digits");
  const tasks = Array.isArray(m?.tasks) ? m.tasks : (errs.push("tasks must be a list"), []);
  const keys = new Set();
  for (const [i, t] of tasks.entries()) {
    const at = `tasks[${i}]`;
    if (!/^[\w.-]+$/.test(t?.id || "")) errs.push(`${at}.id must be letters, digits, - _ .`);
    else if (keys.has(t.id)) errs.push(`${at}.id "${t.id}" is a duplicate`);
    else keys.add(t.id);
    if (!t?.title) errs.push(`${at}.title is required`);
    if (t?.state && !STATE_GROUP[t.state]) errs.push(`${at}.state must be one of ${Object.keys(STATE_GROUP).join(", ")}`);
  }
  for (const [i, t] of tasks.entries()) {
    if (t?.parent && !keys.has(t.parent)) errs.push(`tasks[${i}].parent "${t.parent}" is not a task id`);
  }
  if (errs.length) throw new Error(`invalid ${MANIFEST}:\n  ${errs.join("\n  ")}`);
  return m;
}

export function readManifest(dir) {
  const path = join(dir, MANIFEST);
  if (!existsSync(path)) throw new Error(`no ${MANIFEST} here; run \`seos plane local init --path ${dir} --name "<name>"\``);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${MANIFEST} is not valid JSON: ${e.message}`);
  }
  return validateManifest(parsed);
}

/** Writes a new manifest with a fresh project_id. Commit it so the id never changes. */
export function initManifest(dir, { name, identifier }) {
  const path = join(dir, MANIFEST);
  if (existsSync(path)) throw new Error(`${MANIFEST} already exists; its project_id must not change`);
  const m = validateManifest({
    version: 1,
    project_id: randomUUID(),
    name,
    identifier,
    tasks: [{ id: "setup", title: "Initial setup", state: "todo" }],
  });
  mkdirSync(join(dir, ".seos"), { recursive: true });
  writeFileSync(path, JSON.stringify(m, null, 2) + "\n");
  return path;
}

/** Manifest → canonical spec for reconcile(). Task keys are namespaced by the project id. */
export function localSpec(m) {
  const key = (id) => `${m.project_id}:${id}`;
  return {
    source: LOCAL_SOURCE,
    project: { key: m.project_id, name: m.name, identifier: m.identifier, description: "Imported from a local SEOS manifest" },
    labels: [],
    modules: [],
    items: m.tasks.map((t) => ({
      key: key(t.id),
      label: t.id,
      name: t.title,
      stateGroup: STATE_GROUP[t.state || "todo"],
      labelKeys: [],
      moduleKey: null,
      parentKey: t.parent ? key(t.parent) : null,
      description_html: "",
    })),
  };
}

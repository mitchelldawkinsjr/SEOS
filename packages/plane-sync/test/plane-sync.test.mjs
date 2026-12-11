import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlaneClient,
  validatePlaneBaseUrl,
  importRepo,
  withRepoLock,
  deriveIdentifier,
  stateGroupFor,
  describeIssue,
  runPlaneCli,
} from "../src/index.mjs";
import { createGithubSource } from "../src/github.mjs";

const PLANE_KEY = "plane_api_secret_123";
const GH_TOKEN = "ghp_secret_token_456";
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

/** In-memory Plane v2: upsert by (external_source, external_id), offset pages of 2. */
function fakePlane({ failOnce429 = false } = {}) {
  const db = { projects: [], states: [], labels: [], items: [], modules: [] };
  let n = 0;
  const writes = [];
  let throttled = !failOnce429;
  const fetch = async (url, init) => {
    const u = new URL(url);
    assert.equal(init.headers["x-api-key"], PLANE_KEY);
    if (!throttled) {
      throttled = true;
      return json({ code: "rate_limited" }, 429, { "retry-after": "1" });
    }
    const path = u.pathname.replace("/api/v2/workspaces/acme", "");
    const page = (rows) => {
      const off = Number(u.searchParams.get("offset") || 0);
      return json({ data: rows.slice(off, off + 2), next: off + 2 < rows.length ? off + 2 : null, pagination: { style: "offset" } });
    };
    let m;
    const upsert = (table, body, extra) => {
      writes.push({ path, body });
      const hit = table.find((r) => r.external_source === body.external_source && r.external_id === body.external_id);
      if (hit) return Object.assign(hit, body), json(hit, 200, { "x-plane-upsert": "updated" });
      const row = { id: `id${++n}`, ...extra, ...body };
      table.push(row);
      if (table === db.projects) {
        db.states.push(
          { id: `st-todo-${row.id}`, project: row.id, group: "unstarted", is_default: true, name: "Todo" },
          { id: `st-prog-${row.id}`, project: row.id, group: "started", name: "In Progress" },
          { id: `st-done-${row.id}`, project: row.id, group: "completed", name: "Done" },
          { id: `st-canc-${row.id}`, project: row.id, group: "cancelled", name: "Cancelled" }
        );
      }
      return json(row, 201, { "x-plane-upsert": "created" });
    };
    const body = init.body ? JSON.parse(init.body) : null;
    if (path === "/projects/" && init.method === "GET") return page(db.projects);
    if (path === "/projects/upsert/") return upsert(db.projects, body, {});
    if ((m = path.match(/^\/projects\/([^/]+)\/modules\/([^/]+)\/work-items\/$/)) && init.method === "POST") {
      writes.push({ path, body });
      for (const it of db.items) {
        const mods = new Set(it.module_ids || []);
        if (body.add?.includes(it.id)) mods.add(m[2]);
        if (body.remove?.includes(it.id)) mods.delete(m[2]);
        it.module_ids = [...mods];
      }
      return json({ added: body.add || [], removed: body.remove || [] });
    }
    if ((m = path.match(/^\/projects\/([^/]+)\/(states|labels|work-items|modules)\/$/))) {
      const t = { states: db.states, labels: db.labels, "work-items": db.items, modules: db.modules }[m[2]];
      return page(t.filter((r) => r.project === m[1]));
    }
    if ((m = path.match(/^\/projects\/([^/]+)\/labels\/upsert\/$/))) return upsert(db.labels, body, { project: m[1] });
    if ((m = path.match(/^\/projects\/([^/]+)\/modules\/upsert\/$/))) return upsert(db.modules, body, { project: m[1] });
    if ((m = path.match(/^\/projects\/([^/]+)\/work-items\/upsert\/$/)))
      return upsert(db.items, body, { project: m[1], module_ids: [], parent_id: null });
    return json({ detail: "not found" }, 404);
  };
  return { db, writes, fetch };
}

/** GitHub REST with Link pagination (2 per page); one PR mixed into issues. */
function fakeGithub() {
  const repo = { id: 9001, name: "family-hub", full_name: "me/family-hub", html_url: "https://github.com/me/family-hub", private: true };
  const labels = [
    { id: 11, name: "bug", color: "d73a4a" },
    { id: 12, name: "agent-working", color: "fbba04" },
    { id: 13, name: "docs", color: "0075ca" },
  ];
  const milestones = [{ id: 501, title: "v1", state: "open", due_on: "2027-01-31T08:00:00Z" }];
  const issues = [
    { id: 101, number: 1, title: "Open bug", state: "open", labels: [labels[0]], html_url: "https://github.com/me/family-hub/issues/1", body: "secret plan <script>" },
    { id: 102, number: 2, title: "Agent on it", state: "open", labels: [labels[1]], html_url: "https://github.com/me/family-hub/issues/2" },
    { id: 103, number: 3, title: "A PR", state: "open", labels: [], pull_request: {}, html_url: "x" },
    { id: 104, number: 4, title: "Shipped", state: "closed", state_reason: "completed", labels: [], html_url: "https://github.com/me/family-hub/issues/4" },
    { id: 105, number: 5, title: "Won't do", state: "closed", state_reason: "not_planned", labels: [], html_url: "https://github.com/me/family-hub/issues/5" },
  ];
  for (const i of issues) i.url = `https://api.github.com/repos/me/family-hub/issues/${i.number}`;
  const fetch = async (url, init) => {
    assert.equal(init.headers.authorization, `Bearer ${GH_TOKEN}`);
    const u = new URL(url);
    const pageOf = (rows) => {
      const p = Number(u.searchParams.get("page") || 1);
      const next = p * 2 < rows.length;
      u.searchParams.set("page", p + 1);
      return json(rows.slice((p - 1) * 2, p * 2), 200, next ? { link: `<${u}>; rel="next"` } : {});
    };
    if (u.pathname === "/user") return json({ login: "me" });
    if (u.pathname === "/user/repos") return pageOf([repo, { ...repo, id: 2, full_name: "me/old", fork: true }, { ...repo, id: 3, full_name: "other/x", owner: { login: "other" } }].map((r) => ({ owner: { login: "me" }, open_issues_count: 3, ...r })));
    if (u.pathname === "/repos/me/family-hub") return json(repo);
    if (u.pathname === "/repos/me/family-hub/labels") return pageOf(labels);
    if (u.pathname === "/repos/me/family-hub/milestones") return pageOf(milestones);
    if (u.pathname === "/repos/me/family-hub/issues") return pageOf(issues);
    return json({ message: "Not Found" }, 404);
  };
  return { repo, labels, milestones, issues, fetch };
}

const noSleep = async () => {};
const setup = (planeOpts) => {
  const p = fakePlane(planeOpts);
  const g = fakeGithub();
  const slept = [];
  const plane = createPlaneClient({ baseUrl: "https://api.plane.so", workspace: "acme", apiKey: PLANE_KEY, fetch: p.fetch, sleep: async (ms) => slept.push(ms) });
  const github = createGithubSource({ token: GH_TOKEN, fetch: g.fetch, sleep: noSleep });
  return { p, g, plane, github, slept };
};

test("dry run makes zero writes", async () => {
  const { p, plane, github } = setup();
  const r = await importRepo({ github, plane, repo: "me/family-hub" });
  assert.equal(p.writes.length, 0);
  assert.equal(r.counts.created, 1);
  assert.equal(r.counts.skipped, 3 + 1 + 4); // labels + module + issues, PR excluded
});

test("apply imports project, labels, issues (no PRs), with mapped states; rerun is all unchanged", async () => {
  const { p, plane, github } = setup();
  const r1 = await importRepo({ github, plane, repo: "me/family-hub", apply: true });
  assert.deepEqual(r1.counts, { created: 1 + 3 + 1 + 4, updated: 0, unchanged: 0, skipped: 0, failed: 0 });
  const [proj] = p.db.projects;
  assert.equal(proj.identifier, "FH");
  assert.equal(proj.external_id, "9001");
  assert.equal(proj.network, 0);
  const state = (num) => p.db.items.find((i) => i.name === p.db.items.find((x) => x.description_html.includes(`#${num}<`)).name).state_id;
  assert.match(state(1), /st-todo/);
  assert.match(state(2), /st-prog/);
  assert.match(state(4), /st-done/);
  assert.match(state(5), /st-canc/);
  assert.ok(!p.db.items.some((i) => i.name === "A PR"));
  assert.ok(!p.db.items.some((i) => i.description_html.includes("secret plan")), "bodies off by default");

  const before = p.writes.length;
  const r2 = await importRepo({ github, plane, repo: "me/family-hub", apply: true });
  assert.equal(p.writes.length, before, "second identical import writes nothing");
  assert.equal(r2.counts.unchanged, 9);
  assert.equal(p.db.projects.length, 1);
  assert.equal(p.db.items.length, 4);
});

test("Plane-only labels and the description survive a GitHub change; close moves to Done", async () => {
  const { p, g, plane, github } = setup();
  await importRepo({ github, plane, repo: "me/family-hub", apply: true });
  const item = p.db.items.find((i) => i.external_id === "101");
  item.label_ids = [...item.label_ids, "plane-only-label"];
  item.description_html = "my Plane notes";
  Object.assign(g.issues[0], { title: "Open bug (renamed)", state: "closed", state_reason: "completed", labels: [] });
  const r = await importRepo({ github, plane, repo: "me/family-hub", apply: true });
  assert.equal(r.counts.updated, 1);
  assert.equal(item.name, "Open bug (renamed)");
  assert.deepEqual(item.label_ids, ["plane-only-label"]);
  assert.equal(item.description_html, "my Plane notes");
  assert.match(item.state_id, /st-done/);
});

test("never adopts a project by name or reused identifier", async () => {
  const { p, plane, github } = setup();
  p.db.projects.push({ id: "x", name: "family-hub", identifier: "FH" });
  await assert.rejects(importRepo({ github, plane, repo: "me/family-hub", apply: true }), /identifier FH is already used/);
  const r = await importRepo({ github, plane, repo: "me/family-hub", apply: true, identifier: "FAMHUB" });
  assert.equal(r.identifier, "FAMHUB");
  assert.equal(p.db.projects.length, 2);
});

test("429 is retried after Retry-After", async () => {
  const { plane, slept } = setup({ failOnce429: true });
  assert.deepEqual(await plane.listProjects(), []);
  assert.deepEqual(slept, [1000]);
});

test("a failed item is counted and the rest continue", async () => {
  const { p, plane, github } = setup();
  const orig = p.fetch;
  const fetch = async (url, init) =>
    init.body?.includes('"external_id":"102"') ? json({ code: "invalid", detail: "bad" }, 400) : orig(url, init);
  const plane2 = createPlaneClient({ baseUrl: "https://api.plane.so", workspace: "acme", apiKey: PLANE_KEY, fetch, sleep: noSleep });
  const r = await importRepo({ github, plane: plane2, repo: "me/family-hub", apply: true });
  assert.equal(r.counts.failed, 1);
  assert.equal(p.db.items.length, 3);
  assert.match(r.errors[0], /#2: .*400/);
});

test("base URL must be https unless localhost", () => {
  assert.equal(validatePlaneBaseUrl("https://plane.example.com/x"), "https://plane.example.com");
  assert.equal(validatePlaneBaseUrl("http://localhost:8000"), "http://localhost:8000");
  assert.throws(() => validatePlaneBaseUrl("http://10.0.0.5"), /https/);
  assert.throws(() => validatePlaneBaseUrl("https://u:p@x.com"), /credentials/);
});

test("helpers", () => {
  assert.equal(deriveIdentifier("dawkins-family-hub"), "DFH");
  assert.equal(deriveIdentifier("SEOS"), "SEOS");
  assert.equal(deriveIdentifier("launch-and-own"), "LAO");
  assert.equal(deriveIdentifier("42-things"), "R4T");
  assert.equal(stateGroupFor({ state: "open", labels: [{ name: "pr-opened" }] }), "started");
  assert.equal(describeIssue({ html_url: "https://g/1", number: 1, body: "<b>" }, true).includes("&lt;b&gt;"), true);
});

test("repo lock blocks a second concurrent import", async () => {
  const dir = mkdtempSync(join(tmpdir(), "plane-lock-"));
  let release;
  const first = withRepoLock("acme", "me/r", () => new Promise((r) => (release = r)), dir);
  await assert.rejects(withRepoLock("acme", "me/r", async () => {}, dir), /another Plane import/);
  release();
  await first;
  await withRepoLock("acme", "me/r", async () => {}, dir);
});

test("CLI: import prints counts, exit codes, and never prints secrets", async () => {
  const { p, g } = setup();
  const fetch = (url, init) => (url.startsWith("https://api.github.com") ? g.fetch(url, init) : p.fetch(url, init));
  const lines = [];
  const env = { PLANE_API_KEY: PLANE_KEY, PLANE_WORKSPACE_SLUG: "acme", GITHUB_TOKEN: GH_TOKEN };
  const io = { env, fetch, sleep: noSleep, out: (s) => lines.push(s), err: (s) => lines.push(s) };

  assert.equal(await runPlaneCli(["doctor"], io), 0);
  assert.equal(await runPlaneCli(["discover", "--owner", "me"], io), 0);
  assert.ok(lines.some((l) => l.includes("me/family-hub")) && !lines.some((l) => l.includes("me/old")));
  assert.equal(await runPlaneCli(["import", "--repo", "me/family-hub"], io), 0);
  assert.equal(p.writes.length, 0);
  assert.equal(await runPlaneCli(["import", "--repo", "me/family-hub", "--apply"], io), 0);
  assert.ok(lines.some((l) => l.includes("created 9")));
  assert.ok(lines.some((l) => l.includes("https://app.plane.so/acme/projects/")));
  assert.equal(await runPlaneCli(["status"], io), 0);

  // A token echoed back in an error is redacted.
  const leaky = { ...io, fetch: async () => json({ detail: `bad key ${PLANE_KEY}` }, 401) };
  assert.equal(await runPlaneCli(["status"], leaky), 2);
  assert.equal(await runPlaneCli(["status"], { ...io, env: { ...env, PLANE_API_KEY: "" } }), 2);
  assert.equal(await runPlaneCli(["import"], io), 2);
  const all = lines.join("\n");
  assert.ok(!all.includes(PLANE_KEY) && !all.includes(GH_TOKEN));
  assert.ok(all.includes("[redacted]"));
});

test("M1: milestones → modules with membership; sub-issues → parents; manual members kept", async () => {
  const { p, g, plane, github } = setup();
  g.issues[0].milestone = g.milestones[0];
  g.issues[3].milestone = g.milestones[0];
  g.issues[1].parent_issue_url = g.issues[0].url; // #2 is a sub-issue of #1
  g.issues[4].parent_issue_url = "https://api.github.com/repos/other/repo/issues/9";
  const r1 = await importRepo({ github, plane, repo: "me/family-hub", apply: true });
  assert.equal(r1.counts.failed, 0);
  const [mod] = p.db.modules;
  assert.deepEqual({ name: mod.name, status: mod.status, target_date: mod.target_date, ext: mod.external_id }, { name: "v1", status: "planned", target_date: "2027-01-31", ext: "501" });
  const item = (ext) => p.db.items.find((i) => i.external_id === ext);
  assert.deepEqual(item("101").module_ids, [mod.id]);
  assert.deepEqual(item("104").module_ids, [mod.id]);
  assert.equal(item("102").parent_id, item("101").id);
  assert.equal(item("105").parent_id, null);
  assert.ok(r1.warnings.some((w) => w.includes("#5: parent is in another repo")));

  // Rerun: nothing to write.
  const before = p.writes.length;
  await importRepo({ github, plane, repo: "me/family-hub", apply: true });
  assert.equal(p.writes.length, before);

  // A Plane-native item added to the module by hand stays; #4 leaving the milestone is removed.
  p.db.items.push({ id: "native", project: mod.project, name: "Plane task", module_ids: [mod.id] });
  delete g.issues[3].milestone;
  Object.assign(g.milestones[0], { title: "v1.0", state: "closed" });
  const r3 = await importRepo({ github, plane, repo: "me/family-hub", apply: true });
  assert.equal(r3.counts.failed, 0);
  assert.equal(mod.name, "v1.0");
  assert.equal(mod.status, "completed");
  assert.deepEqual(item("104").module_ids, []);
  assert.deepEqual(item("101").module_ids, [mod.id]);
  assert.deepEqual(p.db.items.find((i) => i.id === "native").module_ids, [mod.id]);

  // Reopen #4 → back to Todo.
  Object.assign(g.issues[3], { state: "open", state_reason: "reopened" });
  await importRepo({ github, plane, repo: "me/family-hub", apply: true });
  assert.match(item("104").state_id, /st-todo/);
});

test("M1 local: manifest validate, init, import twice is stable, GitHub-backed checkout reuses GitHub identity", async () => {
  const { githubRemote, validateManifest, initManifest } = await import("../src/local.mjs");
  const { writeFileSync, readFileSync } = await import("node:fs");

  assert.throws(() => validateManifest({ version: 1, project_id: "x", name: "", identifier: "lo", tasks: [{ id: "a", title: "A", state: "nope", parent: "zz" }] }),
    (e) => ["project_id", "name is required", "identifier", "state must be", 'parent "zz"'].every((s) => e.message.includes(s)));
  assert.equal(githubRemote("/x", () => "origin\tgit@github.com:Me/Repo.git (fetch)\norigin\tgit@github.com:Me/Repo.git (push)\n"), "me/repo");
  assert.equal(githubRemote("/x", () => "origin\thttps://gitlab.com/a/b (fetch)\n"), null);
  assert.throws(() => githubRemote("/x", () => "a\thttps://github.com/a/b (fetch)\nb\thttps://github.com/c/d (fetch)\n"), /ambiguous/);

  const dir = mkdtempSync(join(tmpdir(), "plane-local-"));
  const path = initManifest(dir, { name: "Local Project", identifier: "LOCAL" });
  assert.throws(() => initManifest(dir, { name: "Again", identifier: "AGAIN" }), /already exists/);
  const m = JSON.parse(readFileSync(path, "utf8"));
  m.tasks = [
    { id: "setup", title: "Initial setup", state: "todo" },
    { id: "tests", title: "Add automated tests", state: "in_progress", parent: "setup" },
  ];
  writeFileSync(path, JSON.stringify(m));

  const { p, g } = setup();
  const fetch = (url, init) => (url.startsWith("https://api.github.com") ? g.fetch(url, init) : p.fetch(url, init));
  const lines = [];
  const io = { env: { PLANE_API_KEY: PLANE_KEY, PLANE_WORKSPACE_SLUG: "acme", GITHUB_TOKEN: GH_TOKEN }, fetch, sleep: noSleep, out: (s) => lines.push(s), err: (s) => lines.push(s) };

  assert.equal(await runPlaneCli(["local", "import", "--path", dir], io), 0);
  assert.equal(p.writes.length, 0, "dry run");
  assert.equal(await runPlaneCli(["local", "import", "--path", dir, "--apply"], io), 0);
  const proj = p.db.projects.find((x) => x.external_source === "seos-local");
  assert.equal(proj.external_id, m.project_id);
  assert.equal(proj.identifier, "LOCAL");
  const task = (id) => p.db.items.find((i) => i.external_id === `${m.project_id}:${id}`);
  assert.equal(task("tests").parent_id, task("setup").id);
  assert.match(task("tests").state_id, /st-prog/);
  assert.ok(!JSON.stringify(p.writes).includes(dir), "no local paths sent to Plane");
  const before = p.writes.length;
  assert.equal(await runPlaneCli(["local", "import", "--path", dir, "--apply"], io), 0);
  assert.equal(p.writes.length, before, "second run writes nothing");

  // Bad manifest → config error (exit 2).
  writeFileSync(path, "{nope");
  assert.equal(await runPlaneCli(["local", "import", "--path", dir], io), 2);
});

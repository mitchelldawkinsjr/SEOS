import assert from "node:assert/strict";

export const PLANE_KEY = "plane_api_secret_123";
export const GH_TOKEN = "ghp_secret_token_456";
export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

/** In-memory Plane v2: upsert by (external_source, external_id), offset pages of 2. */
export function fakePlane({ failOnce429 = false } = {}) {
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
      if (typeof body.name === "string") body = { ...body, name: body.name.trim() }; // Plane trims names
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
export function fakeGithub() {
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


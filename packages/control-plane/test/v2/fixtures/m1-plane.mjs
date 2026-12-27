/**
 * Shared fixtures and builders for the M1 AC-001 Plane epic-sync acceptance tests.
 *
 * Public entry points:
 * - control-plane HTTP routes through createV2Router (epics, plans, pauses, resumes)
 * - the Plane integration route handler returned in createV2Router().planeSync
 * - the real control plane process for auth and secret-redaction checks
 *
 * The in-memory Plane fake is an independent provider double: it enforces
 * (external_source, external_id) upserts and the API key, records every write,
 * and can fail or block one write to exercise partial and concurrent retries. It refuses a
 * second project with the same name or identifier and a second label with the same name.
 * The same fetch also answers read-only GitHub repo lookups (/repos/...), kept out of `requests`.
 */
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createPlaneIntegration } from "../../../src/v2/plane-sync.mjs";
import { createM1Router, waitFor } from "./m1.mjs";

export const PLANE_KEY = "plane_api_m1_secret_7f3a9c";
export const GH_TOKEN = "ghp_m1_secret_2b8d4e";
export const PLANE_WORKSPACE = "acme";
export const REPO = "acme/widgets";
export const OTHER_REPO = "acme/other";

// The Plane contract AC-001 pins, stated here rather than read from the implementation:
// an epic's work item is identified by (EPIC_SOURCE, SEOS epic id) and carries the managed label
// named exactly EPIC_LABEL; WAITING_LABEL marks epics with something waiting on the owner.
export const EPIC_SOURCE = "seos";
export const EPIC_LABEL = "epic";
export const WAITING_LABEL = "waiting";

const jsonResponse = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const clone = (value) => JSON.parse(JSON.stringify(value));

/** The provider identity an epic must have in Plane, derived from the SEOS epic alone. */
export const epicIdentity = (epic) => `${EPIC_SOURCE}:${epic.id}`;

/** Every epic is in Plane exactly once under its own identity, and nothing else is. */
export function assertEpicIdentities(items, epics) {
  assert.deepEqual(
    items.map((item) => `${item.external_source}:${item.external_id}`).sort(),
    epics.map(epicIdentity).sort(),
    "Plane items must carry exactly the seeded epics' identities, once each"
  );
}

/** The managed waiting label, matched by its exact name; look-alikes such as "Not waiting" fail. */
export function managedWaitingLabel(labels) {
  assert.deepEqual(
    labels.map((label) => label.name).filter((name) => /waiting/i.test(name)),
    [WAITING_LABEL],
    `sync creates exactly one waiting label, named "${WAITING_LABEL}"`
  );
  return labels.find((label) => label.name === WAITING_LABEL);
}

/** Epics in `waitingEpics` carry the managed label (checked by id); every other item does not. */
export function assertWaitingLabels(fake, waitingEpics) {
  const label = managedWaitingLabel(fake.db.labels);
  const waiting = new Set(waitingEpics.map(epicIdentity));
  for (const item of fake.db.items) {
    const expected = waiting.has(`${item.external_source}:${item.external_id}`);
    assert.equal(
      (item.label_ids || []).filter((id) => id === label.id).length,
      expected ? 1 : 0,
      `${item.name} must ${expected ? "" : "not "}carry the waiting label`
    );
  }
}

/** Every SEOS epic item, and no other item, carries exactly one label named "epic". */
export function assertEpicLabels(fake) {
  for (const item of fake.db.items) {
    const tagged = fake.labelsFor(item).filter((label) => label.name === EPIC_LABEL).length;
    assert.equal(tagged, item.external_source === EPIC_SOURCE ? 1 : 0, `${item.name}: "${EPIC_LABEL}" label`);
  }
}

/** In-memory Plane v2 API double for SEOS epics. Identity is (external_source, external_id). */
export function createFakePlane({ apiKey = PLANE_KEY, workspace = PLANE_WORKSPACE } = {}) {
  const db = { projects: [], states: [], labels: [], items: [], modules: [] };
  const writes = [];
  const requests = [];
  const failures = [];
  let block = null;
  let nextId = 0;

  const makeStates = (projectId) => [
    { id: `st-backlog-${projectId}`, project: projectId, group: "backlog", name: "Backlog" },
    { id: `st-todo-${projectId}`, project: projectId, group: "unstarted", is_default: true, name: "Todo" },
    { id: `st-prog-${projectId}`, project: projectId, group: "started", name: "In Progress" },
    { id: `st-done-${projectId}`, project: projectId, group: "completed", name: "Done" },
    { id: `st-canc-${projectId}`, project: projectId, group: "cancelled", name: "Cancelled" },
  ];

  /** Read-only GitHub: every repo has one issue and a label that is also named "waiting". */
  function github(path, method, headers) {
    if (headers.authorization !== `Bearer ${GH_TOKEN}`) return jsonResponse({ message: "Bad credentials" }, 401);
    const [, fullName, list] = path.match(/^\/repos\/([^/]+\/[^/]+)(?:\/(\w+))?$/) || [];
    if (method !== "GET" || !fullName) return jsonResponse({ message: "Not Found" }, 404);
    const html_url = `https://github.com/${fullName}`;
    const labels = [{ id: 11, name: WAITING_LABEL, color: "ededed" }];
    if (!list) {
      return jsonResponse({ id: `gh-${fullName}`, name: fullName.split("/")[1], full_name: fullName, html_url, private: true });
    }
    if (list === "labels") return jsonResponse(labels);
    if (list === "milestones") return jsonResponse([]);
    if (list === "issues") {
      return jsonResponse([{ id: 101, number: 1, title: "GitHub issue", state: "open", labels, html_url: `${html_url}/issues/1` }]);
    }
    return jsonResponse({ message: "Not Found" }, 404);
  }

  async function fetch(url, init = {}) {
    const u = new URL(url);
    const method = String(init.method || "GET").toUpperCase();
    const headers = Object.fromEntries(
      Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    if (u.pathname.startsWith("/repos/")) return github(u.pathname, method, headers);
    const parsedBody = init.body ? JSON.parse(init.body) : null;
    requests.push({ method, path: `${u.pathname}${u.search}`, body: parsedBody ? clone(parsedBody) : null });

    if (headers["x-api-key"] !== apiKey) {
      return jsonResponse({ detail: "invalid api key" }, 401);
    }
    const prefix = `/api/v2/workspaces/${workspace}`;
    if (!u.pathname.startsWith(prefix)) return jsonResponse({ detail: "not found" }, 404);
    const path = u.pathname.slice(prefix.length);
    const body = parsedBody;

    if (method === "POST") {
      const failAt = failures.findIndex((rule) => rule.match(path, body, u));
      if (failAt >= 0) {
        const rule = failures[failAt];
        if (rule.once !== false) failures.splice(failAt, 1);
        const payload = typeof rule.body === "function" ? rule.body(path, body) : rule.body;
        return jsonResponse(payload, rule.status ?? 400, rule.headers || {});
      }
      if (block && block.match(path, body, u)) {
        const held = block;
        block = null;
        held.reach();
        await held.released;
      }
    }

    const page = (rows) => {
      const offset = Number(u.searchParams.get("offset") || 0);
      const size = 2; // small pages exercise the client's offset pagination
      return jsonResponse({
        data: rows.slice(offset, offset + size),
        next: offset + size < rows.length ? offset + size : null,
        pagination: { style: "offset" },
      });
    };

    const upsert = (table, payload, extra = {}, requireIdentity = true) => {
      writes.push({ path, body: clone(payload) });
      if (!payload || typeof payload !== "object") {
        return jsonResponse({ detail: "json object required" }, 400);
      }
      if (
        requireIdentity &&
        (!payload.external_source || payload.external_id === undefined || payload.external_id === null || payload.external_id === "")
      ) {
        return jsonResponse({ detail: "external_source and external_id are required for upsert" }, 400);
      }
      let record = { ...payload };
      if (typeof record.name === "string") record.name = record.name.slice(0, 255).trim();
      const hit = table.find(
        (row) =>
          row.external_source === record.external_source &&
          String(row.external_id) === String(record.external_id)
      );
      if (hit) {
        Object.assign(hit, record);
        return jsonResponse(hit, 200, { "x-plane-upsert": "updated" });
      }
      const row = { id: `id${++nextId}`, ...extra, ...record };
      const taken = (field) => table.some((other) => other.project === row.project && other[field] === row[field]);
      if (table === db.projects && (taken("name") || taken("identifier"))) {
        return jsonResponse({ detail: "project name or identifier already exists" }, 409);
      }
      if (table === db.labels && taken("name")) return jsonResponse({ detail: "label name already exists" }, 409);
      table.push(row);
      if (table === db.projects) db.states.push(...makeStates(row.id));
      return jsonResponse(row, 201, { "x-plane-upsert": "created" });
    };

    let match;
    if (method === "GET" && path === "/projects/") return page(db.projects);
    if (method === "POST" && path === "/projects/upsert/") return upsert(db.projects, body, {});

    if ((match = path.match(/^\/projects\/([^/]+)\/(states|labels|work-items|modules)\/$/)) && method === "GET") {
      const table = { states: db.states, labels: db.labels, "work-items": db.items, modules: db.modules }[match[2]];
      return page(table.filter((row) => row.project === match[1]));
    }
    // Work item types are a paid Plane feature; the workspace SEOS syncs to does not have it.
    if (/\/work-item-types\//.test(path) || body?.type_id) {
      return jsonResponse({ detail: "Work item types is not available on this workspace's plan" }, 402);
    }
    if ((match = path.match(/^\/projects\/([^/]+)\/labels\/upsert\/$/)) && method === "POST") {
      return upsert(db.labels, body, { project: match[1] });
    }
    if ((match = path.match(/^\/projects\/([^/]+)\/modules\/upsert\/$/)) && method === "POST") {
      return upsert(db.modules, body, { project: match[1] });
    }
    if ((match = path.match(/^\/projects\/([^/]+)\/work-items\/upsert\/$/)) && method === "POST") {
      return upsert(db.items, body, { project: match[1], module_ids: [], parent_id: null });
    }
    if ((match = path.match(/^\/projects\/([^/]+)\/modules\/([^/]+)\/work-items\/$/)) && method === "POST") {
      writes.push({ path, body: clone(body) });
      for (const item of db.items) {
        const modules = new Set(item.module_ids || []);
        if (body?.add?.includes(item.id)) modules.add(match[2]);
        if (body?.remove?.includes(item.id)) modules.delete(match[2]);
        item.module_ids = [...modules];
      }
      return jsonResponse({ added: body?.add || [], removed: body?.remove || [] });
    }
    if (method === "POST") {
      // Unknown write endpoints must fail loudly rather than being silently ignored.
      writes.push({ path, body: body ? clone(body) : null });
      return jsonResponse({ detail: `unsupported write endpoint ${path}` }, 404);
    }
    return jsonResponse({ detail: "not found" }, 404);
  }

  function labelsFor(item) {
    const ids = new Set(item?.label_ids || []);
    return db.labels.filter((label) => ids.has(label.id));
  }

  return {
    db,
    writes,
    requests,
    fetch,
    /** Make the next matching write return an error (400 is not retried by the HTTP client). */
    failNext(rule) {
      failures.push(rule);
    },
    /** Hold the first matching write until release() is called; reached resolves when it arrives. */
    blockNextWrite(match = (path) => path.endsWith("/work-items/upsert/")) {
      let reach;
      let release;
      const reached = new Promise((resolve) => (reach = resolve));
      const released = new Promise((resolve) => (release = resolve));
      block = { match, reach, released };
      return { reached, release: () => release() };
    },
    itemsNamed(name) {
      return db.items.filter((item) => item.name === name);
    },
    labelsFor,
    waitingLabels(item) {
      return labelsFor(item).filter((label) => label.name === WAITING_LABEL);
    },
    snapshot() {
      return clone(db);
    },
  };
}

/** Serve the fake Plane over real localhost HTTP so the spawned control plane can reach it. */
export async function startFakePlaneHttpServer(t, fake) {
  const server = createHttpServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
      }
      const init = { method: req.method, headers };
      if (body.length) init.body = body.toString("utf8");
      const out = await fake.fetch(`http://127.0.0.1${req.url}`, init);
      const outHeaders = {};
      out.headers.forEach((value, key) => (outHeaders[key] = value));
      res.writeHead(out.status, outHeaders);
      res.end(await out.text());
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: String(err?.message || err) }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  );
  return { url: `http://127.0.0.1:${server.address().port}`, server };
}

/** Create the shared control-plane router plus an injected Plane integration using the fake. */
export async function createPlaneHarness(t, { env = {}, apiKey = PLANE_KEY, ghToken = GH_TOKEN } = {}) {
  const m1 = await createM1Router(t);
  const fake = createFakePlane({ apiKey });
  const logs = [];
  const log = {
    log: (...args) => logs.push(args.map(String).join(" ")),
    info: (...args) => logs.push(args.map(String).join(" ")),
    warn: (...args) => logs.push(args.map(String).join(" ")),
    error: (...args) => logs.push(args.map(String).join(" ")),
  };
  const integration = createPlaneIntegration({
    store: m1.store,
    env: {
      PLANE_API_KEY: apiKey,
      PLANE_WORKSPACE_SLUG: PLANE_WORKSPACE,
      GITHUB_TOKEN: ghToken,
      ...env,
    },
    fetch: fake.fetch,
    log,
  });

  async function callPlane(method, pathname, body = {}) {
    let out = null;
    await integration.handle(
      { method, url: pathname, headers: {} },
      {},
      {
        pathname: pathname.replace(/\?.*$/, ""),
        readBody: async () => body,
        send: (_res, status, data) => {
          out = { status, data };
          return true;
        },
      }
    );
    if (!out) throw new Error(`Plane route not handled: ${method} ${pathname}`);
    return out;
  }

  async function enroll(repo = REPO, options = {}) {
    const res = await callPlane("POST", "/v1/integrations/plane/repos", {
      repo,
      confirmExport: true,
      ...options,
    });
    if (res.status !== 200) {
      throw new Error(`enroll failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    return res;
  }

  async function startEpicSync(repo = REPO) {
    return callPlane("POST", "/v1/integrations/plane/epics/sync", { repo });
  }

  async function finishSync(res) {
    if (res.status !== 202) return res.data?.run ?? res.data?.result ?? res.data;
    const runId = res.data?.runId;
    if (runId === undefined || runId === null) {
      throw new Error(`202 epic sync did not return runId: ${JSON.stringify(res.data)}`);
    }
    let run = null;
    await waitFor(
      () => {
        const status = integration.status();
        run = (status.runs || []).find((row) => row.id === runId);
        return run && run.status !== "running";
      },
      { timeoutMs: 5_000, intervalMs: 10, message: `Plane run ${runId} did not finish` }
    );
    return run;
  }

  async function runEpicSync(repo = REPO) {
    const res = await startEpicSync(repo);
    const run = await finishSync(res);
    return { ...res, run };
  }

  /** The existing GitHub issue import, through its public route. */
  async function runGithubImport(repo = REPO) {
    const res = await callPlane("POST", "/v1/integrations/plane/sync", { repo });
    return { ...res, run: await finishSync(res) };
  }

  async function createEpic({ title, repo = REPO, objective = "M1 acceptance objective" } = {}) {
    const created = await m1.call("POST", "/v1/epics", {
      title,
      objective,
      repoFullName: repo,
    });
    if (created.status !== 201) {
      throw new Error(`createEpic failed (${created.status}): ${JSON.stringify(created.json)}`);
    }
    return created.json.epic;
  }

  /**
   * Seed an epic through public routes in one of the states that matter to AC-001:
   * draft, awaiting_approval, approved, paused (one workstream waiting_human).
   */
  async function seedEpic({
    title,
    repo = REPO,
    state = "draft",
    workstreams,
  }) {
    const streams =
      workstreams || [
        { key: "A", title: `${title} stream`, role: "implementer", scopeGlobs: ["src/**"] },
      ];
    const created = await createEpic({ title, repo });
    if (state === "draft") return { epic: created, workstreams: [] };

    const planned = await m1.call("POST", `/v1/epics/${created.id}/plan`, {
      plan: { objective: "M1 acceptance objective", workstreams: streams, dependencies: [] },
    });
    if (planned.status !== 200) {
      throw new Error(`proposePlan failed (${planned.status}): ${JSON.stringify(planned.json)}`);
    }
    const listed = await m1.call("GET", `/v1/workstreams?epicId=${encodeURIComponent(created.id)}`);
    const rows = listed.json.workstreams || [];
    if (state === "awaiting_approval") {
      const current = await m1.call("GET", `/v1/epics/${created.id}`);
      return { epic: current.json.epic || created, workstreams: rows };
    }

    const approved = await m1.call("POST", `/v1/epics/${created.id}/approve`, { actor: "owner" });
    if (approved.status !== 200) {
      throw new Error(`approvePlan failed (${approved.status}): ${JSON.stringify(approved.json)}`);
    }
    let currentRows = (
      await m1.call("GET", `/v1/workstreams?epicId=${encodeURIComponent(created.id)}`)
    ).json.workstreams || rows;
    if (state === "paused") {
      await pauseWorkstream(currentRows[0].id, "waiting on owner");
      currentRows = (
        await m1.call("GET", `/v1/workstreams?epicId=${encodeURIComponent(created.id)}`)
      ).json.workstreams || currentRows;
    } else if (state !== "approved") {
      throw new Error(`unknown seedEpic state: ${state}`);
    }
    const current = await m1.call("GET", `/v1/epics/${created.id}`);
    return { epic: current.json.epic, workstreams: currentRows };
  }

  async function pauseWorkstream(workstreamId, reason = "waiting on owner") {
    const res = await m1.call("POST", `/v1/workstreams/${workstreamId}/pause`, {
      actor: "owner",
      reason,
    });
    if (res.status !== 200) {
      throw new Error(`pause failed (${res.status}): ${JSON.stringify(res.json)}`);
    }
    return res;
  }

  async function resumeWorkstream(workstreamId, reason = "owner resumed") {
    const res = await m1.call("POST", `/v1/workstreams/${workstreamId}/resume`, {
      actor: "owner",
      reason,
    });
    if (res.status !== 200) {
      throw new Error(`resume failed (${res.status}): ${JSON.stringify(res.json)}`);
    }
    return res;
  }

  function createOtherOrgEpic({ title, repo = REPO } = {}) {
    // Another tenant on the same database. Insert the minimal rows directly because
    // createV2Store's default agent seed uses ids scoped to a single org.
    const db = m1.store.db;
    const orgId = "org_m1_other";
    const ts = new Date().toISOString();
    db.prepare(
      "INSERT OR IGNORE INTO organizations(id, name, created_at) VALUES (?, ?, ?)"
    ).run(orgId, "Other tenant", ts);
    let repository = db
      .prepare("SELECT id FROM repositories WHERE org_id = ? AND full_name = ?")
      .get(orgId, repo);
    if (!repository) {
      repository = { id: `repo_other_${randomUUID().replace(/-/g, "")}` };
      db.prepare(
        "INSERT INTO repositories(id, org_id, full_name, allowlisted) VALUES (?, ?, ?, 1)"
      ).run(repository.id, orgId, repo);
    }
    const epicId = `epic_other_${randomUUID().replace(/-/g, "")}`;
    db.prepare(
      `INSERT INTO epics(id, org_id, repo_id, title, objective, state, github_issue_ref, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'awaiting_approval', NULL, ?, ?)`
    ).run(epicId, orgId, repository.id, title, "another tenant's epic", ts, ts);
    return { id: epicId, orgId, repo, title, state: "awaiting_approval" };
  }

  return {
    ...m1,
    fake,
    logs,
    integration,
    callPlane,
    enroll,
    startEpicSync,
    finishSync,
    runEpicSync,
    runGithubImport,
    createEpic,
    seedEpic,
    pauseWorkstream,
    resumeWorkstream,
    createOtherOrgEpic,
  };
}

/** Wait for a plane_runs row started through a real control-plane process. */
export async function waitForServerRun(server, runId) {
  let run = null;
  await waitFor(
    async () => {
      const res = await server.request("GET", "/v1/integrations/plane");
      run = (res.json.runs || []).find((row) => row.id === runId);
      return run && run.status !== "running";
    },
    { timeoutMs: 5_000, intervalMs: 25, message: `server Plane run ${runId} did not finish` }
  );
  return run;
}

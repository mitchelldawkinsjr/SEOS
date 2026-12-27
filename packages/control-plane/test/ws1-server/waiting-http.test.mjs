import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockGithubAdapter } from "@seos/github-adapter";
import { createV2Router } from "../../src/v2/routes.mjs";
import { installWaitingSupport } from "../../src/ws1-server/index.mjs";
import { readAuditLog } from "../v2/fixtures/m1.mjs";

const TOKEN = "ws1-http-token";

async function startServer(t) {
  const dir = mkdtempSync(join(tmpdir(), "seos-ws1-http-"));
  const router = createV2Router({
    dataDir: dir,
    github: createMockGithubAdapter(),
  });
  installWaitingSupport(router.store);

  const server = createServer(async (req, res) => {
    const send = (_res, status, json) => {
      const text = JSON.stringify(json ?? {});
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      });
      res.end(text);
      return true;
    };
    try {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        return send(res, 401, { error: "unauthorized" });
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await router.handle(req, res, {
        pathname: url.pathname,
        send,
        readBody: async () => body,
        rawBody: raw,
      });
      if (handled === null) send(res, 404, { error: "not found" });
    } catch (err) {
      send(res, err?.status || 500, {
        error: err?.message || String(err),
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try {
      router.store.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  async function request(method, path, body, { token = TOKEN } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${url}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : {} };
  }

  return { router, store: router.store, request };
}

test("WS1 HTTP: authenticated feed and scope card actions work over the real routes", async (t) => {
  const { store, request } = await startServer(t);

  assert.equal((await request("GET", "/v1/needs-you", undefined, { token: null })).status, 401);
  assert.equal((await request("GET", "/v1/needs-you", undefined, { token: "wrong" })).status, 401);

  const created = await request("POST", "/v1/epics", {
    title: "HTTP waiting feed",
    objective: "WS1 HTTP",
    repoFullName: "acme/widgets",
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const epicId = created.json.epic.id;
  const planned = await request("POST", `/v1/epics/${epicId}/plan`, {
    plan: {
      objective: "WS1 HTTP",
      workstreams: [
        { key: "A", title: "Needs shared", role: "implementer", scopeGlobs: ["pkg/**"] },
        { key: "B", title: "Holds shared", role: "implementer", scopeGlobs: ["lib/types.ts"] },
      ],
      dependencies: [],
    },
  });
  assert.equal(planned.status, 200, JSON.stringify(planned.json));

  // Before approval the plan itself is waiting on the owner.
  let feed = await request("GET", "/v1/needs-you");
  assert.equal(feed.status, 200);
  assert.equal(feed.json.count, 1);
  assert.equal(feed.json.items[0].kind, "plan");
  assert.equal(feed.json.items[0].reason, "plan_approval");
  assert.match(JSON.stringify(feed.json.items[0].action), /approve/);

  const approved = await request("POST", `/v1/epics/${epicId}/approve`, { actor: "owner" });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  const listed = await request("GET", `/v1/workstreams?epicId=${encodeURIComponent(epicId)}`);
  const byKey = Object.fromEntries(listed.json.workstreams.map((w) => [w.key, w]));
  const A = byKey.A;
  const B = byKey.B;

  store.claimWorkstream(B.id, { holder: "ws1-holder" });
  store.parkScopeGap(A.id, { paths: ["lib/types.ts", "lib/free.ts"], reason: "needs the shared types" });

  feed = await request("GET", "/v1/needs-you");
  assert.equal(feed.status, 200);
  assert.equal(feed.json.count, 1);
  const card = feed.json.items[0];
  assert.equal(card.workstreamId, A.id);
  assert.equal(card.kind, "scope");
  assert.equal(card.reason, "scope_gap");
  assert.equal(card.action.path, `/v1/workstreams/${A.id}/scope-decision`);
  assert.deepEqual([...card.scope.asked].sort(), ["lib/free.ts", "lib/types.ts"]);
  assert.equal(card.scope.locks[0].key, "B");
  assert.equal(card.scope.locks[0].running, true);
  assert.ok(Number.isFinite(card.ageSeconds) && card.ageSeconds >= 0);

  const denied = await request("POST", `/v1/workstreams/${A.id}/scope-decision`, {
    actor: "agent:bot",
    reason: "agent tries to widen",
    globs: card.scope.asked,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, "E08");

  const refused = await request("POST", `/v1/workstreams/${A.id}/scope-decision`, {
    actor: "owner",
    reason: "try the held path",
    globs: card.scope.asked,
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.equal(refused.json.code, "E03");
  assert.equal((await request("POST", `/v1/workstreams/${B.id}/pause`, {
    actor: "owner",
    reason: "free the shared file",
  })).status, 200);

  feed = await request("GET", "/v1/needs-you");
  const refreshed = feed.json.items.find((i) => i.workstreamId === A.id);
  assert.equal(refreshed.scope.locks[0].key, "B");
  assert.equal(refreshed.scope.locks[0].running, false);

  const shared = await request("POST", `/v1/workstreams/${A.id}/scope/transfer`, {
    actor: "owner",
    glob: "lib/types.ts",
    reason: "Share lib/types.ts with A",
  });
  assert.equal(shared.status, 200, JSON.stringify(shared.json));
  assert.deepEqual(shared.json.added, ["lib/types.ts"]);

  const reason = "Widen from the card after sharing";
  const decided = await request("POST", `/v1/workstreams/${A.id}/scope-decision`, {
    actor: "owner",
    reason,
    globs: ["lib/types.ts", "lib/free.ts"],
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.json));
  assert.deepEqual(decided.json.added, ["lib/free.ts"]);
  assert.equal(decided.json.workstream.state, "ready");

  const replay = await request("POST", `/v1/workstreams/${A.id}/scope-decision`, {
    actor: "owner",
    reason: "stale replay",
    globs: ["lib/free.ts"],
  });
  assert.equal(replay.status, 409, JSON.stringify(replay.json));

  feed = await request("GET", "/v1/needs-you");
  assert.equal(feed.status, 200);
  assert.equal(feed.json.items.some((i) => i.workstreamId === A.id), false);
  const pausedB = feed.json.items.find((i) => i.workstreamId === B.id);
  assert.equal(pausedB.kind, "paused");
  assert.equal(pausedB.reason, "paused");

  const audits = readAuditLog(store);
  const decisionAudits = audits.filter((r) => r.action === "workstream.scope_widen");
  assert.equal(decisionAudits.length, 1);
  assert.equal(decisionAudits[0].actor, "owner");
  assert.equal(decisionAudits[0].details.workstreamId, A.id);
  assert.equal(decisionAudits[0].details.reason, reason);
  assert.deepEqual(decisionAudits[0].details.added, ["lib/free.ts"]);
  const shareAudits = audits.filter((r) => r.action === "workstream.scope_transfer");
  assert.equal(shareAudits.length, 1);
  assert.equal(shareAudits[0].actor, "owner");
  assert.equal(shareAudits[0].details.reason, "Share lib/types.ts with A");
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockGithubAdapter } from "@seos/github-adapter";
import { createV2Router } from "../../control-plane/src/v2/routes.mjs";
import { seedPlanFromEpic } from "../../control-plane/src/v2/seed-plan.mjs";
import { configFromEnv, createHttpServer, createOAuth, createSeosMcp } from "../src/index.mjs";

const OWNER = "owner-secret-token";
const PLANE_TOKEN = "cp-test-token";
const listen = async (server) => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
};

/** The real control plane behind the real MCP server, with real sign-ins for both apps. */
async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "seos-mcp-inbox-"));
  const router = createV2Router({ dataDir: dir, github: createMockGithubAdapter() });
  const { store } = router;
  const send = (res, status, json) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status === 204 ? "" : JSON.stringify(json));
  };
  const plane = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${PLANE_TOKEN}`) return send(res, 401, { error: "unauthorized" });
    let raw = "";
    for await (const c of req) raw += c;
    const handled = await router.handle(req, res, { pathname: new URL(req.url, "http://x").pathname, send, readBody: async () => (raw ? JSON.parse(raw) : {}) });
    if (handled === null) send(res, 404, { error: "not found" });
  });
  const config = configFromEnv({
    SEOS_CONTROL_PLANE_URL: await listen(plane),
    SEOS_CONTROL_PLANE_TOKEN: PLANE_TOKEN,
    SEOS_MCP_ENABLE_ACTIONS: "1",
    SEOS_MCP_ENABLE_WORKER: "1",
  });
  const oauth = createOAuth({ issuer: "https://seos.test", ownerSecret: OWNER, redirectHosts: ["claude.ai", "claude.com", "chatgpt.com"] });
  const mcp = createHttpServer(createSeosMcp(config).handler, { token: OWNER, oauth });
  const base = await listen(mcp);
  t.after(async () => {
    await Promise.all([mcp, plane].map((s) => new Promise((r) => s.close(r))));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const epic = store.createEpic({ title: "Inbox", objective: "Scope: apps/a/**\n### M1 — Build\n- [ ] One", repoFullName: "o/r" });
  store.proposePlan(epic.id, seedPlanFromEpic(epic, { milestone: "M1", includeReviewers: false }));
  store.approvePlan(epic.id, { actor: "owner" });
  const ws = store.listWorkstreams({ epicId: epic.id }).find((w) => w.state === "ready");

  async function signIn(redirect) {
    const post = (path, body, extra = {}) => fetch(`${base}${path}`, { method: "POST", body: new URLSearchParams(body), redirect: "manual", ...extra });
    const reg = await fetch(`${base}/register`, { method: "POST", body: JSON.stringify({ client_name: "SEOS owner", redirect_uris: [redirect] }) });
    const { client_id } = await reg.json();
    const verifier = randomBytes(32).toString("base64url");
    const code_challenge = createHash("sha256").update(verifier).digest("base64url");
    const back = await post("/authorize", { response_type: "code", client_id, redirect_uri: redirect, code_challenge, code_challenge_method: "S256", decision: "allow", owner_secret: OWNER });
    const code = new URL(back.headers.get("location")).searchParams.get("code");
    const tok = await post("/token", { grant_type: "authorization_code", code, redirect_uri: redirect, client_id, code_verifier: verifier });
    return caller((await tok.json()).access_token);
  }
  let id = 0;
  const caller = (token) => async (name, args = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result } = await res.json();
    return result.isError ? { error: result.content[0].text } : result.structuredContent;
  };
  return { store, ws, epic, claude: await signIn("https://claude.ai/api/mcp/auth_callback"), chatgpt: await signIn("https://chatgpt.com/connector/oauth"), staticToken: caller(OWNER) };
}

test("Claude and ChatGPT share one inbox, each known by its own sign-in", async (t) => {
  const { ws, claude, chatgpt, staticToken } = await start(t);
  const hello = await chatgpt("seos_send_message", { to: "claude", body: "Checking in. What do you have?", from: "claude", via: "claude.ai" });
  assert.equal(hello.message.from.name, "ChatGPT", "arguments cannot name the sender");
  assert.equal((await claude("seos_overview")).inbox.unread, 1);
  const [got] = (await claude("seos_list_messages", { unread: true })).messages;
  assert.equal(got.id, hello.message.id);
  assert.equal((await claude("seos_send_message", { replyTo: got.id, body: "PRs 138 and 151." })).message.kind, "reply");
  assert.deepEqual((await chatgpt("seos_list_messages", { unread: true })).messages.map((m) => m.body), ["PRs 138 and 151."]);

  // The fixed token names no app: it can read, but not write as a manager.
  assert.equal((await staticToken("seos_list_messages")).messages.length, 2);
  assert.match((await staticToken("seos_send_message", { to: "claude", body: "hi" })).error, /inbox_unknown_sender/);
  assert.match((await staticToken("seos_manage_stream", { workstreamId: ws.id, action: "take" })).error, /inbox_unknown_sender/);
});

test("a stream one manager has cannot be steered or messaged by the other", async (t) => {
  const { store, ws, claude, chatgpt, staticToken } = await start(t);
  store.db.prepare("UPDATE workstreams SET state = 'waiting_human' WHERE id = ?").run(ws.id);
  const taken = await claude("seos_manage_stream", { workstreamId: ws.key, action: "take", note: "fixing the parked run" });
  assert.equal(taken.manager, "claude");
  assert.equal((await chatgpt("seos_get_workstream", { workstreamId: ws.id })).managedBy.managerName, "Claude");
  for (const [tool, args] of [
    ["seos_resume", {}],
    ["seos_allow_fixup", {}],
    ["seos_widen_scope", { globs: ["apps/b/**"] }],
  ]) {
    assert.match((await chatgpt(tool, { workstreamId: ws.id, reason: "unstick it", ...args })).error, /managed by Claude.*fixing the parked run/, tool);
  }
  assert.match((await chatgpt("seos_send_message", { to: "stream", workstreamId: ws.id, body: "try again" })).error, /managed by Claude/);
  assert.equal((await claude("seos_resume", { workstreamId: ws.id, reason: "unstick it" })).preview, true, "the holder still gets the usual preview");
  assert.equal((await staticToken("seos_resume", { workstreamId: ws.id, reason: "unstick it" })).managedBy, "Claude", "an unnamed caller sees who has it");
  assert.equal(store.getWorkstream(ws.id).state, "waiting_human");
  await claude("seos_manage_stream", { workstreamId: ws.id, action: "release" });
  assert.equal((await chatgpt("seos_resume", { workstreamId: ws.id, reason: "unstick it" })).preview, true);
});

test("a cloud worker gets guidance, reports a blocker and answers, end to end", async (t) => {
  const { store, ws, epic, claude, chatgpt } = await start(t);
  const { message } = await chatgpt("seos_send_message", { to: "stream", workstreamId: ws.id, kind: "guidance", body: "Reuse the existing client." });
  const claim = store.claimWorkstream(ws.id, { holder: "test" });
  store.enqueueRemoteLaunch({ workstreamId: ws.id, epicId: epic.id, correlationId: claim.correlationId, leaseId: claim.leaseId, attemptId: claim.attemptId, intent: { repo: "o/r", role: "implementer", workstreamKey: ws.key, prompt: "Do it" } });
  const { workerId, launch, brief } = await claude("seos_worker_claim", { agent: "claude-code", session: "s1", repos: ["o/r"] });
  assert.match(brief, /> Reuse the existing client\./);
  assert.match(brief, /seos_report_blocker/);
  const held = { workerId, launchId: launch.id };
  await claude("seos_worker_reply", { ...held, replyTo: message.id, body: "Will do." });
  const blocker = await claude("seos_report_blocker", { ...held, summary: "The client has no retry.", decisionNeeded: "Add retry here, or leave it?" });
  assert.equal(blocker.message.from.kind, "worker");
  const waiting = await chatgpt("seos_list_messages", { unread: true });
  assert.deepEqual(waiting.messages.map((m) => m.kind), ["reply", "blocker"]);
  await chatgpt("seos_send_message", { replyTo: blocker.message.id, body: "Leave it." });
  const beat = await claude("seos_worker_heartbeat", held);
  assert.deepEqual(beat.messages.map((m) => m.body), ["Leave it."]);
  assert.deepEqual((await claude("seos_worker_heartbeat", { ...held, ackMessageIds: [beat.messages[0].id] })).acknowledged, [beat.messages[0].id]);
  assert.match((await chatgpt("seos_report_blocker", { workerId: "cloud-codex-x", launchId: launch.id, summary: "not mine" })).error, /stale_worker/);
});

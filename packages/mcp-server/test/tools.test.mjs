import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildTools, createControlPlaneClient, createMcpHandler } from "../src/index.mjs";
import { NOW, startFakeControlPlane } from "./fake-control-plane.mjs";

let cp;
before(async () => {
  cp = await startFakeControlPlane();
});
after(() => cp.close());

function mcp({ enableActions = false, actor = "agent:steward", token = cp.token } = {}) {
  const client = createControlPlaneClient({ baseUrl: cp.url, token });
  return createMcpHandler({ tools: buildTools({ client, actor, enableActions, now: () => NOW }) });
}
let id = 0;
const call = async (h, name, args = {}) => (await h.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } })).result;

test("initialize negotiates the protocol version and advertises tools", async () => {
  const h = mcp();
  const res = await h.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(res.result.protocolVersion, "2025-06-18");
  assert.ok(res.result.capabilities.tools);
  const old = await h.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(old.result.protocolVersion, "2025-11-25");
  assert.equal(await h.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const unknown = await h.handle({ jsonrpc: "2.0", id: 3, method: "resources/list" });
  assert.equal(unknown.error.code, -32601);
});

test("read-only by default: no action tools are listed", async () => {
  const { result } = await mcp().handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = result.tools.map((t) => t.name);
  assert.deepEqual(names, ["seos_overview", "seos_list_workstreams", "seos_get_workstream", "seos_find_stuck", "seos_find_needs_review", "seos_get_milestones", "seos_list_messages"]);
  assert.ok(result.tools.every((t) => t.annotations.readOnlyHint === true));
});

test("actions enabled: six action tools, marked destructive, needing reason", async () => {
  const { result } = await mcp({ enableActions: true }).handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const actions = result.tools.filter((t) => t.annotations.destructiveHint);
  assert.deepEqual(actions.map((t) => t.name), [
    "seos_resume",
    "seos_allow_fixup",
    "seos_rerun",
    "seos_widen_scope",
    "seos_approve_plan",
    "seos_edit_milestones",
  ]);
  for (const t of actions) {
    assert.equal(t.annotations.destructiveHint, true);
    assert.ok(t.inputSchema.required.includes("reason"));
  }
  // The other writes are the managers' inbox: messages and who has a stream, which decide nothing.
  const writes = result.tools.filter((t) => !t.annotations.readOnlyHint && !t.annotations.destructiveHint);
  assert.deepEqual(writes.map((t) => t.name), ["seos_send_message", "seos_ack_messages", "seos_manage_stream"]);
});

test("an action actor that is not an agent name is refused at startup", () => {
  const client = createControlPlaneClient({ baseUrl: cp.url, token: cp.token });
  assert.throws(() => buildTools({ client, actor: "owner", enableActions: true }), /agent name/);
});

test("overview sends the bearer token and summarizes stuck and review work", async () => {
  const before = cp.calls.length;
  const r = await call(mcp(), "seos_overview");
  assert.equal(r.isError, undefined);
  const o = r.structuredContent;
  assert.deepEqual(o.stuck.map((s) => s.key).sort(), ["AL", "AM", "AN"]);
  assert.deepEqual(o.needsReview, [{ id: "ws_ak", key: "AK", reviewer: "AO" }]);
  assert.equal(o.workstreamsByState.waiting_human, 2);
  assert.equal(o.actionsEnabled, false);
  assert.ok(cp.calls.slice(before).every((c) => c.auth === `Bearer ${cp.token}`));
  assert.ok(cp.calls.slice(before).every((c) => c.method === "GET"));
});

test("list, detail and find tools", async () => {
  const h = mcp();
  const list = (await call(h, "seos_list_workstreams", { role: "reviewer" })).structuredContent;
  assert.deepEqual(list.workstreams.map((w) => w.key), ["AO", "AQ"]);
  const withDone = (await call(h, "seos_list_workstreams", { includeDone: true })).structuredContent;
  assert.equal(withDone.count, 8);

  const detail = (await call(h, "seos_get_workstream", { workstreamId: "AK" })).structuredContent;
  assert.equal(detail.workstream.id, "ws_ak");
  assert.deepEqual(detail.events.map((e) => e.type), ["review_verdict", "completed"]);

  const stuck = (await call(h, "seos_find_stuck", { staleMinutes: 400 })).structuredContent;
  assert.deepEqual(stuck.items.map((i) => i.key).sort(), ["AL", "AM"]);
  const review = (await call(h, "seos_find_needs_review")).structuredContent;
  assert.equal(review.items[0].suggested.workstreamId, "ws_ao");

  const missing = await call(h, "seos_get_workstream", { workstreamId: "nope" });
  assert.equal(missing.isError, true);
});

test("a wrong control-plane token comes back as a tool error, never a crash", async () => {
  const r = await call(mcp({ token: "wrong" }), "seos_overview");
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /rejected the token \(401\)/);
  assert.doesNotMatch(r.content[0].text, /wrong/);
});

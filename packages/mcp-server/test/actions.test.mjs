import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { buildTools, createControlPlaneClient, createMcpHandler } from "../src/index.mjs";
import { NOW, startFakeControlPlane } from "./fake-control-plane.mjs";

let cp;
let h;
beforeEach(async () => {
  cp = await startFakeControlPlane();
  h = handler();
});
afterEach(() => cp.close());

function handler(actor = "agent:steward") {
  const client = createControlPlaneClient({ baseUrl: cp.url, token: cp.token });
  return createMcpHandler({ tools: buildTools({ client, actor, enableActions: true, now: () => NOW }) });
}
let id = 0;
const call = async (name, args, hh = h) =>
  (await hh.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } })).result;
const posts = () => cp.calls.filter((c) => c.method === "POST");

test("preview changes nothing; confirm posts once as the steward with the reason", async () => {
  const args = { workstreamId: "ws_al", reason: "worker fixed, launch again" };
  const preview = (await call("seos_resume", args)).structuredContent;
  assert.equal(preview.preview, true);
  assert.equal(preview.actor, "agent:steward");
  assert.match(preview.confirmToken, /^[0-9a-f]{16}$/);
  assert.equal(posts().length, 0);

  const done = (await call("seos_resume", { ...args, confirm: preview.confirmToken })).structuredContent;
  assert.equal(done.done, true);
  assert.equal(done.workstream.state, "ready");
  assert.deepEqual(posts().map((c) => [c.path, c.body]), [
    ["/v1/workstreams/ws_al/resume", { actor: "agent:steward", reason: "worker fixed, launch again" }],
  ]);
});

test("a made-up or stale confirm token is refused without posting", async () => {
  const args = { workstreamId: "ws_am", reason: "one more try" };
  const bad = await call("seos_allow_fixup", { ...args, confirm: "0000000000000000" });
  assert.equal(bad.isError, true);
  const { confirmToken } = (await call("seos_allow_fixup", args)).structuredContent;
  cp.data.workstreams.find((w) => w.id === "ws_am").version += 1;
  const stale = await call("seos_allow_fixup", { ...args, confirm: confirmToken });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /changed since the preview/);
  const otherReason = await call("seos_allow_fixup", { ...args, reason: "something else", confirm: confirmToken });
  assert.equal(otherReason.isError, true);
  assert.equal(posts().length, 0);
});

test("resume refuses a stream that is not parked", async () => {
  const r = await call("seos_resume", { workstreamId: "ws_an", reason: "unstick it" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not waiting_human/);
});

test("rerun points an implementer to its reviewer and re-runs the reviewer", async () => {
  const wrong = await call("seos_rerun", { workstreamId: "ws_ak", reason: "re-review" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /re-run its reviewer stream/);

  const args = { workstreamId: "ws_ao", reason: "AK pushed a fixup" };
  const { confirmToken, change } = (await call("seos_rerun", args)).structuredContent;
  assert.equal(change, "Queue reviewer AO to review again.");
  const done = (await call("seos_rerun", { ...args, confirm: confirmToken })).structuredContent;
  assert.equal(done.workstream.key, "AO");
  assert.equal(posts()[0].path, "/v1/workstreams/ws_ao/rerun");
});

test("widen scope previews only the new globs and rejects unsafe ones", async () => {
  const unsafe = await call("seos_widen_scope", { workstreamId: "ws_am", reason: "needs api", globs: ["../etc/**"] });
  assert.equal(unsafe.isError, true);

  const args = { workstreamId: "ws_am", reason: "review says api files", globs: ["migrations/**", "apps/api/src/thing/**"] };
  const p = (await call("seos_widen_scope", args)).structuredContent;
  assert.equal(p.change, "Add to AM's scope: migrations/**");
  const reordered = { ...args, globs: ["apps/api/src/thing/**", "migrations/**"], confirm: p.confirmToken };
  const done = (await call("seos_widen_scope", reordered)).structuredContent;
  assert.ok(done.workstream.scopeGlobs.includes("migrations/**"));
  assert.deepEqual(posts()[0].body.globs, ["apps/api/src/thing/**", "migrations/**"]);
});

test("when the control plane does not list the actor as a steward, the 403 comes back as a tool error", async () => {
  const outsider = handler("agent:someone-else");
  const args = { workstreamId: "ws_al", reason: "try" };
  const { confirmToken } = (await call("seos_resume", args, outsider)).structuredContent;
  const r = await call("seos_resume", { ...args, confirm: confirmToken }, outsider);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /HTTP 403, E08/);
});

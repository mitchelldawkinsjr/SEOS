import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { buildTools, createControlPlaneClient, createMcpHandler } from "../src/index.mjs";
import { NOW, startFakeControlPlane } from "./fake-control-plane.mjs";

// Plan item 9, option A: an agent approves plans and changes milestones in the owner's name,
// only after the owner turns on Agent approvals and the person says yes to the preview.

let cp;
let h;
beforeEach(async () => {
  cp = await startFakeControlPlane();
  h = handler();
});
afterEach(() => cp.close());

function handler(actor = "agent:steward", enableActions = true) {
  const client = createControlPlaneClient({ baseUrl: cp.url, token: cp.token });
  return createMcpHandler({ tools: buildTools({ client, actor, enableActions, now: () => NOW }) });
}
let id = 0;
const call = async (name, args, hh = h) =>
  (await hh.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } })).result;
const posts = () => cp.calls.filter((c) => c.method === "POST");
const switchOn = () => (cp.data.settings.find((r) => r.key === "agentApprovals").value = true);

test("get milestones is read-only and shows the draft plan and the switch", async () => {
  const r = (await call("seos_get_milestones", { epicId: "epic_1" }, handler("agent:steward", false))).structuredContent;
  assert.deepEqual(r.milestones.map((m) => [m.id, m.status]), [["M1", "done"], ["M2", "draft"], ["M3", "not_started"]]);
  assert.equal(r.draft.milestone, "M2");
  assert.deepEqual(r.draft.workstreams.map((w) => w.key), ["BA", "BB"]);
  assert.deepEqual(r.draft.dependencies, ["BA > BB"]);
  assert.equal(r.agentApprovals, false);
  assert.equal(posts().length, 0);
});

test("with Agent approvals off, both owner tools stop before any preview or post", async () => {
  for (const [name, args] of [
    ["seos_approve_plan", { epicId: "epic_1", reason: "looks right" }],
    ["seos_edit_milestones", { epicId: "epic_1", reason: "rename", changes: [{ op: "rename", id: "M3", title: "Exports" }] }],
  ]) {
    const r = await call(name, args);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Agent approvals are off/);
  }
  assert.equal(posts().length, 0);
});

test("approve plan: preview shows the plan, confirm posts once in the owner's name with the digest", async () => {
  switchOn();
  const args = { epicId: "epic_1", reason: "Mitchell said yes in chat" };
  const preview = (await call("seos_approve_plan", args)).structuredContent;
  assert.equal(preview.preview, true);
  assert.equal(preview.actingFor, "owner");
  assert.equal(preview.plan.workstreams.length, 2);
  assert.match(preview.change, /Approve the M2 plan \(2 streams\)/);
  assert.equal(posts().length, 0);

  const bad = await call("seos_approve_plan", { ...args, confirm: "0000000000000000" });
  assert.equal(bad.isError, true);
  assert.equal(posts().length, 0);

  const done = (await call("seos_approve_plan", { ...args, confirm: preview.confirmToken })).structuredContent;
  assert.equal(done.done, true);
  assert.equal(done.approvedBy, "owner via MCP (agent:steward)");
  assert.deepEqual(posts().map((c) => [c.path, c.body]), [
    ["/v1/epics/epic_1/approve", { digest: "plan-digest-2", actor: "agent:steward", onBehalfOf: "owner", reason: "Mitchell said yes in chat" }],
  ]);
  assert.equal(done.milestones.find((m) => m.id === "M2").status, "running");
});

test("approve plan: a token from an older plan is refused without posting", async () => {
  switchOn();
  const args = { epicId: "epic_1", reason: "approve it" };
  const { confirmToken } = (await call("seos_approve_plan", args)).structuredContent;
  cp.data.milestones.draft.digest = "plan-digest-3";
  const stale = await call("seos_approve_plan", { ...args, confirm: confirmToken });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /changed since the preview/);
  assert.equal(posts().length, 0);
});

test("edit milestones: dry-run preview, then one real post with the digest it previewed", async () => {
  switchOn();
  const args = {
    epicId: "epic_1",
    reason: "Mitchell wants exports next",
    changes: [{ op: "rename", id: "M3", title: "Exports" }, { op: "add", title: "Polish", bullets: ["empty states"] }],
    next: "M3",
  };
  const preview = (await call("seos_edit_milestones", args)).structuredContent;
  assert.equal(preview.preview, true);
  assert.deepEqual(preview.after, ["M1 — Login (1 items)", "M2 — Billing (1 items)", "M3 — Exports", "M4 — Polish (1 items)"]);
  assert.deepEqual(preview.checklists.M4, ["[ ] empty states"]);
  assert.equal(preview.nextToPlan, "M3");
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].body.dryRun, true);
  assert.equal(cp.data.milestones.list.length, 3);

  const done = (await call("seos_edit_milestones", { ...args, confirm: preview.confirmToken })).structuredContent;
  assert.equal(done.done, true);
  assert.equal(done.changedBy, "owner via MCP (agent:steward)");
  assert.equal(done.issueUpdated, true);
  assert.equal(done.nextToPlan, "M3");
  const real = posts().filter((c) => !c.body.dryRun);
  assert.equal(real.length, 1);
  assert.equal(real[0].body.expectedDigest, "aaaaaaaaaaaaaaaa");
  assert.equal(real[0].body.onBehalfOf, "owner");
  assert.equal(real[0].body.reason, "Mitchell wants exports next");

  // The milestones moved on, so the old token no longer confirms anything.
  const again = await call("seos_edit_milestones", { ...args, confirm: preview.confirmToken });
  assert.equal(again.isError, true);
  assert.equal(posts().filter((c) => !c.body.dryRun).length, 1);
});

test("edit milestones needs changes or a next pick", async () => {
  switchOn();
  const r = await call("seos_edit_milestones", { epicId: "epic_1", reason: "nothing" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /give changes, next, or both/);
});

test("an agent the control plane doesn't list as a steward gets the 403 back as a tool error", async () => {
  switchOn();
  const outsider = handler("agent:someone-else");
  const args = { epicId: "epic_1", reason: "approve" };
  const { confirmToken } = (await call("seos_approve_plan", args, outsider)).structuredContent;
  const r = await call("seos_approve_plan", { ...args, confirm: confirmToken }, outsider);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /HTTP 403, E08/);
});

test("directed queue read-only and server token preview/confirm require Agent approvals", async () => {
  const listed=await call("seos_list_cloud_improvements",{},handler("agent:steward",false));
  assert.equal(listed.structuredContent.enabled,true);
  const args={reason:"Owner authorizes named work",operation:{action:"create",task:{title:"Test",brief:"Improve a module",repo:"fixture/SEOS",priority:10,scopeGlobs:["src/**"],acceptance:["Tests pass"],dependencies:[],target:{kind:"new"}}}};
  const off=await call("seos_directed_cloud_improvement",args);
  assert.equal(off.isError,true);
  assert.equal(posts().length,0);
  switchOn();
  const preview=(await call("seos_directed_cloud_improvement",args)).structuredContent;
  assert.equal(preview.confirmToken,"fixture-directed-token");
  const mixed=await call("seos_directed_cloud_improvement",{...args,confirm:preview.confirmToken});
  assert.equal(mixed.isError,true);
  const done=await call("seos_directed_cloud_improvement",{confirm:preview.confirmToken});
  assert.equal(done.structuredContent.done,true);
  assert.deepEqual(posts().map(c=>[c.path,c.body]),[
    ["/v1/cloud-improvements/preview",{...args,actor:"agent:steward",onBehalfOf:"owner"}],
    ["/v1/cloud-improvements/confirm",{token:preview.confirmToken,actor:"agent:steward",onBehalfOf:"owner"}]
  ]);
});

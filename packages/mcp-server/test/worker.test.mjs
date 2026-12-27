import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildTools, configFromEnv, createControlPlaneClient, createMcpHandler } from "../src/index.mjs";
import { startFakeControlPlane } from "./fake-control-plane.mjs";

let cp;
before(async () => {
  cp = await startFakeControlPlane();
});
after(() => cp.close());

const mcp = (opts = {}) =>
  createMcpHandler({ tools: buildTools({ client: createControlPlaneClient({ baseUrl: cp.url, token: cp.token }), ...opts }) });
let id = 0;
const call = async (h, name, args = {}) => (await h.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } })).result;
const names = async (h) => (await h.handle({ jsonrpc: "2.0", id: ++id, method: "tools/list" })).result.tools.map((t) => t.name);
const parse = (r) => JSON.parse(r.content[0].text);

test("worker tools are off unless SEOS_MCP_ENABLE_WORKER=1", async () => {
  assert.equal((await names(mcp())).some((n) => n.startsWith("seos_worker_")), false);
  assert.deepEqual((await names(mcp({ enableWorker: true }))).filter((n) => n.startsWith("seos_worker_")), [
    "seos_worker_claim",
    "seos_worker_heartbeat",
    "seos_worker_complete",
    "seos_worker_reply",
  ]);
  assert.equal((await names(mcp({ enableWorker: true }))).includes("seos_resume"), false, "worker tools do not turn on steward actions");
  assert.equal(configFromEnv({ SEOS_MCP_ENABLE_WORKER: "1" }).enableWorker, true);
  assert.equal(configFromEnv({}).enableWorker, false);
});

test("claim, heartbeat and complete reach the plane's cloud routes", async () => {
  const h = mcp({ enableWorker: true });
  const claimed = parse(await call(h, "seos_worker_claim", { agent: "claude-code", session: "s1", repos: ["owner/studio"], branchPrefix: "claude/" }));
  assert.equal(claimed.workerId, "cloud-claude-code-s1");
  assert.equal(claimed.launch.repair, true);
  const beat = parse(await call(h, "seos_worker_heartbeat", { workerId: claimed.workerId, launchId: "rl_1", note: "tests pass" }));
  assert.equal(beat.held, true);
  const done = parse(
    await call(h, "seos_worker_complete", {
      workerId: claimed.workerId,
      launchId: "rl_1",
      branch: "claude/seos-AM",
      summary: "- fixed F-1",
      improvement: { target: "implementer", summary: "Run the package's own tests before pushing a fix round." },
    })
  );
  assert.equal(done.improvement.id, "les_cloud_1");
  const sent = cp.calls.filter((c) => c.path.startsWith("/v1/workers/v2/cloud/"));
  assert.deepEqual(sent.map((c) => c.path), [
    "/v1/workers/v2/cloud/claim",
    "/v1/workers/v2/cloud/heartbeat",
    "/v1/workers/v2/cloud/launches/rl_1/complete",
  ]);
  assert.equal(sent[0].body.branchPrefix, "claude/");
  assert.equal(sent[2].body.launchId, undefined, "the launch id goes in the path");
  assert.ok(sent.every((c) => c.auth === `Bearer ${cp.token}`));
});

test("plane refusals come back as tool errors the agent can read", async () => {
  const h = mcp({ enableWorker: true });
  const res = await call(h, "seos_worker_complete", { workerId: "cloud-claude-code-s1", launchId: "rl_other", branch: "x" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /push nothing.*409.*stale_worker/);
});

test("a sign-in through ChatGPT is named on the claim and on steering reasons", async () => {
  const h = createMcpHandler({
    tools: buildTools({ client: createControlPlaneClient({ baseUrl: cp.url, token: cp.token }), enableWorker: true }),
  });
  const before = cp.calls.length;
  const msg = { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "seos_worker_claim", arguments: { agent: "chatgpt", session: "s9", repos: ["owner/studio"], model: "gpt-6.2" } } };
  await h.handle(msg, { via: "chatgpt.com" });
  const sent = cp.calls.slice(before).find((c) => c.path === "/v1/workers/v2/cloud/claim");
  assert.equal(sent.body.via, "chatgpt.com");
  assert.equal(sent.body.agent, "chatgpt");
  assert.equal(sent.body.model, "gpt-6.2");
  // Without a sign-in (the static token), nothing is added.
  await h.handle({ ...msg, id: ++id }, {});
  assert.equal(cp.calls.at(-1).body.via, undefined);
});

test("a steering reason names the app that signed in, so its history tells agents apart", async () => {
  const echo = { name: "echo", title: "Echo", description: "", inputSchema: { type: "object" }, handler: async (args, ctx) => ({ args, ctx }) };
  const h = createMcpHandler({ tools: [echo] });
  const run = async (ctx) => parse((await h.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "echo", arguments: { reason: "unstick B" } } }, ctx)).result);
  assert.equal((await run({ via: "chatgpt.com" })).args.reason, "unstick B [via chatgpt.com]");
  assert.equal((await run({})).args.reason, "unstick B");
});

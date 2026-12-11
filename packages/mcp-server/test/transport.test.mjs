import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { configFromEnv, createHttpServer, createSeosMcp, serveStdio } from "../src/index.mjs";
import { startFakeControlPlane } from "./fake-control-plane.mjs";

let cp;
before(async () => {
  cp = await startFakeControlPlane();
});
after(() => cp.close());

const env = () => ({ SEOS_CONTROL_PLANE_URL: cp.url, SEOS_CONTROL_PLANE_TOKEN: cp.token });

test("config: read-only unless SEOS_MCP_ENABLE_ACTIONS=1; steward actor by default", () => {
  const c = configFromEnv({ SEOS_CONTROL_PLANE_URL: "http://cp" });
  assert.equal(c.enableActions, false);
  assert.equal(c.actor, "agent:steward");
  assert.equal(configFromEnv({ SEOS_MCP_ENABLE_ACTIONS: "1" }).enableActions, true);
});

test("stdio: newline-delimited JSON-RPC in and out", async () => {
  const { handler } = createSeosMcp(configFromEnv(env()));
  const input = new PassThrough();
  const output = new PassThrough();
  serveStdio(handler, { input, output });
  const lines = [];
  output.on("data", (d) => lines.push(...String(d).split("\n").filter(Boolean)));
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  input.write("not json\n");
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "seos_find_stuck", arguments: {} } })}\n`);
  for (let i = 0; i < 100 && lines.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  const msgs = lines.map((l) => JSON.parse(l));
  assert.equal(msgs.find((m) => m.id === 1).result.serverInfo.name, "seos");
  assert.equal(msgs.find((m) => m.error)?.error.code, -32700);
  assert.ok(msgs.find((m) => m.id === 2).result.structuredContent.count >= 2);
  input.end();
});

test("http: needs its own bearer token, answers JSON, 202 for notifications", async () => {
  const { handler } = createSeosMcp(configFromEnv(env()));
  assert.throws(() => createHttpServer(handler, {}), /SEOS_MCP_HTTP_TOKEN/);
  const server = createHttpServer(handler, { token: "mcp-test-token" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const post = (body, token = "mcp-test-token") =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, null)).status, 401);
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, "nope")).status, 401);
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    assert.equal(init.status, 200);
    assert.equal((await init.json()).result.protocolVersion, "2025-11-25");
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const get = await fetch(url, { headers: { authorization: "Bearer mcp-test-token" } });
    assert.equal(get.status, 405);
    const tools = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
    assert.equal(tools.result.tools.length, 5);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

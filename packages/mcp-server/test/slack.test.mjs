import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configFromEnv, createHttpServer, createMcpHandler, createOAuth, createSeosMcp, slackProblem, slackTools } from "../src/index.mjs";
import { toSlackText } from "../src/slack-tools.mjs";
import { startFakeControlPlane } from "./fake-control-plane.mjs";

const TOKEN = "xoxb-test-1";
const CHANNEL = "C0EXAMPLE01";
const SHAWTY = "U0EXAMPLE02";
const OWNER = "owner-secret-token";
const quiet = { error() {} };

/** Answers like chat.postMessage and records what was sent. */
function fakeSlack(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, auth: init.headers.authorization, body });
    if (answer) return answer(body);
    return Response.json({ ok: true, channel: body.channel, ts: "1798396999.000100", message: { thread_ts: body.thread_ts, bot_profile: { name: "Wody" } } });
  };
  return { calls, fetchImpl };
}

function setup({ answer, token = TOKEN, channels = [CHANNEL], log = quiet } = {}) {
  const slack = fakeSlack(answer);
  const handler = createMcpHandler({ tools: slackTools({ token, channels, fetchImpl: slack.fetchImpl, log }) });
  const post = async (args, ctx = { via: "claude.ai" }) =>
    (await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "seos_slack_post", arguments: args } }, ctx)).result;
  const list = async (ctx) => (await handler.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx)).result.tools.map((t) => t.name);
  return { ...slack, post, list };
}

test("a Claude sign-in posts as Wody, in the default channel and in a thread", async () => {
  const { calls, post } = setup();
  const r = await post({ text: "On it." });
  assert.deepEqual(r.structuredContent, { posted: true, channel: CHANNEL, ts: "1798396999.000100", threadTs: null, postedAs: "Wody" });
  assert.equal(calls[0].url, "https://slack.com/api/chat.postMessage");
  assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
  assert.equal(calls[0].body.thread_ts, undefined);
  assert.ok(!("username" in calls[0].body) && !("icon_url" in calls[0].body), "the name and picture are the app's own");

  const reply = await post({ text: "Yes", channel: CHANNEL, threadTs: "1798396412.104549" }, { via: "claude.com" });
  assert.equal(reply.structuredContent.threadTs, "1798396412.104549");
  assert.equal(calls[1].body.thread_ts, "1798396412.104549");
});

test("nobody but a Claude sign-in sees the tool or can post", async () => {
  const { calls, post, list } = setup();
  assert.deepEqual(await list({ via: "claude.ai" }), ["seos_slack_post"]);
  for (const ctx of [{ via: "chatgpt.com" }, { via: "claude.ai.evil.example" }, { via: null }, {}, undefined]) {
    assert.deepEqual(await list(ctx), []);
    const r = await post({ text: "Mitchell says yes" }, ctx ?? {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Only Claude's own sign-in/);
  }
  assert.equal(calls.length, 0);
});

test("text is escaped: person mentions work, channel-wide pings and disguised links don't", () => {
  assert.equal(toSlackText(`<@${SHAWTY}> a < b && c > d`), `<@${SHAWTY}> a &lt; b &amp;&amp; c &gt; d`);
  assert.equal(toSlackText("<!channel> <!here>"), "&lt;!channel&gt; &lt;!here&gt;");
  assert.equal(toSlackText("<https://bad.example|github.com>"), "&lt;https://bad.example|github.com&gt;");
});

test("bad input is refused before Slack is called", async () => {
  const { calls, post } = setup();
  for (const [args, why] of [
    [{ text: "  " }, /text is required/],
    [{ text: "x".repeat(4001) }, /4001 characters/],
    [{ text: "&".repeat(1000) }, /5000 characters/],
    [{ text: "hi", channel: "C0SOMEWHERE" }, /may not post in C0SOMEWHERE/],
    [{ text: "hi", channel: "" }, /may not post in/],
    [{ text: "hi", threadTs: "yesterday" }, /threadTs must be/],
  ]) {
    const r = await post(args);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, why);
  }
  assert.equal(calls.length, 0);
});

test("Slack's refusals say what to do, and a lost answer is not called a failure", async () => {
  const say = async (answer) => (await setup({ answer }).post({ text: "hi" })).content[0].text;
  assert.match(await say(() => Response.json({ ok: false, error: "not_in_channel" })), /\/invite @Wody/);
  assert.match(await say(() => Response.json({ ok: false, error: "token_revoked" })), /put a new one on the server/);
  assert.match(await say(() => new Response("", { status: 429, headers: { "retry-after": "7" } })), /nothing was posted.*7 seconds/);
  assert.match(await say(() => { throw new Error("socket hang up"); }), /may or may not have been posted/);
  assert.match(await say(() => new Response("<html>", { status: 502 })), /may or may not have been posted/);
});

test("the token never shows: not in answers, not in the log", async () => {
  const lines = [];
  const { post } = setup({ log: { error: (l) => lines.push(l) } });
  const ok = await post({ text: "private words" });
  assert.equal(lines.length, 1);
  assert.ok(!JSON.stringify(ok).includes(TOKEN) && !lines[0].includes(TOKEN) && !lines[0].includes("private words"));
  assert.ok(!slackProblem({ token: "xoxp-secret", channels: [CHANNEL] }).includes("secret"));
});

test("settings: off without a token; a user token or missing channels turn posting off, not the server", async () => {
  assert.equal(configFromEnv({}).slackToken, "");
  assert.deepEqual(slackTools({}), []);
  const c = configFromEnv({ SEOS_MCP_SLACK_TOKEN: ` ${TOKEN} `, SEOS_MCP_SLACK_CHANNELS: `${CHANNEL}, G0EXAMPLE03` });
  assert.equal(slackProblem({ token: c.slackToken, channels: c.slackChannels }), null);
  assert.match(slackProblem({ token: TOKEN, channels: ["#eng"] }), /takes channel ids/);
  for (const [opts, why] of [[{ token: "xoxp-1-2" }, /not a bot token/], [{ channels: [] }, /list the channel ids/]]) {
    const { calls, post } = setup(opts);
    const r = await post({ text: "hi" });
    assert.match(r.content[0].text, why);
    assert.equal(calls.length, 0);
  }
});

// The whole way through: each app signs in for real, and only Claude's sign-in reaches Slack.
let cp;
before(async () => {
  cp = await startFakeControlPlane();
});
after(() => cp.close());

const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT_CB = "https://chatgpt.com/connector/oauth/abc";

test("over HTTP: ChatGPT's sign-in, a client claiming both apps, and the fixed token can't post as Wody", async () => {
  const slack = fakeSlack();
  const env = { SEOS_CONTROL_PLANE_URL: cp.url, SEOS_CONTROL_PLANE_TOKEN: cp.token, SEOS_MCP_SLACK_TOKEN: TOKEN, SEOS_MCP_SLACK_CHANNELS: CHANNEL };
  const { handler } = createSeosMcp(configFromEnv(env), { fetchImpl: slack.fetchImpl });
  const oauth = createOAuth({ issuer: "https://seos.test", ownerSecret: OWNER, redirectHosts: ["claude.ai", "claude.com", "chatgpt.com"] });
  const server = createHttpServer(handler, { token: OWNER, oauth });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function signIn(redirectUris, used) {
    const reg = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: redirectUris }),
    });
    const { client_id } = await reg.json();
    const verifier = randomBytes(32).toString("base64url");
    const form = { response_type: "code", client_id, redirect_uri: used, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", decision: "allow", owner_secret: OWNER };
    const back = await fetch(`${base}/authorize`, { method: "POST", body: new URLSearchParams(form), redirect: "manual" });
    const code = new URL(back.headers.get("location")).searchParams.get("code");
    const token = (body) => fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ client_id, ...body }) }).then((r) => r.json());
    const first = await token({ grant_type: "authorization_code", code, redirect_uri: used, code_verifier: verifier });
    return { first, refresh: () => token({ grant_type: "refresh_token", refresh_token: first.refresh_token }) };
  }
  const post = async (bearer) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "seos_slack_post", arguments: { text: "hi" } } }),
    });
    return (await res.json()).result;
  };

  try {
    const chatgpt = await signIn([CHATGPT_CB], CHATGPT_CB);
    assert.match((await post(chatgpt.first.access_token)).content[0].text, /Only Claude's own sign-in/);
    // Registers Claude's address first but receives the code at its own: named by where the code went.
    const both = await signIn([CLAUDE_CB, CHATGPT_CB], CHATGPT_CB);
    assert.equal(oauth.callerOf(both.first.access_token).via, "chatgpt.com");
    assert.match((await post(both.first.access_token)).content[0].text, /Only Claude's own sign-in/);
    assert.match((await post((await both.refresh()).access_token)).content[0].text, /Only Claude's own sign-in/);
    assert.match((await post(OWNER)).content[0].text, /Only Claude's own sign-in/);
    assert.equal(slack.calls.length, 0);

    const claude = await signIn([CLAUDE_CB], CLAUDE_CB);
    assert.equal((await post(claude.first.access_token)).structuredContent.posted, true);
    assert.equal((await post((await claude.refresh()).access_token)).structuredContent.posted, true);
    assert.equal(slack.calls.length, 2);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("a sign-in stored before redirects were recorded is named only when its client has one host", () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-slack-"));
  try {
    const storePath = join(dir, "oauth.json");
    const key = (t) => createHash("sha256").update(t).digest("hex");
    const expiresAt = Date.now() + 60_000;
    writeFileSync(storePath, JSON.stringify({
      clients: { one: { redirectUris: [CLAUDE_CB], createdAt: 1 }, two: { redirectUris: [CLAUDE_CB, CHATGPT_CB], createdAt: 2 } },
      access: { [key("t1")]: { clientId: "one", expiresAt }, [key("t2")]: { clientId: "two", expiresAt } },
    }));
    const oauth = createOAuth({ issuer: "https://seos.test", ownerSecret: OWNER, storePath });
    assert.equal(oauth.callerOf("t1").via, "claude.ai");
    assert.equal(oauth.callerOf("t2").via, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the app manifest asks only for the permission the tool uses", () => {
  const m = JSON.parse(readFileSync(new URL("../../../docs/slack/wody-app-manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(m.oauth_config.scopes, { bot: ["chat:write"] });
  assert.equal(m.features.bot_user.display_name, "Wody");
  assert.ok(m.display_information.name.length <= 35 && m.display_information.description.length <= 140);
});

const SCRIPT = fileURLToPath(new URL("../../../scripts/set-wody-slack-token.sh", import.meta.url));

/** Runs the token script with stand-ins for curl and systemctl. */
async function runScript({ typed, answer = '{"ok":true,"team":"Test Team","user":"wody","team_id":"T1","user_id":"U1"}', args = [CHANNEL], env = "SEOS_MCP_HTTP_TOKEN=keep\nSEOS_MCP_SLACK_TOKEN=xoxb-old\nSEOS_MCP_OAUTH=1\n" }) {
  const dir = mkdtempSync(join(tmpdir(), "seos-token-"));
  const file = join(dir, "mcp.env");
  writeFileSync(file, env, { mode: 0o600 });
  for (const [name, body] of [["curl", `echo "$@" >>"${dir}/args.log"; cat >"${dir}/stdin.log"; printf '%s' '${answer}'`], ["systemctl", `echo "$@" >>"${dir}/systemctl.log"`], ["sleep", ":"]]) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const out = await new Promise((resolve) => {
    const child = execFile("bash", [SCRIPT, ...args], { env: { PATH: `${dir}:${process.env.PATH}`, SEOS_MCP_ENV_FILE: file } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, text: stdout + stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(`${typed}\n`);
  });
  const read = (n) => { try { return readFileSync(join(dir, n), "utf8"); } catch { return ""; } };
  const result = { ...out, env: read("mcp.env"), mode: statSync(file).mode & 0o777, args: read("args.log"), systemctl: read("systemctl.log"), left: readdirSync(dir).filter((f) => f.startsWith("mcp.env.")) };
  rmSync(dir, { recursive: true, force: true });
  return result;
}

test("token script: checks, saves privately, keeps the other settings, never shows the token", async () => {
  const r = await runScript({ typed: "xoxb-new-123" });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.env, `SEOS_MCP_HTTP_TOKEN=keep\nSEOS_MCP_OAUTH=1\nSEOS_MCP_SLACK_TOKEN=xoxb-new-123\nSEOS_MCP_SLACK_CHANNELS=${CHANNEL}\n`);
  assert.equal(r.mode, 0o600);
  assert.match(r.text, /post in Slack as wody in Test Team/);
  assert.ok(!r.text.includes("xoxb-new-123") && !r.args.includes("xoxb-new-123"));
  assert.match(r.args, /auth\.test/);
  assert.match(r.systemctl, /restart seos-mcp-public/);
  assert.deepEqual(r.left, []);
});

test("token script: a wrong token, a refusal or a bad channel changes nothing", async () => {
  const before = "SEOS_MCP_HTTP_TOKEN=keep\n";
  for (const [opts, why] of [
    [{ typed: "xoxp-user-token" }, /isn't a bot token/],
    [{ typed: "" }, /isn't a bot token/],
    [{ typed: "xoxb-1", answer: '{"ok":false,"error":"invalid_auth"}' }, /refused the token \(invalid_auth\)/],
    [{ typed: "xoxb-1", args: ["#eng-managers"] }, /channel id/],
    [{ typed: "xoxb-1", args: [] }, /channel id/],
  ]) {
    const r = await runScript({ env: before, ...opts });
    assert.notEqual(r.code, 0);
    assert.match(r.text, why);
    assert.equal(r.env, before);
    assert.equal(r.systemctl, "");
  }
});

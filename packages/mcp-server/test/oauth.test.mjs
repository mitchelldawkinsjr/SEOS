import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configFromEnv, createHttpServer, createOAuth, createSeosMcp } from "../src/index.mjs";
import { ACCESS_TTL_MS, CODE_TTL_MS } from "../src/oauth.mjs";
import { startFakeControlPlane } from "./fake-control-plane.mjs";

const OWNER = "owner-secret-token";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let cp;
let dir;
before(async () => {
  cp = await startFakeControlPlane();
  dir = mkdtempSync(join(tmpdir(), "seos-oauth-"));
});
after(() => {
  cp.close();
  rmSync(dir, { recursive: true, force: true });
});

const ISSUER = "https://seos.test";

async function start({ clock, storePath } = {}) {
  const { handler } = createSeosMcp(configFromEnv({ SEOS_CONTROL_PLANE_URL: cp.url, SEOS_CONTROL_PLANE_TOKEN: cp.token }));
  const oauth = createOAuth({ issuer: ISSUER, ownerSecret: OWNER, storePath, now: clock ? () => clock.t : undefined });
  const server = createHttpServer(handler, { token: OWNER, oauth });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, oauth, close: () => new Promise((r) => server.close(r)) };
}

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function register(base, redirect = REDIRECT) {
  return fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] }),
  });
}

async function signIn(base, clientId, challenge, secret = OWNER) {
  const form = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    decision: "allow",
    owner_secret: secret,
  });
  return fetch(`${base}/authorize`, { method: "POST", body: form, redirect: "manual" });
}

const exchange = (base, body) =>
  fetch(`${base}/token`, { method: "POST", body: new URLSearchParams(body) });

const mcp = (base, token, body = { jsonrpc: "2.0", id: 1, method: "tools/list" }) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

test("oauth: discovery, 401 points at the resource metadata", async () => {
  const { base, close } = await start();
  try {
    const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource"`);
    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.equal(pr.resource, `${ISSUER}/mcp`);
    assert.deepEqual(pr.authorization_servers, [ISSUER]);
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
    assert.equal(as.registration_endpoint, `${ISSUER}/register`);
  } finally {
    await close();
  }
});

test("oauth: full sign-in, token works on /mcp, refresh rotates, static token still works", async () => {
  const { base, oauth, close } = await start();
  try {
    const reg = await register(base);
    assert.equal(reg.status, 201);
    const { client_id } = await reg.json();

    const { verifier, challenge } = pkce();
    const form = await fetch(
      `${base}/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz" })}`,
    );
    assert.equal(form.status, 200);
    assert.match(await form.text(), /type="password"/);

    const ok = await signIn(base, client_id, challenge);
    assert.equal(ok.status, 302);
    const back = new URL(ok.headers.get("location"));
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get("state"), "xyz");
    const code = back.searchParams.get("code");

    const tok = await exchange(base, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier });
    assert.equal(tok.status, 200);
    const t1 = await tok.json();
    assert.equal(t1.token_type, "Bearer");

    const tools = await (await mcp(base, t1.access_token)).json();
    assert.equal(tools.result.tools.length, 7);
    // The token knows which app signed in, so steering actions can name it.
    assert.deepEqual(oauth.callerOf(t1.access_token), { via: "claude.ai", name: "Claude" });
    assert.equal(oauth.callerOf(OWNER), null);
    assert.equal(oauth.callerOf("made-up"), null);

    // The code is single use.
    const again = await exchange(base, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier });
    assert.equal(again.status, 400);

    const ref = await exchange(base, { grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id });
    assert.equal(ref.status, 200);
    const t2 = await ref.json();
    assert.notEqual(t2.refresh_token, t1.refresh_token);
    assert.equal((await exchange(base, { grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id })).status, 400);
    assert.equal((await mcp(base, t2.access_token)).status, 200);

    assert.equal((await mcp(base, OWNER)).status, 200);
    assert.equal((await mcp(base, "made-up")).status, 401);
  } finally {
    await close();
  }
});

test("oauth: refuses other redirect hosts, wrong PKCE verifier, wrong secret, and locks out after 5 tries", async () => {
  const { base, close } = await start();
  try {
    assert.equal((await register(base, "https://evil.example/cb")).status, 400);
    assert.equal((await register(base, "http://claude.ai/cb")).status, 400);
    assert.equal((await register(base, "https://claude.ai.evil.example/cb")).status, 400);

    const { client_id } = await (await register(base)).json();
    const { challenge } = pkce();

    // Unregistered redirect on GET is an error page, never a redirect.
    const badRedirect = await fetch(
      `${base}/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://claude.ai/other", code_challenge: challenge, code_challenge_method: "S256" })}`,
      { redirect: "manual" },
    );
    assert.equal(badRedirect.status, 400);

    // Plain PKCE is refused.
    const plain = await fetch(
      `${base}/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "plain" })}`,
      { redirect: "manual" },
    );
    assert.equal(plain.status, 302);
    assert.equal(new URL(plain.headers.get("location")).searchParams.get("error"), "invalid_request");

    const ok = await signIn(base, client_id, challenge);
    const code = new URL(ok.headers.get("location")).searchParams.get("code");
    const wrongVerifier = await exchange(base, {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: pkce().verifier,
    });
    assert.equal(wrongVerifier.status, 400);

    for (let i = 0; i < 5; i++) assert.equal((await signIn(base, client_id, challenge, "wrong")).status, 401);
    assert.equal((await signIn(base, client_id, challenge, OWNER)).status, 429);
  } finally {
    await close();
  }
});

test("oauth: the sign-in page's form may only end on this server or the allowed redirect hosts", async () => {
  const { base, close } = await start();
  try {
    const { client_id } = await (await register(base)).json();
    const { challenge } = pkce();
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256",
    });
    const formAction = (res) => /form-action ([^;]*)/.exec(res.headers.get("content-security-policy"))[1].split(" ");
    const allowed = ["'self'", "https://claude.ai", "https://*.claude.ai", "https://claude.com", "https://*.claude.com"];
    const first = await fetch(`${base}/authorize?${query}`);
    assert.equal(first.status, 200);
    assert.deepEqual(formAction(first), allowed);
    // The page shown again after a wrong secret must also be able to finish.
    const retry = await signIn(base, client_id, challenge, "wrong");
    assert.match(await retry.text(), /<form/);
    assert.deepEqual(formAction(retry), allowed);
    // Error pages have no form to submit, so they allow nothing extra.
    const error = await fetch(`${base}/authorize?client_id=nope`);
    assert.deepEqual(formAction(error), ["'self'"]);
  } finally {
    await close();
  }
});

test("oauth: codes and access tokens expire; tokens survive a restart via the store file", async () => {
  const clock = { t: 1_000_000 };
  const storePath = join(dir, "oauth.json");
  let s = await start({ clock, storePath });
  let client_id;
  let access;
  try {
    ({ client_id } = await (await register(s.base)).json());
    const { verifier, challenge } = pkce();
    const late = await signIn(s.base, client_id, challenge);
    const lateCode = new URL(late.headers.get("location")).searchParams.get("code");
    clock.t += CODE_TTL_MS + 1;
    const expired = await exchange(s.base, { grant_type: "authorization_code", code: lateCode, redirect_uri: REDIRECT, client_id, code_verifier: verifier });
    assert.equal(expired.status, 400);

    const ok = await signIn(s.base, client_id, challenge);
    const code = new URL(ok.headers.get("location")).searchParams.get("code");
    ({ access_token: access } = await (
      await exchange(s.base, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier })
    ).json());
  } finally {
    await s.close();
  }

  assert.equal(statSync(storePath).mode & 0o777, 0o600);
  assert.ok(!readFileSync(storePath, "utf8").includes(access), "store keeps hashes, not tokens");

  s = await start({ clock, storePath });
  try {
    assert.equal((await mcp(s.base, access)).status, 200);
    clock.t += ACCESS_TTL_MS + 1;
    assert.equal((await mcp(s.base, access)).status, 401);
  } finally {
    await s.close();
  }
});

test("oauth: needs a public URL and the owner secret", () => {
  assert.throws(() => createOAuth({ issuer: "", ownerSecret: "x" }), /SEOS_MCP_PUBLIC_URL/);
  assert.throws(() => createOAuth({ issuer: "https://h", ownerSecret: "" }), /SEOS_MCP_HTTP_TOKEN/);
  const c = configFromEnv({ SEOS_MCP_OAUTH: "1", SEOS_MCP_PUBLIC_URL: "https://h", SEOS_MCP_OAUTH_REDIRECT_HOSTS: "claude.ai, example.org" });
  assert.equal(c.oauth, true);
  assert.deepEqual(c.oauthRedirectHosts, ["claude.ai", "example.org"]);
});

test("oauth: prototype-name client_ids are unknown clients, not a 500", async () => {
  const srv = await start();
  try {
    for (const id of ["constructor", "__proto__"]) {
      const q = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: "S256" });
      const r = await fetch(`${srv.base}/authorize?${q}`, { redirect: "manual" });
      assert.equal(r.status, 400);
    }
  } finally {
    await srv.close();
  }
});

test("oauth: a client with redirects on two apps is named by the one its sign-in went to", async () => {
  const { base, oauth, close } = await start();
  try {
    const reg = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: ["https://claude.com/cb", REDIRECT] }),
    });
    const { client_id } = await reg.json();
    const { verifier, challenge } = pkce();
    const code = new URL((await signIn(base, client_id, challenge)).headers.get("location")).searchParams.get("code");
    const t1 = await (await exchange(base, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier })).json();
    assert.equal(oauth.callerOf(t1.access_token).via, "claude.ai", "the redirect used, not the first registered or the client's own name");
    const t2 = await (await exchange(base, { grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id })).json();
    assert.equal(oauth.callerOf(t2.access_token).via, "claude.ai", "kept through a refresh");
  } finally {
    await close();
  }
});

test("oauth: a sign-in stored before the redirect was recorded is named only when its client has one host", async () => {
  const storePath = join(dir, "old-oauth.json");
  const key = (t) => createHash("sha256").update(t).digest("hex");
  const expiresAt = Date.now() + 60_000;
  writeFileSync(storePath, JSON.stringify({
    clients: { one: { redirectUris: [REDIRECT], name: "Claude", createdAt: 1 }, two: { redirectUris: [REDIRECT, "https://claude.com/cb"], name: "x", createdAt: 2 } },
    access: { [key("tok-one")]: { clientId: "one", expiresAt }, [key("tok-two")]: { clientId: "two", expiresAt } },
    refresh: {},
  }));
  const oauth = createOAuth({ issuer: ISSUER, ownerSecret: OWNER, storePath });
  assert.equal(oauth.callerOf("tok-one").via, "claude.ai");
  assert.equal(oauth.callerOf("tok-two").via, null);
});

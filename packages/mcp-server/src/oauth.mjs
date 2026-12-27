import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A small OAuth 2.1 authorization server for one owner, so Claude custom connectors
 * (which sign in with OAuth, not a fixed header) can reach the MCP endpoint.
 *
 * - Dynamic client registration (RFC 7591), public clients only, redirect URIs limited to
 *   https on allowed hosts (default claude.ai and claude.com).
 * - Authorization code + PKCE S256 only. The sign-in page asks for the owner secret
 *   (the server's SEOS_MCP_HTTP_TOKEN), so there is no new password.
 * - Access tokens 1 hour, refresh tokens 30 days with rotation. Only SHA-256 hashes of
 *   tokens are stored, in a JSON file (mode 600) so a restart keeps clients signed in.
 */
export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CODE_TTL_MS = 60 * 1000;
const MAX_FAILED_SIGNINS = 5;
const FAILED_WINDOW_MS = 15 * 60 * 1000;
const MAX_CLIENTS = 50;

const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");
const randomToken = () => randomBytes(32).toString("base64url");

function secretsMatch(given, expected) {
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(String(expected || ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createOAuth({
  issuer,
  ownerSecret,
  redirectHosts = ["claude.ai", "claude.com"],
  storePath = "",
  now = () => Date.now(),
}) {
  if (!issuer || !/^https?:\/\//.test(issuer)) throw new Error("OAuth needs SEOS_MCP_PUBLIC_URL (https://host)");
  if (!ownerSecret) throw new Error("OAuth needs SEOS_MCP_HTTP_TOKEN as the owner secret");
  issuer = issuer.replace(/\/+$/, "");
  const resource = `${issuer}/mcp`;
  const codes = new Map(); // code hash -> { clientId, redirectUri, challenge, expiresAt }
  const failures = [];

  let state = { clients: {}, access: {}, refresh: {} };
  if (storePath) {
    try {
      state = { ...state, ...JSON.parse(readFileSync(storePath, "utf8")) };
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  function save() {
    if (!storePath) return;
    const t = now();
    for (const table of [state.access, state.refresh]) {
      for (const [k, v] of Object.entries(table)) if (v.expiresAt <= t) delete table[k];
    }
    mkdirSync(dirname(storePath), { recursive: true });
    const tmp = `${storePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, storePath);
  }

  const resourceMetadataUrl = `${issuer}/.well-known/oauth-protected-resource`;
  const protectedResource = { resource, authorization_servers: [issuer], bearer_methods_supported: ["header"] };
  const authServer = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  };

  // Browsers apply form-action to the redirect after a form post, so the sign-in form must be
  // allowed to end on the same hosts redirectAllowed accepts.
  const formAction = ["'self'", ...redirectHosts.flatMap((h) => [`https://${h}`, `https://*.${h}`])].join(" ");

  function redirectAllowed(uri) {
    try {
      const u = new URL(uri);
      return u.protocol === "https:" && redirectHosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
    } catch {
      return false;
    }
  }

  function register(body) {
    const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
    if (!uris.length || !uris.every(redirectAllowed)) {
      return [400, { error: "invalid_redirect_uri", error_description: `redirect_uris must be https on ${redirectHosts.join(", ")}` }];
    }
    if (Object.keys(state.clients).length >= MAX_CLIENTS) {
      // Drop the oldest registration rather than grow without bound.
      const oldest = Object.entries(state.clients).sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      delete state.clients[oldest[0]];
    }
    const clientId = randomToken();
    const client = {
      redirectUris: uris.map(String),
      name: String(body.client_name || "").slice(0, 100),
      createdAt: now(),
    };
    state.clients[clientId] = client;
    save();
    return [
      201,
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(client.createdAt / 1000),
        client_name: client.name || undefined,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    ];
  }

  /** Validates an authorization request; returns { ok, params } or { error, status, redirect? }. */
  function checkAuthorize(p) {
    // hasOwn: a client_id like "constructor" must not resolve to an Object.prototype member.
    const client = Object.hasOwn(state.clients, p.client_id) ? state.clients[p.client_id] : null;
    if (!client) return { status: 400, error: "unknown client_id" };
    if (!client.redirectUris.includes(p.redirect_uri)) return { status: 400, error: "redirect_uri not registered" };
    const back = (error) => ({ status: 302, redirect: withParams(p.redirect_uri, { error, state: p.state }) });
    if (p.response_type !== "code") return back("unsupported_response_type");
    if (p.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge || "")) {
      return back("invalid_request");
    }
    if (p.resource && p.resource !== resource && p.resource !== issuer) return back("invalid_target");
    return { ok: true };
  }

  function lockedOut() {
    const t = now();
    while (failures.length && failures[0] <= t - FAILED_WINDOW_MS) failures.shift();
    return failures.length >= MAX_FAILED_SIGNINS;
  }

  function approve(p, secret) {
    const check = checkAuthorize(p);
    if (!check.ok) return check;
    if (p.decision === "deny") return { status: 302, redirect: withParams(p.redirect_uri, { error: "access_denied", state: p.state }) };
    if (lockedOut()) return { status: 429, error: "Too many wrong tries. Wait 15 minutes." };
    if (!secretsMatch(secret, ownerSecret)) {
      failures.push(now());
      return { status: 401, error: "That token isn't right.", retry: true };
    }
    const code = randomToken();
    codes.set(sha256(code), {
      clientId: p.client_id,
      redirectUri: p.redirect_uri,
      challenge: p.code_challenge,
      expiresAt: now() + CODE_TTL_MS,
    });
    return { status: 302, redirect: withParams(p.redirect_uri, { code, state: p.state }) };
  }

  function issueTokens(clientId, via) {
    const access = randomToken();
    const refresh = randomToken();
    const t = now();
    state.access[sha256(access)] = { clientId, via, expiresAt: t + ACCESS_TTL_MS };
    state.refresh[sha256(refresh)] = { clientId, via, expiresAt: t + REFRESH_TTL_MS };
    save();
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refresh,
    };
  }

  function token(p) {
    const bad = (error, status = 400) => [status, { error }];
    if (p.grant_type === "authorization_code") {
      const key = sha256(p.code || "");
      const entry = codes.get(key);
      codes.delete(key); // single use, even when the exchange fails
      if (!entry || entry.expiresAt <= now()) return bad("invalid_grant");
      if (entry.clientId !== p.client_id || entry.redirectUri !== p.redirect_uri) return bad("invalid_grant");
      const verifier = String(p.code_verifier || "");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return bad("invalid_grant");
      if (createHash("sha256").update(verifier).digest("base64url") !== entry.challenge) return bad("invalid_grant");
      if (!state.clients[entry.clientId]) return bad("invalid_client", 401);
      return [200, issueTokens(entry.clientId, hostOf(entry.redirectUri))];
    }
    if (p.grant_type === "refresh_token") {
      const key = sha256(p.refresh_token || "");
      const entry = state.refresh[key];
      if (!entry || entry.expiresAt <= now() || (p.client_id && p.client_id !== entry.clientId)) return bad("invalid_grant");
      if (!state.clients[entry.clientId]) return bad("invalid_client", 401);
      delete state.refresh[key]; // rotate
      return [200, issueTokens(entry.clientId, entry.via || onlyHost(state.clients[entry.clientId]))];
    }
    return bad("unsupported_grant_type");
  }

  /**
   * The app behind an access token, by the host the owner sent its sign-in code to ("claude.ai",
   * "chatgpt.com"). A client may register several redirect hosts, so the one used is what counts;
   * a sign-in from before that was recorded is named only when its client has a single host.
   */
  function callerOf(tok) {
    const entry = tok ? state.access[sha256(tok)] : null;
    const client = entry && entry.expiresAt > now() ? state.clients[entry.clientId] : null;
    if (!client) return null;
    return { via: entry.via || onlyHost(client), name: client.name || null };
  }

  function verifyAccessToken(tok) {
    if (!tok) return false;
    const entry = state.access[sha256(tok)];
    return Boolean(entry && entry.expiresAt > now() && state.clients[entry.clientId]);
  }

  /** Handles the OAuth routes. Returns true when it answered the request. */
  async function handle(req, res, url, readBody) {
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
      res.end(JSON.stringify(body));
    };
    const path = url.pathname;
    if (req.method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
      json(200, protectedResource);
      return true;
    }
    if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") {
      json(200, authServer);
      return true;
    }
    if (path === "/register") {
      if (req.method !== "POST") return json(405, { error: "POST only" }, { allow: "POST" }), true;
      let body;
      try {
        body = JSON.parse((await readBody()).toString("utf8"));
      } catch {
        return json(400, { error: "invalid_client_metadata" }), true;
      }
      const [status, out] = register(body);
      json(status, out);
      return true;
    }
    if (path === "/authorize") {
      if (req.method === "GET") {
        const p = Object.fromEntries(url.searchParams);
        const check = checkAuthorize(p);
        if (check.redirect) return redirect(res, check.redirect), true;
        if (!check.ok) return page(res, check.status, errorPage(check.error)), true;
        page(res, 200, signInPage(p, state.clients[p.client_id]?.name), formAction);
        return true;
      }
      if (req.method === "POST") {
        const form = Object.fromEntries(new URLSearchParams((await readBody()).toString("utf8")));
        const { owner_secret: secret, ...p } = form;
        const out = approve(p, secret);
        if (out.redirect) return redirect(res, out.redirect), true;
        if (out.retry) return page(res, out.status, signInPage(p, state.clients[p.client_id]?.name, out.error), formAction), true;
        page(res, out.status, errorPage(out.error));
        return true;
      }
      json(405, { error: "GET or POST" }, { allow: "GET, POST" });
      return true;
    }
    if (path === "/token") {
      if (req.method !== "POST") return json(405, { error: "POST only" }, { allow: "POST" }), true;
      const raw = (await readBody()).toString("utf8");
      const type = String(req.headers["content-type"] || "");
      let p;
      try {
        p = type.includes("application/json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      } catch {
        return json(400, { error: "invalid_request" }), true;
      }
      const [status, out] = token(p);
      json(status, out);
      return true;
    }
    return false;
  }

  return {
    handle,
    verifyAccessToken,
    callerOf,
    challengeHeader: `Bearer resource_metadata="${resourceMetadataUrl}"`,
    metadata: { protectedResource, authServer },
  };
}

function hostOf(uri) {
  try {
    return new URL(uri).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function onlyHost(client) {
  const hosts = new Set((client?.redirectUris || []).map(hostOf));
  return hosts.size === 1 ? [...hosts][0] : null;
}

function withParams(uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, v);
  return u.toString();
}

function redirect(res, location) {
  res.writeHead(302, { location, "cache-control": "no-store" });
  res.end();
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function page(res, status, html, formAction = "'self'") {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`,
    "referrer-policy": "no-referrer",
  });
  res.end(html);
}

const shell = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>SEOS sign-in</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem}input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.25rem 0}.err{color:#b00020}</style></head><body>${body}</body></html>`;

function signInPage(p, clientName, error) {
  const keep = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"];
  const hidden = keep
    .filter((k) => p[k] !== undefined)
    .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`)
    .join("");
  let host = "";
  try {
    host = new URL(p.redirect_uri).hostname;
  } catch {}
  return shell(`<h1>Allow ${esc(clientName || "this app")} to read SEOS?</h1>
<p>It will be sent back to <strong>${esc(host)}</strong>. Paste the SEOS MCP token from your password manager to allow it.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/authorize">${hidden}
<input type="password" name="owner_secret" autocomplete="current-password" required autofocus aria-label="SEOS MCP token">
<button type="submit" name="decision" value="allow">Allow</button>
</form>
<form method="post" action="/authorize">${hidden}<button type="submit" name="decision" value="deny">Deny</button></form>`);
}

const errorPage = (msg) => shell(`<h1>Can't sign in</h1><p class="err">${esc(msg)}</p>`);

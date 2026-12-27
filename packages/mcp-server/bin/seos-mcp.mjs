#!/usr/bin/env node
/**
 * seos-mcp            stdio transport (Claude Code, Claude Desktop)
 * seos-mcp --http     Streamable HTTP on SEOS_MCP_HTTP_HOST:SEOS_MCP_HTTP_PORT, path /mcp
 * Settings come from the environment; see packages/mcp-server/README.md.
 */
import { configFromEnv, createHttpServer, createOAuth, createSeosMcp, serveStdio, slackProblem } from "../src/index.mjs";

const config = configFromEnv();
if (!config.controlPlaneUrl) {
  console.error("seos-mcp: set SEOS_CONTROL_PLANE_URL (and SEOS_CONTROL_PLANE_TOKEN)");
  process.exit(2);
}
if (!config.controlPlaneToken) console.error("seos-mcp: SEOS_CONTROL_PLANE_TOKEN is not set; requests go without a token");

// A bad Slack setting turns only Slack off; it must not take the server down with it.
const slackOff = config.slackToken ? slackProblem({ token: config.slackToken, channels: config.slackChannels }) : null;
if (slackOff) console.error(`seos-mcp: Slack is off: ${slackOff}`);

let mcp;
try {
  mcp = createSeosMcp(config);
} catch (err) {
  console.error(`seos-mcp: ${err.message}`);
  process.exit(2);
}
const mode = [config.enableActions ? `actions on, as ${config.actor}` : "read-only", config.enableWorker ? "cloud worker tools on" : null, config.slackToken && !slackOff ? "Slack on" : null]
  .filter(Boolean)
  .join(", ");

if (process.argv.includes("--http")) {
  let server;
  try {
    const oauth = config.oauth
      ? createOAuth({
          issuer: config.publicUrl,
          ownerSecret: config.httpToken,
          redirectHosts: config.oauthRedirectHosts,
          storePath: config.oauthStore,
        })
      : null;
    server = createHttpServer(mcp.handler, { token: config.httpToken, oauth });
  } catch (err) {
    console.error(`seos-mcp: ${err.message}`);
    process.exit(2);
  }
  server.listen(config.httpPort, config.httpHost, () => {
    const signIn = config.oauth ? `, OAuth sign-in at ${config.publicUrl}` : "";
    console.error(`seos-mcp: http://${config.httpHost}:${config.httpPort}/mcp (${mode}${signIn})`);
  });
} else {
  serveStdio(mcp.handler);
  console.error(`seos-mcp: stdio (${mode})`);
}

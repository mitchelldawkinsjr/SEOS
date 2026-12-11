#!/usr/bin/env node
/**
 * seos-mcp            stdio transport (Claude Code, Claude Desktop)
 * seos-mcp --http     Streamable HTTP on SEOS_MCP_HTTP_HOST:SEOS_MCP_HTTP_PORT, path /mcp
 * Settings come from the environment; see packages/mcp-server/README.md.
 */
import { configFromEnv, createHttpServer, createSeosMcp, serveStdio } from "../src/index.mjs";

const config = configFromEnv();
if (!config.controlPlaneUrl) {
  console.error("seos-mcp: set SEOS_CONTROL_PLANE_URL (and SEOS_CONTROL_PLANE_TOKEN)");
  process.exit(2);
}
if (!config.controlPlaneToken) console.error("seos-mcp: SEOS_CONTROL_PLANE_TOKEN is not set; requests go without a token");

let mcp;
try {
  mcp = createSeosMcp(config);
} catch (err) {
  console.error(`seos-mcp: ${err.message}`);
  process.exit(2);
}
const mode = config.enableActions ? `actions on, as ${config.actor}` : "read-only";

if (process.argv.includes("--http")) {
  let server;
  try {
    server = createHttpServer(mcp.handler, { token: config.httpToken });
  } catch (err) {
    console.error(`seos-mcp: ${err.message}`);
    process.exit(2);
  }
  server.listen(config.httpPort, config.httpHost, () => {
    console.error(`seos-mcp: http://${config.httpHost}:${config.httpPort}/mcp (${mode})`);
  });
} else {
  serveStdio(mcp.handler);
  console.error(`seos-mcp: stdio (${mode})`);
}

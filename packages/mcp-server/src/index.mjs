export { createControlPlaneClient, ControlPlaneError } from "./client.mjs";
export { buildTools, ToolError } from "./tools.mjs";
export { createMcpHandler, serveStdio, createHttpServer, SUPPORTED_PROTOCOL_VERSIONS } from "./server.mjs";
export { createOAuth } from "./oauth.mjs";
export { slackProblem, slackTools } from "./slack-tools.mjs";
export * from "./analysis.mjs";

import { createControlPlaneClient } from "./client.mjs";
import { slackTools } from "./slack-tools.mjs";
import { buildTools } from "./tools.mjs";
import { createMcpHandler } from "./server.mjs";

/** Read settings from the environment. Tokens only ever come from here, never from tool input. */
export function configFromEnv(env = process.env) {
  return {
    controlPlaneUrl: env.SEOS_CONTROL_PLANE_URL || "",
    controlPlaneToken: env.SEOS_CONTROL_PLANE_TOKEN || "",
    actor: env.SEOS_MCP_ACTOR || "agent:steward",
    enableActions: env.SEOS_MCP_ENABLE_ACTIONS === "1",
    enableWorker: env.SEOS_MCP_ENABLE_WORKER === "1",
    httpToken: env.SEOS_MCP_HTTP_TOKEN || "",
    httpHost: env.SEOS_MCP_HTTP_HOST || "127.0.0.1",
    httpPort: Number(env.SEOS_MCP_HTTP_PORT || 8788),
    oauth: env.SEOS_MCP_OAUTH === "1",
    publicUrl: env.SEOS_MCP_PUBLIC_URL || "",
    oauthStore: env.SEOS_MCP_OAUTH_STORE || "",
    slackToken: (env.SEOS_MCP_SLACK_TOKEN || "").trim(),
    slackChannels: (env.SEOS_MCP_SLACK_CHANNELS || "")
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean),
    oauthRedirectHosts: (env.SEOS_MCP_OAUTH_REDIRECT_HOSTS || "claude.ai,claude.com")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean),
  };
}

export function createSeosMcp(config, { fetchImpl } = {}) {
  const client = createControlPlaneClient({
    baseUrl: config.controlPlaneUrl,
    token: config.controlPlaneToken,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const tools = [
    ...buildTools({ client, actor: config.actor, enableActions: config.enableActions, enableWorker: config.enableWorker }),
    ...slackTools({ token: config.slackToken, channels: config.slackChannels, ...(fetchImpl ? { fetchImpl } : {}) }),
  ];
  return { client, tools, handler: createMcpHandler({ tools }) };
}

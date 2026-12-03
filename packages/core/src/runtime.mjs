import { createMockAdapter } from "@seos/adapter-mock";

/**
 * Select the V2 execution adapter from SEOS_V2_MODE.
 * mock | opencode (owner matrix multi-harness) | cezar
 */
export async function createRuntimeAdapter({
  mode = process.env.SEOS_V2_MODE || "mock",
  live = process.env.SEOS_V2_OPENCODE_LIVE === "1",
  runners = null,
} = {}) {
  if (mode === "opencode") {
    const { createMatrixRuntimeAdapter } = await import("./matrix-runtime.mjs");
    return createMatrixRuntimeAdapter({
      liveOpenCode: live,
      liveClaude: process.env.SEOS_V2_CLAUDE_LIVE === "1",
      liveCodex: process.env.SEOS_V2_CODEX_LIVE === "1",
      runners,
    });
  }
  if (mode === "cezar") {
    const { createCezarAdapter } = await import("@seos/adapter-cezar");
    return createCezarAdapter();
  }
  return createMockAdapter();
}

export function runtimeMode() {
  return process.env.SEOS_V2_MODE || "mock";
}

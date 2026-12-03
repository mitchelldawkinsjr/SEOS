import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 18700 + Math.floor(Math.random() * 200);

test("oversized bodies get 413 before auth, small ones still work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-limits-"));
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      PORT: String(PORT),
      SEOS_DATA_DIR: dir,
      CONTROL_PLANE_TOKEN: "t",
      SEOS_MAX_BODY_BYTES: "1024",
      SEOS_V2_SCHEDULER_AUTO: "0",
      SEOS_V2_BOARD_SYNC: "0",
      SEOS_SLACK_WEBHOOK_URL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((ok, bad) => {
      child.stdout.on("data", (d) => String(d).includes("listening") && ok());
      child.on("exit", (c) => bad(new Error(`server exited ${c}`)));
    });
    const url = `http://127.0.0.1:${PORT}/v1/webhooks/github`;
    const big = await fetch(url, { method: "POST", body: "x".repeat(5000) });
    assert.equal(big.status, 413, "unauthenticated oversized webhook refused");
    const small = await fetch(url, { method: "POST", body: "{}" });
    assert.equal(small.status, 401, "small unsigned webhook still reaches the auth check");
    const health = await fetch(`http://127.0.0.1:${PORT}/healthz`);
    assert.equal(health.status, 200, "server still up");
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

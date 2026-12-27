import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = readFileSync(fileURLToPath(new URL("../../../../scripts/deploy-v2-control-plane.sh", import.meta.url)), "utf8");

/** The ssh call that runs the remote block: its NAME="..." assignments and the block's text. */
function remoteCall() {
  const start = SCRIPT.indexOf("bash -s <<'EOF'");
  assert.ok(start > 0, "remote block not found");
  const sshAt = SCRIPT.lastIndexOf('ssh "${SSH_OPTS[@]}" "$REMOTE_HOST" \\', start);
  const passed = new Set([...SCRIPT.slice(sshAt, start).matchAll(/\b([A-Z][A-Z0-9_]*)=/g)].map((m) => m[1]));
  const body = SCRIPT.slice(start).split("\nEOF\n")[0];
  return { passed, body };
}

/** The .env template inside the remote block: from `cat > … <<ENV` through `ENV`. */
function envTemplate(body) {
  const m = /cat > (\S+) <<ENV\n([\s\S]*?)\nENV\n/.exec(body);
  assert.ok(m, ".env template not found");
  return { target: m[1], text: m[2], whole: m[0] };
}

test("every value the remote .env template uses without a default is passed to the server", () => {
  const { passed, body } = remoteCall();
  const { text } = envTemplate(body);
  const used = [...text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:?-[^}]*)?\}/g)].filter((m) => !m[2]).map((m) => m[1]);
  const missing = [...new Set(used)].filter((name) => !passed.has(name));
  assert.deepEqual(missing, [], `the remote script runs with set -u, so these stop it after .env is opened: ${missing.join(", ")}`);
});

test("a failed .env write leaves the live .env in place", () => {
  const { body } = remoteCall();
  const { target, whole } = envTemplate(body);
  assert.notEqual(target, ".env", "the template must not write straight over the live .env");
  const swap = body.slice(body.indexOf(whole) + whole.length).split("\n")[0];
  assert.equal(swap.trim(), `mv ${target} .env`);

  // Run that part of the remote block with one value missing, as the server would.
  const dir = mkdtempSync(join(tmpdir(), "seos-deploy-env-"));
  try {
    writeFileSync(join(dir, ".env"), "CONTROL_PLANE_TOKEN=keep-me\n");
    writeFileSync(join(dir, "write-env.sh"), `set -euo pipefail\ncd "$1"\n${whole}${swap}\n`);
    assert.throws(() => execFileSync("bash", [join(dir, "write-env.sh"), dir], { env: { PATH: process.env.PATH }, stdio: "pipe" }));
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), "CONTROL_PLANE_TOKEN=keep-me\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

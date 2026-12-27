import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitLocal, runV2Launch } from "../src/run-v2-launch.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// The adapter reads its command when it loads, so the stand-in agent is set before any launch.
const dir = mkdtempSync(join(tmpdir(), "seos-agent-msg-"));
const bin = join(dir, "agent.mjs");
process.env.SEOS_CLAUDE_BIN = bin;
process.env.SEOS_V2_CLAUDE_LIVE = "1"; // runs the stand-in above, never the real CLI

test("a run's result carries what its agent told the managers, on success and on failure", async (t) => {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "widgets");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.test");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const agent = (exit) => {
    writeFileSync(
      bin,
      `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync(".seos", { recursive: true });
writeFileSync(".seos/messages.json", JSON.stringify({ blockers: [{ summary: "Need a key", decision: "Which one?" }], replies: [{ to: "msg_1", body: "ok" }] }));
writeFileSync("work.txt", "done");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s1", usage: {} }));
process.exit(${exit});
`
    );
    chmodSync(bin, 0o755);
  };
  const run = (id) =>
    runV2Launch(
      { id, correlationId: `c_${id}`, intent: { repo: "acme/widgets", role: "implementer", branch: `seos/${id}`, prompt: "x", provider: "Claude Pro", label: "Sonnet 5.5" } },
      { ...process.env, SEOS_WORKTREE_ROOT: join(dir, "wt"), SEOS_WORKER_REPOS: `acme/widgets:${repo}`, SEOS_V2_MODE: "opencode", SEOS_V2_VERIFY: "0" }
    );
  const expected = { blockers: [{ summary: "Need a key", decision: "Which one?" }], replies: [{ to: "msg_1", body: "ok" }] };

  agent(0);
  const ok = await run("rl_ok");
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual(ok.messages, expected);
  assert.equal(existsSync(join(ok.cwd, ".seos", "messages.json")), false);
  commitLocal(ok.cwd, "agent changes");
  assert.equal(git(ok.cwd, "show", "--name-only", "--format=", "HEAD"), "work.txt", "only the work is committed");

  agent(1);
  const failed = await run("rl_bad");
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.messages, expected, "a failed run still says what stopped it");
});

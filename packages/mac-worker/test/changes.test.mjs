import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRANCH_LIMITS, EDIT_LIMITS, createChangeTracker, createLatestSender, isSecretFile } from "../src/changes.mjs";

async function withRepo(run) {
  const dir = mkdtempSync(join(tmpdir(), "seos-changes-test-"));
  const sh = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const write = (path, text) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  sh("init", "-q", "-b", "main");
  write(".gitignore", "ignored/\n");
  write("src/a.ts", "one\ntwo\nthree\nfour\nfive\nsix\n");
  write("old name.md", "keep this text\nand this\nand this too\n");
  sh("add", "-A");
  sh("commit", "-qm", "base");
  sh("checkout", "-qb", "work");
  const edits = [];
  const branch = [];
  const errors = [];
  const tracker = createChangeTracker({ worktree: dir, base: "main", onEdit: (t) => edits.push(t), onChanges: (c) => branch.push(c), onError: (e) => errors.push(e), minGapMs: 0 });
  const step = async () => {
    tracker.poke();
    await tracker.flush();
  };
  try {
    await tracker.flush();
    await run({ dir, sh, write, step, tracker, edits, branch, errors, last: () => branch.at(-1) });
    assert.deepEqual(errors, []);
  } finally {
    await tracker.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("each edit is its own diff, and the branch diff adds them up before anything is committed", async () => {
  await withRepo(async ({ sh, write, step, edits, branch, last }) => {
    assert.deepEqual(branch.map((b) => b.totals), [{ files: 0, added: 0, removed: 0 }], "the first update says nothing changed yet");
    write("src/a.ts", "one\nTWO\nthree\nfour\nfive\nsix\n");
    await step();
    write("src/new.ts", "hello\n");
    await step();
    await step();
    assert.equal(edits.length, 2, "a step that changed no file sends nothing");
    assert.match(edits[0], /^diff --git a\/src\/a\.ts b\/src\/a\.ts\n[\s\S]*@@ -1,5 \+1,5 @@\n one\n-two\n\+TWO\n three/);
    assert.match(edits[1], /new file mode[\s\S]*\+hello$/);
    assert.doesNotMatch(edits[1], /TWO/, "only what this step changed");
    assert.deepEqual(last().files.map((f) => [f.path, f.status, f.added, f.removed]), [["src/a.ts", "modified", 1, 1], ["src/new.ts", "added", 1, 0]]);
    assert.equal(sh("status", "--porcelain").trim(), "M src/a.ts\n?? src/new.ts".trim(), "the agent's index is untouched");
    assert.equal(sh("diff", "--cached"), "");
  });
});

test("committed and uncommitted work, renames and deletions all count against the base", async () => {
  await withRepo(async ({ dir, sh, write, step, last }) => {
    write("src/a.ts", "one\n");
    sh("commit", "-qam", "agent commit");
    renameSync(join(dir, "old name.md"), join(dir, "new name.md"));
    await step();
    assert.deepEqual(last().files.map((f) => [f.path, f.oldPath, f.status]), [["new name.md", "old name.md", "renamed"], ["src/a.ts", null, "modified"]]);
    assert.equal(last().files[1].removed, 5);
    unlinkSync(join(dir, "src/a.ts"));
    await step();
    assert.equal(last().files.find((f) => f.path === "src/a.ts").status, "deleted");
  });
});

test("while a merge of the base is unfinished, the base's own changes don't count as the agent's", async () => {
  await withRepo(async ({ dir, sh, write, step, last }) => {
    write("mine.txt", "mine\n");
    sh("add", "-A");
    sh("commit", "-qm", "mine");
    sh("checkout", "-q", "main");
    write("theirs.txt", "theirs\n");
    sh("add", "-A");
    sh("commit", "-qm", "theirs");
    sh("checkout", "-q", "work");
    sh("merge", "--no-commit", "--no-ff", "main");
    assert.ok(existsSync(join(dir, "theirs.txt")));
    await step();
    assert.deepEqual(last().files.map((f) => f.path), ["mine.txt"]);
  });
});

test("ignored files are never sent, secret files only by name, and known tokens are blanked", async () => {
  await withRepo(async ({ write, step, edits, last }) => {
    write("ignored/dump.txt", "PRIVATE-1\n");
    write(".env.local", "PASSWORD=PRIVATE-2\n");
    write("config/server.pem", "PRIVATE-3\n");
    write(".env.example", "PASSWORD=\n");
    const token = `ghp_${"a1".repeat(18)}`;
    write("src/call.ts", `const t = "${token}";\n${"x".repeat(480)} ${token}\n-----BEGIN RSA PRIVATE KEY-----\nPRIVATE-4\n-----END RSA PRIVATE KEY-----\nafter\n`);
    await step();
    for (const text of [edits.join("\n"), JSON.stringify(last())]) {
      assert.doesNotMatch(text, /PRIVATE-\d|ghp_/);
      assert.doesNotMatch(text, /ignored/);
      assert.match(text, /\.env\.local/);
      assert.match(text, /server\.pem/);
      assert.match(text, /PASSWORD=/);
      assert.match(text, /\+after/);
    }
    assert.match(last().files.find((f) => f.path === ".env.local").patch, /\n\\ Hidden: /);
  });
  assert.deepEqual([".env", "a/id_ed25519", "x/secrets.yaml", "prod.tfvars"].map(isSecretFile), [true, true, true, true]);
  assert.deepEqual(["src/env.ts", "src/secrets.ts", "docs/credentials.md", ".env.sample", "keys.ts"].map(isSecretFile), [false, false, false, false, false]);
});

test("a file that is ignored part way through stops being sent", async () => {
  await withRepo(async ({ write, step, last }) => {
    write("dump/data.txt", "rows\n");
    await step();
    assert.ok(last().files.some((f) => f.path === "dump/data.txt"));
    write(".gitignore", "ignored/\ndump/\n");
    await step();
    assert.deepEqual(last().files.map((f) => f.path), [".gitignore"]);
  });
});

test("long diffs are cut on a line border and say how much is missing", async () => {
  await withRepo(async ({ write, step, edits, last }) => {
    write("big.txt", Array.from({ length: 5_000 }, (_, i) => `line ${i}`).join("\n") + "\n");
    write("wide.txt", `${"w".repeat(5_000)}\n`);
    for (let i = 0; i < EDIT_LIMITS.files + 5; i += 1) write(`many/${String(i).padStart(3, "0")}.txt`, "x\n");
    await step();
    assert.ok(edits[0].length <= EDIT_LIMITS.chars + 200, `${edits[0].length} characters`);
    assert.match(edits[0], /\n\\ Cut: \d+ more lines not shown/);
    assert.match(edits[0], /\n\\ Cut: \d+ more files not shown$/);
    const big = last().files.find((f) => f.path === "big.txt");
    assert.equal(big.added, 5_000, "the count stays true");
    assert.equal(big.patch.split("\n").length, BRANCH_LIMITS.fileLines + 1);
    assert.match(big.patch, /\\ Cut: 3506 more lines not shown$/);
    assert.ok(last().files.find((f) => f.path === "wide.txt").patch.split("\n").every((l) => l.length <= 501));
  });
});

test("steps that finish together share one look, and a held-back branch update still goes out", async () => {
  await withRepo(async ({ dir, write }) => {
    const branch = [];
    const slow = createChangeTracker({ worktree: dir, base: "main", onChanges: (c) => branch.push(c), minGapMs: 150 });
    await slow.flush();
    write("src/a.ts", "1\n");
    slow.poke();
    slow.poke();
    slow.poke();
    const until = Date.now() + 5_000;
    while (branch.length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(branch.map((b) => b.totals.files), [0, 1]);
    await slow.close();
  });
});

test("tracking gives up quietly when git cannot read the folder, and leaves no files behind", async () => {
  const before = readdirSync(tmpdir()).filter((f) => f.startsWith("seos-changes-")).length;
  const dir = mkdtempSync(join(tmpdir(), "seos-nogit-"));
  const errors = [];
  const t = createChangeTracker({ worktree: dir, onEdit: assert.fail, onChanges: assert.fail, onError: (e) => errors.push(e) });
  for (let i = 0; i < 5; i += 1) await t.flush();
  await t.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /not a git repository/);
  assert.equal(readdirSync(tmpdir()).filter((f) => f.startsWith("seos-changes-")).length, before);
});

test("the sender skips replaced updates and stops at a plane without the endpoint", async () => {
  const posted = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const sender = createLatestSender(async (v) => {
    posted.push(v);
    if (v === 1) await gate;
  });
  [1, 2, 3].forEach(sender.push);
  release();
  await sender.flush();
  assert.deepEqual(posted, [1, 3]);
  let calls = 0;
  const old = createLatestSender(async () => {
    calls += 1;
    throw Object.assign(new Error("not found"), { status: 404 });
  });
  old.push(1);
  await old.flush();
  old.push(2);
  await old.flush();
  assert.equal(calls, 1);
});

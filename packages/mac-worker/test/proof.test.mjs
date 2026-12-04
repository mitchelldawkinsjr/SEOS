import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proofMarkdown, publishProof, runFeatureProof } from "../src/proof.mjs";
import { runVerification } from "../src/verify.mjs";

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/** A stand-in browser: pages "render" by fetching the URL; consoleError / missing text are scripted. */
function fakeLaunch({ consoleErrorOn = [] } = {}) {
  return async () => ({
    async newPage() {
      const handlers = {};
      let body = "";
      let url = "";
      return {
        on: (ev, fn) => (handlers[ev] = fn),
        async goto(u) {
          url = u;
          const r = await fetch(u);
          body = await r.text();
          if (consoleErrorOn.some((p) => u.endsWith(p))) handlers.console?.({ type: () => "error", text: () => "TypeError: x is undefined" });
          return { status: () => r.status };
        },
        getByText: (t) => ({ first: () => ({ waitFor: async () => { if (!body.includes(t)) throw new Error("not found"); } }) }),
        async screenshot({ path }) {
          writeFileSync(path, `png of ${url}`);
        },
        async close() {},
      };
    },
    async close() {},
  });
}

const appCmd = (port) =>
  `node -e "require('http').createServer((q,s)=>{if(q.url==='/missing'){s.statusCode=404;return s.end('no')}s.end('<h1>Leads inbox</h1>')}).listen(${port})"`;

test("feature proof: every feature screenshotted; errors and HTTP failures are defects", async () => {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "seos-fp-"));
  const out = mkdtempSync(join(tmpdir(), "seos-fp-out-"));
  try {
    const featureMap = {
      schema_version: 1,
      start: { run: appCmd(port), url: `http://127.0.0.1:${port}`, ready_timeout_s: 20 },
      features: [
        { id: "FT-inbox", name: "Lead inbox", path: "/leads", expect_text: "Leads inbox" },
        { id: "FT-detail", name: "Lead detail", path: "/leads/1" },
      ],
    };
    const ok = await runFeatureProof(dir, { featureMap, env: process.env, launch: fakeLaunch(), outDir: out });
    assert.equal(ok.class, "passed", ok.tail);
    assert.deepEqual(ok.artifacts.map((a) => [a.path, a.feature]), [["screens/FT-inbox.png", "FT-inbox"], ["screens/FT-detail.png", "FT-detail"]]);
    assert.match(ok.artifacts[0].sha256, /^[a-f0-9]{64}$/);

    const port2 = await freePort();
    const bad = await runFeatureProof(dir, {
      featureMap: { ...featureMap, start: { ...featureMap.start, run: appCmd(port2), url: `http://127.0.0.1:${port2}` }, features: [...featureMap.features, { id: "FT-gone", path: "/missing" }, { id: "FT-text", path: "/", expect_text: "Pipeline" }] },
      env: process.env,
      launch: fakeLaunch({ consoleErrorOn: ["/leads/1"] }),
      outDir: out,
    });
    assert.equal(bad.class, "defect");
    assert.match(bad.tail, /3\/4 features failed/);
    assert.match(bad.tail, /FT-detail.*TypeError/);
    assert.match(bad.tail, /FT-gone.*HTTP 404/);
    assert.match(bad.tail, /FT-text.*missing text "Pipeline"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("feature proof: an app that never serves is a defect; a missing tool or browser is environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-fp-"));
  const port = await freePort();
  const map = (run) => ({ start: { run, url: `http://127.0.0.1:${port}`, ready_timeout_s: 2 }, features: [{ id: "FT-a", path: "/" }] });
  try {
    assert.equal((await runFeatureProof(dir, { featureMap: map("node -e 'process.exit(1)'"), env: process.env, launch: fakeLaunch() })).class, "defect");
    assert.equal((await runFeatureProof(dir, { featureMap: map("no-such-dev-server-xyz"), env: process.env, launch: fakeLaunch() })).class, "environment");
    const p = await freePort();
    const noBrowser = await runFeatureProof(dir, {
      featureMap: { ...map(appCmd(p)), start: { run: appCmd(p), url: `http://127.0.0.1:${p}`, ready_timeout_s: 20 } },
      env: process.env,
      launch: async () => {
        throw new Error("Executable doesn't exist");
      },
    });
    assert.equal(noBrowser.class, "environment");
    assert.match(noBrowser.tail, /playwright install/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "seos-pr-"));
  const origin = join(dir, "origin.git");
  const wt = join(dir, "wt");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", wt]);
  const git = (...a) => execFileSync("git", a, { cwd: wt, encoding: "utf8" }).trim();
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("remote", "add", "origin", origin);
  return { dir, origin, wt, git };
}

test("command artifacts leave the worktree at once, so no later commit can include them", async () => {
  const { dir, wt, git } = repo();
  try {
    mkdirSync(join(wt, ".seos"));
    writeFileSync(join(wt, ".seos", "verify.json"), JSON.stringify({ schema_version: 1, commands: [{ name: "e2e", run: "mkdir -p proof && echo ok > proof/run.log", artifacts: ["proof/**"] }] }));
    git("add", "-A");
    git("commit", "-qm", "base");
    const v = await runVerification(wt);
    assert.equal(v.status, "passed");
    assert.deepEqual(v.artifacts.map((a) => [a.path, a.command]), [["proof/run.log", "e2e"]]);
    assert.equal(existsSync(join(wt, "proof", "run.log")), false, "untracked proof removed from the worktree");
    assert.equal(readFileSync(join(v.proofDir, "proof/run.log"), "utf8"), "ok\n");
    rmSync(v.proofDir, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proof is published to its own ref; the PR branch and worktree are untouched", () => {
  const { dir, origin, wt, git } = repo();
  const src = mkdtempSync(join(tmpdir(), "seos-src-"));
  try {
    writeFileSync(join(wt, "a.txt"), "a");
    git("add", "-A");
    git("commit", "-qm", "work");
    git("switch", "-q", "-c", "seos/A-1");
    const head = git("rev-parse", "HEAD");
    mkdirSync(join(src, "screens"));
    writeFileSync(join(src, "screens", "FT-a.png"), "png");
    const ref = publishProof(wt, "seos/A-1", [{ root: src, path: "screens/FT-a.png" }]);
    assert.equal(ref.ref, "refs/heads/seos-proof/seos/A-1");
    assert.equal(execFileSync("git", ["show", `${ref.commit}:proof/screens/FT-a.png`], { cwd: origin, encoding: "utf8" }), "png");
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("status", "--porcelain"), "");
    const md = proofMarkdown(
      { status: "passed", headSha: head, results: [{ name: "proof", class: "passed", exitCode: 0 }], criteria: [{ id: "AC-001", status: "passed" }], artifacts: [{ path: "screens/FT-a.png", feature: "FT-a", name: "Inbox" }], proofRef: ref },
      "o/r"
    );
    assert.match(md, /✅ `proof` passed/);
    assert.match(md, /✅ AC-001 passed/);
    assert.ok(md.includes(`![screens/FT-a.png](https://github.com/o/r/blob/${ref.commit}/proof/screens/FT-a.png?raw=true)`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  }
});

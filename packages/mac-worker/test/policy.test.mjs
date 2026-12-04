import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { globMatch, runPolicy } from "../src/policy.mjs";
import { runVerification } from "../src/verify.mjs";

const BANS = {
  schema_version: 1,
  patterns: [{ id: "no-useeffect", regex: "useEffect\\(", paths: ["src/product/**"], message: "Use the framework's data hooks instead of useEffect." }],
  imports: [{ id: "web-api", from: "apps/web/**", deny: ["apps/api/**", "@acme/api", "@acme/api/**"], message: "The web app talks to the API over HTTP, not imports." }],
  comments: { enabled: true },
};
const DEPRECATED = {
  schema_version: 1,
  paths: [{ path: "src/legacy/**", message: "src/legacy is frozen: build in src/core." }],
  symbols: [{ name: "oldFetch", message: "Use fetchJson from src/core/http." }],
};

function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), "seos-policy-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  const write = (fs) => {
    for (const [p, c] of Object.entries(fs)) {
      mkdirSync(join(dir, dirname(p)), { recursive: true });
      writeFileSync(join(dir, p), typeof c === "string" ? c : JSON.stringify(c));
    }
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  write(files);
  git("add", "-A");
  git("commit", "-qm", "base");
  git("switch", "-q", "-c", "seos/A");
  const change = (fs) => {
    write(fs);
    git("add", "-A");
    git("commit", "-qm", "agent");
  };
  return { dir, change, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("globMatch: * stays in a folder, ** crosses, dir/** includes dir", () => {
  assert.equal(globMatch("src/product/**", "src/product/a/b.ts"), true);
  assert.equal(globMatch("src/product/**", "src/product"), true);
  assert.equal(globMatch("apps/*/src/**", "apps/web/src/x.ts"), true);
  assert.equal(globMatch("apps/*.ts", "apps/web/x.ts"), false);
  assert.equal(globMatch("@acme/api", "@acme/api"), true);
});

test("no policy files → nothing to check (existing behavior)", () => {
  const r = repo({ "a.txt": "a" });
  try {
    assert.equal(runPolicy(r.dir), null);
  } finally {
    r.done();
  }
});

test("bans apply to added lines only, and the message tells the agent the fix", () => {
  const r = repo({ ".seos/bans.json": BANS, "src/product/old.tsx": "useEffect(() => {}, []);\n" });
  try {
    r.change({ "src/product/old.tsx": "useEffect(() => {}, []);\nconst x = 1;\n" });
    assert.equal(runPolicy(r.dir).class, "passed", "pre-existing useEffect is not this change's fault");
    r.change({ "src/product/new.tsx": "useEffect(() => load(), [id]);\n", "src/admin/ok.tsx": "useEffect(() => {}, []);\n" });
    const p = runPolicy(r.dir);
    assert.equal(p.class, "defect");
    assert.deepEqual(p.violations.map((v) => [v.path, v.rule]), [["src/product/new.tsx", "ban:no-useeffect"]]);
    assert.match(p.tail, /Use the framework's data hooks/);
  } finally {
    r.done();
  }
});

test("the agent cannot relax the policy on its own branch", () => {
  const r = repo({ ".seos/bans.json": BANS });
  try {
    r.change({ ".seos/bans.json": { schema_version: 1, patterns: [] }, "src/product/x.tsx": "useEffect(() => {});\n" });
    assert.equal(runPolicy(r.dir).class, "defect");
  } finally {
    r.done();
  }
});

test("import boundaries: relative paths resolve, package names match as written", () => {
  const r = repo({ ".seos/bans.json": BANS, "apps/api/db.ts": "export const db = 1;\n" });
  try {
    r.change({
      "apps/web/src/page.ts": [
        'import { db } from "../../api/db";',
        'import client from "@acme/api/client";',
        'import ui from "@acme/ui";',
        'const lazy = await import("../../api/db");',
      ].join("\n"),
      "apps/api/self.ts": 'import { db } from "./db";\n',
    });
    const p = runPolicy(r.dir);
    assert.deepEqual(p.violations.map((v) => [v.path, v.line]), [["apps/web/src/page.ts", 1], ["apps/web/src/page.ts", 2], ["apps/web/src/page.ts", 4]]);
    assert.match(p.violations[0].message, /over HTTP/);
  } finally {
    r.done();
  }
});

test("deprecated paths and symbols gain no new references", () => {
  const r = repo({ ".seos/deprecated.json": DEPRECATED, "src/legacy/api.ts": "export function oldFetch() {}\n" });
  try {
    r.change({
      "src/legacy/more.ts": "export const y = 2;\n",
      "src/core/use.ts": 'import { oldFetch } from "../legacy/api";\noldFetch();\n',
    });
    const rules = runPolicy(r.dir).violations.map((v) => `${v.path}:${v.line} ${v.rule}`);
    assert.deepEqual(rules, [
      "src/core/use.ts:1 deprecated:src/legacy/**",
      "src/core/use.ts:1 deprecated:oldFetch",
      "src/core/use.ts:2 deprecated:oldFetch",
      "src/legacy/more.ts:1 deprecated:src/legacy/**",
    ]);
  } finally {
    r.done();
  }
});

test("comment policy blocks comments that defend workarounds, not explanations or URLs", () => {
  const r = repo({ ".seos/bans.json": BANS });
  try {
    r.change({
      "src/a.ts": [
        "setTimeout(render, 0); // hack: avoids the race with layout",
        "// eslint-disable-next-line no-console",
        "const url = \"https://example.com/todo\";",
        "// Retry once: the provider drops the first request after idle.",
        "/* TODO remove later */",
      ].join("\n"),
      "notes.md": "TODO: write docs\n",
    });
    const p = runPolicy(r.dir);
    assert.deepEqual(p.violations.map((v) => v.line), [1, 2, 5]);
    assert.match(p.violations[0].message, /Fix the root cause/);
  } finally {
    r.done();
  }
});

test("an unreadable policy is an environment failure, and the gate stops before running commands", async () => {
  const r = repo({ ".seos/bans.json": "{not json", ".seos/verify.json": { schema_version: 1, commands: [{ name: "t", run: "true" }] } });
  try {
    r.change({ "a.ts": "x\n" });
    const v = await runVerification(r.dir);
    assert.equal(v.status, "env_failed");
    assert.deepEqual(v.results.map((x) => x.name), ["policy"]);
  } finally {
    r.done();
  }
});

test("policy violations fail the gate alongside the repo's commands", async () => {
  const r = repo({ ".seos/bans.json": BANS, ".seos/verify.json": { schema_version: 1, commands: [{ name: "t", run: "true" }] } });
  try {
    r.change({ "src/product/p.tsx": "useEffect(f);\n" });
    const v = await runVerification(r.dir);
    assert.equal(v.status, "failed");
    assert.deepEqual(v.results.map((x) => [x.name, x.class]), [["policy", "defect"], ["t", "passed"]]);
  } finally {
    r.done();
  }
});

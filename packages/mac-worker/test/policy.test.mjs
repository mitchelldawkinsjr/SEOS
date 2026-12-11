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

test("runtime streams: contract + fixture + offline check is rejected; code in the runtime root passes", async () => {
  const { runtimeChange } = await import("../src/policy.mjs");
  const bans = { schema_version: 1, runtime: { paths: ["apps/**", "migrations/**"] } };
  const r = repo({ ".seos/bans.json": bans, "README.md": "x\n" });
  try {
    // The lead-engine shape: a contract doc, a rules module outside the app, fixtures and a check.
    r.change({
      "docs/contracts/LEADS.md": "# Leads contract\n",
      "src/leads/rules.mjs": "export const qualify = () => true;\n",
      "tests/fixtures/leads/a.json": "{}\n",
      "tests/leads-check.mjs": "import './x';\n",
    });
    const bad = runtimeChange(r.dir, "main", { scopeGlobs: ["apps/api/src/leads/**"], bans });
    assert.equal(bad.class, "defect");
    assert.match(bad.tail, /adds no runtime code[\s\S]*Runtime paths: apps\/\*\*, migrations\/\*\*/);
    r.change({ "apps/api/src/leads/route.ts": "export function GET() { return Response.json([]); }\n" });
    assert.equal(runtimeChange(r.dir, "main", { scopeGlobs: [], bans }).class, "passed");
  } finally {
    r.done();
  }
});

test("a stream scoped to an acceptance test must add the runtime code that test proves", async () => {
  const { runtimeChange } = await import("../src/policy.mjs");
  const r = repo({ "README.md": "x\n" });
  const scope = [
    "apps/client/src/ws38-client/**",
    "apps/api/src/ws38-client/**",
    "apps/api/test/m0/invitations.acceptance.test.ts",
  ];
  try {
    r.change({ "apps/client/src/ws38-client/acceptInvitation.ts": "export const accept = () => fetch('/v1/client/invitations/accept');\n" });
    const bad = runtimeChange(r.dir, "main", { scopeGlobs: scope });
    assert.equal(bad.class, "defect");
    assert.match(bad.tail, /apps\/api\/src/);
    r.change({ "apps/api/src/ws38-client/accept.ts": "export const accept = () => true;\n" });
    assert.equal(runtimeChange(r.dir, "main", { scopeGlobs: scope }).class, "passed");
  } finally {
    r.done();
  }
});

test("runtime streams without a repo rule use their own scope; tests alone do not count", async () => {
  const { runtimeChange } = await import("../src/policy.mjs");
  const r = repo({ "README.md": "x\n" });
  const scope = ["apps/api/src/leads/**", "apps/api/test/leads/**"];
  try {
    r.change({ "apps/api/test/leads/list.test.ts": "test('x', () => {});\n" });
    assert.equal(runtimeChange(r.dir, "main", { scopeGlobs: scope }).class, "defect");
    r.change({ "apps/api/src/leads/list.ts": "export const list = () => [];\n" });
    assert.equal(runtimeChange(r.dir, "main", { scopeGlobs: scope }).class, "passed");
    assert.equal(runtimeChange(r.dir, "main", { scopeGlobs: [] }), null, "no paths known: no rule");
  } finally {
    r.done();
  }
});

test("the gate runs the runtime rule only for runtime streams", async () => {
  const r = repo({ "README.md": "x\n" });
  try {
    r.change({ "docs/notes.md": "only docs\n" });
    assert.equal((await runVerification(r.dir)).status, "not_configured", "non-runtime stream: unchanged behavior");
    const v = await runVerification(r.dir, { runtimeScope: ["apps/**"] });
    assert.equal(v.status, "failed");
    assert.deepEqual(v.results.map((x) => [x.name, x.class]), [["runtime-change", "defect"]]);
  } finally {
    r.done();
  }
});

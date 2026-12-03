import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, segmentDigest } from "../src/index.mjs";
import { sha256Hex, planDigest } from "@seos/execution-contracts";

test("E21: stable prefix excludes volatile run metadata", () => {
  const digest = planDigest({ objective: "x", workstreams: [{ key: "A" }] });
  const m = buildManifest({
    orgId: "org",
    repoId: "repo",
    baseCommit: "abc123",
    planDigest: digest,
    roleVersion: "backend@1",
    segments: [
      { kind: "S0", content: "safety policy" },
      { kind: "S1", content: "repo guide" },
      { kind: "S3", content: "assignment" },
      { kind: "D3", content: "next action now" },
    ],
    createdAt: "2026-12-01T00:00:00Z",
  });
  const stable = m.segments.filter((s) => s.kind.startsWith("S"));
  const volatile = m.segments.filter((s) => s.kind.startsWith("D"));
  assert.ok(stable.every((s) => s.visibility === "stable"));
  assert.ok(volatile.every((s) => s.visibility === "volatile"));
  assert.equal(m.segments.map((s) => s.kind).join(","), "S0,S1,S3,D3");
});

test("E22: mandatory safety segment retained when budget tight", () => {
  const digest = sha256Hex("plan");
  const m = buildManifest({
    orgId: "org",
    repoId: "repo",
    baseCommit: "abc",
    planDigest: digest,
    roleVersion: "backend@1",
    segments: [
      { kind: "S0", content: "MUST: never merge", tokenEstimate: 500 },
      { kind: "D1", content: "huge evidence".repeat(100), tokenEstimate: 20000 },
    ],
    createdAt: "2026-12-01T00:00:00Z",
  });
  assert.equal(m.segments[0].kind, "S0");
  assert.equal(m.segments[0].digest, segmentDigest("MUST: never merge"));
});

test("E24: cold rehydration uses plan digest + base commit", () => {
  const plan = { objective: "cold", workstreams: [{ key: "A" }] };
  const digest = planDigest(plan);
  const a = buildManifest({
    orgId: "org",
    repoId: "repo",
    baseCommit: "deadbeef",
    planDigest: digest,
    roleVersion: "r1",
    segments: [{ kind: "S3", content: "assignment" }],
    createdAt: "2026-12-01T00:00:00Z",
  });
  const b = buildManifest({
    orgId: "org",
    repoId: "repo",
    baseCommit: "deadbeef",
    planDigest: digest,
    roleVersion: "r1",
    segments: [{ kind: "S3", content: "assignment" }],
    createdAt: "2026-12-01T00:00:00Z",
  });
  assert.equal(a.manifestDigest, b.manifestDigest);
  assert.equal(a.baseCommit, "deadbeef");
  assert.equal(a.planDigest, digest);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, segmentDigest } from "../src/index.mjs";
import { sha256Hex } from "@seos/execution-contracts";

test("manifest digests are deterministic", () => {
  const planDigest = sha256Hex("plan");
  const a = buildManifest({
    orgId: "org",
    repoId: "repo",
    baseCommit: "abc",
    planDigest,
    roleVersion: "backend@1",
    segments: [
      { kind: "S0", content: "policy" },
      { kind: "S3", content: "assignment" },
      { kind: "D3", content: "next" },
    ],
    createdAt: "2026-12-01T00:00:00Z",
  });
  const b = buildManifest({
    orgId: "org",
    repoId: "repo",
    baseCommit: "abc",
    planDigest,
    roleVersion: "backend@1",
    segments: [
      { kind: "D3", content: "next" },
      { kind: "S0", content: "policy" },
      { kind: "S3", content: "assignment" },
    ],
    createdAt: "2026-12-01T00:00:00Z",
  });
  assert.equal(a.manifestDigest, b.manifestDigest);
  assert.equal(a.segments[0].kind, "S0");
  assert.equal(a.segments[0].digest, segmentDigest("policy"));
});

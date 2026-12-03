import {
  sha256Hex,
  canonicalJson,
  composeManifestDigest,
  validateContextManifest,
} from "@seos/execution-contracts";

const SEGMENT_ORDER = ["S0", "S1", "S2", "S3", "D1", "D2", "D3"];

export function buildManifest({
  orgId,
  repoId,
  baseCommit,
  planDigest,
  roleVersion,
  policyVersion = "2026-12-01.proposed",
  templateVersion = "seos-v2",
  toolsetDigest,
  segments,
  sourceRefs = [],
  createdAt = new Date().toISOString(),
}) {
  const ordered = [...segments].sort(
    (a, b) => SEGMENT_ORDER.indexOf(a.kind) - SEGMENT_ORDER.indexOf(b.kind)
  );
  const body = {
    schemaVersion: 1,
    orgId,
    repoId,
    baseCommit,
    planDigest,
    roleVersion,
    policyVersion,
    templateVersion,
    toolsetDigest: toolsetDigest || sha256Hex("default-toolset"),
    segments: ordered.map((s) => ({
      kind: s.kind,
      visibility: s.visibility || (s.kind.startsWith("S") ? "stable" : "volatile"),
      contentRef: s.contentRef || `inline:${s.kind}`,
      digest: s.digest || sha256Hex(s.content || ""),
      byteSize: s.byteSize ?? Buffer.byteLength(s.content || "", "utf8"),
      tokenEstimate: s.tokenEstimate ?? null,
      tokenizerId: s.tokenizerId ?? null,
    })),
    sourceRefs,
    createdAt,
  };
  const manifestDigest = composeManifestDigest({
    ...body,
    createdAt: undefined,
    manifestDigest: undefined,
  });
  const manifest = { ...body, manifestDigest };
  validateContextManifest(manifest);
  return manifest;
}

export function segmentDigest(content) {
  return sha256Hex(typeof content === "string" ? content : canonicalJson(content));
}

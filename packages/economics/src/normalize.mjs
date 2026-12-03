/**
 * Normalize synthetic usage vectors from docs/specs/seos-v2/fixtures/usage-cases.json
 */
export function normalizeUsageCase(raw) {
  if (raw.snapshots) {
    return normalizeCumulative(raw.snapshots);
  }
  if (raw.observations && raw.sameRequestId) {
    const totals = raw.observations.map((o) => o.inputTotal).filter((n) => n != null);
    const unique = [...new Set(totals)];
    return {
      inputTotal: unique[0] ?? null,
      sources: raw.observations.map((o) => o.source),
      deduped: unique.length === 1,
    };
  }

  const uncached = raw.uncached ?? null;
  const read = raw.read ?? null;
  const write = raw.write ?? null;
  const output = raw.output ?? null;
  const reasoningSubset = raw.reasoningSubset ?? null;

  let inputTotal = raw.inputTotal ?? null;
  if (inputTotal == null && uncached != null && read != null) {
    const writeSum = sumWrites(write);
    inputTotal = uncached + read + (writeSum || 0);
  }

  let derivedUncached = uncached;
  if (derivedUncached == null && inputTotal != null && read != null) {
    derivedUncached = Math.max(0, inputTotal - read);
  }

  const writeSum = sumWrites(write);
  const total =
    inputTotal != null && output != null
      ? inputTotal + output
      : inputTotal != null
        ? inputTotal
        : null;

  const inputHit =
    inputTotal != null && read != null && inputTotal > 0 ? read / inputTotal : null;

  return {
    inputTotal,
    uncachedInput: derivedUncached,
    cacheRead: read,
    cacheWriteByTtl: write,
    cacheWriteTotal: writeSum,
    output,
    reasoningSubset,
    total,
    inputHit: read === null || write === null ? null : inputHit,
  };
}

function sumWrites(write) {
  if (write == null) return null;
  if (typeof write !== "object") return null;
  return Object.values(write).reduce((a, b) => a + Number(b || 0), 0);
}

function normalizeCumulative(snapshots) {
  const bySeq = new Map();
  let last = null;

  for (const snap of snapshots) {
    const prev = bySeq.get(snap.sequence);
    if (prev && prev.inputTotal === snap.inputTotal) {
      continue; // exact duplicate
    }
    if (last && snap.inputTotal < last.inputTotal && snap.sequence > last.sequence) {
      return {
        status: "reconciliation_required",
        inputTotal: last.inputTotal,
        dedupedEvents: bySeq.size,
      };
    }
    bySeq.set(snap.sequence, snap);
    last = snap;
  }

  const ordered = [...bySeq.entries()].sort((a, b) => a[0] - b[0]);
  const tip = ordered[ordered.length - 1]?.[1];
  return {
    inputTotal: tip?.inputTotal ?? null,
    dedupedEvents: bySeq.size,
    status: "ok",
  };
}

export function evaluateUsageFixtureCase(c) {
  const got = normalizeUsageCase(c.raw);
  const exp = c.expected;
  const checks = [];
  for (const [k, v] of Object.entries(exp)) {
    checks.push({ key: k, expected: v, actual: got[k], ok: Object.is(got[k], v) || got[k] === v });
  }
  return { id: c.id, got, expected: exp, pass: checks.every((c) => c.ok), checks };
}

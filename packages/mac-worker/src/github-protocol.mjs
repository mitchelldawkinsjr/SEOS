/**
 * L&O #2-style GitHub protocol for Mac/VPS workers.
 * Uses `gh` CLI when available; never edits another workstream's branch.
 */
import { spawnSync } from "node:child_process";
import { proofMarkdown } from "./proof.mjs";

function gh(args, { cwd } = {}) {
  const r = spawnSync("gh", args, {
    cwd,
    encoding: "utf8",
    env: process.env,
  });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: (r.stdout || "").trim(),
    stderr: (r.stderr || "").trim(),
  };
}

/** Open PR whose body carries this workstream's marker (agent opened it on its own branch). */
export function findMarkerPullRequest(repoFullName, workstreamId, { run = gh } = {}) {
  if (!repoFullName || !workstreamId) return null;
  const r = run([
    "pr", "list", "--repo", repoFullName, "--state", "open",
    "--search", `"seos:workstream:${workstreamId}" in:body`,
    "--json", "url,headRefName", "--limit", "5",
  ]);
  if (!r.ok) return null;
  try {
    const hit = JSON.parse(r.stdout || "[]")[0];
    return hit?.url ? { url: hit.url, branch: hit.headRefName || null } : null;
  } catch {
    return null;
  }
}

/** Query the exact worker branch without relying on GitHub search indexing.
 * A merged PR bearing this stream's exact marker is terminal, even if the
 * control plane has not yet consumed its webhook. Never overwrite that branch.
 */
export function checkMergedWorkstreamPr({ repoFullName, branch, workstreamId, run = gh } = {}) {
  if (!repoFullName || !branch || !workstreamId) return { ok: false, error: "missing_args" };
  const r = run(["pr", "list", "--repo", repoFullName, "--head", branch, "--state", "merged",
    "--json", "url,body,headRefName", "--limit", "100"]);
  if (!r.ok) return { ok: false, error: r.stderr || "merged_pr_lookup_failed" };
  try {
    const marker = "seos:workstream:" + workstreamId;
    const prs = JSON.parse(r.stdout || "[]");
    if (!Array.isArray(prs)) return { ok: false, error: "invalid_pr_list" };
    const hit = prs.find(pr => pr.headRefName === branch &&
      String(pr.body || "").split(/\s+/).includes(marker) && pr.url);
    return { ok: true, merged: Boolean(hit), prRef: hit?.url || null };
  } catch {
    return { ok: false, error: "invalid_pr_list" };
  }
}

export function parseRepoRef(ref) {
  const m = String(ref || "").match(/^([^/]+)\/([^/#]+)/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], full: `${m[1]}/${m[2]}` };
}

/**
 * Human + machine model tag for issue/PR comments.
 * Prefer actual result.model, else matrix intent.label (+ provider), else model.
 */
export function resolveModelLabel({ intent = null, result = null, model = null } = {}) {
  const actual =
    result?.model != null && String(result.model).trim()
      ? String(result.model).trim()
      : model != null && String(model).trim()
        ? String(model).trim()
        : null;
  if (actual) {
    const short = actual.includes("/") ? actual.split("/").pop() : actual;
    return short;
  }
  const label =
    intent?.label != null && String(intent.label).trim()
      ? String(intent.label).trim()
      : null;
  const provider =
    intent?.provider != null && String(intent.provider).trim()
      ? String(intent.provider).trim()
      : null;
  if (label && provider) return `${label} · ${provider}`;
  return label || provider || null;
}

function modelLines(model) {
  if (!model) return [];
  return [`Model: \`${model}\``, `<!-- seos:model:${model} -->`];
}

export function buildClaimCommentBody({
  key,
  role,
  branch,
  host = "mac",
  childRef = null,
  model = null,
  intent = null,
  result = null,
} = {}) {
  const resolved = resolveModelLabel({ intent, result, model });
  const tag = role === "reviewer" ? `[REVIEW-${key}]` : `[${key}]`;
  return [
    `${tag} Starting on **${host}**`,
    ...modelLines(resolved),
    branch ? `Branch: \`${branch}\`` : null,
    childRef ? `Work thread: ${childRef}` : null,
    "",
    "<!-- seos:event:claim -->",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Collect commit/file/test signals for PR + work-thread descriptions.
 * Pure when `git` is injected; defaults to a local git spawn in cwd.
 */
export function summarizeBranchChanges({
  cwd = null,
  base = "main",
  intent = null,
  result = null,
  git = null,
} = {}) {
  const runGit =
    git ||
    ((args) => {
      if (!cwd) return null;
      const r = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
      return r.status === 0 ? String(r.stdout || "").trim() : null;
    });

  const baseRef = (() => {
    if (!cwd && !git) return base;
    if (runGit(["rev-parse", "--verify", "--quiet", `origin/${base}`]) != null) {
      return `origin/${base}`;
    }
    return base;
  })();

  const commitsRaw = runGit(["log", "--oneline", "--no-merges", `${baseRef}..HEAD`]) || "";
  const commits = commitsRaw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 12);

  const namesRaw = runGit(["diff", "--name-only", `${baseRef}...HEAD`]) || "";
  const files = namesRaw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const stat = runGit(["diff", "--shortstat", `${baseRef}...HEAD`]) || "";

  const testFiles = files.filter((f) =>
    /(^|\/)(test|tests|__tests__|spec)s?\//i.test(f) ||
    /\.(test|spec)\.[a-z0-9]+$/i.test(f) ||
    /(^|\/)(e2e|fixtures)\//i.test(f),
  );
  const coverageFiles = files.filter((f) =>
    /coverage|lcov|\.nyc_output|c8|istanbul/i.test(f),
  );
  const docFiles = files.filter((f) => /\.(md|mdx)$/i.test(f) || /(^|\/)docs\//i.test(f));
  const featureFiles = files.filter(
    (f) => !testFiles.includes(f) && !coverageFiles.includes(f) && !docFiles.includes(f),
  );

  const task =
    (intent?.task && String(intent.task).trim()) ||
    (intent?.title && String(intent.title).trim()) ||
    null;
  const agentSummary =
    (result?.summary && String(result.summary).trim()) ||
    (result?.message && result.ok !== false ? String(result.message).trim() : null) ||
    null;

  return {
    baseRef,
    commits,
    files,
    featureFiles,
    testFiles,
    coverageFiles,
    docFiles,
    stat: stat || null,
    task,
    agentSummary,
    hasTests: testFiles.length > 0,
    hasCoverageArtifacts: coverageFiles.length > 0,
  };
}

function bulletList(items, limit = 12) {
  return items.slice(0, limit).map((x) => `- \`${x}\``);
}

export function formatChangeDescription(summary = {}) {
  const {
    task = null,
    agentSummary = null,
    commits = [],
    featureFiles = [],
    testFiles = [],
    coverageFiles = [],
    docFiles = [],
    files = [],
    stat = null,
    hasTests = false,
    hasCoverageArtifacts = false,
  } = summary;

  const sections = [];

  sections.push("## Summary");
  if (agentSummary) {
    sections.push(agentSummary.slice(0, 2000));
  } else if (task) {
    sections.push(task.slice(0, 900));
  } else if (commits[0]) {
    sections.push(commits[0].replace(/^[a-f0-9]+\s+/i, ""));
  } else {
    sections.push("Agent landed branch changes for this workstream.");
  }
  if (stat) sections.push(`\n_${stat}_`);

  if (featureFiles.length || (files.length && !featureFiles.length)) {
    sections.push("", "## What changed");
    sections.push(...bulletList(featureFiles.length ? featureFiles : files));
    const shown = featureFiles.length ? featureFiles.length : Math.min(files.length, 12);
    const total = featureFiles.length || files.length;
    if (total > shown) sections.push(`- …and ${total - shown} more`);
  }

  if (docFiles.length) {
    sections.push("", "## Docs");
    sections.push(...bulletList(docFiles, 8));
  }

  sections.push("", "## Tests");
  if (hasTests) {
    sections.push("Test / fixture files included in this PR:");
    sections.push(...bulletList(testFiles, 10));
  } else {
    sections.push(
      "No dedicated test/fixture files in this diff. Reviewer should confirm coverage against the workstream acceptance criteria.",
    );
  }
  if (hasCoverageArtifacts) {
    sections.push("", "Coverage artifacts touched:");
    sections.push(...bulletList(coverageFiles, 6));
  } else if (hasTests) {
    sections.push("", "Coverage report artifacts: not included in this diff.");
  }

  if (commits.length) {
    sections.push("", "## Commits");
    sections.push(...commits.map((c) => `- ${c}`));
  }

  return sections.join("\n");
}

export function buildDraftPrBody({
  key,
  workstreamId,
  childRef = null,
  hubRef = null,
  model = null,
  intent = null,
  result = null,
  changeSummary = null,
  cwd = null,
  base = "main",
} = {}) {
  const resolved = resolveModelLabel({ intent, result, model });
  const summary =
    changeSummary ||
    summarizeBranchChanges({ cwd, base, intent, result });
  const narrative = formatChangeDescription(summary);

  return [
    `SEOS workstream \`${key || ""}\``,
    resolved ? `Model: \`${resolved}\`` : null,
    "",
    narrative,
    // Reviewers judge the proof first: gate results, acceptance checks, screenshots.
    result?.verification ? `\n${proofMarkdown(result.verification, intent?.repo || null)}` : null,
    "",
    "---",
    `seos:workstream:${workstreamId}`,
    resolved ? `seos:model:${resolved}` : null,
    childRef ? `Work thread: ${childRef}` : null,
    hubRef ? `Hub: ${hubRef}` : null,
    "",
    "Draft until independent review marks ready-for-review.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Comment hub + child when claiming / starting work.
 */
export function commentClaim({
  hubRef,
  childRef,
  key,
  role,
  branch,
  host = "mac",
  model = null,
  intent = null,
  result = null,
}) {
  const body = buildClaimCommentBody({
    key,
    role,
    branch,
    host,
    childRef,
    model,
    intent,
    result,
  });
  const out = [];
  if (hubRef) out.push({ target: hubRef, ...ghIssueComment(hubRef, body) });
  if (childRef) out.push({ target: childRef, ...ghIssueComment(childRef, body) });
  return out;
}

function ghIssueComment(ref, body) {
  const m = String(ref).match(/^([^/]+)\/([^#]+)#(\d+)$/);
  if (!m) return { ok: false, error: "bad_ref" };
  const r = gh([
    "issue",
    "comment",
    m[3],
    "--repo",
    `${m[1]}/${m[2]}`,
    "--body",
    body,
  ]);
  return r;
}

/**
 * Open or reuse a draft PR with seos:workstream marker.
 */
export function ensureDraftPullRequest({
  repoFullName,
  branch,
  base = "main",
  workstreamId,
  key,
  childRef,
  hubRef,
  title,
  cwd,
  model = null,
  intent = null,
  result = null,
  changeSummary = null,
}) {
  if (!repoFullName || !branch || !workstreamId) {
    return { ok: false, error: "missing_args" };
  }
  const summary =
    changeSummary ||
    summarizeBranchChanges({ cwd, base, intent, result });
  const body = buildDraftPrBody({
    key,
    workstreamId,
    childRef,
    hubRef,
    model,
    intent,
    result,
    changeSummary: summary,
    cwd,
    base,
  });

  const existing = gh(
    [
      "pr",
      "list",
      "--repo",
      repoFullName,
      "--head",
      branch,
      "--json",
      "number,url,isDraft",
      "--limit",
      "1",
    ],
    { cwd }
  );
  if (existing.ok && existing.stdout) {
    try {
      const arr = JSON.parse(existing.stdout);
      if (arr[0]?.url) {
        // Refresh description so reopen/reuse still carries what changed.
        gh(
          ["pr", "edit", String(arr[0].number), "--repo", repoFullName, "--body", body],
          { cwd },
        );
        return {
          ok: true,
          reused: true,
          url: arr[0].url,
          number: arr[0].number,
          draft: arr[0].isDraft !== false,
          changeSummary: summary,
        };
      }
    } catch {
      /* create new */
    }
  }

  const created = gh(
    [
      "pr",
      "create",
      "--repo",
      repoFullName,
      "--base",
      base,
      "--head",
      branch,
      "--title",
      title || `SEOS ${key || workstreamId}`,
      "--body",
      body,
      "--draft",
    ],
    { cwd }
  );
  if (!created.ok) {
    return { ok: false, error: created.stderr || created.stdout, status: created.status };
  }
  const url = created.stdout.split("\n").filter(Boolean).pop();
  return { ok: true, reused: false, url, draft: true, changeSummary: summary };
}

/**
 * After implementer success: draft PR + hub/child comments with change narrative.
 */
export function publishImplementerHandoff(ctx) {
  const changeSummary =
    ctx.changeSummary ||
    summarizeBranchChanges({
      cwd: ctx.cwd,
      base: ctx.base || "main",
      intent: ctx.intent,
      result: ctx.result,
    });
  const pr = ensureDraftPullRequest({ ...ctx, changeSummary });
  if (!pr.ok) return { pr };
  const resolved = resolveModelLabel(ctx);
  const tag = `[${ctx.key}]`;
  const narrative = formatChangeDescription(changeSummary);
  const hubMsg = [
    `${tag} Draft PR ${pr.reused ? "updated" : "opened"}: ${pr.url}`,
    ...modelLines(resolved),
    "",
    narrative.slice(0, 3500),
    "",
    `seos:workstream:${ctx.workstreamId}`,
    "<!-- seos:event:draft_pr -->",
  ]
    .filter(Boolean)
    .join("\n");
  // Hub stays short; work thread gets the full change write-up.
  const shortHub = [
    `${tag} Draft PR ${pr.reused ? "updated" : "opened"}: ${pr.url}`,
    ...modelLines(resolved),
    changeSummary.stat ? `Diff: ${changeSummary.stat}` : null,
    changeSummary.hasTests
      ? `Tests: ${changeSummary.testFiles.length} file(s) in diff`
      : "Tests: no test files in this diff",
    `Work thread: ${ctx.childRef || "n/a"}`,
    `seos:workstream:${ctx.workstreamId}`,
    "<!-- seos:event:draft_pr -->",
  ]
    .filter(Boolean)
    .join("\n");
  if (ctx.hubRef) ghIssueComment(ctx.hubRef, shortHub);
  if (ctx.childRef) ghIssueComment(ctx.childRef, hubMsg);
  return { pr, model: resolved, changeSummary };
}

const CLOSED_FINDING_STATUSES = new Set(["verified", "invalidated", "deferred"]);

export function buildReviewCommentBody({
  verdict, summary, findings = [], headSha, key, model = null, intent = null, result = null,
} = {}) {
  const approved = verdict === "approve";
  const resolved = resolveModelLabel({ intent, result, model });
  const open = findings.filter((finding) => finding.blocking !== false && !CLOSED_FINDING_STATUSES.has(finding.status));
  const closed = findings.filter((finding) => !open.includes(finding));
  const lineFor = (finding) =>
    `- ${finding.id ? `**${finding.id}** ` : ""}${finding.severity ? `[${finding.severity}] ` : ""}${finding.path ? `\`${finding.path}${finding.line ? `:${finding.line}` : ""}\` ` : ""}${finding.issue}`;
  return [
    `### SEOS review${key ? ` [${key}]` : ""} — ${approved ? "APPROVED" : "CHANGES REQUESTED"}`,
    "",
    resolved ? `Model: \`${resolved}\`` : null,
    headSha ? `Reviewed commit: \`${headSha}\`` : null,
    "",
    summary || null,
    open.length ? "\n**Open blockers**" : null,
    ...open.flatMap((finding) => [
      lineFor(finding),
      finding.fix ? `  Expected fix — ${finding.fix}` : null,
      finding.verification ? `  Verification — ${finding.verification}` : null,
    ]),
    closed.length ? "\n**Other findings**" : null,
    ...closed.map((finding) => `${lineFor(finding)} (${finding.status || "non-blocking"})`),
    approved ? null : "\nThe SEOS activity log records whether a repair was scheduled or the workstream needs owner action.",
    "",
    resolved ? `<!-- seos:model:${resolved} -->` : null,
    `<!-- seos:review:${verdict}:${headSha || ""} -->`,
  ].filter((line) => line !== null).join("\n");
}

/**
 * GitHub disallows approval from the PR author. Publish the review as a
 * comment and take an approved PR out of draft.
 */
export function publishReview({ prRef, cwd, ...review }) {
  if (!prRef) return { ok: false, error: "missing_pr" };
  const approved = review.verdict === "approve";
  const body = buildReviewCommentBody(review);
  const commented = gh(["pr", "review", prRef, "--comment", "--body", body], { cwd });
  const readied = approved ? gh(["pr", "ready", prRef], { cwd }) : null;
  return {
    ok: commented.ok && (readied ? readied.ok : true),
    commented: commented.ok,
    readied: readied ? readied.ok : null,
    error: !commented.ok ? commented.stderr : readied && !readied.ok ? readied.stderr : undefined,
  };
}

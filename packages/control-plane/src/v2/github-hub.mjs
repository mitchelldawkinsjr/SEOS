/**
 * L&O #2-style hub: parent epic issue is the status hub; child issues are work threads.
 */

export function buildAgentTableMarkdown(workstreams = [], { milestone = null } = {}) {
  const rows = workstreams
    .map((w) => {
      const tag = w.role === "reviewer" ? `[REVIEW-${w.reviewsKey || w.key}]` : `[${w.key}]`;
      const runner =
        w.role === "reviewer"
          ? "Mac or VPS (review)"
          : "Mac (heavy CLI) / VPS when capable";
      const child = w.githubIssueUrl || w.githubIssueRef || "_pending_";
      const pr = w.prRef || "_pending_";
      return `| ${tag} | ${w.role} | ${w.title.replace(/\|/g, "/")} | ${runner} | ${child} | ${pr} |`;
    })
    .join("\n");
  return [
    `## SEOS agent coordination — ${milestone || "active plan"}`,
    "",
    "**Post cross-agent updates on this hub.** Work-specific discussion stays on the child issue/PR.",
    "",
    "| Agent tag | Role | Owns | Runner | Work thread | PR |",
    "| --- | --- | --- | --- | --- | --- |",
    rows || "| _none_ | — | — | — | — | — |",
    "",
    "**Required updates:** When starting a branch, opening a PR, completing CI, hitting a blocker, or changing a merge prerequisite, comment here with your tag and link the child issue/PR. Do not post secrets. Do not edit another agent's branch.",
    "",
  ].join("\n");
}

export function buildChildIssueBody({
  epicTitle,
  hubRef,
  workstream,
  planDigest,
  milestone,
}) {
  return [
    `## Work thread — ${workstream.key}`,
    "",
    `- **Epic:** ${epicTitle}`,
    `- **Hub:** ${hubRef}`,
    `- **Milestone:** ${milestone || "—"}`,
    `- **Role:** ${workstream.role}`,
    `- **SEOS workstream:** \`seos:workstream:${workstream.id}\``,
    `- **Plan digest:** \`${planDigest || "—"}\``,
    "",
    "### Scope",
    "```",
    ...(workstream.scopeGlobs || []).map((g) => g),
    "```",
    "",
    workstream.reviewsKey
      ? `Reviews implementer stream **${workstream.reviewsKey}**.`
      : "Implement against this scope; open a draft PR with `seos:workstream:" +
        workstream.id +
        "` in the body.",
    "",
    "Deep discussion stays here. Post tagged rollups on the hub.",
  ].join("\n");
}

/**
 * Create child issues + hub comment/table after plan approve.
 */
export async function provisionHubAfterApprove({
  github,
  epic,
  workstreams,
  plan,
  milestone,
}) {
  const hubRef = epic.githubIssueRef || epic.github_issue_ref;
  if (!hubRef || typeof github.createChildIssue !== "function") {
    return { ok: false, code: "no_hub", children: [] };
  }

  const children = [];
  for (const ws of workstreams) {
    if (["merged", "completed", "cancelled"].includes(ws.state || ws.status)) {
      continue;
    }
    // Only provision streams from this plan revision (awaiting→ready/blocked)
    if (ws.githubIssueRef || ws.github_issue_ref) {
      children.push({
        workstreamId: ws.id,
        githubIssueRef: ws.githubIssueRef || ws.github_issue_ref,
        githubIssueUrl: ws.githubIssueUrl || ws.github_issue_url,
        skipped: true,
      });
      continue;
    }
    const created = await github.createChildIssue({
      parentRef: hubRef,
      title: `[${ws.key}] ${ws.title}`.slice(0, 200),
      body: buildChildIssueBody({
        epicTitle: epic.title,
        hubRef,
        workstream: ws,
        planDigest: plan?.digest,
        milestone,
      }),
      labels: [
        "seos:workstream",
        ws.role === "reviewer" ? "seos:review" : "seos:implement",
      ],
    });
    if (!created.ok) {
      children.push({ workstreamId: ws.id, ok: false, error: created });
      continue;
    }
    children.push({
      workstreamId: ws.id,
      ok: true,
      githubIssueRef: created.issue.githubIssueRef,
      githubIssueUrl: created.issue.url,
      key: ws.key,
      role: ws.role,
      title: ws.title,
      reviewsKey: ws.reviewsKey || null,
      prRef: null,
    });
  }

  const tableWs = children
    .filter((c) => c.ok || c.skipped)
    .map((c) => {
      const src = workstreams.find((w) => w.id === c.workstreamId) || {};
      return {
        key: c.key || src.key,
        role: c.role || src.role,
        title: c.title || src.title,
        reviewsKey: c.reviewsKey || src.reviewsKey,
        githubIssueRef: c.githubIssueRef,
        githubIssueUrl: c.githubIssueUrl,
        prRef: src.prRef || null,
      };
    });

  const table = buildAgentTableMarkdown(tableWs, { milestone });
  const commentBody = [
    table,
    `<!-- seos:event:hub_table_${plan?.digest || "plan"} -->`,
  ].join("\n");

  if (typeof github.publishEpicComment === "function") {
    await github.publishEpicComment({
      githubIssueRef: hubRef,
      body: commentBody,
      dedupeKey: `hub_table:${plan?.digest || epic.id}`,
    });
  }

  return { ok: true, hubRef, children, table };
}

export function runnerHintForRole(role) {
  if (role === "reviewer") return "any";
  return "mac"; // heavy CLI default
}

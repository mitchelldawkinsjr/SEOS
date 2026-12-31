import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Mock GitHub adapter (tests / no-token mode).
 */
export function createMockGithubAdapter() {
  const comments = [];
  const receipts = new Set();
  /** @type {Map<string, object>} */
  const projectItems = new Map();
  let projectItemSeq = 0;
  const pullRequests = new Map();
  const branchStates = new Map();
  const comparisons = new Map();
  let draftNumber = 2000;
  const markerPullRequests = new Map();
  const issues = new Map();
  const statusWrites = [];

  return {
    name: "github-mock",
    projectConfigured: true,
    async publishEpicComment({ epicRef, body, dedupeKey }) {
      if (receipts.has(dedupeKey)) {
        return { ok: true, duplicate: true };
      }
      receipts.add(dedupeKey);
      const comment = {
        id: `comment_${comments.length + 1}`,
        epicRef,
        body,
        createdAt: new Date().toISOString(),
      };
      comments.push(comment);
      return { ok: true, comment, duplicate: false };
    },
    async verifyHumanApproval({ actor, roles = [] }) {
      if (!actor || String(actor).startsWith("agent")) {
        return { ok: false, code: "unauthorized" };
      }
      if (roles.length && !roles.includes("owner") && !roles.includes("maintainer")) {
        return { ok: false, code: "unauthorized" };
      }
      return { ok: true };
    },
    listComments() {
      return [...comments];
    },
    async getProject() {
      return {
        ok: true,
        project: {
          id: "PVT_mock",
          number: 3,
          title: "SEOS V2 (mock)",
          url: "https://github.com/users/mock/projects/3",
          fields: {
            "SEOS Gate": { id: "f_gate", type: "SINGLE_SELECT", options: ["Draft", "Ready", "Blocked"] },
            "SEOS Job": { id: "f_job", type: "TEXT" },
            Approval: { id: "f_approval", type: "SINGLE_SELECT", options: ["none", "pending", "approved"] },
          },
        },
        fetchedAt: new Date().toISOString(),
      };
    },
    async syncEpicToProject({
      epicId,
      githubIssueRef,
      gate = "Draft",
      approval = "none",
      model = null,
      budget = null,
      priority = null,
      role = null,
      risk = null,
    } = {}) {
      if (!githubIssueRef) {
        return { ok: false, code: "missing_issue_ref", message: "githubIssueRef required" };
      }
      const existing = [...projectItems.values()].find((i) => i.githubIssueRef === githubIssueRef);
      const id = existing?.id || `PVTI_mock_${++projectItemSeq}`;
      const item = {
        id,
        githubIssueRef,
        epicId: epicId || null,
        title: githubIssueRef,
        seosGate: gate,
        approval,
        model,
        budget,
        priority,
        role,
        risk,
        seosJob: epicId || null,
        updatedAt: new Date().toISOString(),
      };
      projectItems.set(id, item);
      return { ok: true, item, created: !existing, fetchedAt: item.updatedAt };
    },
    async setIssueStatus({ githubIssueRef, status } = {}) {
      if (!githubIssueRef) return { ok: false, code: "missing_issue_ref" };
      const existing = [...projectItems.values()].find((i) => i.githubIssueRef === githubIssueRef);
      const id = existing?.id || `PVTI_mock_${++projectItemSeq}`;
      projectItems.set(id, { ...(existing || { id, githubIssueRef }), status, updatedAt: new Date().toISOString() });
      statusWrites.push({ githubIssueRef, status });
      return { ok: true, itemId: id, created: !existing, status };
    },
    async getPullRequestState(prRef) {
      return { ok: true, state: "open", merged: false, ...(pullRequests.get(prRef) || {}) };
    },
    async getBranchState(repo, branch) {
      return branchStates.get(repo + "|" + branch) || { ok: true, exists: false };
    },
    setBranchState(repo, branch, state) { branchStates.set(repo + "|" + branch, state); },
    async compareImprovementCommits(repo, base, head) {
      return comparisons.get(repo+"|"+base+"|"+head) || { ok: false };
    },
    setImprovementComparison(repo, base, head, comparison) { comparisons.set(repo+"|"+base+"|"+head, comparison); },
    async findWorkstreamPullRequest({ workstreamId } = {}) {
      return { ok: true, pr: markerPullRequests.get(workstreamId) || null };
    },
    setWorkstreamPullRequest(workstreamId, pr) {
      markerPullRequests.set(workstreamId, pr);
    },
    /** Test helpers. */
    setPullRequestState(prRef, state) {
      pullRequests.set(prRef, state);
    },
    statusWrites,
    async listProjectItems() {
      return {
        ok: true,
        items: [...projectItems.values()],
        fetchedAt: new Date().toISOString(),
      };
    },
    async reconcileProject() {
      const { items, fetchedAt } = await this.listProjectItems();
      const schedulingRequests = items
        .filter((i) => i.seosGate === "Ready")
        .map((i) => ({
          itemId: i.id,
          githubIssueRef: i.githubIssueRef,
          epicId: i.epicId || i.seosJob || null,
          intent: "schedule",
          // Board Ready is intent only — never plan/spend authority.
          authorizesApproval: false,
        }));
      return {
        ok: true,
        schedulingRequests,
        items,
        fetchedAt,
        note: "Ready requests scheduling only; SEOS DB remains authority",
      };
    },
    async createChildIssue({
      parentRef,
      title,
      body,
      labels = ["seos:workstream"],
    } = {}) {
      const parent = parseIssueRef(null, parentRef);
      if (!parent) {
        return { ok: false, code: "missing_parent", message: "parentRef required" };
      }
      const n = comments.length + 1000;
      const ref = `${parent.owner}/${parent.repo}#${n}`;
      return {
        ok: true,
        issue: {
          number: n,
          title,
          body,
          labels,
          githubIssueRef: ref,
          url: `https://github.com/${parent.owner}/${parent.repo}/issues/${n}`,
          parentRef,
        },
      };
    },
    async getIssue({ githubIssueRef } = {}) {
      const hit = issues.get(githubIssueRef);
      return hit ? { ok: true, githubIssueRef, ...hit } : { ok: false, code: "not_found" };
    },
    setIssue(githubIssueRef, issue) {
      issues.set(githubIssueRef, issue);
    },
    async updateIssueBody({ githubIssueRef, body }) {
      if (!githubIssueRef) return { ok: false, code: "missing_ref" };
      return { ok: true, githubIssueRef, body };
    },
    async createDraftPullRequest({
      repoFullName,
      title,
      body,
      head,
      base = "main",
    } = {}) {
      if (!repoFullName || !head) {
        return { ok: false, code: "missing_args", message: "repoFullName and head required" };
      }
      const n = draftNumber++;
      const url = "https://github.com/"+repoFullName+"/pull/"+n;
      const branchState=branchStates.get(repoFullName+"|"+head);
      if(branchState?.exists) pullRequests.set(url,{ok:true,state:"open",merged:false,draft:true,head,headSha:branchState.sha,headRepo:repoFullName,baseRepo:repoFullName,base,url,body});
      return {
        ok: true,
        pull: {
          number: n,
          title,
          body,
          draft: true,
          head,
          base,
          url: `https://github.com/${repoFullName}/pull/${n}`,
          html_url: `https://github.com/${repoFullName}/pull/${n}`,
        },
      };
    },
    async markPullRequestReady({ repoFullName, number, labels = ["seos:review-ok"] } = {}) {
      return {
        ok: true,
        pull: { number, draft: false, labels, repoFullName },
      };
    },
    async mergePullRequest({
      repoFullName,
      number,
      method = "squash",
      commitTitle = null,
      expectedHeadSha = null,
    } = {}) {
      if (expectedHeadSha !== null) {
        const ref = `https://github.com/${repoFullName}/pull/${number}`;
        const pr = pullRequests.get(ref) || pullRequests.get(`${repoFullName}#${number}`);
        if (pr?.headSha !== expectedHeadSha) return { ok: false, code: "conflict" };
      }
      return {
        ok: true,
        merged: true,
        method,
        pull: {
          number,
          repoFullName,
          url: `https://github.com/${repoFullName}/pull/${number}`,
          commitTitle,
        },
      };
    },
  };
}

/**
 * Verify GitHub webhook HMAC (X-Hub-Signature-256).
 * @param {Buffer|string} rawBody
 * @param {string|undefined} signatureHeader
 * @param {string} secret
 */
export function verifyGithubWebhookSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader) return false;
  const expected = `sha256=${createHmac("sha256", secret)
    .update(typeof rawBody === "string" ? rawBody : Buffer.from(rawBody))
    .digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signatureHeader));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseIssueRef(epicRef, githubIssueRef) {
  const ref = githubIssueRef || epicRef || "";
  const m = String(ref).match(/^([^/#]+)\/([^/#]+)#(\d+)$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], issue_number: Number(m[3]) };
}

function projectEnv(options = {}) {
  const owner =
    options.projectOwner ||
    process.env.SEOS_V2_GITHUB_PROJECT_OWNER ||
    process.env.SEOS_GITHUB_OWNER ||
    "";
  const number = Number(
    options.projectNumber || process.env.SEOS_V2_GITHUB_PROJECT_NUMBER || 0
  );
  return { owner, number: Number.isFinite(number) ? number : 0 };
}

/**
 * Live GitHub adapter — PAT/App installation token + webhook HMAC + optional Projects V2.
 * Env: GITHUB_TOKEN (or GH_TOKEN), GITHUB_WEBHOOK_SECRET, optional GITHUB_API_URL,
 *      SEOS_V2_GITHUB_PROJECT_OWNER, SEOS_V2_GITHUB_PROJECT_NUMBER.
 */
export function createLiveGithubAdapter({
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
  webhookSecret = process.env.GITHUB_WEBHOOK_SECRET || "",
  apiBase = process.env.GITHUB_API_URL || "https://api.github.com",
  fetchImpl = globalThis.fetch,
  projectOwner,
  projectNumber,
} = {}) {
  const receipts = new Set();
  const project = projectEnv({ projectOwner, projectNumber });
  let cachedProject = null;
  const itemIds = new Map(); // githubIssueRef -> project item id

  async function rest(path, { method = "GET", body } = {}) {
    const res = await fetchImpl(`${apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "seos-control-plane",
      },
      body: body != null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, json };
  }

  async function graphql(query, variables = {}) {
    const res = await fetchImpl(`${apiBase}/graphql`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "seos-control-plane",
      },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (!res.ok || json.errors?.length) {
      const msg = json.errors?.map((e) => e.message).join("; ") || `GraphQL HTTP ${res.status}`;
      return { ok: false, code: "github_graphql", message: msg, detail: json };
    }
    return { ok: true, data: json.data };
  }

  function mapFields(nodes = []) {
    const fields = {};
    for (const n of nodes) {
      if (!n?.name) continue;
      const entry = { id: n.id, type: n.__typename, options: undefined };
      if (n.options) entry.options = n.options.map((o) => ({ id: o.id, name: o.name }));
      fields[n.name] = entry;
    }
    return fields;
  }

  async function loadProject({ force = false } = {}) {
    if (cachedProject && !force) return { ok: true, project: cachedProject, fetchedAt: cachedProject.fetchedAt };
    if (!project.owner || !project.number) {
      return {
        ok: false,
        code: "project_unconfigured",
        message: "Set SEOS_V2_GITHUB_PROJECT_OWNER + SEOS_V2_GITHUB_PROJECT_NUMBER",
      };
    }
    if (!token) {
      return { ok: false, code: "missing_token", message: "GITHUB_TOKEN required for Projects" };
    }
    const q = `
      query($login: String!, $number: Int!) {
        user(login: $login) {
          projectV2(number: $number) {
            id title number url
            fields(first: 40) {
              nodes {
                __typename
                ... on ProjectV2FieldCommon { id name }
                ... on ProjectV2SingleSelectField { id name options { id name } }
              }
            }
          }
        }
      }`;
    const res = await graphql(q, { login: project.owner, number: project.number });
    if (!res.ok) return res;
    const p = res.data?.user?.projectV2;
    if (!p) {
      return { ok: false, code: "project_not_found", message: `No project #${project.number} for ${project.owner}` };
    }
    cachedProject = {
      id: p.id,
      number: p.number,
      title: p.title,
      url: p.url,
      fields: mapFields(p.fields?.nodes || []),
      fetchedAt: new Date().toISOString(),
    };
    return { ok: true, project: cachedProject, fetchedAt: cachedProject.fetchedAt };
  }

  async function resolveIssueNodeId(ref) {
    const parsed = parseIssueRef(null, ref);
    if (!parsed) return { ok: false, code: "missing_issue_ref", message: "githubIssueRef must look like owner/repo#123" };
    const q = `
      query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          issue(number: $number) { id number title url }
        }
      }`;
    const res = await graphql(q, {
      owner: parsed.owner,
      name: parsed.repo,
      number: parsed.issue_number,
    });
    if (!res.ok) return res;
    const issue = res.data?.repository?.issue;
    if (!issue) return { ok: false, code: "issue_not_found", message: `Issue not found: ${ref}` };
    return { ok: true, issue: { ...issue, githubIssueRef: `${parsed.owner}/${parsed.repo}#${parsed.issue_number}` } };
  }

  async function findItemByContent(projectId, contentId) {
    // shortcut: paginate first 100 only; upgrade when portfolio >100 items
    const q = `
      query($id: ID!) {
        node(id: $id) {
          ... on ProjectV2 {
            items(first: 100) {
              nodes {
                id
                content { ... on Issue { id } }
              }
            }
          }
        }
      }`;
    const res = await graphql(q, { id: projectId });
    if (!res.ok) return res;
    const hit = (res.data?.node?.items?.nodes || []).find((n) => n.content?.id === contentId);
    return { ok: true, itemId: hit?.id || null };
  }

  /** Board item for an issue, adding the issue to the project when missing. */
  async function ensureProjectItem(projectId, githubIssueRef) {
    const issue = await resolveIssueNodeId(githubIssueRef);
    if (!issue.ok) return issue;
    const existing = await findItemByContent(projectId, issue.issue.id);
    if (!existing.ok) return existing;
    if (existing.itemId) return { ok: true, itemId: existing.itemId, created: false, issue: issue.issue };
    const add = await graphql(
      `mutation($projectId: ID!, $contentId: ID!) {
        addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
          item { id }
        }
      }`,
      { projectId, contentId: issue.issue.id }
    );
    if (!add.ok) return add;
    const itemId = add.data?.addProjectV2ItemById?.item?.id;
    if (!itemId) return { ok: false, code: "add_item_failed", message: "No item id returned" };
    return { ok: true, itemId, created: true, issue: issue.issue };
  }

  async function setFieldValue(projectId, itemId, field, value) {
    if (!field || value == null || value === "") return { ok: true, skipped: true };
    if (field.options) {
      const opt = field.options.find((o) => o.name === String(value));
      if (!opt) {
        return { ok: false, code: "unknown_option", message: `No option ${value} on field` };
      }
      return graphql(
        `mutation($input: UpdateProjectV2ItemFieldValueInput!) {
          updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
        }`,
        {
          input: {
            projectId,
            itemId,
            fieldId: field.id,
            value: { singleSelectOptionId: opt.id },
          },
        }
      );
    }
    return graphql(
      `mutation($input: UpdateProjectV2ItemFieldValueInput!) {
        updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
      }`,
      {
        input: {
          projectId,
          itemId,
          fieldId: field.id,
          value: { text: String(value) },
        },
      }
    );
  }

  return {
    name: "github-live",
    webhookSecret,
    projectConfigured: Boolean(project.owner && project.number),
    verifyWebhookSignature(rawBody, signatureHeader) {
      return verifyGithubWebhookSignature(rawBody, signatureHeader, webhookSecret);
    },
    async publishEpicComment({ epicRef, body, dedupeKey, githubIssueRef }) {
      if (receipts.has(dedupeKey)) {
        return { ok: true, duplicate: true };
      }
      if (!token) {
        return { ok: false, code: "missing_token", message: "GITHUB_TOKEN required for live publish" };
      }
      const target = parseIssueRef(epicRef, githubIssueRef);
      if (!target) {
        return {
          ok: false,
          code: "missing_issue_ref",
          message: "githubIssueRef must look like owner/repo#123",
        };
      }
      const { ok, status, json } = await rest(
        `/repos/${target.owner}/${target.repo}/issues/${target.issue_number}/comments`,
        { method: "POST", body: { body } }
      );
      if (!ok) {
        return {
          ok: false,
          code: "github_http",
          message: `GitHub comment failed (${status})`,
          detail: json,
        };
      }
      receipts.add(dedupeKey);
      return {
        ok: true,
        duplicate: false,
        comment: {
          id: String(json?.id || ""),
          epicRef: `${target.owner}/${target.repo}#${target.issue_number}`,
          body,
          url: json?.html_url || null,
          createdAt: json?.created_at || new Date().toISOString(),
        },
      };
    },
    async verifyHumanApproval({ actor, roles = [] }) {
      if (!actor || String(actor).startsWith("agent")) {
        return { ok: false, code: "unauthorized" };
      }
      if (roles.length && !roles.includes("owner") && !roles.includes("maintainer")) {
        return { ok: false, code: "unauthorized" };
      }
      return { ok: true };
    },
    listComments() {
      return [];
    },
    async getProject() {
      return loadProject({ force: true });
    },
    async syncEpicToProject({
      epicId,
      githubIssueRef,
      gate = "Draft",
      approval = "none",
      model = null,
      budget = null,
      priority = null,
      role = null,
      risk = null,
    } = {}) {
      const meta = await loadProject();
      if (!meta.ok) return meta;
      const ensured = await ensureProjectItem(meta.project.id, githubIssueRef);
      if (!ensured.ok) return ensured;
      const { itemId, created } = ensured;
      const issue = { issue: ensured.issue };

      const fields = meta.project.fields;
      const updates = [
        ["SEOS Gate", gate],
        ["Approval", approval],
        ["SEOS Job", epicId],
        ["Model", model],
        ["Budget", budget],
        ["Priority", priority],
        ["Role", role],
        ["Risk", risk],
      ];
      const fieldResults = [];
      for (const [name, value] of updates) {
        if (value == null || value === "") continue;
        const fr = await setFieldValue(meta.project.id, itemId, fields[name], value);
        fieldResults.push({ field: name, ok: fr.ok !== false, detail: fr.ok === false ? fr.message : undefined });
      }

      const fetchedAt = new Date().toISOString();
      return {
        ok: true,
        created,
        item: {
          id: itemId,
          githubIssueRef: issue.issue.githubIssueRef,
          epicId: epicId || null,
          title: issue.issue.title,
          url: issue.issue.url,
          seosGate: gate,
          approval,
          seosJob: epicId || null,
          model,
          budget,
          priority,
          role,
          risk,
          updatedAt: fetchedAt,
        },
        fieldResults,
        fetchedAt,
        project: { id: meta.project.id, number: meta.project.number, url: meta.project.url },
      };
    },
    /** Move an issue's card to a swimlane on the project's Status field. */
    async setIssueStatus({ githubIssueRef, status, field = "Status" } = {}) {
      const meta = await loadProject();
      if (!meta.ok) return meta;
      const statusField = meta.project.fields[field];
      if (!statusField) return { ok: false, code: "field_missing", message: `Project has no ${field} field` };
      let itemId = itemIds.get(githubIssueRef);
      let created = false;
      if (!itemId) {
        const ensured = await ensureProjectItem(meta.project.id, githubIssueRef);
        if (!ensured.ok) return ensured;
        ({ itemId, created } = ensured);
        itemIds.set(githubIssueRef, itemId);
      }
      const fr = await setFieldValue(meta.project.id, itemId, statusField, status);
      if (fr.ok === false) {
        itemIds.delete(githubIssueRef); // card may have been removed from the board; re-add next time
        return fr;
      }
      return { ok: true, itemId, created, status };
    },
    /** PR state from a PR URL or owner/repo#n: { state: open|closed, merged }. */
    async getPullRequestState(prRef) {
      const m =
        String(prRef || "").match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/) ||
        String(prRef || "").match(/^([^/\s]+)\/([^#\s]+)#(\d+)$/);
      if (!m) return { ok: false, code: "bad_pr_ref", message: `Unrecognized PR ref: ${prRef}` };
      const { ok, status, json } = await rest(`/repos/${m[1]}/${m[2]}/pulls/${m[3]}`);
      if (!ok) return { ok: false, code: "pr_lookup_failed", message: `GET PR failed (${status})` };
      return {
        ok: true,
        state: json.state,
        merged: Boolean(json.merged_at || json.merged),
        draft: json.draft === true,
        headRepo: json.head?.repo?.full_name || null,
        baseRepo: json.base?.repo?.full_name || null,
        mergeSha: json.merge_commit_sha || null,
        url: json.html_url || null,
        head: json.head?.ref || null,
        headSha: json.head?.sha || null,
        body: json.body || "",
        base: json.base?.ref || null,
        mergeable: typeof json.mergeable === "boolean" ? json.mergeable : null, // null = GitHub still computing
      };
    },
    /** Exact branch tip, using the repository-scoped GitHub REST endpoint. */
    async getBranchState(repo,branch) {
      if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)||typeof branch!=="string"||!branch)return {ok:false};
      const {ok,status,json}=await rest("/repos/"+repo+"/branches/"+encodeURIComponent(branch));
      if(!ok)return status===404?{ok:true,exists:false}:{ok:false};
      return {ok:true,exists:true,sha:json.commit?.sha||null};
    },
    /** A complete (under GitHub's 300-file cap) descendant comparison; no inferred paths. */
    async compareImprovementCommits(repo,base,head) {
      if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)||!(/^[a-f0-9]{40}$/i.test(base)&&/^[a-f0-9]{40}$/i.test(head)))return {ok:false};
      const {ok,json}=await rest("/repos/"+repo+"/compare/"+base+"..."+head);
      if(!ok||!Array.isArray(json.files)||json.files.length>=300||json.total_commits!==1||!Array.isArray(json.commits)||json.commits.length!==1)return {ok:false};
      return {ok:true,status:json.status,aheadBy:json.ahead_by,behindBy:json.behind_by,mergeBaseSha:json.merge_base_commit?.sha||null,
        commitSha:json.commits[0].sha,parents:json.commits[0].parents?.map(p=>p.sha),
        files:json.files.map(f=>({path:f.filename,status:f.status,previousPath:f.previous_filename||null}))};
    },
    /** PR whose body carries the `seos:workstream:<id>` marker (opened outside the worker). */
    async findWorkstreamPullRequest({ repo, workstreamId } = {}) {
      if (!repo || !workstreamId) return { ok: false, code: "missing_args" };
      const q = encodeURIComponent(`repo:${repo} is:pr "seos:workstream:${workstreamId}"`);
      const { ok, status, json } = await rest(`/search/issues?q=${q}&per_page=5`);
      if (!ok) return { ok: false, code: "search_failed", message: `PR search failed (${status})` };
      const hit = (json.items || []).find((i) => i.pull_request && i.state === "open") || (json.items || [])[0];
      if (!hit) return { ok: true, pr: null };
      const pr = await this.getPullRequestState(hit.pull_request?.html_url || hit.html_url);
      if(pr.ok&&(/seos:improvement:/i.test(pr.body||"")||/(?:^|[/-])directed-[a-f0-9]{24}(?:$|[/-])/i.test(pr.head||"")))return {ok:true,pr:null};
      return pr.ok ? { ok: true, pr: { url: pr.url || hit.html_url, head: pr.head, body:pr.body, state: pr.state, merged: pr.merged } } : pr;
    },
    async listProjectItems() {
      const meta = await loadProject();
      if (!meta.ok) return meta;
      const gateField = meta.project.fields["SEOS Gate"];
      const jobField = meta.project.fields["SEOS Job"];
      const approvalField = meta.project.fields.Approval;
      const q = `
        query($id: ID!) {
          node(id: $id) {
            ... on ProjectV2 {
              items(first: 100) {
                nodes {
                  id
                  fieldValues(first: 30) {
                    nodes {
                      ... on ProjectV2ItemFieldTextValue {
                        text
                        field { ... on ProjectV2FieldCommon { id name } }
                      }
                      ... on ProjectV2ItemFieldSingleSelectValue {
                        name
                        field { ... on ProjectV2FieldCommon { id name } }
                      }
                    }
                  }
                  content {
                    ... on Issue {
                      id number title url
                      repository { nameWithOwner }
                    }
                  }
                }
              }
            }
          }
        }`;
      const res = await graphql(q, { id: meta.project.id });
      if (!res.ok) return res;
      const fetchedAt = new Date().toISOString();
      const items = (res.data?.node?.items?.nodes || [])
        .filter((n) => n.content?.repository)
        .map((n) => {
          const values = {};
          for (const fv of n.fieldValues?.nodes || []) {
            const fname = fv.field?.name;
            if (!fname) continue;
            values[fname] = fv.name || fv.text || null;
          }
          const repo = n.content.repository.nameWithOwner;
          return {
            id: n.id,
            githubIssueRef: `${repo}#${n.content.number}`,
            title: n.content.title,
            url: n.content.url,
            seosGate: values["SEOS Gate"] || null,
            seosJob: values["SEOS Job"] || null,
            approval: values.Approval || null,
            epicId: values["SEOS Job"] || null,
            priority: values.Priority || null,
            role: values.Role || null,
            risk: values.Risk || null,
            model: values.Model || null,
            budget: values.Budget || null,
            _fieldIds: {
              gate: gateField?.id,
              job: jobField?.id,
              approval: approvalField?.id,
            },
          };
        });
      return { ok: true, items, fetchedAt, project: { id: meta.project.id, number: meta.project.number, url: meta.project.url } };
    },
    async reconcileProject() {
      const listed = await this.listProjectItems();
      if (!listed.ok) return listed;
      const schedulingRequests = listed.items
        .filter((i) => i.seosGate === "Ready")
        .map((i) => ({
          itemId: i.id,
          githubIssueRef: i.githubIssueRef,
          epicId: i.epicId || i.seosJob || null,
          intent: "schedule",
          authorizesApproval: false,
        }));
      return {
        ok: true,
        schedulingRequests,
        items: listed.items,
        fetchedAt: listed.fetchedAt,
        project: listed.project,
        note: "Ready requests scheduling only; SEOS DB remains authority",
      };
    },
    async createChildIssue({
      parentRef,
      title,
      body,
      labels = ["seos:workstream"],
    } = {}) {
      const parent = parseIssueRef(null, parentRef);
      if (!parent) {
        return { ok: false, code: "missing_parent", message: "parentRef required" };
      }
      if (!token) {
        return { ok: false, code: "missing_token", message: "GITHUB_TOKEN required" };
      }
      const { ok, status, json } = await rest(`/repos/${parent.owner}/${parent.repo}/issues`, {
        method: "POST",
        body: {
          title,
          body: `${body || ""}\n\nParent hub: ${parentRef}`,
          labels,
        },
      });
      if (!ok) {
        return {
          ok: false,
          code: "github_http",
          message: `create issue failed (${status})`,
          detail: json,
        };
      }
      const number = json.number;
      const ref = `${parent.owner}/${parent.repo}#${number}`;
      try {
        await this.syncEpicToProject({ githubIssueRef: ref, gate: "Draft" });
      } catch {
        /* projection optional */
      }
      return {
        ok: true,
        issue: {
          number,
          title: json.title,
          body: json.body,
          labels,
          githubIssueRef: ref,
          url: json.html_url,
          parentRef,
        },
      };
    },
    async getIssue({ githubIssueRef } = {}) {
      const target = parseIssueRef(null, githubIssueRef);
      if (!target) return { ok: false, code: "missing_ref" };
      const { ok, status, json } = await rest(
        `/repos/${target.owner}/${target.repo}/issues/${target.issue_number}`
      );
      if (!ok) return { ok: false, code: "github_http", message: `issue read failed (${status})` };
      return { ok: true, githubIssueRef, title: json.title || "", body: json.body || "" };
    },
    async updateIssueBody({ githubIssueRef, body }) {
      const target = parseIssueRef(null, githubIssueRef);
      if (!target) return { ok: false, code: "missing_ref" };
      if (!token) return { ok: false, code: "missing_token" };
      const { ok, status, json } = await rest(
        `/repos/${target.owner}/${target.repo}/issues/${target.issue_number}`,
        { method: "PATCH", body: { body } }
      );
      if (!ok) {
        return {
          ok: false,
          code: "github_http",
          message: `update failed (${status})`,
          detail: json,
        };
      }
      return { ok: true, githubIssueRef, url: json.html_url };
    },
    async createDraftPullRequest({
      repoFullName,
      title,
      body,
      head,
      base = "main",
    } = {}) {
      if (!token) return { ok: false, code: "missing_token" };
      const [owner, repo] = String(repoFullName || "").split("/");
      if (!owner || !repo || !head) {
        return { ok: false, code: "missing_args", message: "repoFullName and head required" };
      }
      const { ok, status, json } = await rest(`/repos/${owner}/${repo}/pulls`, {
        method: "POST",
        body: { title, body, head, base, draft: true },
      });
      if (!ok) {
        return {
          ok: false,
          code: "github_http",
          message: `create PR failed (${status})`,
          detail: json,
        };
      }
      return {
        ok: true,
        pull: {
          number: json.number,
          title: json.title,
          body: json.body,
          draft: true,
          head,
          base,
          url: json.html_url,
          html_url: json.html_url,
        },
      };
    },
    async markPullRequestReady({
      repoFullName,
      number,
      labels = ["seos:review-ok"],
    } = {}) {
      if (!token) return { ok: false, code: "missing_token" };
      const [owner, repo] = String(repoFullName || "").split("/");
      if (!owner || !repo || !number) {
        return { ok: false, code: "missing_args" };
      }
      const q = `
        query($owner:String!, $name:String!, $number:Int!) {
          repository(owner:$owner, name:$name) {
            pullRequest(number:$number) { id isDraft }
          }
        }`;
      const found = await graphql(q, { owner, name: repo, number: Number(number) });
      if (!found.ok) return found;
      const pr = found.data?.repository?.pullRequest;
      if (!pr?.id) return { ok: false, code: "pr_not_found" };
      if (pr.isDraft) {
        const ready = await graphql(
          `mutation($id:ID!) {
            markPullRequestReadyForReview(input:{pullRequestId:$id}) {
              pullRequest { number isDraft url }
            }
          }`,
          { id: pr.id }
        );
        if (!ready.ok) return ready;
      }
      if (labels.length) {
        await rest(`/repos/${owner}/${repo}/issues/${number}/labels`, {
          method: "POST",
          body: { labels },
        });
      }
      return {
        ok: true,
        pull: {
          number: Number(number),
          draft: false,
          labels,
          repoFullName,
          url: `https://github.com/${owner}/${repo}/pull/${number}`,
        },
      };
    },
    async mergePullRequest({
      repoFullName,
      number,
      method = "squash",
      commitTitle = null,
      expectedHeadSha = null,
    } = {}) {
      if (!token) return { ok: false, code: "missing_token" };
      const [owner, repo] = String(repoFullName || "").split("/");
      if (!owner || !repo || !number) return { ok: false, code: "missing_args" };
      const body = {
        merge_method: ["merge", "squash", "rebase"].includes(method) ? method : "squash",
      };
      if (expectedHeadSha !== null) {
        if (!/^[a-f0-9]{40}$/i.test(expectedHeadSha)) return { ok: false, code: "invalid_head_sha" };
        body.sha = expectedHeadSha;
      }
      if (commitTitle) body.commit_title = String(commitTitle).slice(0, 240);
      const { ok, status, json } = await rest(`/repos/${owner}/${repo}/pulls/${number}/merge`, {
        method: "PUT",
        body,
      });
      if (!ok) {
        return {
          ok: false,
          code: status === 405 ? "not_mergeable" : status === 409 ? "conflict" : "merge_failed",
          message: json?.message || `merge failed (${status})`,
          status,
        };
      }
      return {
        ok: true,
        merged: json?.merged === true,
        method: body.merge_method,
        sha: json?.sha || null,
        pull: {
          number: Number(number),
          repoFullName: `${owner}/${repo}`,
          url: `https://github.com/${owner}/${repo}/pull/${number}`,
        },
      };
    },
  };
}

export function createGithubAdapter(options = {}) {
  const token = options.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
  const live = options.live ?? process.env.SEOS_V2_GITHUB_LIVE === "1";
  if (live && token) return createLiveGithubAdapter({ ...options, token });
  return createMockGithubAdapter();
}

/**
 * Outbox publisher for `github.comment` rows.
 */
export function createGithubOutboxPublisher(github) {
  return async (payload, row) => {
    const kind = row?.kind || payload?.kind || "github.comment";
    if (kind === "github.project") {
      if (typeof github.syncEpicToProject !== "function") {
        throw new Error("github adapter missing syncEpicToProject");
      }
      const result = await github.syncEpicToProject(payload);
      if (result?.ok === false) {
        throw new Error(result.message || result.code || "github project sync failed");
      }
      return result;
    }
    if (kind === "github.hub_provision") {
      if (typeof github.createChildIssue !== "function") {
        throw new Error("github adapter missing createChildIssue");
      }
      return { ok: true, deferred: true, payload };
    }
    if (kind !== "github.comment") {
      throw new Error(`unsupported outbox kind: ${kind}`);
    }
    const epicRef = payload.epicId || payload.epicRef;
    if (!epicRef) throw new Error("github.comment payload missing epicId");
    const body = [payload.summary, payload.marker].filter(Boolean).join("\n").trim();
    if (!body) throw new Error("github.comment payload missing summary/marker");
    const dedupeKey =
      row?.dedupe_key || payload.eventId || payload.marker || payload.digest || epicRef;
    const result = await github.publishEpicComment({
      epicRef,
      body,
      dedupeKey,
      githubIssueRef: payload.githubIssueRef || null,
    });
    if (result?.ok === false) {
      throw new Error(result.message || result.code || "github publish failed");
    }
    return result;
  };
}

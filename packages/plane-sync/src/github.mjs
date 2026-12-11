import { execFileSync } from "node:child_process";
import { createHttp } from "./http.mjs";

/** GITHUB_TOKEN / GH_TOKEN, else the local `gh` session. Never persisted. */
export function resolveGithubToken(env = process.env, exec = execFileSync) {
  if (env.GITHUB_TOKEN || env.GH_TOKEN) return env.GITHUB_TOKEN || env.GH_TOKEN;
  try {
    return exec("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** owner/name as GitHub allows it; "." and ".." segments are refused (they would walk the API path). */
export const isRepoName = (s) => /^[\w-][\w.-]*\/[\w.-]+$/.test(s || "") && !/\/\.{1,2}$/.test(s);

function nextLink(headers) {
  const m = /<([^>]+)>;\s*rel="next"/.exec(headers.get("link") || "");
  return m ? m[1] : null;
}

/** Read-only GitHub REST source. */
export function createGithubSource({ token, apiBase = "https://api.github.com", fetch, sleep, now }) {
  const request = createHttp({
    baseUrl: apiBase,
    headers: { authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" },
    fetch,
    sleep,
    now,
  });

  async function listAll(path) {
    const out = [];
    let next = `${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    while (next) {
      const { data, headers } = await request("GET", next);
      out.push(...data);
      next = nextLink(headers);
    }
    return out;
  }

  return {
    viewer: async () => (await request("GET", "/user")).data,
    getRepo: async (fullName) => (await request("GET", `/repos/${fullName}`)).data,
    // Repos the token can see that belong to `owner` (user or org).
    listOwnerRepos: async (owner) =>
      (await listAll(`/user/repos?affiliation=owner,organization_member&sort=full_name`)).filter(
        (r) => r.owner?.login?.toLowerCase() === owner.toLowerCase()
      ),
    listLabels: (fullName) => listAll(`/repos/${fullName}/labels`),
    listMilestones: (fullName) => listAll(`/repos/${fullName}/milestones?state=all`),
    // REST issue lists include PRs; those are dropped here.
    listIssues: async (fullName) =>
      (await listAll(`/repos/${fullName}/issues?state=all`)).filter((i) => !i.pull_request),
  };
}

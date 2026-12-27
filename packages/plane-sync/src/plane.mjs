import { createHttp } from "./http.mjs";

export const STATE_GROUPS = ["backlog", "unstarted", "started", "completed", "cancelled", "triage"];

/** Plane API base must be https; plain http only for a self-hosted instance on this machine. */
export function validatePlaneBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`PLANE_API_BASE_URL is not a URL`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("PLANE_API_BASE_URL must use https (http is allowed only for localhost)");
  }
  if (url.username || url.password) throw new Error("PLANE_API_BASE_URL must not contain credentials");
  return url.origin;
}

/** Plane v2 public API (developers.plane.so/api-reference/v2). Identity = (external_source, external_id). */
export function createPlaneClient({ baseUrl, workspace, apiKey, fetch, sleep, now }) {
  const origin = validatePlaneBaseUrl(baseUrl);
  if (!/^[\w-]+$/.test(workspace || "")) throw new Error("PLANE_WORKSPACE_SLUG is missing or invalid");
  const request = createHttp({ baseUrl: origin, headers: { "x-api-key": apiKey }, fetch, sleep, now });
  const ws = `/api/v2/workspaces/${workspace}`;

  // Both documented v2 page styles: offset ({data,next}) and cursor ({data,next_cursor,has_more}).
  async function listAll(path) {
    const out = [];
    let query = "per_page=200&count=false";
    for (;;) {
      const { data } = await request("GET", `${ws}${path}?${query}`);
      const rows = Array.isArray(data) ? data : data?.data ?? data?.results ?? [];
      out.push(...rows);
      if (data?.pagination?.style === "cursor" ? data.has_more && data.next_cursor : false) {
        query = `per_page=200&paginate=cursor&cursor=${encodeURIComponent(data.next_cursor)}`;
      } else if (Number.isInteger(data?.next)) {
        query = `per_page=200&count=false&offset=${data.next}`;
      } else return out;
    }
  }

  async function upsert(path, body) {
    const { data, headers, status } = await request("POST", `${ws}${path}`, body);
    const header = headers.get("x-plane-upsert");
    return { data, outcome: header || (status === 201 ? "created" : "updated") };
  }

  const appOrigin = origin === "https://api.plane.so" ? "https://app.plane.so" : origin;

  return {
    workspace,
    listProjects: () => listAll(`/projects/`),
    listStates: (pid) => listAll(`/projects/${pid}/states/`),
    listLabels: (pid) => listAll(`/projects/${pid}/labels/`),
    listWorkItemTypes: (pid) => listAll(`/projects/${pid}/work-item-types/`),
    listWorkItems: (pid) => listAll(`/projects/${pid}/work-items/`),
    listModules: (pid) => listAll(`/projects/${pid}/modules/`),
    upsertModule: (pid, body) => upsert(`/projects/${pid}/modules/upsert/`, body),
    setModuleItems: async (pid, mid, body) => (await request("POST", `${ws}/projects/${pid}/modules/${mid}/work-items/`, body)).data,
    upsertProject: (body) => upsert(`/projects/upsert/`, body),
    upsertLabel: (pid, body) => upsert(`/projects/${pid}/labels/upsert/`, body),
    upsertWorkItem: (pid, body) => upsert(`/projects/${pid}/work-items/upsert/`, body),
    projectUrl: (pid) => `${appOrigin}/${workspace}/projects/${pid}/issues/`,
  };
}

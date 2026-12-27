/**
 * WS2 — one row per epic.
 *
 * Pure view-model helpers plus a small HTTP loader that reads the public
 * control-plane endpoints (epics summary, workstreams, needs-you, milestones).
 * The console component and tests share this module; no control-plane imports.
 */

const CURRENT_MILESTONE_STATUSES = new Set(["running", "merged_unaccepted", "draft"]);

/** Preferred display order for stream states; unknown states sort after these. */
const STATE_ORDER = [
  "running",
  "leased",
  "validating",
  "review",
  "changes_requested",
  "ready",
  "queued",
  "waiting_human",
  "awaiting_approval",
  "blocked_dependency",
  "blocked",
  "recovery_required",
  "merged",
  "completed",
  "cancelled",
  "failed",
  "draft",
  "planned",
];

const ATTENTION_LABEL = {
  plan: "plan approval",
  scope: "scope request",
  review: "review held",
  paused: "paused",
  parked: "parked",
  login: "Claude login needed",
};

function asList(value, keys = []) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    for (const key of keys) {
      if (Array.isArray(value[key])) return value[key];
    }
  }
  return [];
}

function stateRank(state) {
  const index = STATE_ORDER.indexOf(state);
  return index === -1 ? STATE_ORDER.length : index;
}

function milestonesFromObjective(objective) {
  const out = [];
  const re = /^#{2,3}\s*(M\d+)\s*[—–:\-]\s*(.+)$/gim;
  let match;
  while ((match = re.exec(String(objective || "")))) {
    out.push({
      id: String(match[1] || "").toUpperCase(),
      title: String(match[2] || "").trim(),
      status: "not_started",
    });
  }
  return out;
}

export function countWorkstreamsByState(workstreams) {
  const counts = {};
  for (const workstream of Array.isArray(workstreams) ? workstreams : []) {
    const raw = workstream?.state ?? workstream?.status ?? "unknown";
    const state = String(raw).trim().toLowerCase() || "unknown";
    counts[state] = (counts[state] ?? 0) + 1;
  }
  return counts;
}

export function stateEntries(counts) {
  const record = counts && typeof counts === "object" ? counts : {};
  return Object.entries(record)
    .map(([state, count]) => ({ state, count: Number(count) || 0 }))
    .filter((entry) => entry.count > 0)
    .sort((a, b) => stateRank(a.state) - stateRank(b.state) || a.state.localeCompare(b.state));
}

export function pickCurrentMilestone(milestones) {
  const list = (Array.isArray(milestones) ? milestones : []).filter(
    (milestone) => milestone && typeof milestone === "object",
  );
  if (!list.length) return null;
  const statusOf = (milestone) => String(milestone.status ?? "").trim().toLowerCase();
  const current =
    list.find((milestone) => CURRENT_MILESTONE_STATUSES.has(statusOf(milestone))) ||
    list.find((milestone) => milestone.next === true) ||
    list.find((milestone) => statusOf(milestone) !== "done") ||
    list[list.length - 1];
  return {
    id: String(current.id ?? "").trim(),
    title: String(current.title ?? "").trim(),
    status: String(current.status ?? "").trim(),
  };
}

export function formatMilestone(milestone) {
  if (!milestone || !milestone.id) return "";
  const title = String(milestone.title ?? "").trim();
  return title ? `${milestone.id} — ${title}` : String(milestone.id);
}

export function describeNeedsYouItem(item, index = 0) {
  if (!item || typeof item !== "object") return null;
  const kind = String(item.kind ?? "").trim().toLowerCase() || "parked";
  const label = ATTENTION_LABEL[kind] ?? kind.replace(/[_-]+/g, " ");
  const rawDetail =
    kind === "plan"
      ? item.summary ||
        (item.title && item.title !== item.epicTitle ? item.title : "") ||
        "awaiting approval"
      : item.summary || item.title || "";
  const detail = String(rawDetail ?? "").trim();
  return {
    id: String(item.id ?? `${kind}:${item.epicId ?? ""}:${index}`),
    kind,
    label,
    detail,
    text: detail ? `${label} — ${detail}` : label,
  };
}

/** Build exactly one row per epic, preserving the API order and dropping duplicate ids. */
export function buildEpicRows({
  epics,
  workstreams,
  needsYou,
  milestonesByEpic,
} = {}) {
  const rawEpics = asList(epics, ["epics", "items"]);
  const allWorkstreams = asList(workstreams, ["workstreams", "items"]);
  const attentionItems = asList(needsYou, ["items"]);

  const uniqueEpics = [];
  const seen = new Set();
  for (const raw of rawEpics) {
    if (!raw || typeof raw !== "object") continue;
    const id = String(raw.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueEpics.push({ ...raw, id });
  }

  return uniqueEpics.map((epic) => {
    const id = epic.id;
    const epicWorkstreams = allWorkstreams.filter(
      (workstream) => String(workstream?.epicId ?? "") === id,
    );
    const streamCounts = countWorkstreamsByState(epicWorkstreams);
    const milestones =
      milestonesByEpic instanceof Map
        ? milestonesByEpic.get(id)
        : milestonesByEpic && typeof milestonesByEpic === "object"
          ? milestonesByEpic[id]
          : undefined;
    const currentMilestone = pickCurrentMilestone(milestones);
    const attention = attentionItems
      .filter((item) => String(item?.epicId ?? "") === id)
      .map((item, index) => describeNeedsYouItem(item, index))
      .filter(Boolean);
    const repo = epic.repo != null ? String(epic.repo) : null;
    return {
      id,
      title: String(epic.title ?? "").trim() || id,
      repo,
      status: String(epic.status ?? epic.state ?? "").trim() || "unknown",
      currentMilestone,
      milestoneLabel: milestones === null ? "Unavailable" : formatMilestone(currentMilestone) || "—",
      streamCounts,
      stateEntries: stateEntries(streamCounts),
      attention,
      workspaceHref: `/epics/${encodeURIComponent(id)}`,
    };
  });
}

async function requestJson(fetchImpl, config, path) {
  const baseUrl = String(config?.apiUrl ?? "").replace(/\/+$/, "");
  const token = String(config?.token ?? "");
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchImpl(`${baseUrl}${path}`, { headers });
  let body = null;
  const text = typeof res?.text === "function" ? await res.text() : "";
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
  }
  if (!res?.ok) {
    const error = new Error(
      body?.message || body?.error || `Request failed (${res?.status ?? "unknown"})`,
    );
    error.status = res?.status;
    error.body = body;
    throw error;
  }
  return body ?? {};
}

/**
 * Read the epics overview plus the workstream, needs-you and milestone APIs.
 * `/v1/epics-summary` is preferred; `/v1/portfolio` is the legacy alias fallback.
 * Every request carries the console bearer token; auth failures are never hidden.
 */
export async function loadEpicRows({
  config = {},
  fetchImpl = globalThis.fetch,
  epics: providedEpics,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is not available");
  }

  let epicInput;
  if (Array.isArray(providedEpics)) {
    epicInput = providedEpics;
  } else {
    let overview;
    try {
      overview = await requestJson(fetchImpl, config, "/v1/epics-summary");
    } catch (error) {
      if (error?.status !== 404) throw error;
      overview = await requestJson(fetchImpl, config, "/v1/portfolio");
    }
    epicInput = asList(overview, ["epics", "items"]);
  }

  const epics = [];
  const seen = new Set();
  for (const raw of epicInput) {
    if (!raw || typeof raw !== "object") continue;
    const id = String(raw.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    epics.push({ ...raw, id });
  }

  const [workstreamsPayload, needsYouPayload] = await Promise.all([
    requestJson(fetchImpl, config, "/v1/workstreams"),
    requestJson(fetchImpl, config, "/v1/needs-you"),
  ]);

  const milestonesByEpic = {};
  await Promise.all(
    epics.map(async (epic) => {
      try {
        const payload = await requestJson(
          fetchImpl,
          config,
          `/v1/epics/${encodeURIComponent(epic.id)}/milestones`,
        );
        const milestones = asList(payload, ["milestones"]);
        milestonesByEpic[epic.id] = milestones.length
          ? milestones
          : milestonesFromObjective(epic.objective);
      } catch (error) {
        if (error?.status === 401 || error?.status === 403) throw error;
        milestonesByEpic[epic.id] = null;
      }
    }),
  );

  return buildEpicRows({
    epics,
    workstreams: asList(workstreamsPayload, ["workstreams", "items"]),
    needsYou: asList(needsYouPayload, ["items"]),
    milestonesByEpic,
  });
}

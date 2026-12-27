import { createGithubSource, createPlaneClient, importRepo, syncEpics, resolveGithubToken, redactor, isRepoName } from "@seos/plane-sync";

/**
 * Command Center side of the Plane integration: enrolled repos, run ledger, manual runs and two
 * opt-in schedules, one for SEOS epics and one for GitHub issues. One-way into Plane; never writes
 * GitHub, never deletes in Plane.
 * Credentials and the Plane host come only from server env, so the browser never sees a key
 * and cannot point the server at another host.
 */
const TICK_MS = 60_000;

/** Store keys of each schedule. They are separate, so epics can update without importing a repo's issues. */
const SCHEDULE_KEYS = { issues: "plane_schedule", epics: "plane_epics_schedule" };

export function createPlaneIntegration({ store, env = process.env, fetch, log = console, now = () => new Date() }) {
  const db = store.db;
  const noGh = () => {
    throw new Error("server uses env tokens only");
  };
  const ghToken = resolveGithubToken(env, noGh);
  const redact = redactor([env.PLANE_API_KEY, ghToken]);
  const iso = () => now().toISOString();

  // A restart mid-run leaves a 'running' row; release it so the repo is not locked forever.
  db.prepare("UPDATE plane_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'").run(iso());

  const configured = () => Boolean(env.PLANE_API_KEY && env.PLANE_WORKSPACE_SLUG && ghToken);
  const clients = () => {
    if (!configured()) throw Object.assign(new Error("Plane is not configured on the server (PLANE_API_KEY, PLANE_WORKSPACE_SLUG, GITHUB_TOKEN)"), { status: 409 });
    return {
      plane: createPlaneClient({ baseUrl: env.PLANE_API_BASE_URL || "https://api.plane.so", workspace: env.PLANE_WORKSPACE_SLUG, apiKey: env.PLANE_API_KEY, fetch }),
      github: createGithubSource({ token: ghToken, apiBase: env.GITHUB_API_URL, fetch }),
    };
  };

  const schedule = (kind = "issues") => ({
    enabled: store.getMeta(`${SCHEDULE_KEYS[kind]}_enabled`) === "1" && env.SEOS_V2_PLANE_SYNC !== "0",
    intervalMin: Number(store.getMeta(`${SCHEDULE_KEYS[kind]}_minutes`) || 15),
    lastTickAt: store.getMeta(`${SCHEDULE_KEYS[kind]}_last_tick`),
  });

  // Epic runs share the ledger (and so the per-repo lock) with imports; the prefix tells them apart.
  const EPICS = "epics:";
  const parseRun = (r) =>
    r && {
      id: r.id,
      repo: r.repo,
      kind: r.trigger.startsWith(EPICS) ? "epics" : "issues",
      trigger: r.trigger.replace(EPICS, ""),
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      counts: JSON.parse(r.counts_json || "null"),
      warnings: JSON.parse(r.warnings_json || "[]"),
      errors: JSON.parse(r.errors_json || "[]"),
      url: r.url,
    };

  const repoRow = (repo) => db.prepare("SELECT * FROM plane_repos WHERE repo = ?").get(repo);

  function status() {
    const repos = db.prepare("SELECT * FROM plane_repos ORDER BY repo").all().map((r) => {
      const last = parseRun(db.prepare("SELECT * FROM plane_runs WHERE repo = ? ORDER BY id DESC LIMIT 1").get(r.repo));
      const lastOk = db.prepare("SELECT finished_at, url FROM plane_runs WHERE repo = ? AND status = 'ok' ORDER BY id DESC LIMIT 1").get(r.repo);
      return {
        repo: r.repo,
        includeBodies: Boolean(r.include_bodies),
        identifier: r.identifier,
        paused: Boolean(r.paused),
        enrolledAt: r.enrolled_at,
        lastRun: last,
        lastSuccessAt: lastOk?.finished_at || null,
        url: lastOk?.url || last?.url || null,
      };
    });
    const runs = db.prepare("SELECT * FROM plane_runs ORDER BY id DESC LIMIT 30").all().map(parseRun);
    return {
      configured: configured(),
      baseUrl: env.PLANE_API_BASE_URL || "https://api.plane.so",
      workspace: env.PLANE_WORKSPACE_SLUG || null,
      schedule: schedule(),
      epicSchedule: schedule("epics"),
      repos,
      runs,
    };
  }

  /** Ledger row + durable per-repo lock, shared by GitHub import and epic sync runs. */
  function beginRun(repo, trigger, work) {
    const row = repoRow(repo);
    if (!row) throw Object.assign(new Error(`${repo} is not enrolled`), { status: 404 });
    let id;
    try {
      id = db
        .prepare("INSERT INTO plane_runs(repo, trigger, status, started_at) VALUES(?, ?, 'running', ?)")
        .run(repo, trigger, iso()).lastInsertRowid;
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw Object.assign(new Error(`a Plane sync of ${repo} is already running`), { status: 409 });
      throw err;
    }
    const finish = (st, r = {}) =>
      db
        .prepare("UPDATE plane_runs SET status = ?, finished_at = ?, counts_json = ?, warnings_json = ?, errors_json = ?, url = ? WHERE id = ?")
        .run(st, iso(), JSON.stringify(r.counts || null), JSON.stringify((r.warnings || []).map(redact)), JSON.stringify((r.errors || []).map(redact)), r.url || null, id);
    const done = Promise.resolve()
      .then(work)
      .then((r) => finish(r.counts?.failed ? "partial" : "ok", r))
      .catch((err) => finish("failed", { errors: [err.message] }))
      .then(() => parseRun(db.prepare("SELECT * FROM plane_runs WHERE id = ?").get(id)));
    return { id: Number(id), done };
  }

  /**
   * Start applying one repo. The ledger row (and so the lock) is taken synchronously;
   * `done` resolves with the finished run. Refuses if that repo is already running.
   */
  function startRun(repo, trigger) {
    const row = repoRow(repo);
    if (!row) throw Object.assign(new Error(`${repo} is not enrolled`), { status: 404 });
    const { plane, github } = clients();
    return beginRun(repo, trigger, () =>
      importRepo({ github, plane, repo, apply: true, includeBodies: Boolean(row.include_bodies), identifier: row.identifier || undefined })
    );
  }

  /** Epics for one repo in this tenant, with each epic's workstream states for the waiting label. */
  function epicsForRepo(repo) {
    const rows = db
      .prepare(
        `SELECT e.id, e.title, e.objective, e.state
         FROM epics e JOIN repositories r ON r.id = e.repo_id
         WHERE e.org_id = ? AND lower(r.full_name) = lower(?)
         ORDER BY e.created_at ASC, e.id ASC`
      )
      .all(store.orgId, repo);
    const streams = db.prepare("SELECT id, state FROM workstreams WHERE epic_id = ? AND org_id = ? ORDER BY key ASC");
    return rows.map((epic) => ({ ...epic, workstreams: streams.all(epic.id, store.orgId) }));
  }

  /** One-way epic sync for one repo: one Plane epic per SEOS epic, no per-stream items. */
  function startEpicRun(repo, trigger = "manual") {
    const row = repoRow(repo);
    if (!row) throw Object.assign(new Error(`${repo} is not enrolled`), { status: 404 });
    const { plane, github } = clients();
    return beginRun(repo, `${EPICS}${trigger}`, () =>
      syncEpics({ github, plane, repo, epics: epicsForRepo(repo), includeBodies: Boolean(row.include_bodies), identifier: row.identifier || undefined })
    );
  }

  let ticking = false;
  async function tick() {
    if (ticking || !configured()) return { ran: [] };
    const due = Object.keys(SCHEDULE_KEYS).filter((kind) => {
      const s = schedule(kind);
      return s.enabled && !(s.lastTickAt && now() - new Date(s.lastTickAt) < s.intervalMin * 60_000);
    });
    ticking = true;
    const ran = [];
    try {
      for (const kind of due) {
        store.setMeta(`${SCHEDULE_KEYS[kind]}_last_tick`, iso());
        for (const { repo } of db.prepare("SELECT repo FROM plane_repos WHERE paused = 0 ORDER BY repo").all()) {
          try {
            ran.push(await (kind === "epics" ? startEpicRun : startRun)(repo, "scheduled").done);
          } catch (err) {
            log.error?.(`[plane-sync] ${repo} ${kind}: ${redact(err.message)}`);
          }
        }
      }
    } finally {
      ticking = false;
    }
    return { ran };
  }

  let timer = null;
  const start = () => {
    if (timer) return;
    timer = setInterval(() => void tick().catch((e) => log.error?.(`[plane-sync] tick: ${redact(e.message)}`)), TICK_MS);
    timer.unref?.();
  };
  const stop = () => (clearInterval(timer), (timer = null));

  async function handle(req, res, { pathname, send, readBody }) {
    if (!pathname.startsWith("/v1/integrations/plane")) return null;
    const sub = pathname.slice("/v1/integrations/plane".length) || "/";
    const body = req.method === "POST" ? (await readBody(req)) || {} : {};
    const needRepo = () => {
      if (!isRepoName(body.repo)) throw Object.assign(new Error("repo (owner/name) required"), { status: 400 });
      return body.repo;
    };
    try {
      if (req.method === "GET" && sub === "/") return send(res, 200, status());

      if (req.method === "POST" && sub === "/test") {
        const { plane, github } = clients();
        const [viewer, projects] = await Promise.all([github.viewer(), plane.listProjects()]);
        return send(res, 200, { ok: true, github: viewer.login, workspace: plane.workspace, projects: projects.length });
      }

      if (req.method === "GET" && sub === "/discover") {
        const owner = new URL(req.url, "http://x").searchParams.get("owner") || "";
        if (!/^[\w.-]+$/.test(owner)) return send(res, 400, { error: "owner required" });
        const enrolled = new Set(db.prepare("SELECT repo FROM plane_repos").all().map((r) => r.repo.toLowerCase()));
        const repos = (await clients().github.listOwnerRepos(owner)).map((r) => ({
          repo: r.full_name,
          private: r.private,
          fork: r.fork,
          archived: r.archived,
          openIssuesAndPrs: r.open_issues_count,
          enrolled: enrolled.has(r.full_name.toLowerCase()),
        }));
        return send(res, 200, { repos });
      }

      if (req.method === "POST" && sub === "/preview") {
        const repo = needRepo();
        const { plane, github } = clients();
        const row = repoRow(repo);
        const actions = [];
        const r = await importRepo({
          github,
          plane,
          repo,
          apply: false,
          includeBodies: Boolean(body.includeBodies ?? row?.include_bodies),
          identifier: body.identifier || row?.identifier || undefined,
          log: (line) => actions.length < 200 && actions.push(line),
        });
        return send(res, 200, { ...r, errors: r.errors.map(redact), actions, targetVisibility: "private" });
      }

      if (req.method === "POST" && sub === "/repos") {
        const repo = needRepo();
        if (body.confirmExport !== true) return send(res, 400, { error: "confirmExport: true required (titles and labels will be copied to Plane)" });
        if (body.identifier && !/^[A-Z][A-Z0-9]{1,11}$/.test(body.identifier)) return send(res, 400, { error: "identifier must be 2–12 capital letters/digits" });
        db.prepare(
          `INSERT INTO plane_repos(repo, include_bodies, identifier, paused, enrolled_at, enrolled_by) VALUES(?, ?, ?, 0, ?, ?)
           ON CONFLICT(repo) DO UPDATE SET include_bodies = excluded.include_bodies, identifier = excluded.identifier`
        ).run(repo, body.includeBodies ? 1 : 0, body.identifier || null, iso(), String(body.actor || "owner"));
        return send(res, 200, status());
      }

      if (req.method === "POST" && sub === "/pause") {
        const paused = body.paused === true ? 1 : 0;
        if (body.all === true) db.prepare("UPDATE plane_repos SET paused = ?").run(paused);
        else if (!db.prepare("UPDATE plane_repos SET paused = ? WHERE repo = ?").run(paused, needRepo()).changes)
          return send(res, 404, { error: "not enrolled" });
        return send(res, 200, status());
      }

      if (req.method === "POST" && sub === "/sync") {
        const { id } = startRun(needRepo(), "manual");
        return send(res, 202, { runId: id, status: status() });
      }

      if (req.method === "POST" && sub === "/epics/sync") {
        const { id } = startEpicRun(needRepo(), "manual");
        return send(res, 202, { runId: id, status: status() });
      }

      if (req.method === "POST" && sub === "/schedule") {
        if (typeof body.enabled !== "boolean") return send(res, 400, { error: "enabled boolean required" });
        const kind = body.kind ?? "issues";
        if (!Object.hasOwn(SCHEDULE_KEYS, kind)) return send(res, 400, { error: "kind must be issues or epics" });
        const minutes = body.intervalMin ?? schedule(kind).intervalMin;
        if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) return send(res, 400, { error: "intervalMin must be 5–1440" });
        store.setMeta(`${SCHEDULE_KEYS[kind]}_enabled`, body.enabled ? "1" : "0");
        store.setMeta(`${SCHEDULE_KEYS[kind]}_minutes`, String(minutes));
        return send(res, 200, status());
      }

      return send(res, 404, { error: "not found" });
    } catch (err) {
      // Upstream (GitHub/Plane) errors carry a body; never pass their 401 on, the console would drop its token.
      const own = err.status && err.status < 500 && !("body" in err);
      return send(res, own ? err.status : 502, { error: redact(err.message) });
    }
  }

  return { status, startRun, startEpicRun, tick, start, stop, handle };
}

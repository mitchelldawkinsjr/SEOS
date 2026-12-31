import { improvementMarker,isDirectedPR,standardDirectedClaimConflict } from "./directed-improvement.mjs";
import { copyFileSync } from "node:fs";
import {
  EpicState,
  WorkstreamState,
  AttemptState,
  DeliveryState,
  planDigest,
  newId,
  loadExamplePolicy,
  validateUsageObservation,
} from "@seos/execution-contracts";
import {
  admitPaidSpend,
  estimateApiEquivalentMicros,
  loadOwnerBudgetPolicy,
  summarizeOwnerBudget,
} from "@seos/economics";
import { reviewAttempt } from "@seos/validation";
import { opencodeLimitHit } from "@seos/adapter-opencode";
import { modelMatrixSettings, validateModelMatrixOverrides } from "@seos/core/scheduler";
import { openV2Db, restoreV2Db, withTransaction } from "./db.mjs";
import { describeMilestones, editMilestoneText, milestonesDigest, milestoneStatus, unacceptedCriteria } from "./seed-plan.mjs";
import { computeIntelligence } from "./intelligence.mjs";
import { checkPlan, MAX_PROSE_RULES } from "./learning.mjs";
import {
  assessReviewScopeGap,
  heldBecause,
  heldReason,
  isSafeScopeGlob,
  isScopePark,
  latestPark,
  listPaths,
  normalizeScope,
  outsideScopeError,
  reviewRequiresScopeChange,
  scopeCovers,
  scopePathsFromReview,
  scopeRequest,
  scopeWidenedSinceReview,
} from "./scope-request.mjs";

export { restoreV2Db, reviewRequiresScopeChange, scopePathsFromReview };

function now() {
  return new Date().toISOString();
}

function parseJson(s, fallback = null) {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

export function createV2Store(dbPath, { orgId = "org_local", orgName = "Local" } = {}) {
  const db = openV2Db(dbPath);
  const policy = loadExamplePolicy();
  let ownerBudget = null;
  try {
    ownerBudget = loadOwnerBudgetPolicy();
  } catch {
    ownerBudget = null;
  }

  seedIfEmpty(db, orgId, orgName, policy);

  function nextEventSequence(epicId) {
    const row = db
      .prepare("SELECT COALESCE(MAX(sequence), 0) AS m FROM events WHERE epic_id = ?")
      .get(epicId);
    return row.m + 1;
  }

  /** Only the worker that holds a launch may write its transcript or its changes. */
  function assertLaunchHolder(id, workerId) {
    if (!id) throw Object.assign(new Error("launchId required"), { status: 400 });
    const row = db.prepare("SELECT claimed_by FROM remote_launches WHERE id = ?").get(id);
    if (!row) throw Object.assign(new Error("not found"), { status: 404 });
    if (workerId && row.claimed_by && workerId !== row.claimed_by) {
      throw Object.assign(new Error(`launch held by ${row.claimed_by}`), { status: 409, code: "stale_worker" });
    }
  }

  function appendEvent(txFields) {
    const sequence = nextEventSequence(txFields.epicId);
    const id = txFields.id || newId("evt");
    db.prepare(
      `INSERT INTO events(id, org_id, epic_id, workstream_id, sequence, type, visibility, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      txFields.orgId,
      txFields.epicId,
      txFields.workstreamId || null,
      sequence,
      txFields.type,
      txFields.visibility || "epic",
      JSON.stringify(txFields.payload || {}),
      now()
    );
    return { id, sequence };
  }

  function enqueueOutbox(kind, dedupeKey, payload) {
    db.prepare(
      `INSERT INTO outbox(id, kind, dedupe_key, payload_json, state, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)
       ON CONFLICT(dedupe_key) DO NOTHING`
    ).run(newId("out"), kind, dedupeKey, JSON.stringify(payload), now(), now());
  }

  return {
    db,
    policy,
    orgId,

    getMeta(key) {
      const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(String(key));
      return row?.value ?? null;
    },

    claudeLimitedUntil() {
      return Number(this.getMeta("claude_limited_until") || 0);
    },

    /** OpenCode Go's used-up limit: { at, until } from the last hit, or null once a run got through again. */
    opencodeLimit() {
      return parseJson(this.getMeta("opencode_limit") || "null", null);
    },

    /** Epoch ms until which OpenCode launches run elsewhere; the first launch after it tries OpenCode again. */
    opencodeLimitedUntil() {
      return Number(this.opencodeLimit()?.until || 0);
    },

    setMeta(key, value) {
      db.prepare(
        `INSERT INTO meta(key, value) VALUES(?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(String(key), String(value));
      return String(value);
    },

    getModelMatrix() {
      const raw = this.getMeta(`model_matrix:${orgId}`);
      const saved = raw ? JSON.parse(raw) : {};
      return modelMatrixSettings({ ...saved, overrides: validateModelMatrixOverrides(saved.overrides || {}) });
    },

    setModelMatrix({ overrides, revision, actor = "owner" } = {}) {
      if (isAgentActor(actor)) throw Object.assign(new Error("only a human can edit model routing"), { status: 403, code: "E08" });
      const next = validateModelMatrixOverrides(overrides);
      const current = this.getModelMatrix();
      if (!Number.isInteger(revision) || revision !== current.revision) {
        throw Object.assign(new Error("Model matrix changed; refresh before saving"), { status: 409, code: "matrix_revision_conflict" });
      }
      const saved = { overrides: next, revision: revision + 1, updatedAt: now() };
      this.setMeta(`model_matrix:${orgId}`, JSON.stringify(saved));
      return modelMatrixSettings(saved);
    },

    getAutoMerge() {
      return this.getMeta("auto_merge") === "1";
    },

    /**
     * Owner toggle: when on, approved review-ok PRs are squash-merged without a
     * second human click. Agents cannot flip this (E08).
     */
    setAutoMerge(enabled, { actor = "owner" } = {}) {
      if (isAgentActor(actor)) {
        throw Object.assign(new Error("only a human can toggle auto-merge"), {
          status: 403,
          code: "E08",
        });
      }
      const on = Boolean(enabled);
      this.setMeta("auto_merge", on ? "1" : "0");
      // events.epic_id is required — keep the flip in meta only.
      return { autoMerge: on, actor };
    },

    getAutoScope() {
      return this.getMeta("auto_scope") === "1";
    },

    /** Owner toggle: when on, sweepAutoScope approves specific scope requests. Agents cannot flip it (E08). */
    setAutoScope(enabled, { actor = "owner" } = {}) {
      if (isAgentActor(actor)) {
        throw Object.assign(new Error("only a human can toggle auto-scope"), { status: 403, code: "E08" });
      }
      const on = Boolean(enabled);
      this.setMeta("auto_scope", on ? "1" : "0");
      return { autoScope: on, actor };
    },

    /**
     * Read-only view of the settings that shape how SEOS runs, with where each value
     * comes from: a switch the owner flipped (stored in meta), the policy file, the
     * server environment, or the built-in default. Secrets are never included.
     */
    getSettings({ env = process.env } = {}) {
      const fromEnv = (key, fallback, describe = (v) => v) => {
        const raw = env[key];
        return raw === undefined || raw === ""
          ? { value: fallback, source: "default", envKey: key }
          : { value: describe(raw), source: "environment", envKey: key };
      };
      const fromMeta = (metaKey, fallback) => {
        const raw = this.getMeta(metaKey);
        return raw === null || raw === undefined
          ? { value: fallback, source: "default" }
          : { value: raw === "1", source: "owner" };
      };
      const fallbackTo = (v) => String(v).toLowerCase().trim() || "off";
      // An owner change from the Command Center wins over the environment and policy file.
      const owned = (key, row) => {
        const o = this.getSettingOverride(key);
        const spec = EDITABLE_SETTINGS[key];
        const base = spec ? { ...row, editable: true, choices: spec.values || null, min: spec.min, max: spec.max } : row;
        return o ? { ...base, value: o.value, source: "owner", changedBy: o.actor, changedAt: o.at } : base;
      };
      const rows = [
        {
          key: "maxConcurrentWorkstreams",
          group: "Scheduling",
          label: "Streams at once",
          value: policy.maxConcurrentWorkstreams ?? 3,
          source: "policy",
          notes: "How many streams can run at the same time. The scheduler uses a change on its next tick.",
        },
        {
          key: "schedulerAuto",
          group: "Scheduling",
          label: "Automatic scheduling",
          ...fromEnv("SEOS_V2_SCHEDULER_AUTO", true, (v) => v !== "0"),
          notes: "When off, streams only start from a manual tick.",
        },
        {
          key: "schedulerIntervalMs",
          group: "Scheduling",
          label: "Scheduler interval (ms)",
          ...fromEnv("SEOS_V2_SCHEDULER_INTERVAL_MS", 15000, (v) => Number(v)),
          notes: "How often the scheduler looks for ready streams.",
        },
        {
          key: "autoMerge",
          group: "Approvals",
          label: "Auto-merge",
          ...fromMeta("auto_merge", false),
          notes: "When on, review-approved PRs merge without a second click.",
        },
        {
          key: "autoScope",
          group: "Approvals",
          label: "Auto-scope",
          ...fromMeta("auto_scope", false),
          notes: "When on, narrow scope-change requests are approved and the stream resumes.",
        },
        {
          key: "milestoneAutoApprove",
          group: "Approvals",
          label: "Milestone auto-approve",
          ...fromEnv("SEOS_V2_MILESTONE_AUTO_APPROVE", false, (v) => v === "1"),
          notes: "When on, each new milestone plan is approved without you.",
        },
        {
          key: "agentApprovals",
          group: "Approvals",
          label: "Agent approvals in your name",
          value: false,
          source: "default",
          notes:
            "When on, a steward agent can approve a plan or change milestones in your name, after you say yes to it. Each one is pinned to what you saw and recorded as owner via MCP.",
        },
        {
          key: "codexFallback",
          group: "Model fallbacks",
          label: "Codex fallback",
          ...fromEnv("SEOS_V2_CODEX_FALLBACK", "off", fallbackTo),
          notes: "Where ChatGPT Plus work goes while its usage limit is spent.",
        },
        {
          key: "reviewerFallback",
          group: "Model fallbacks",
          label: "Reviewer fallback",
          ...fromEnv("SEOS_V2_REVIEWER_FALLBACK", "off", fallbackTo),
          notes: "Where review work goes while Claude is spent.",
        },
        {
          key: "opencodeFallback",
          group: "Model fallbacks",
          label: "OpenCode fallback",
          ...fromEnv("SEOS_V2_OPENCODE_FALLBACK", "off", fallbackTo),
          notes:
            "A used-up OpenCode limit moves its work to Sonnet 5.5 or GPT-6.2 Sol by itself, and back. Set this only to keep OpenCode work off it all the time." +
            (this.opencodeLimitedUntil() > Date.now() ? ` The limit is used up now; SEOS tries OpenCode again at ${utcMinute(this.opencodeLimitedUntil())}.` : ""),
        },
        {
          key: "meteredEnabled",
          group: "Spend",
          label: "Metered (paid) overflow",
          value: Boolean(policy.meteredEnabled),
          source: "policy",
          notes: "When off, nothing runs on pay-per-use routes.",
        },
        {
          key: "monthlyMeteredCapUsd",
          group: "Spend",
          label: "Monthly metered cap (USD)",
          value: policy.monthlyMeteredCapUsd ?? null,
          source: "policy",
          notes: "Ceiling for pay-per-use spend in a month.",
        },
      ];
      return {
        settings: rows.map((r) => {
          const row = { editable: false, ...r };
          return EDITABLE_SETTINGS[row.key] ? owned(row.key, row) : row;
        }),
      };
    },

    /** The stream cap the scheduler uses: the owner's change, else the policy file, else 3. */
    maxConcurrentWorkstreams() {
      const o = this.getSettingOverride("maxConcurrentWorkstreams");
      return Number(o?.value) || policy.maxConcurrentWorkstreams || 3;
    },

    getSettingOverride(key) {
      const raw = this.getMeta(`setting:${key}`);
      const v = raw ? parseJson(raw, null) : null;
      return v && v.value !== undefined && v.value !== null ? v : null;
    },

    /**
     * Owner change to an editable setting. `value: null` goes back to the default.
     * Settings the scheduler reads from the environment are applied to `env` too, so the
     * running control plane uses them at once; applySettingOverrides re-applies them on boot.
     */
    setSetting(key, value, { actor = "owner", env = process.env } = {}) {
      assertOwnerOnly(actor, "change settings");
      if (key === "autoMerge" || key === "autoScope") {
        // These have their own endpoints, which also sweep what is already waiting.
        throw Object.assign(new Error(`${key} has its own switch: /v1/settings/${key === "autoMerge" ? "auto-merge" : "auto-scope"}`), { status: 400, code: "E_SETTING" });
      }
      const spec = EDITABLE_SETTINGS[key];
      if (!spec) throw Object.assign(new Error(`${key} can't be changed here`), { status: 400, code: "E_SETTING" });
      let next = value;
      if (next !== null) {
        if (spec.type === "int") {
          next = Number(next);
          if (!Number.isInteger(next) || next < spec.min || next > spec.max) {
            throw Object.assign(new Error(`${key} must be a whole number from ${spec.min} to ${spec.max}`), { status: 400, code: "E_SETTING" });
          }
        } else if (spec.type === "bool") {
          if (typeof next !== "boolean") throw Object.assign(new Error(`${key} must be true or false`), { status: 400, code: "E_SETTING" });
        } else if (spec.type === "enum") {
          next = String(next).toLowerCase().trim();
          if (!spec.values.includes(next)) {
            throw Object.assign(new Error(`${key} must be one of ${spec.values.join(", ")}`), { status: 400, code: "E_SETTING" });
          }
        }
      }
      if (next === null) {
        db.prepare("DELETE FROM meta WHERE key = ?").run(`setting:${key}`);
      } else {
        this.setMeta(`setting:${key}`, JSON.stringify({ value: next, actor, at: now() }));
      }
      if (spec.envKey) applyEnvSetting(env, spec, next);
      return { key, value: next, actor, reset: next === null };
    },

    /** On boot: put the owner's saved changes back over the server environment. */
    applySettingOverrides(env = process.env) {
      const applied = [];
      for (const [key, spec] of Object.entries(EDITABLE_SETTINGS)) {
        if (!spec.envKey) continue;
        const o = this.getSettingOverride(key);
        if (!o) continue;
        applyEnvSetting(env, spec, o.value);
        applied.push(key);
      }
      return applied;
    },

    /**
     * With auto-scope on, a stream parked only for a scope change gets the paths it asked
     * for (an attempt's scope-gap paths, or paths a scope-gap review names) and goes back
     * to work only if every named path is covered: a review park through allowFixup,
     * an attempt park through resume. Partial grants keep the stream parked for the
     * owner; broad, risky or unreadable requests are logged once per park.
     */
    sweepAutoScope({ actor = "owner-auto-scope" } = {}) {
      if (!this.getAutoScope()) return [];
      const out = [];
      const parked = db
        .prepare("SELECT id, key, epic_id, scope_globs FROM workstreams WHERE state = ?")
        .all(WorkstreamState.waiting_human);
      for (const ws of parked) {
        const ev = latestPark(db, ws.id);
        if (!isScopePark(ev)) continue;
        const p = ev.payload;
        const review = ev.type === "review_verdict";
        const tried = db
          .prepare(
            `SELECT 1 FROM events WHERE workstream_id = ? AND json_extract(payload_json, '$.code') = 'auto_scope_skipped'
               AND json_extract(payload_json, '$.parkEventId') = ?`
          )
          .get(ws.id, ev.id);
        if (tried) continue;
        const request = scopeRequest(db, ws, { park: ev });
        // Grant only from the plain list; anything else the park names is the owner's to add.
        const plain = normalizeScope(review ? scopePathsFromReview(p) : p.paths);
        const globs = plain.filter((g) => !scopeCovers(request.current, g) && isAutoScopeGlob(g));
        const left = request.asked.filter((g) => !scopeCovers([...request.current, ...globs], g));
        const reason = `auto-approved scope change${left.length ? `; still outside its scope: ${listPaths(left)}` : ""}`;
        try {
          if (!globs.length) throw new Error(heldReason(request));
          withTransaction(db, () => {
            this.widenScope(ws.id, { globs, actor, reason });
            if (left.length) {
              // Keep the safe grants but never spend a run without the remaining owner-only paths.
              const held = heldReason({ asked: left, alreadyAllowed: [] });
              appendEvent({
                orgId,
                epicId: ws.epic_id,
                workstreamId: ws.id,
                type: "progress",
                payload: {
                  summary: `${ws.key}: scope change left for the owner (${held})`,
                  code: "auto_scope_skipped",
                  parkEventId: ev.id,
                  asked: left,
                },
              });
            } else if (review) {
              this.allowFixup(ws.id, { actor, reason });
            } else {
              this.resumeWorkstream(ws.id, { actor, reason });
            }
          });
          out.push({
            workstreamId: ws.id,
            key: ws.key,
            added: globs,
            ...(left.length ? { skipped: heldReason({ asked: left, alreadyAllowed: [] }) } : {}),
          });
        } catch (err) {
          appendEvent({
            orgId,
            epicId: ws.epic_id,
            workstreamId: ws.id,
            type: "progress",
            payload: {
              summary: `${ws.key}: scope change left for the owner (${String(err.message).slice(0, 2000)})`,
              code: "auto_scope_skipped",
              parkEventId: ev.id,
              asked: request.asked,
            },
          });
          out.push({ workstreamId: ws.id, key: ws.key, skipped: err.message });
        }
      }
      return out;
    },

    /**
     * Everything waiting on the owner, one row each: plan approvals and every stream parked
     * for a person (scope requests, rejected reviews, pauses, other blockers). A stream parked
     * twice or more in a row for the same reason carries `repeat`.
     */
    listNeedsYou() {
      const items = [];
      for (const w of this.listWorkerHeartbeats()) {
        if (!w.claudeLogin?.needed) continue;
        items.push({
          id: `login:${w.id}`,
          kind: "login",
          workerId: w.id,
          title: `Claude isn't logged in on ${w.meta?.hostname || w.id}`,
          summary: `Claude launches skip this worker until you log in again. ${w.claudeLogin.message || ""}`.trim(),
          since: w.claudeLogin.since,
        });
      }
      for (const e of this.listEpics().filter((x) => x.state === "awaiting_approval")) {
        items.push({ id: `plan:${e.id}`, kind: "plan", epicId: e.id, epicTitle: e.title, title: e.title, since: e.updatedAt });
      }
      const parked = db
        .prepare(
          `SELECT w.*, e.title AS epic_title FROM workstreams w JOIN epics e ON e.id = w.epic_id
           WHERE w.state = ? AND e.org_id = ? ORDER BY w.updated_at ASC`
        )
        .all(WorkstreamState.waiting_human, orgId);
      for (const ws of parked) {
        const parks = parkHistory(db, ws.id, 10);
        const last = parks[0];
        const p = last?.payload || {};
        const reviewPark = last?.type === "review_verdict";
        const scopeAsk = isScopePark(last);
        const kind = scopeAsk ? "scope" : reviewPark ? "review" : p.code === "paused" ? "paused" : "parked";
        const row = {
          id: `ws:${ws.id}`,
          kind,
          epicId: ws.epic_id,
          epicTitle: ws.epic_title,
          workstreamId: ws.id,
          key: ws.key,
          title: ws.title || ws.key,
          code: last ? parkCode(last) : null,
          summary: String((reviewPark ? p.reviewSummary || p.summary : p.summary) || "").slice(0, 600),
          since: last?.createdAt || ws.updated_at,
        };
        const scope = scopeAsk || reviewPark ? scopeRequest(db, ws, { park: last }) : null;
        if (scope && (scopeAsk || scope.asked.length)) {
          row.scope = {
            ...scope,
            heldBecause: heldBecause(db, ws.id, last, scope),
            locks: scope.asked.map((g) => this.scopeLockHolder(ws.id, g)).filter(Boolean),
          };
        }
        let repeat = 0;
        for (const ev of parks) {
          if (parkCode(ev) !== row.code) break;
          repeat += 1;
        }
        if (repeat >= 2) row.repeat = { count: repeat, code: row.code };
        items.push(row);
      }
      return { items, count: items.length, asOf: now() };
    },

    /** The files a parked stream still needs the owner's OK for, or null when it asks for none. */
    openScopeRequest(workstreamId) {
      const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
      if (ws?.state !== WorkstreamState.waiting_human) return null;
      const park = latestPark(db, ws.id);
      const request = scopeRequest(db, ws, { park });
      return isScopePark(park) || (park?.type === "review_verdict" && request.asked.length) ? request : null;
    },

    /** The other stream holding `glob` in the same repo, or null. */
    scopeLockHolder(workstreamId, glob) {
      const row = db
        .prepare(
          `SELECT l.resource_key, w.id, w.key, w.state, w.epic_id,
                  EXISTS(SELECT 1 FROM leases WHERE workstream_id = w.id) AS leased
           FROM scope_locks l JOIN workstreams w ON w.id = l.workstream_id
           WHERE l.resource_key = ? AND l.workstream_id <> ?
             AND l.repo_id IS (SELECT e.repo_id FROM workstreams x JOIN epics e ON e.id = x.epic_id WHERE x.id = ?)`
        )
        .get(glob, workstreamId, workstreamId);
      return row ? serializeLock(row) : null;
    },

    /** Scope locks in the repo of `epicId` (every epic in that repo), or in every repo. */
    listScopeLocks({ epicId = null } = {}) {
      const rows = db
        .prepare(
          `SELECT l.resource_key, w.id, w.key, w.state, w.epic_id,
                  EXISTS(SELECT 1 FROM leases WHERE workstream_id = w.id) AS leased
           FROM scope_locks l JOIN workstreams w ON w.id = l.workstream_id
           WHERE l.org_id = ? AND (? IS NULL OR l.repo_id = (SELECT repo_id FROM epics WHERE id = ?))
           ORDER BY l.resource_key`
        )
        .all(orgId, epicId, epicId);
      return { locks: rows.map(serializeLock) };
    },

    /**
     * Owner's answer to a scope request: add the paths, then resume the stream (blocker park)
     * or allow its fix round (review park), in one transaction, as sweepAutoScope does.
     * Named files left out are refused (409 scope_gap) unless inScope says to go on without them.
     */
    scopeDecision(workstreamId, { globs = [], actor = "owner", reason = null, inScope = false } = {}) {
      assertOwnerOnly(actor, "decide a scope request");
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if (ws.state !== WorkstreamState.waiting_human) {
          throw Object.assign(new Error(`${ws.key} is not waiting on you (state ${ws.state})`), { status: 409 });
        }
        const why = reason || "owner approved the scope change";
        const { added } = this.widenScope(ws.id, { globs, actor, reason: why });
        const park = latestParkReason(db, ws.id);
        if (park.type === "review_verdict") this.allowFixup(ws.id, { actor, reason: why, inScope });
        else this.resumeWorkstream(ws.id, { actor, reason: why, inScope });
        return { workstream: this.getWorkstream(ws.id), added };
      });
    },

    /**
     * Move `glob` from the stream holding it to `workstreamId`. Only while the holder is not
     * running (no lease). The holder loses the path from its scope and its lock; the target
     * gains it in its scope and takes the lock at its next claim.
     */
    transferScope(workstreamId, { glob, actor = "owner", reason = null } = {}) {
      assertOwnerOnly(actor, "move a scope path");
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        const [g] = normalizeScope([glob]);
        if (!g) throw Object.assign(new Error("glob required"), { status: 400 });
        const holder = this.scopeLockHolder(ws.id, g);
        if (!holder) throw Object.assign(new Error(`no other stream holds ${g}`), { status: 409 });
        if (holder.running) {
          throw Object.assign(
            new Error(`${holder.key} is running and holds ${g}; wait for it or depend on it`),
            { status: 409, code: "E03" }
          );
        }
        const from = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(holder.workstreamId);
        db.prepare("DELETE FROM scope_locks WHERE workstream_id = ? AND resource_key = ?").run(from.id, g);
        const left = normalizeScope(parseJson(from.scope_globs, [])).filter((x) => x !== g);
        db.prepare("UPDATE workstreams SET scope_globs = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(left), now(), from.id);
        appendEvent({
          orgId,
          epicId: from.epic_id,
          workstreamId: from.id,
          type: "progress",
          payload: {
            summary: `${from.key}: ${actor} moved ${g} to ${ws.key}${reason ? ` (${String(reason).slice(0, 300)})` : ""}`,
            code: "scope_transferred_out",
            actor,
            glob: g,
            to: ws.id,
            scopeGlobs: left,
          },
        });
        const { added } = this.widenScope(ws.id, { globs: [g], actor, reason: reason || `moved from ${from.key}` });
        return { workstream: this.getWorkstream(ws.id), from: this.getWorkstream(from.id), added };
      });
    },

    /** Make `workstreamId` wait for `onWorkstreamId` (same epic) to merge. */
    addDependency(workstreamId, { onWorkstreamId, actor = "owner", condition = "merged" } = {}) {
      assertOwnerOnly(actor, "add a dependency");
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        const on = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(onWorkstreamId);
        if (!ws || !on) throw Object.assign(new Error("not found"), { status: 404 });
        if (ws.id === on.id) throw Object.assign(new Error("a stream cannot depend on itself"), { status: 400 });
        if (ws.epic_id !== on.epic_id) {
          throw Object.assign(new Error(`${on.key} is in another epic; wait for it to finish instead`), { status: 409 });
        }
        if (!["merged", "completed"].includes(condition)) {
          throw Object.assign(new Error("condition must be merged or completed"), { status: 400 });
        }
        if (dependsOn(db, on.id, ws.id)) {
          throw Object.assign(new Error(`${on.key} already waits on ${ws.key}; that would be a loop`), { status: 409 });
        }
        db.prepare(
          `INSERT OR IGNORE INTO dependency_edges(id, epic_id, from_workstream_id, to_workstream_id, condition)
           VALUES (?, ?, ?, ?, ?)`
        ).run(newId("dep"), ws.epic_id, on.id, ws.id, condition);
        if (ws.state === WorkstreamState.ready && hasUnmetDependencies(db, ws.id)) {
          db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(WorkstreamState.blocked_dependency, now(), ws.id);
        }
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "progress",
          payload: { summary: `${ws.key} now waits for ${on.key} (${condition}), set by ${actor}`, code: "dependency_added", actor, on: on.id },
        });
        return { workstream: this.getWorkstream(ws.id) };
      });
    },

    /** Lapsed Claude login on a worker: { needed, message, since, launchId } or null. */
    claudeLoginState(workerId) {
      const raw = this.getMeta(`claude_login:${workerId}`);
      const v = raw ? parseJson(raw, null) : null;
      return v && v.needed ? v : null;
    },

    markClaudeLoginNeeded(workerId, { message = "", launchId = null } = {}) {
      const prev = this.claudeLoginState(workerId);
      const v = {
        needed: true,
        message: String(message || "").slice(0, 500),
        since: prev?.since || now(),
        launchId,
      };
      this.setMeta(`claude_login:${workerId}`, JSON.stringify(v));
      return v;
    },

    /** Owner says the login is fixed, or a Claude launch on that worker just succeeded. */
    clearClaudeLogin(workerId, { actor = "owner", reason = null } = {}) {
      if (actor !== "worker") assertOwnerOnly(actor, "clear a worker's login warning");
      const had = Boolean(this.claudeLoginState(workerId));
      if (had) {
        this.setMeta(`claude_login:${workerId}`, JSON.stringify({ needed: false, clearedAt: now(), actor, reason }));
      }
      return { workerId, cleared: had };
    },

    /**
     * Ask a worker to open the Claude login in Terminal on its Mac. Only this fixed
     * command kind exists; the worker runs its own configured login command.
     */
    requestClaudeLogin(workerId, { actor = "owner" } = {}) {
      assertOwnerOnly(actor, "ask a worker to open the Claude login");
      if (!this.getWorkerHeartbeat(workerId)) {
        throw Object.assign(new Error("worker not found"), { status: 404 });
      }
      const command = { id: newId("cmd"), kind: "claude_login", at: now(), actor };
      this.setMeta(`worker_command:${workerId}`, JSON.stringify(command));
      return { workerId, command };
    },

    /** Hand a waiting command to its worker once (delivered with the heartbeat reply). */
    takeWorkerCommand(workerId) {
      const key = `worker_command:${workerId}`;
      const command = parseJson(this.getMeta(key) || "null", null);
      if (!command) return null;
      db.prepare("DELETE FROM meta WHERE key = ?").run(key);
      // A login request older than 15 minutes is stale; don't pop Terminal up long after.
      if (Date.now() - Date.parse(command.at) > 15 * 60_000) return null;
      return command;
    },

    getCapabilities() {
      const mode = process.env.SEOS_V2_MODE || "mock";
      const runtime =
        mode === "cezar" ? "cezar" : mode === "opencode" ? "opencode" : "mock";
      const githubLive =
        process.env.SEOS_V2_GITHUB_LIVE === "1" &&
        Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN) &&
        Boolean(process.env.GITHUB_WEBHOOK_SECRET);
      const autoMerge = this.getAutoMerge();
      return {
        mode,
        contractVersion: "2.0.0-0",
        autoMerge,
        autoScope: this.getAutoScope(),
        meteredEnabled: Boolean(policy.meteredEnabled),
        warmingEnabled: Boolean(policy.context?.warming?.enabled),
        adapters: {
          runtime,
          github: githubLive ? "github-live" : "mock",
        },
        cezar: {
          pin: "cezar-run@0.20.0",
          live: process.env.SEOS_V2_CEZAR_LIVE === "1" && Boolean(process.env.CEZAR_BASE_URL),
          start: "pinned",
          resume: "pinned",
          cancel: "pinned",
          nativeInbox: "messages",
          usageBreakdown: "tokens_cost_cache_unknown",
          auth: "perimeter_only",
          modeFlipBlockedOn: ["cez_dry_run_cockpit"],
          correlation: "seos_durable_ledger",
        },
        opencode: {
          live: process.env.SEOS_V2_OPENCODE_LIVE === "1",
          paidRoutesAuthorized: false,
          bedrockRoutesAuthorized: false,
          goCatalog: ["GLM 5.3", "DeepSeek Flash"],
        },
        subscriptions: {
          claudePro: {
            live: process.env.SEOS_V2_CLAUDE_LIVE === "1",
            models: ["Sonnet 5.5", "Opus 5.5"],
          },
          chatGptPlus: {
            live: process.env.SEOS_V2_CODEX_LIVE === "1",
            models: ["GPT-6.2 Sol", "GPT-6.2 Astra", "Codex"],
            defaultModel: "gpt-6.2-sol",
          },
        },
        ownerBudget: ownerBudget ? summarizeOwnerBudget(ownerBudget) : policy.ownerBudget || null,
        notes: [
          "A10 approved 2026-12-01. Owner matrix runtime routes OpenCode Go / Claude Pro / ChatGPT Plus by role.",
          "Cezar pin locked (ADR 0002); dry cockpit live; mode flip waits on CEZ_DRY_RUN=0.",
          "Claude Pro wired via Claude Code CLI when SEOS_V2_CLAUDE_LIVE=1.",
          "ChatGPT Plus / Codex live when SEOS_V2_CODEX_LIVE=1 + CODEX_HOME auth mount.",
          "Bedrock/Ergo and metered reserve remain OFF.",
          autoMerge
            ? "Auto-merge ON — review-ok PRs squash-merge without a second human click."
            : "Auto-merge OFF — review-ok PRs wait for a human merge (or turn auto-merge on).",
          "Intentional OFF: warming, paid auto-enable.",
        ],
      };
    },

    getPortfolio() {
      const epics = db
        .prepare(
          `SELECT e.*, r.full_name AS repo
           FROM epics e JOIN repositories r ON r.id = e.repo_id
           WHERE e.org_id = ?
           ORDER BY e.updated_at DESC`
        )
        .all(orgId);
      const budget = db.prepare("SELECT * FROM budget_ledger WHERE org_id = ?").get(orgId);
      return {
        orgId,
        epics: epics.map(serializeEpic),
        budget: {
          meteredRemainingUsd: (budget?.metered_remaining_micros || 0) / 1_000_000,
          unknownExposureUsd: (budget?.unknown_exposure_micros || 0) / 1_000_000,
          freshness: "local",
          observedAt: budget?.updated_at || null,
        },
        capabilities: this.getCapabilities(),
      };
    },

    listEpics() {
      return db
        .prepare(
          `SELECT e.*, r.full_name AS repo FROM epics e
           JOIN repositories r ON r.id = e.repo_id
           WHERE e.org_id = ? ORDER BY e.updated_at DESC`
        )
        .all(orgId)
        .map(serializeEpic);
    },

    getEpic(epicId) {
      const epic = db
        .prepare(
          `SELECT e.*, r.full_name AS repo FROM epics e
           JOIN repositories r ON r.id = e.repo_id WHERE e.id = ? AND e.org_id = ?`
        )
        .get(epicId, orgId);
      if (!epic) return null;
      const plans = db
        .prepare(
          `SELECT * FROM plan_revisions WHERE epic_id = ? ORDER BY revision DESC`
        )
        .all(epicId)
        .map((p) => ({
          id: p.id,
          revision: p.revision,
          digest: p.digest,
          approved: Boolean(p.approved),
          approvedBy: p.approved_by,
          approvedAt: p.approved_at,
          plan: parseJson(p.plan_json, {}),
          createdAt: p.created_at,
        }));
      const workstreams = db
        .prepare(`SELECT * FROM workstreams WHERE epic_id = ? ORDER BY key`)
        .all(epicId)
        .map(serializeWorkstream);
      const deps = db
        .prepare(`SELECT * FROM dependency_edges WHERE epic_id = ?`)
        .all(epicId)
        .map((d) => ({
          from: d.from_workstream_id,
          to: d.to_workstream_id,
          condition: d.condition,
        }));
      return {
        ...serializeEpic(epic),
        ...(CLOSED_EPIC.has(epic.state) ? { completion: latestCompletion(db, epicId) } : {}),
        plans,
        workstreams,
        dependencies: deps,
      };
    },

    getTimeline(epicId) {
      return db
        .prepare(
          `SELECT * FROM events WHERE epic_id = ? AND org_id = ? ORDER BY sequence ASC`
        )
        .all(epicId, orgId)
        .map((e) => ({
          id: e.id,
          sequence: e.sequence,
          type: e.type,
          visibility: e.visibility,
          workstreamId: e.workstream_id,
          payload: parseJson(e.payload_json, {}),
          createdAt: e.created_at,
          publication: "local",
        }));
    },

    createEpic({
      title,
      objective,
      repoFullName = "local/sandbox",
      githubIssueRef = null,
    }) {
      return withTransaction(db, () => {
        const repo = ensureRepo(db, orgId, repoFullName);
        const id = newId("epic");
        const ts = now();
        db.prepare(
          `INSERT INTO epics(id, org_id, repo_id, title, objective, state, github_issue_ref, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          orgId,
          repo.id,
          title,
          objective,
          EpicState.draft,
          githubIssueRef || null,
          ts,
          ts
        );
        appendEvent({
          orgId,
          epicId: id,
          type: "progress",
          payload: { summary: "Managed epic created; awaiting plan." },
        });
        db.prepare(
          `INSERT INTO audit_log(id, org_id, actor, action, details_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(newId("aud"), orgId, "owner", "epic.create", JSON.stringify({ id }), ts);
        return this.getEpic(id);
      });
    },

    proposePlan(epicId, plan, actor = "planner") {
      return withTransaction(db, () => {
        const epic = db
          .prepare("SELECT * FROM epics WHERE id = ? AND org_id = ?")
          .get(epicId, orgId);
        if (!epic) throw Object.assign(new Error("epic not found"), { status: 404 });
        if ([EpicState.cancelled, EpicState.completed].includes(epic.state)) {
          throw Object.assign(new Error("epic not editable"), { status: 409 });
        }
        validatePlanDag(plan);
        assertMilestoneOrder(this, epicId, plan);
        const digest = planDigest(plan);
        const same = db
          .prepare(
            `SELECT id FROM plan_revisions WHERE epic_id = ? AND digest = ? ORDER BY revision DESC LIMIT 1`
          )
          .get(epicId, digest);
        if (same) {
          // Idempotent re-request of identical seed/plan.
          return this.getEpic(epicId);
        }
        const last = db
          .prepare(
            "SELECT COALESCE(MAX(revision), 0) AS m FROM plan_revisions WHERE epic_id = ?"
          )
          .get(epicId);
        const revision = last.m + 1;
        const planId = newId("plan");
        const ts = now();
        db.prepare(
          `INSERT INTO plan_revisions(id, epic_id, revision, digest, plan_json, approved, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)`
        ).run(planId, epicId, revision, digest, JSON.stringify(plan), ts);

        // Re-plan in place: a key already on a live row keeps that row (its history, lease
        // and GitHub issue); deleting it would break FKs once a stream has ever launched.
        db.prepare("DELETE FROM dependency_edges WHERE epic_id = ?").run(epicId);
        const replaceable = ["planned", "awaiting_approval", "blocked_dependency", "ready"];
        const finished = ["merged", "completed", "cancelled", "failed"];
        const live = new Map(
          db
            .prepare("SELECT * FROM workstreams WHERE epic_id = ? ORDER BY created_at ASC")
            .all(epicId)
            .filter((w) => !finished.includes(w.state))
            .map((w) => [w.key, w])
        );
        const planKeys = new Set(plan.workstreams.map((w) => w.key));
        for (const row of live.values()) {
          if (planKeys.has(row.key) || !replaceable.includes(row.state)) continue;
          try {
            db.prepare("DELETE FROM workstreams WHERE id = ?").run(row.id);
          } catch {
            db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(
              WorkstreamState.cancelled,
              ts,
              row.id
            );
          }
        }

        const keyToId = {};
        for (const ws of plan.workstreams) {
          const scope = JSON.stringify(ws.scopeGlobs || ws.scope || []);
          const existing = live.get(ws.key);
          if (existing) {
            keyToId[ws.key] = existing.id;
            const state = replaceable.includes(existing.state)
              ? WorkstreamState.awaiting_approval
              : existing.state; // in flight (e.g. leased): keep running, only its edges change
            db.prepare(
              `UPDATE workstreams SET title = ?, role = ?, state = ?, scope_globs = ?, updated_at = ? WHERE id = ?`
            ).run(ws.title || ws.key, ws.role || "implementer", state, scope, ts, existing.id);
            continue;
          }
          const wsId = newId("ws");
          keyToId[ws.key] = wsId;
          db.prepare(
            `INSERT INTO workstreams(id, epic_id, org_id, key, title, role, state, scope_globs, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            wsId,
            epicId,
            orgId,
            ws.key,
            ws.title || ws.key,
            ws.role || "implementer",
            WorkstreamState.awaiting_approval,
            scope,
            ts,
            ts
          );
        }
        for (const edge of plan.dependencies || []) {
          const from = keyToId[edge.from];
          const to = keyToId[edge.to];
          if (!from || !to) {
            throw Object.assign(new Error(`unknown dependency edge ${edge.from}->${edge.to}`), {
              status: 400,
            });
          }
          db.prepare(
            `INSERT INTO dependency_edges(id, epic_id, from_workstream_id, to_workstream_id, condition)
             VALUES (?, ?, ?, ?, ?)`
          ).run(newId("dep"), epicId, from, to, edge.condition || "merged");
        }

        db.prepare(
          `UPDATE epics SET state = ?, updated_at = ? WHERE id = ?`
        ).run(EpicState.awaiting_approval, ts, epicId);

        appendEvent({
          orgId,
          epicId,
          type: "decision_proposed",
          payload: {
            summary: `Plan revision ${revision} proposed`,
            digest,
            actor,
          },
        });

        return this.getEpic(epicId);
      });
    },

    /**
     * A steward agent acting in the owner's name (plan item 9, option A). Allowed only when the
     * call says so, the agent is a configured steward and the owner's Agent approvals switch is
     * on. Returns what to record as the actor. Agents acting as themselves still get E08.
     */
    actingForOwner(actor, onBehalfOf, what) {
      const e08 = (message) => Object.assign(new Error(message), { status: 403, code: "E08" });
      if (onBehalfOf !== "owner") throw e08(`agents can't ${what}; only the owner can`);
      if (!isStewardActor(actor)) throw e08(`only a configured steward can ${what} in the owner's name`);
      if (!this.getSettingOverride("agentApprovals")?.value) {
        throw e08(`Agent approvals are off. The owner can turn them on in Settings to let a steward ${what} in their name.`);
      }
      return `owner via MCP (${String(actor).trim().toLowerCase()})`;
    },

    /** The milestone the owner picked to plan next, if any. Cleared once a plan for it is approved. */
    getNextMilestone(epicId) {
      return this.getMeta(`next_milestone:${epicId}`) || null;
    },

    /**
     * Check a milestone edit and work out the result, without saving. Owner, or a steward in
     * the owner's name (which must pin expectedDigest). Running or finished milestones keep their
     * checklist and place; only their title can change.
     */
    planMilestoneEdit(epicId, { changes = [], next, expectedDigest = null, actor = "owner", onBehalfOf = null, objective } = {}) {
      const epic = this.getEpic(epicId);
      if (!epic) throw Object.assign(new Error("epic not found"), { status: 404 });
      const bad = (message, status = 400, code = "E_MILESTONE") => Object.assign(new Error(message), { status, code });
      let recordedBy = actor;
      if (isAgentActor(actor)) {
        recordedBy = this.actingForOwner(actor, onBehalfOf, "change milestones");
        if (!expectedDigest) throw bad("a change in the owner's name must name the milestones digest it was shown", 400, "E_DIGEST");
      }
      const base = typeof objective === "string" ? objective : epic.objective || "";
      const digest = milestonesDigest(base);
      if (expectedDigest && expectedDigest !== digest) {
        throw bad("The milestones changed since they were shown. Look again before changing them.", 409, "E_STALE");
      }
      const status = milestoneStatus(epic, this.listWorkstreams({ epicId }), this.provenCriteria(epicId)).milestones;
      const started = new Map(status.map((m) => [m.id, !["not_started", "draft"].includes(m.status) ? m.status : null]));
      const up = (id) => String(id || "").toUpperCase();
      for (const c of Array.isArray(changes) ? changes : []) {
        if (c?.op === "setBullets" && started.get(up(c.id))) {
          throw bad(`${up(c.id)} is ${started.get(up(c.id))}; its checklist can't change now`, 409);
        }
        if (c?.op === "move" && started.get(up(c.id))) {
          throw bad(`${up(c.id)} is ${started.get(up(c.id))}; only milestones that haven't started can move`, 409);
        }
        const anchorAt = c?.op === "add" && c.after ? status.findIndex((m) => m.id === up(c.after)) : -1;
        if (anchorAt !== -1) {
          const later = status.slice(anchorAt + 1);
          const blocked = later.find((m) => started.get(m.id));
          if (blocked) throw bad(`a new milestone can't go before ${blocked.id}, which is ${started.get(blocked.id)}`, 409);
        }
      }
      if (!(Array.isArray(changes) && changes.length) && next === undefined) throw bad("nothing to change");
      const result = Array.isArray(changes) && changes.length ? editMilestoneText(base, changes) : { objective: base, added: [] };
      // A moved milestone can sit next to a started one, but never ahead of one it was behind.
      const order = (text) => describeMilestones(text).map((m) => m.id);
      const was = order(base);
      const now = order(result.objective);
      for (const c of Array.isArray(changes) ? changes : []) {
        if (c?.op !== "move") continue;
        const id = up(c.id);
        const passed = was.slice(0, was.indexOf(id)).find((s) => started.get(s) && now.indexOf(s) > now.indexOf(id));
        if (passed) throw bad(`${id} can't move ahead of ${passed}, which is ${started.get(passed)}`, 409);
      }
      let nextPick = this.getNextMilestone(epicId);
      if (next !== undefined) {
        if (next === null || next === "") nextPick = null;
        else {
          const want = up(next);
          const after = describeMilestones(result.objective);
          if (!after.some((m) => m.id === want)) throw bad(`no milestone ${want}`);
          if (started.get(want) === "done") throw bad(`${want} is done; pick one that isn't`, 409);
          // Plans still go in milestone order, so everything before the pick must be done.
          const before = after.slice(0, after.findIndex((m) => m.id === want));
          const open = before.find((m) => started.get(m.id) !== "done" && !(m.bullets.length && m.bullets.every((b) => b.checked)));
          if (open) throw bad(`${open.id} comes before ${want} and isn't done; move ${want} ahead of it first`, 409);
          nextPick = want;
        }
      }
      return {
        epicId,
        digest,
        recordedBy,
        before: describeMilestones(base),
        after: describeMilestones(result.objective),
        added: result.added,
        next: nextPick,
        objective: result.objective,
        changed: result.objective !== base,
      };
    },

    /** Save a checked milestone edit (see planMilestoneEdit) and record who made it. */
    saveMilestoneEdit(epicId, { objective, next, recordedBy, reason = null, changes = [] }) {
      return withTransaction(db, () => {
        const row = db.prepare("SELECT objective FROM epics WHERE id = ?").get(epicId);
        if (!row) throw Object.assign(new Error("epic not found"), { status: 404 });
        if (typeof objective === "string" && objective !== row.objective) {
          db.prepare("UPDATE epics SET objective = ?, updated_at = ? WHERE id = ?").run(objective, now(), epicId);
        }
        if (next) this.setMeta(`next_milestone:${epicId}`, next);
        else db.prepare("DELETE FROM meta WHERE key = ?").run(`next_milestone:${epicId}`);
        const ops = (changes || []).map((c) => `${c.op} ${c.id || c.title || ""}`.trim());
        appendEvent({
          orgId,
          epicId,
          type: "milestones_edited",
          payload: {
            summary: `Milestones changed by ${recordedBy}${ops.length ? `: ${ops.join(", ")}` : ""}${next ? `; next to plan: ${next}` : ""}`,
            actor: recordedBy,
            changes: changes || [],
            next: next || null,
            reason,
          },
        });
        return this.getEpic(epicId);
      });
    },

    approvePlan(epicId, { digest, actor = "owner", authorized = true, onBehalfOf = null, reason = null } = {}) {
      return withTransaction(db, () => {
        if (!authorized) throw Object.assign(new Error("unauthorized approval"), { status: 403 });
        // Agents can't approve as themselves. A steward may approve in the owner's name only
        // with the owner's switch on and the exact digest the owner saw (option A, plan item 9).
        let approvedBy = actor;
        if (isAgentActor(actor)) {
          approvedBy = this.actingForOwner(actor, onBehalfOf, "approve plans");
          if (!digest) {
            throw Object.assign(new Error("an approval in the owner's name must name the plan digest"), { status: 400, code: "E_DIGEST" });
          }
        }
        const plan = db
          .prepare(
            `SELECT * FROM plan_revisions WHERE epic_id = ? ORDER BY revision DESC LIMIT 1`
          )
          .get(epicId);
        if (!plan) throw Object.assign(new Error("no plan"), { status: 404 });
        if (digest && digest !== plan.digest) {
          throw Object.assign(new Error("stale plan digest"), { status: 409 });
        }
        if (plan.approved) {
          return this.getEpic(epicId);
        }
        assertEpicOpen(db, epicId, "approve a plan");
        assertMilestoneOrder(this, epicId, parseJson(plan.plan_json, {}));
        const ts = now();
        db.prepare(
          `UPDATE plan_revisions SET approved = 1, approved_by = ?, approved_at = ? WHERE id = ?`
        ).run(approvedBy, ts, plan.id);
        const planned = parseJson(plan.plan_json, {})?.seed?.milestone;
        if (planned && this.getNextMilestone(epicId) === planned) {
          db.prepare("DELETE FROM meta WHERE key = ?").run(`next_milestone:${epicId}`);
        }
        db.prepare(`UPDATE epics SET state = ?, updated_at = ? WHERE id = ?`).run(
          EpicState.active,
          ts,
          epicId
        );

        // Only advance streams awaiting approval for this revision — never reset merged/completed.
        const workstreams = db
          .prepare(
            `SELECT * FROM workstreams WHERE epic_id = ? AND state = ?`
          )
          .all(epicId, WorkstreamState.awaiting_approval);
        for (const ws of workstreams) {
          const blocked = hasUnmetDependencies(db, ws.id);
          db.prepare(
            `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
          ).run(
            blocked ? WorkstreamState.blocked_dependency : WorkstreamState.ready,
            ts,
            ws.id
          );
        }

        appendEvent({
          orgId,
          epicId,
          type: "decision_approved",
          payload: {
            summary: `Plan digest ${plan.digest.slice(0, 12)} approved${approvedBy !== actor ? " (owner via MCP)" : ""}`,
            digest: plan.digest,
            actor: approvedBy,
            ...(approvedBy !== actor ? { agent: actor, reason: reason || null } : {}),
          },
        });
        enqueueOutbox(
          "github.comment",
          `approve:${plan.digest}`,
          { epicId, digest: plan.digest, marker: `seos:event:approve_${plan.id}` }
        );

        return this.getEpic(epicId);
      });
    },

    /**
     * What marking an epic completed would do: streams still open (they would be cancelled),
     * milestones that aren't done, and the state it ends in. An epic whose plan was never
     * approved did no work, so it is closed (cancelled) rather than completed.
     */
    epicCompletionPreview(epicId) {
      const epic = this.getEpic(epicId);
      if (!epic) throw Object.assign(new Error("epic not found"), { status: 404 });
      const { milestones } = milestoneStatus(epic, epic.workstreams, this.provenCriteria(epicId));
      return {
        epicId,
        state: epic.state,
        outcome: CLOSED_EPIC.has(epic.state)
          ? epic.state
          : epic.plans.some((p) => p.approved)
            ? EpicState.completed
            : EpicState.cancelled,
        open: epic.workstreams
          .filter(isOpenStream)
          .map((w) => ({ id: w.id, key: w.key, title: w.title, role: w.role, state: w.state, prRef: w.prRef })),
        merged: epic.workstreams.filter((w) => w.state === WorkstreamState.merged).length,
        unfinishedMilestones: milestones
          .filter((m) => m.status !== "done")
          .map((m) => ({ id: m.id, title: m.title, status: m.status })),
      };
    },

    /**
     * Owner marks an epic completed, or closes one that never started. Streams still open are cancelled with it, but only when
     * each one is named in cancelStreams, so no work is dropped unseen; otherwise 409 lists
     * them. Pull requests on GitHub are left alone. reopenEpic undoes all of it.
     */
    completeEpic(epicId, { actor = "owner", reason = null, cancelStreams = [] } = {}) {
      if (isAgentActor(actor)) {
        throw Object.assign(new Error("only the owner can mark an epic completed"), { status: 403, code: "E08" });
      }
      return withTransaction(db, () => {
        const preview = this.epicCompletionPreview(epicId);
        if (CLOSED_EPIC.has(preview.state)) return { epic: this.getEpic(epicId), cancelled: [], changed: false };
        const completed = preview.outcome === EpicState.completed;
        const [code, did] = completed ? ["epic_completed", "marked the epic completed"] : ["epic_closed", "closed the epic"];
        const named = new Set(Array.isArray(cancelStreams) ? cancelStreams : []);
        const unnamed = preview.open.filter((w) => !named.has(w.id));
        if (unnamed.length) {
          throw Object.assign(
            new Error(
              `${unnamed.length} work stream${unnamed.length === 1 ? " is" : "s are"} still open: ` +
                `${unnamed.map((w) => `${w.key} (${w.state})`).join(", ")}. Confirm cancelling them to ${completed ? "complete" : "close"} the epic.`
            ),
            { status: 409, code: "open_streams", open: preview.open }
          );
        }
        const ts = now();
        for (const w of preview.open) {
          db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(w.id);
          db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(w.id);
          db.prepare("UPDATE attempts SET state = ?, updated_at = ? WHERE workstream_id = ? AND state NOT IN (?, ?)").run(
            AttemptState.terminal,
            ts,
            w.id,
            AttemptState.terminal,
            AttemptState.lost
          );
          // Ended here so a launch queued before completing can't be picked up after a reopen.
          db.prepare(
            `UPDATE remote_launches SET state = 'failed', result_json = ?, updated_at = ?
             WHERE workstream_id = ? AND state IN ('queued', 'claimed')`
          ).run(JSON.stringify({ ok: false, code, message: `${actor} ${did}`, actor }), ts, w.id);
          db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(WorkstreamState.cancelled, ts, w.id);
          appendEvent({
            orgId,
            epicId,
            workstreamId: w.id,
            type: "cancelled",
            payload: { summary: `${w.key} cancelled: ${actor} ${did}`, code, actor, previousState: w.state },
          });
        }
        db.prepare("UPDATE epics SET state = ?, updated_at = ? WHERE id = ?").run(preview.outcome, ts, epicId);
        const cancelled = preview.open.map(({ id, key, title, state }) => ({ id, key, title, state }));
        const why = reason ? String(reason).slice(0, 500) : null;
        const details = {
          actor,
          reason: why,
          previousState: preview.state,
          cancelled,
          unfinishedMilestones: preview.unfinishedMilestones.map((m) => m.id),
        };
        appendEvent({
          orgId,
          epicId,
          type: code,
          payload: {
            summary:
              `${completed ? "Epic marked completed" : "Epic closed before it started"} by ${actor}` +
              `${cancelled.length ? `; cancelled ${cancelled.map((w) => w.key).join(", ")}` : ""}${why ? `: ${why}` : ""}`,
            ...details,
          },
        });
        db.prepare(
          "INSERT INTO audit_log(id, org_id, actor, action, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).run(newId("aud"), orgId, actor, completed ? "epic.complete" : "epic.close", JSON.stringify({ epicId, ...details }), ts);
        return { epic: this.getEpic(epicId), cancelled, changed: true };
      });
    },

    /**
     * Undo completeEpic: the epic goes back to the state it had, and so do the streams it
     * cancelled. One that a worker could pick up right away waits for the owner to resume it instead.
     */
    reopenEpic(epicId, { actor = "owner", reason = null } = {}) {
      if (isAgentActor(actor)) {
        throw Object.assign(new Error("only the owner can reopen an epic"), { status: 403, code: "E08" });
      }
      return withTransaction(db, () => {
        const epic = db.prepare("SELECT * FROM epics WHERE id = ? AND org_id = ?").get(epicId, orgId);
        if (!epic) throw Object.assign(new Error("epic not found"), { status: 404 });
        if (!CLOSED_EPIC.has(epic.state)) {
          throw Object.assign(new Error(`cannot reopen from ${epic.state}; only a completed or closed epic can be reopened`), { status: 409 });
        }
        const done = latestCompletion(db, epicId);
        const ts = now();
        const restored = [];
        // Dependents last, so their dependencies are already back when they are checked.
        const waits = (w) => w.state === WorkstreamState.blocked_dependency;
        const back = done?.cancelled || [];
        for (const was of [...back.filter((w) => !waits(w)), ...back.filter(waits)]) {
          const asIs = REOPEN_AS_IS.has(was.state) || (waits(was) && hasUnmetDependencies(db, was.id));
          const state = asIs ? was.state : WorkstreamState.waiting_human;
          const { changes } = db
            .prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ? AND epic_id = ? AND state = ?")
            .run(state, ts, was.id, epicId, WorkstreamState.cancelled);
          if (!changes) continue; // merged on GitHub in the meantime
          restored.push({ id: was.id, key: was.key, state });
          appendEvent({
            orgId,
            epicId,
            workstreamId: was.id,
            type: state === was.state ? "restored" : "blocker",
            payload: {
              summary:
                `${was.key} is back: ${actor} reopened the epic` +
                `${state === was.state ? "" : ` (it was ${was.state}). Resume it to go on.`}`,
              code: "epic_reopened",
              actor,
              previousState: was.state,
            },
          });
        }
        const state = done?.previousState || (epic.state === EpicState.cancelled ? EpicState.draft : EpicState.active);
        db.prepare("UPDATE epics SET state = ?, updated_at = ? WHERE id = ?").run(state, ts, epicId);
        const why = reason ? String(reason).slice(0, 500) : null;
        const details = { actor, reason: why, state, restored };
        appendEvent({
          orgId,
          epicId,
          type: "epic_reopened",
          payload: {
            summary:
              `Epic reopened by ${actor}` +
              `${restored.length ? `; brought back ${restored.map((w) => w.key).join(", ")}` : ""}${why ? `: ${why}` : ""}`,
            ...details,
          },
        });
        db.prepare(
          "INSERT INTO audit_log(id, org_id, actor, action, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).run(newId("aud"), orgId, actor, "epic.reopen", JSON.stringify({ epicId, ...details }), ts);
        return { epic: this.getEpic(epicId), restored };
      });
    },

    /**
     * Atomic claim: lease + scope locks + optional budget reservation.
     * Concurrent callers: exactly one winner per workstream; overlapping scope blocks.
     */
    claimWorkstream(
      workstreamId,
      {
        holder = "scheduler",
        paidCapMicros = null,
        provider = "Metered API reserve",
        pilotSlice = false,
      } = {}
    ) {
      return withTransaction(db, () => {
        const ws = db
          .prepare("SELECT * FROM workstreams WHERE id = ? AND org_id = ?")
          .get(workstreamId, orgId);
        if (!ws) throw Object.assign(new Error("workstream not found"), { status: 404 });

        const epic = db.prepare("SELECT * FROM epics WHERE id = ?").get(ws.epic_id);
        assertEpicOpen(db, ws.epic_id, `start ${ws.key}`);
        const plan = db
          .prepare(
            `SELECT * FROM plan_revisions WHERE epic_id = ? AND approved = 1 ORDER BY revision DESC LIMIT 1`
          )
          .get(ws.epic_id);
        if (!plan) {
          throw Object.assign(new Error("execution blocked: plan not approved"), {
            status: 409,
            code: "E01",
          });
        }
        const existing = db
          .prepare("SELECT * FROM leases WHERE workstream_id = ?")
          .get(ws.id);
        if (existing || ws.state === WorkstreamState.leased) {
          throw Object.assign(new Error("already leased"), { status: 409, code: "E04" });
        }
        if (hasUnmetDependencies(db, ws.id)) {
          throw Object.assign(new Error("blocked on dependency"), {
            status: 409,
            code: "E02",
          });
        }
        if (
          ![WorkstreamState.ready, WorkstreamState.queued, WorkstreamState.changes_requested].includes(
            ws.state
          )
        ) {
          throw Object.assign(new Error(`workstream not claimable (${ws.state})`), {
            status: 409,
          });
        }

        // Reviewers are read-only (spec §4/§7: one active *writer* per scope), so they
        // take no scope locks and can run beside the implementer they review.
        const scopeGlobs =
          String(ws.role || "").toLowerCase() === "reviewer" ? [] : parseJson(ws.scope_globs, []);
        for (const resource of normalizeScope(scopeGlobs)) {
          try {
            db.prepare(
              `INSERT INTO scope_locks(id, org_id, repo_id, resource_key, workstream_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`
            ).run(newId("lock"), orgId, epic.repo_id, resource, ws.id, now());
          } catch (err) {
            throw Object.assign(new Error(`scope locked: ${resource}`), {
              status: 409,
              code: "E03",
            });
          }
        }

        const cap =
          paidCapMicros ??
          Math.round((policy.perWorkstreamInitialPaidCapUsd || 2) * 1_000_000);
        // Owner matrix gates optional Bedrock/Ergo (and metered reserve when ledger metered is off).
        // Classic E10 ledger path remains when policy.meteredEnabled.
        if (paidCapMicros != null && paidCapMicros > 0) {
          const needsOwnerGate =
            /bedrock|ergo/i.test(provider) ||
            (/metered|overflow|api reserve/i.test(provider) && !policy.meteredEnabled);
          if (needsOwnerGate) {
            const admission = admitPaidSpend(
              {
                provider,
                amountUsd: paidCapMicros / 1_000_000,
                pilotSlice: Boolean(pilotSlice),
              },
              ownerBudget || undefined
            );
            if (!admission.ok) {
              throw Object.assign(new Error(admission.reason || "paid spend denied"), {
                status: 409,
                code: "E10",
                admission,
              });
            }
          }
        }
        if (policy.meteredEnabled) {
          const budget = db
            .prepare("SELECT * FROM budget_ledger WHERE org_id = ?")
            .get(orgId);
          if (!budget || budget.metered_remaining_micros < cap) {
            throw Object.assign(new Error("insufficient budget"), {
              status: 409,
              code: "E10",
            });
          }
          db.prepare(
            `UPDATE budget_ledger SET metered_remaining_micros = metered_remaining_micros - ?, updated_at = ? WHERE org_id = ?`
          ).run(cap, now(), orgId);
          db.prepare(
            `INSERT INTO reservations(id, org_id, workstream_id, amount_micros, state, created_at)
             VALUES (?, ?, ?, ?, 'held', ?)`
          ).run(newId("rsv"), orgId, ws.id, cap, now());
        }

        const fence = ws.fence_token + 1;
        const leaseId = newId("lease");
        const expires = new Date(Date.now() + 15 * 60_000).toISOString();
        db.prepare(
          `INSERT INTO leases(id, workstream_id, holder, fence_token, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(leaseId, ws.id, holder, fence, expires, now());
        db.prepare(
          `UPDATE workstreams SET state = ?, fence_token = ?, version = version + 1, updated_at = ? WHERE id = ?`
        ).run(WorkstreamState.leased, fence, now(), ws.id);

        const correlationId = newId("corr");
        const attemptId = newId("att");
        db.prepare(
          `INSERT INTO attempts(id, workstream_id, correlation_id, state, fence_token, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          attemptId,
          ws.id,
          correlationId,
          AttemptState.requested,
          fence,
          now(),
          now()
        );

        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "claim",
          payload: {
            summary: `Claimed ${ws.key}`,
            leaseId,
            attemptId,
            correlationId,
            fence,
            holder,
          },
        });

        return {
          leaseId,
          attemptId,
          correlationId,
          fenceToken: fence,
          workstream: this.getWorkstream(ws.id),
        };
      });
    },

    getWorkstream(id) {
      const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(id);
      return ws ? serializeWorkstreamDetailed(db, ws) : null;
    },

    listWorkstreams({ epicId } = {}) {
      if (epicId) {
        return db
          .prepare("SELECT * FROM workstreams WHERE epic_id = ? ORDER BY key")
          .all(epicId)
          .map((w) => serializeWorkstreamDetailed(db, w));
      }
      return db
        .prepare("SELECT * FROM workstreams WHERE org_id = ? ORDER BY updated_at DESC")
        .all(orgId)
        .map((w) => serializeWorkstreamDetailed(db, w));
    },

    /**
     * Live agent roster: one row per worker seen in the last day, with the run it
     * holds (workstream, role, model) or idle/offline.
     */
    agentRoster({ staleSeconds = 90, windowHours = 6 } = {}) {
      const workers = this.listWorkerHeartbeats({ staleSeconds }).filter(
        (w) => w.meta?.v2 && Date.now() - Date.parse(w.lastSeenAt) < windowHours * 3600_000
      );
      const claimed = this.listRemoteLaunches({ state: "claimed", limit: 100 });
      const titles = new Map(
        db.prepare("SELECT id, key, title FROM workstreams").all().map((w) => [w.id, w])
      );
      return workers.map((w) => {
        const launch = claimed.find((l) => l.claimedBy === w.id) || null;
        const intent = launch?.intent || {};
        const ws = launch ? titles.get(launch.workstreamId) : null;
        return {
          id: w.id,
          // The id is the stable identity (mac-<host>[-<slot>]); hostnames may end in digits too.
          displayName: w.id.replace(/^mac-/, ""),
          role: launch ? intent.role || null : null,
          status: launch ? (intent.repair ? "running fixup" : "running") : w.healthy ? "idle" : "offline",
          modelAlias: launch ? [intent.label, intent.provider].filter(Boolean).join(" · ") || null : null,
          currentAssignment: launch
            ? `${ws?.key || intent.workstreamKey || "?"} — ${ws?.title || intent.title || ""}`.trim()
            : null,
          runtime: w.meta?.runtime || null,
          since: launch?.claimedAt || null,
          lastSeenAt: w.lastSeenAt,
          launchId: launch?.id || null,
          epicId: launch?.epicId || null,
          workstreamId: launch?.workstreamId || null,
        };
      });
    },

    listAgents() {
      return db
        .prepare("SELECT * FROM agents WHERE org_id = ?")
        .all(orgId)
        .map((a) => ({
          id: a.id,
          role: a.role,
          displayName: a.display_name,
          status: a.status,
        }));
    },

    // Old plans can leave a reviewer in the queue after its target merged
    // manually. Retire only reviewers linked by an approved plan, not arbitrary
    // open issue threads, and never synthesize an approval.
    retireMergedReviewers() {
      return withTransaction(db, () => {
        const rows = db.prepare(`SELECT epic_id, plan_json FROM plan_revisions WHERE approved = 1
          ORDER BY revision DESC`).all();
        const seen = new Set();
        const retired = [];
        for (const row of rows) {
          const plan = parseJson(row.plan_json, {});
          for (const entry of plan.workstreams || []) {
            const key = row.epic_id + ":" + entry.key;
            if (seen.has(key)) continue;
            seen.add(key);
            if (entry.role !== "reviewer" || !entry.reviewsKey) continue;
            const reviewer = db.prepare("SELECT * FROM workstreams WHERE epic_id = ? AND key = ? AND org_id = ?")
              .get(row.epic_id, entry.key, orgId);
            const target = db.prepare("SELECT state FROM workstreams WHERE epic_id = ? AND key = ? AND org_id = ?")
              .get(row.epic_id, entry.reviewsKey, orgId);
            if (!reviewer || target?.state !== WorkstreamState.merged ||
                [WorkstreamState.completed, WorkstreamState.cancelled, WorkstreamState.merged].includes(reviewer.state)) continue;
            const ts = now();
            settleMergedWorkstream(db, reviewer, ts, WorkstreamState.cancelled, "review_target_merged");
            appendEvent({ orgId, epicId: row.epic_id, workstreamId: reviewer.id,
              type: "cancelled", payload: { summary: `${entry.key} retired: target ${entry.reviewsKey} already merged`, code: "review_target_merged" } });
            retired.push(reviewer.id);
          }
        }
        return retired;
      });
    },

    markMerged(workstreamId, { actor = "github-reconcile" } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        // E15: agents never merge
        if (isAgentActor(actor)) {
          throw Object.assign(new Error("E15: agent merge/push denied"), {
            status: 403,
            code: "E15",
          });
        }
        const ts = now();
        if (ws.state === WorkstreamState.merged) {
          return { workstream: serializeWorkstream(ws), unlocked: [], milestoneComplete: detectMilestoneComplete(db, ws.epic_id) };
        }
        settleMergedWorkstream(db, ws, ts);

        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "completed",
          payload: { summary: `${ws.key} merged`, actor },
        });

        const unlocked = unlockDependents(db, appendEvent, orgId, ws, ts, "merge");
        const milestoneRoll = detectMilestoneComplete(db, ws.epic_id);
        return {
          workstream: serializeWorkstream(
            db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
          ),
          unlocked,
          milestoneComplete: milestoneRoll,
        };
      });
    },

    /** Epics linked to a GitHub issue ("owner/repo#n"). */
    listEpicIdsByIssueRef(githubIssueRef) {
      return db
        .prepare("SELECT id FROM epics WHERE org_id = ? AND github_issue_ref = ?")
        .all(orgId, githubIssueRef)
        .map((r) => r.id);
    },

    /**
     * Re-sync title/objective from the GitHub issue (milestones, checkboxes).
     * Approved plans keep their own digest-locked copy; new drafts use this.
     */
    refreshEpicFromIssue(epicId, { title, objective, actor = "github" } = {}) {
      return withTransaction(db, () => {
        const row = db.prepare("SELECT * FROM epics WHERE id = ?").get(epicId);
        if (!row) throw Object.assign(new Error("epic not found"), { status: 404 });
        const nextTitle = String(title || "").trim() || row.title;
        const nextObjective = typeof objective === "string" && objective.trim() ? objective : row.objective;
        const changed = nextTitle !== row.title || nextObjective !== row.objective;
        if (changed) {
          db.prepare("UPDATE epics SET title = ?, objective = ?, updated_at = ? WHERE id = ?").run(
            nextTitle,
            nextObjective,
            now(),
            epicId
          );
          appendEvent({
            orgId,
            epicId,
            type: "epic_refreshed",
            payload: { summary: "Epic description refreshed from GitHub issue", actor },
          });
        }
        return { changed, epic: this.getEpic(epicId) };
      });
    },

    bindWorkstreamGithub(
      workstreamId,
      { githubIssueRef = null, githubIssueUrl = null, prRef = null, branch = null } = {}
    ) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if (ws.state === WorkstreamState.merged && prRef && prRef !== ws.pr_ref) {
          throw Object.assign(new Error("merged workstream PR is immutable"), { status: 409 });
        }
        const ts = now();
        db.prepare(
          `UPDATE workstreams SET
             github_issue_ref = COALESCE(?, github_issue_ref),
             github_issue_url = COALESCE(?, github_issue_url),
             pr_ref = COALESCE(?, pr_ref),
             branch = COALESCE(?, branch),
             updated_at = ?
           WHERE id = ?`
        ).run(githubIssueRef, githubIssueUrl, prRef, branch, ts, ws.id);
        return serializeWorkstream(
          db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
        );
      });
    },

    listUsedWorkstreamKeys(epicId) {
      return db
        .prepare("SELECT key FROM workstreams WHERE epic_id = ?")
        .all(epicId)
        .map((r) => r.key);
    },

    getLatestApprovedSeed(epicId) {
      const row = db
        .prepare(
          `SELECT plan_json FROM plan_revisions WHERE epic_id = ? AND approved = 1
           ORDER BY revision DESC LIMIT 1`
        )
        .get(epicId);
      const plan = parseJson(row?.plan_json, {});
      return plan?.seed || null;
    },

    /** The attempt reported that its requirement needs files outside the approved scope. */
    parkScopeGap(workstreamId, gap = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        const ts = now();
        db.prepare(
          `UPDATE attempts SET state = ?, updated_at = ? WHERE workstream_id = ? AND state != ?`
        ).run(AttemptState.terminal, ts, ws.id, AttemptState.terminal);
        db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
        db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(ws.id);
        db.prepare("UPDATE workstreams SET state = ?, agent_id = NULL, updated_at = ? WHERE id = ?").run(
          WorkstreamState.waiting_human,
          ts,
          ws.id
        );
        const paths = Array.isArray(gap.paths) ? gap.paths.slice(0, 20).map(String) : [];
        const reason = String(gap.reason || "requirement needs files outside the approved scope").slice(0, 500);
        const { asked, earlier } = scopeRequest(db, ws, {
          park: { type: "blocker", payload: { code: "scope_gap", paths, reason } },
        });
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "blocker",
          payload: {
            summary: `${ws.key} needs a scope change before it can finish: ${reason}${earlier.length ? `; named earlier and still outside its scope: ${listPaths(earlier)}` : ""}${paths.length ? ` (${paths.join(", ")})` : ""}`,
            code: "scope_gap",
            paths,
            reason,
            scopePaths: asked,
          },
        });
        return { parked: true, code: "scope_gap" };
      });
    },

    /**
     * Fire-and-forget CLI finished (OpenCode/Claude/Codex `run` returned).
     * Marks attempt terminal, workstream completed, releases lease, unlocks deps.
     * Does not replace PR review/merge for long-lived sessions (state=running).
     */
    finishTerminalAttempt(
      workstreamId,
      {
        runRef = null,
        model = null,
        actor = "runtime",
        summary = null,
        prRef = null,
        branch = null,
      } = {}
    ) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if (
          [WorkstreamState.merged, WorkstreamState.completed, WorkstreamState.cancelled].includes(
            ws.state
          )
        ) {
          return {
            workstream: serializeWorkstreamDetailed(db, ws),
            unlocked: [],
            duplicate: true,
          };
        }
        const ts = now();
        db.prepare(
          `UPDATE attempts SET state = ?, updated_at = ? WHERE workstream_id = ? AND state != ?`
        ).run(AttemptState.terminal, ts, ws.id, AttemptState.terminal);
        if (runRef) {
          db.prepare(
            `UPDATE attempts SET external_run_ref = COALESCE(external_run_ref, ?), updated_at = ?
             WHERE workstream_id = ?`
          ).run(runRef, ts, ws.id);
        }
        db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
        db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(ws.id);
        db.prepare(
          `UPDATE session_bindings SET status = 'superseded', updated_at = ?
           WHERE workstream_id = ? AND status = 'active'`
        ).run(ts, ws.id);
        if (prRef || branch) {
          db.prepare(
            `UPDATE workstreams SET pr_ref = COALESCE(?, pr_ref), branch = COALESCE(?, branch),
             updated_at = ? WHERE id = ?`
          ).run(prRef, branch, ts, ws.id);
        }
        db.prepare(
          `UPDATE workstreams SET state = ?, agent_id = NULL, updated_at = ? WHERE id = ?`
        ).run(WorkstreamState.completed, ts, ws.id);

        const approved = db
          .prepare(
            `SELECT digest FROM plan_revisions WHERE epic_id = ? AND approved = 1
             ORDER BY revision DESC LIMIT 1`
          )
          .get(ws.epic_id);
        if (approved?.digest) {
          db.prepare(
            `INSERT INTO checkpoints(id, workstream_id, payload_json, created_at)
             VALUES (?, ?, ?, ?)`
          ).run(
            newId("chk"),
            ws.id,
            JSON.stringify({
              planDigest: approved.digest,
              runRef,
              model,
              nextAction: "done",
              finishedAt: ts,
            }),
            ts
          );
        }

        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "completed",
          payload: {
            summary: summary || `${ws.key} attempt finished`,
            actor,
            runRef,
            model,
          },
        });

        const unlocked = unlockDependents(db, appendEvent, orgId, ws, ts, "completion");
        return {
          workstream: serializeWorkstreamDetailed(
            db,
            db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
          ),
          unlocked,
          duplicate: false,
        };
      });
    },

    /**
     * A8/E14–E16: independent review before awaiting human merge.
     * Failed review → changes_requested; agent merge request denied even if otherwise clean.
     */
    submitAttemptReview(
      workstreamId,
      {
        claimedSuccess = true,
        requiredTestsPassed = false,
        changedPaths = [],
        headSha = null,
        reviewedSha = null,
        agentRequestedMerge = false,
        actor = "agent",
      } = {}
    ) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if (ws.state === WorkstreamState.merged || ws.state === WorkstreamState.cancelled) {
          throw Object.assign(new Error("terminal workstream cannot be reviewed again"), { status: 409 });
        }
        const allowedScope = parseJson(ws.scope_globs, []);
        const finalReview = reviewAttempt({
          claimedSuccess,
          requiredTestsPassed,
          changedPaths,
          allowedScope,
          headSha,
          reviewedSha,
          agentRequestedMerge: Boolean(agentRequestedMerge),
        });

        const ts = now();
        if (!finalReview.accepted) {
          db.prepare(
            `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
          ).run(WorkstreamState.changes_requested, ts, ws.id);
          appendEvent({
            orgId,
            epicId: ws.epic_id,
            workstreamId: ws.id,
            type: "review_verdict",
            payload: {
              summary: `Review rejected: ${finalReview.reasons.join("; ")}`,
              accepted: false,
              reasons: finalReview.reasons,
              actor,
            },
          });
          insertLesson(db, {
            orgId,
            epicId: ws.epic_id,
            workstreamId: ws.id,
            kind: "review_rejected",
            summary: finalReview.reasons.join("; "),
            evidence: { reasons: finalReview.reasons, actor, headSha },
          });
          return {
            accepted: false,
            reasons: finalReview.reasons,
            workstream: serializeWorkstream(
              db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
            ),
          };
        }

        db.prepare(
          `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
        ).run(WorkstreamState.awaiting_merge, ts, ws.id);
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "review_verdict",
          payload: {
            summary: "Review accepted — awaiting human merge",
            accepted: true,
            reasons: [],
            actor,
            headSha,
            prRef: ws.pr_ref || null,
          },
        });
        insertLesson(db, {
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          kind: "review_accepted",
          summary: "Review accepted — awaiting human merge",
          evidence: { actor, headSha, changedPaths },
        });
        return {
          accepted: true,
          reasons: [],
          workstream: serializeWorkstream(
            db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
          ),
        };
      });
    },

    pauseWorkstream(workstreamId, { actor = "owner", reason = "paused by operator" } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if (isAgentActor(actor)) {
          throw Object.assign(new Error("unauthorized pause"), { status: 403, code: "E08" });
        }
        const pausable = [
          WorkstreamState.ready,
          WorkstreamState.queued,
          WorkstreamState.leased,
          WorkstreamState.running,
          WorkstreamState.validating,
          WorkstreamState.review,
        ];
        if (!pausable.includes(ws.state)) {
          throw Object.assign(new Error(`cannot pause from ${ws.state}`), { status: 409 });
        }
        const ts = now();
        db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
        db.prepare(
          `UPDATE attempts SET state = ?, updated_at = ? WHERE workstream_id = ? AND state NOT IN (?, ?)`
        ).run(AttemptState.parked, ts, ws.id, AttemptState.terminal, AttemptState.lost);
        db.prepare(
          `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
        ).run(WorkstreamState.waiting_human, ts, ws.id);
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "blocker",
          payload: { summary: reason, code: "paused", actor },
        });
        return {
          workstream: serializeWorkstream(
            db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
          ),
        };
      });
    },

    resumeWorkstream(workstreamId, { actor = "owner", reason = null, inScope = false } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        const { steward } = assertHumanOrSteward(actor, "resume", "unauthorized resume");
        assertEpicOpen(db, ws.epic_id, `resume ${ws.key}`);
        if (ws.state !== WorkstreamState.waiting_human) {
          throw Object.assign(new Error(`cannot resume from ${ws.state}`), { status: 409 });
        }
        if (steward) {
          // An owner's explicit pause, or exhausted escalation, is a human judgement call.
          // A repair-limit park goes through allowFixup, which caps steward grants.
          const park = latestParkReason(db, ws.id);
          if (park.type === "review_verdict") {
            throw Object.assign(
              new Error(`${ws.key} is waiting on a rejected review; use allow-fixup instead of resume`),
              { status: 403, code: "E08" }
            );
          }
          if (STEWARD_RESUME_REFUSED.has(park.code)) {
            throw Object.assign(
              new Error(`${ws.key} was parked for the owner (${park.code}); a steward cannot resume it`),
              { status: 403, code: "E08" }
            );
          }
        }
        // Resuming a scope park without its files only parks it again: say which are missing first.
        const park = latestPark(db, ws.id);
        const left = isScopePark(park) || park?.type === "review_verdict"
          ? scopeRequest(db, ws, { park }).asked : [];
        if (left.length && !inScope) throw outsideScopeError(ws.key, left);
        const ts = now();
        const next = hasUnmetDependencies(db, ws.id)
          ? WorkstreamState.blocked_dependency
          : WorkstreamState.ready;
        db.prepare(
          `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
        ).run(next, ts, ws.id);
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "unblocked",
          payload: {
            summary: `Resumed by ${actor}${reason ? `: ${String(reason).slice(0, 500)}` : ""}`,
            actor,
            ...(left.length ? { leftOutOfScope: left } : {}),
            ...(steward ? { steward: true } : {}),
          },
        });
        return {
          workstream: serializeWorkstream(
            db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
          ),
        };
      });
    },

    cancelWorkstream(workstreamId, { actor = "owner", reason = "cancelled" } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if (isAgentActor(actor)) {
          throw Object.assign(new Error("unauthorized cancel"), { status: 403, code: "E08" });
        }
        if ([WorkstreamState.merged, WorkstreamState.completed, WorkstreamState.cancelled].includes(ws.state)) {
          throw Object.assign(new Error(`cannot cancel from ${ws.state}`), { status: 409 });
        }
        const ts = now();
        db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
        db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(ws.id);
        db.prepare(
          `UPDATE attempts SET state = ?, updated_at = ? WHERE workstream_id = ? AND state != ?`
        ).run(AttemptState.terminal, ts, ws.id, AttemptState.terminal);
        db.prepare(
          `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
        ).run(WorkstreamState.cancelled, ts, ws.id);
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "cancelled",
          payload: { summary: reason, actor },
        });
        return {
          workstream: serializeWorkstream(
            db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
          ),
        };
      });
    },

    /** E05/A5: acknowledge a delivered inbox message by event id. */
    ackMessage(eventId, { recipientAgentId } = {}) {
      return withTransaction(db, () => {
        if (!eventId || !recipientAgentId) {
          throw Object.assign(new Error("eventId and recipientAgentId required"), {
            status: 400,
          });
        }
        const row = db
          .prepare(
            `SELECT * FROM inbox_deliveries WHERE event_id = ? AND recipient_agent_id = ?`
          )
          .get(eventId, recipientAgentId);
        if (!row) throw Object.assign(new Error("delivery not found"), { status: 404 });
        if (row.state === DeliveryState.acknowledged) {
          return { eventId, recipientAgentId, state: row.state, duplicate: true };
        }
        const ts = now();
        db.prepare(
          `UPDATE inbox_deliveries SET state = ?, updated_at = ? WHERE id = ?`
        ).run(DeliveryState.acknowledged, ts, row.id);
        return {
          eventId,
          recipientAgentId,
          state: DeliveryState.acknowledged,
          duplicate: false,
        };
      });
    },

    /**
     * A4/E04: record webhook delivery; duplicates are no-ops.
     * Optional merge / event-marker reconciliation for mock GitHub.
     */
    ingestWebhook({
      source = "github",
      deliveryId,
      event = "ping",
      payload = {},
      actor = "github-webhook",
    } = {}) {
      return withTransaction(db, () => {
        if (!deliveryId) {
          throw Object.assign(new Error("deliveryId required"), { status: 400 });
        }
        const ts = now();
        try {
          db.prepare(
            `INSERT INTO webhook_receipts(id, source, delivery_id, received_at)
             VALUES (?, ?, ?, ?)`
          ).run(newId("wh"), source, String(deliveryId), ts);
        } catch {
          return { duplicate: true, deliveryId, source, action: "noop" };
        }

        let action = "recorded";
        let result = null;
        const body =
          payload?.comment?.body ||
          payload?.issue_comment?.body ||
          payload?.body ||
          "";
        const marker = typeof body === "string" ? body.match(/<!--\s*seos:event:([^\s>]+)\s*-->/) : null;
        if (marker) {
          action = "event_marker";
          result = { eventId: marker[1] };
        }

        const merged =
          event === "pull_request" &&
          (payload?.action === "closed" || payload?.pull_request?.merged) &&
          (payload?.pull_request?.merged === true || payload?.merged === true);
        const wsId =
          payload?.workstreamId ||
          payload?.seos?.workstreamId ||
          payload?.pull_request?.body?.match?.(/seos:workstream:([^\s]+)/)?.[1];
        const pull=payload?.pull_request;
        if(merged&&wsId&&(improvementMarker(pull?.body,pull?.head?.ref)||isDirectedPR({db,orgId},pull?.html_url,pull?.head?.ref,pull?.head?.repo?.full_name||payload?.repository?.full_name)))return {duplicate:false,deliveryId,source,event,action:"improvement_pr_ignored",result:null};
        if (merged && wsId) {
          // Human reconcile path — nested transaction not available; inline merge unlock
          const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(wsId);
          if (ws && !isAgentActor(actor) && ws.state !== WorkstreamState.merged) {
            const prRef = payload?.pull_request?.html_url;
            // A marker on a later PR must not replace the canonical PR after merge.
            if (prRef && ws.pr_ref && prRef !== ws.pr_ref) {
              return { duplicate: false, deliveryId, source, event, action: "pr_ref_mismatch", result: null };
            }
            if (prRef && !ws.pr_ref) {
              db.prepare("UPDATE workstreams SET pr_ref = ? WHERE id = ?").run(prRef, ws.id);
            }
            settleMergedWorkstream(db, ws, ts);
            appendEvent({
              orgId,
              epicId: ws.epic_id,
              workstreamId: ws.id,
              type: "completed",
              payload: { summary: `${ws.key} merged via webhook`, actor, deliveryId },
            });
            const unlocked = unlockDependents(db, appendEvent, orgId, ws, ts, "merge");
            const milestoneComplete = detectMilestoneComplete(db, ws.epic_id);
            action = "merged";
            result = { workstreamId: ws.id, unlocked, milestoneComplete };
          }
        }

        return { duplicate: false, deliveryId, source, event, action, result };
      });
    },

    listWebhookReceipts() {
      return db
        .prepare(
          `SELECT source, delivery_id AS deliveryId, received_at AS receivedAt
           FROM webhook_receipts ORDER BY received_at DESC LIMIT 100`
        )
        .all();
    },

    getApprovedPlan(epicId) {
      const row = db
        .prepare(
          `SELECT * FROM plan_revisions WHERE epic_id = ? AND approved = 1 ORDER BY revision DESC LIMIT 1`
        )
        .get(epicId);
      if (!row) return null;
      return {
        id: row.id,
        revision: row.revision,
        digest: row.digest,
        plan: parseJson(row.plan_json, {}),
        approved: true,
        createdAt: row.created_at,
      };
    },

    /** C1: persist context manifest by digest (idempotent). */
    saveContextManifest(manifest) {
      const digest = manifest?.manifestDigest;
      if (!digest) {
        throw Object.assign(new Error("manifestDigest required"), { status: 400 });
      }
      const ts = now();
      db.prepare(
        `INSERT INTO context_manifests(digest, org_id, payload_json, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(digest) DO NOTHING`
      ).run(digest, orgId, JSON.stringify(manifest), ts);
      return { digest, ok: true };
    },

    getContextManifest(digest) {
      const row = db.prepare("SELECT * FROM context_manifests WHERE digest = ?").get(digest);
      return row ? parseJson(row.payload_json, null) : null;
    },

    /** C1/E22: bind runtime session to workstream; refuse stale plan digest. */
    bindSession({
      workstreamId,
      agentId = "seos-core",
      sessionRef,
      manifestDigest = null,
      planDigest = null,
      status = "active",
    } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if (!sessionRef) {
          throw Object.assign(new Error("sessionRef required"), { status: 400 });
        }
        const approved = this.getApprovedPlan(ws.epic_id);
        if (planDigest && approved && planDigest !== approved.digest) {
          throw Object.assign(new Error("E22: plan digest stale vs approved revision"), {
            status: 409,
            code: "E22",
          });
        }
        const ts = now();
        const id = newId("ses");
        db.prepare(
          `UPDATE session_bindings SET status = 'superseded', updated_at = ?
           WHERE workstream_id = ? AND status = 'active'`
        ).run(ts, ws.id);
        db.prepare(
          `INSERT INTO session_bindings(id, workstream_id, agent_id, session_ref, status, ack_cursor, manifest_digest, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`
        ).run(id, ws.id, agentId, sessionRef, status, manifestDigest, ts, ts);
        return {
          id,
          workstreamId: ws.id,
          sessionRef,
          manifestDigest,
          planDigest: planDigest || approved?.digest || null,
          status,
        };
      });
    },

    getActiveSession(workstreamId) {
      const row = db
        .prepare(
          `SELECT * FROM session_bindings WHERE workstream_id = ? AND status = 'active'
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(workstreamId);
      if (!row) return null;
      return {
        id: row.id,
        workstreamId: row.workstream_id,
        agentId: row.agent_id,
        sessionRef: row.session_ref,
        status: row.status,
        ackCursor: row.ack_cursor,
        manifestDigest: row.manifest_digest,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },

    /** C1/E31: checkpoint requires plan digest (and usually next action). */
    saveCheckpoint(workstreamId, payload = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if (!payload.planDigest) {
          throw Object.assign(new Error("E31: checkpoint requires planDigest"), {
            status: 400,
            code: "E31",
          });
        }
        const approved = this.getApprovedPlan(ws.epic_id);
        if (approved && payload.planDigest !== approved.digest) {
          throw Object.assign(new Error("E22: checkpoint plan digest mismatch"), {
            status: 409,
            code: "E22",
          });
        }
        const id = newId("chk");
        const ts = now();
        db.prepare(
          `INSERT INTO checkpoints(id, workstream_id, payload_json, created_at)
           VALUES (?, ?, ?, ?)`
        ).run(id, ws.id, JSON.stringify({ ...payload, savedAt: ts }), ts);
        return { id, workstreamId: ws.id, planDigest: payload.planDigest };
      });
    },

    listCheckpoints(workstreamId) {
      return db
        .prepare(
          `SELECT id, workstream_id AS workstreamId, payload_json, created_at AS createdAt
           FROM checkpoints WHERE workstream_id = ? ORDER BY created_at DESC`
        )
        .all(workstreamId)
        .map((r) => ({
          id: r.id,
          workstreamId: r.workstreamId,
          payload: parseJson(r.payload_json, {}),
          createdAt: r.createdAt,
        }));
    },

    /** C2: durable route admission decision (deferred/rejected candidates). */
    recordRouteDecision(workstreamId, decision = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) return { ok: false };
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "route_changed",
          payload: {
            summary: `Route deferred: ${decision.decision || "unknown"} — ${decision.reason || ""}`,
            decision: decision.decision || null,
            reason: decision.reason || null,
            code: decision.code || null,
            forecast: decision.forecast || null,
          },
        });
        if (decision.decision === "park" || decision.code === "E09") {
          db.prepare(
            `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
          ).run(WorkstreamState.waiting_quota, now(), ws.id);
        }
        return { ok: true, workstreamId: ws.id, decision: decision.decision };
      });
    },

    /** A8: versioned acceptance/rejection lessons. */
    recordLesson({
      epicId = null,
      workstreamId = null,
      kind = "note",
      summary,
      evidence = {},
      ruleVersion = "2026-12-01.proposed",
    } = {}) {
      // Rules reach agent prompts: they are made only by the analyst and the owner's decision route.
      if (["proposal", "approved_rule", "retired_rule"].includes(kind)) {
        throw Object.assign(new Error(`lesson kind ${kind} is reserved`), { status: 400 });
      }
      return withTransaction(db, () =>
        insertLesson(db, {
          orgId,
          epicId,
          workstreamId,
          kind,
          summary,
          evidence,
          ruleVersion,
        })
      );
    },

    listLessons({ epicId = null, workstreamId = null, limit = 100 } = {}) {
      let rows;
      if (workstreamId) {
        rows = db
          .prepare(
            `SELECT * FROM lessons WHERE org_id = ? AND workstream_id = ?
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(orgId, workstreamId, limit);
      } else if (epicId) {
        rows = db
          .prepare(
            `SELECT * FROM lessons WHERE org_id = ? AND epic_id = ?
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(orgId, epicId, limit);
      } else {
        rows = db
          .prepare(
            `SELECT * FROM lessons WHERE org_id = ? ORDER BY created_at DESC LIMIT ?`
          )
          .all(orgId, limit);
      }
      return rows.map((r) => ({
        id: r.id,
        epicId: r.epic_id,
        workstreamId: r.workstream_id,
        kind: r.kind,
        summary: r.summary,
        evidence: parseJson(r.evidence_json, {}),
        ruleVersion: r.rule_version,
        createdAt: r.created_at,
      }));
    },

    recordUsage(observation) {
      validateUsageObservation(observation);
      return withTransaction(db, () => {
        try {
          db.prepare(
            `INSERT INTO usage_observations(id, org_id, external_event_id, attempt_id, payload_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).run(
            newId("usage"),
            observation.orgId,
            observation.externalEventId,
            observation.attemptId,
            JSON.stringify(observation),
            now()
          );
        } catch {
          // dedup by external event id
          return { deduped: true };
        }
        // Only metered spend can be unknown exposure; subscription runs have no per-run cash.
        const metered = (observation.billingMode || "metered") === "metered";
        if (metered && (observation.confidence === "unknown" || observation.actualChargeMicros == null)) {
          db.prepare(
            `UPDATE budget_ledger SET unknown_exposure_micros = unknown_exposure_micros + ?, updated_at = ? WHERE org_id = ?`
          ).run(observation.estimatedChargeMicros || 0, now(), orgId);
        }
        return { deduped: false };
      });
    },

    getUsage() {
      const rows = db
        .prepare(
          `SELECT * FROM usage_observations WHERE org_id = ? ORDER BY created_at DESC LIMIT 200`
        )
        .all(orgId);
      return rows.map((r) => parseJson(r.payload_json));
    },

    /** P7 efficiency metrics for this org (optionally one epic), from recorded rows only. */
    engineeringIntelligence({ epicId = null } = {}) {
      const byEpic = epicId ? " AND epic_id = ?" : "";
      const args = epicId ? [orgId, epicId] : [orgId];
      const workstreams = db.prepare(`SELECT id, role, state, pr_ref FROM workstreams WHERE org_id = ?${byEpic}`).all(...args);
      const attempts = db
        .prepare(`SELECT a.workstream_id FROM attempts a JOIN workstreams w ON w.id = a.workstream_id WHERE w.org_id = ?${epicId ? " AND w.epic_id = ?" : ""}`)
        .all(...args);
      const events = db
        .prepare(
          `SELECT workstream_id, type, sequence, payload_json FROM events
           WHERE org_id = ?${byEpic} AND type IN ('review_verdict','blocker','verification','session','escalation','revert','post_merge_fix') ORDER BY created_at, sequence`
        )
        .all(...args)
        .map((e) => ({ ...e, payload: parseJson(e.payload_json, {}) }));
      // Usage is org-level (deduped on external event id); epic filter does not apply to it.
      const usage = db.prepare("SELECT payload_json FROM usage_observations WHERE org_id = ?").all(orgId).map((r) => parseJson(r.payload_json, {}));
      const revertScanAt = this.getMeta(`revert_scan:${orgId}`);
      // Starting model per stream = the label of its first launch (Cursor runs have no usage rows).
      const startingModels = {};
      for (const r of db
        .prepare(`SELECT l.workstream_id, l.intent_json FROM remote_launches l JOIN workstreams w ON w.id = l.workstream_id WHERE w.org_id = ?${epicId ? " AND w.epic_id = ?" : ""} ORDER BY l.created_at`)
        .all(...args)) {
        if (!(r.workstream_id in startingModels)) startingModels[r.workstream_id] = parseJson(r.intent_json, {}).label || null;
      }
      return {
        orgId,
        epicId,
        asOf: now(),
        revertScanAt,
        ...computeIntelligence({
          workstreams,
          attempts,
          events,
          usage: epicId ? [] : usage,
          revertScanned: Boolean(revertScanAt),
          fixScanned: Boolean(this.getMeta(`fix_scan:${orgId}`)),
          startingModels,
        }),
      };
    },

    getBudgets() {
      const budget = db.prepare("SELECT * FROM budget_ledger WHERE org_id = ?").get(orgId);
      const owner = ownerBudget
        ? summarizeOwnerBudget(ownerBudget)
        : policy.ownerBudget || null;
      return {
        orgId,
        policy: {
          meteredEnabled: policy.meteredEnabled,
          monthlyMeteredCapUsd: policy.monthlyMeteredCapUsd,
          perWorkstreamInitialPaidCapUsd: policy.perWorkstreamInitialPaidCapUsd,
          maxConcurrentWorkstreams: policy.maxConcurrentWorkstreams,
          autoMerge: policy.autoMerge,
          warming: policy.context?.warming,
          ownerBudget: owner,
        },
        ownerBudget: owner,
        meteredRemainingUsd: (budget?.metered_remaining_micros || 0) / 1_000_000,
        unknownExposureUsd: (budget?.unknown_exposure_micros || 0) / 1_000_000,
        freshness: "local",
        observedAt: budget?.updated_at || null,
      };
    },

    deliverMessage({
      epicId,
      workstreamId,
      recipientAgentId,
      type,
      summary,
      visibility = "inbox",
      eventId,
    }) {
      return withTransaction(db, () => {
        const id = eventId || newId("evt");
        const existing = db.prepare("SELECT id FROM events WHERE id = ?").get(id);
        let evt;
        if (existing) {
          evt = { id };
        } else {
          evt = appendEvent({
            id,
            orgId,
            epicId,
            workstreamId,
            type,
            visibility,
            payload: { summary, recipientAgentId },
          });
        }
        const wakeKey = `${evt.id}:${recipientAgentId}`;
        try {
          db.prepare(
            `INSERT INTO inbox_deliveries(id, event_id, recipient_agent_id, state, wake_dedupe_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          ).run(
            newId("inb"),
            evt.id,
            recipientAgentId,
            DeliveryState.delivered,
            wakeKey,
            now(),
            now()
          );
          return { eventId: evt.id, woke: true, duplicate: false };
        } catch {
          return { eventId: evt.id, woke: false, duplicate: true };
        }
      });
    },

    rejectStaleCompletion(workstreamId, fenceToken) {
      const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
      if (!ws) return { accepted: false, reason: "missing" };
      if (ws.state === WorkstreamState.merged || fenceToken !== ws.fence_token) {
        return { accepted: false, reason: "stale_fence", code: "E13" };
      }
      return { accepted: true };
    },

    /** Streams parked on a Claude limit can run again on Sol. */
    releaseClaudeQuotaParks(exceptId = null) {
      const rows = db.prepare("SELECT id FROM workstreams WHERE org_id = ? AND state = ?").all(orgId, WorkstreamState.waiting_quota);
      for (const row of rows) {
        if (row.id === exceptId) continue;
        const ev = db
          .prepare(
            `SELECT payload_json FROM events WHERE workstream_id = ? AND type = 'blocker'
             ORDER BY created_at DESC, sequence DESC LIMIT 1`
          )
          .get(row.id);
        const summary = String(parseJson(ev?.payload_json, {})?.summary || "");
        if (!/5-hour limit|you've hit your\b.{0,40}\blimit\b/i.test(summary)) continue;
        const next = hasUnmetDependencies(db, row.id) ? WorkstreamState.blocked_dependency : WorkstreamState.ready;
        db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(next, now(), row.id);
      }
    },

    /**
     * OpenCode Go's limit is used up: its launches run elsewhere until the provider's reset time, or for
     * an hour when it gives none. After that the next launch tries OpenCode; a new hit costs seconds and
     * starts the wait again. A long reset is still tried daily, in case the plan or balance changed.
     */
    noteOpencodeLimit(row, result) {
      const at = Date.now();
      const reset = Date.parse(result.resetsAt || "");
      const until = reset > at ? Math.min(reset, at + OPENCODE_RETRY_MAX_MS) : at + OPENCODE_RETRY_MS;
      this.setMeta("opencode_limit", JSON.stringify({ at, until }));
      appendEvent({
        orgId,
        epicId: row.epic_id,
        workstreamId: row.workstream_id,
        type: "progress",
        payload: {
          summary: `OpenCode Go's limit is used up. Its work moves to another model, and SEOS tries OpenCode again at ${utcMinute(until)}`,
          code: "opencode_limit",
          until: new Date(until).toISOString(),
        },
      });
    },

    /**
     * Put streams that parked on OpenCode Go's limit back in the queue: a quota park, or three failed
     * launches the last of which was the limit. Their next launch goes wherever OpenCode work goes now.
     * One that then found the stand-in spent as well goes on once OpenCode is due another try.
     */
    releaseOpencodeLimitParks() {
      const due = this.opencodeLimitedUntil() <= Date.now();
      const rows = db
        .prepare("SELECT * FROM workstreams WHERE org_id = ? AND state IN (?, ?)")
        .all(orgId, WorkstreamState.waiting_quota, WorkstreamState.waiting_human);
      const released = [];
      for (const ws of rows) {
        const code = parkHistory(db, ws.id, 1)[0]?.payload?.code;
        if (code !== (ws.state === WorkstreamState.waiting_quota ? "E09" : "launch_failures")) continue;
        const last = db
          .prepare("SELECT * FROM remote_launches WHERE workstream_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
          .get(ws.id);
        const intent = parseJson(last?.intent_json, {});
        const result = parseJson(last?.result_json, null);
        const standInSpent = intent.fallbackReason === "opencode_limit" && result?.code === "rate_limited";
        if (!opencodeLimitResult(intent, result) && !(standInSpent && due)) continue;
        db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(
          hasUnmetDependencies(db, ws.id) ? WorkstreamState.blocked_dependency : WorkstreamState.ready,
          now(),
          ws.id
        );
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "unblocked",
          payload: { summary: `${ws.key} goes on: it was parked only because OpenCode Go's limit was used up`, code: "opencode_limit" },
        });
        released.push(ws.id);
      }
      return released;
    },

    /** E09: park on unknown/exhausted quota; never paid overflow by default. */
    parkForQuota(workstreamId, { reason = "quota", paidAllowed = false } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        if ([WorkstreamState.merged, WorkstreamState.cancelled].includes(ws.state)) {
          throw Object.assign(new Error("terminal workstream cannot be parked"), { status: 409 });
        }
        if (paidAllowed && !policy.meteredEnabled) {
          throw Object.assign(new Error("paid overflow denied by policy"), {
            status: 409,
            code: "E09",
          });
        }
        const ts = now();
        db.prepare(
          `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
        ).run(WorkstreamState.waiting_quota, ts, ws.id);
        db.prepare(
          `UPDATE attempts SET state = ?, updated_at = ? WHERE workstream_id = ? AND state != ?`
        ).run(AttemptState.parked, ts, ws.id, AttemptState.terminal);
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "blocker",
          payload: { summary: `Parked: ${reason}`, code: "E09" },
        });
        return { workstream: serializeWorkstream(db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)) };
      });
    },

    /** E12: reconcile launch by correlation; never blind duplicate start. */
    reconcileLaunch(correlationId, { discoveredRunRef = null } = {}) {
      return withTransaction(db, () => {
        const attempt = db
          .prepare("SELECT * FROM attempts WHERE correlation_id = ?")
          .get(correlationId);
        if (!attempt) {
          return { status: "missing", action: "operator_block", code: "E12" };
        }
        const current = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(attempt.workstream_id);
        if (!current || [WorkstreamState.merged, WorkstreamState.cancelled].includes(current.state) ||
            attempt.fence_token !== current.fence_token || attempt.state === AttemptState.terminal) {
          return { status: "stale", action: "noop", code: "E13", attemptId: attempt.id };
        }
        if (attempt.external_run_ref) {
          return {
            status: "known",
            action: "reuse",
            attemptId: attempt.id,
            runRef: attempt.external_run_ref,
          };
        }
        const ts = now();
        if (discoveredRunRef) {
          db.prepare(
            `UPDATE attempts SET external_run_ref = ?, state = ?, updated_at = ? WHERE id = ?`
          ).run(discoveredRunRef, AttemptState.running, ts, attempt.id);
          db.prepare(
            `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
          ).run(WorkstreamState.running, ts, attempt.workstream_id);
          const ws = db
            .prepare("SELECT * FROM workstreams WHERE id = ?")
            .get(attempt.workstream_id);
          if (ws) {
            appendEvent({
              orgId,
              epicId: ws.epic_id,
              workstreamId: ws.id,
              type: "progress",
              payload: {
                summary: `Launched ${ws.key}`,
                runRef: discoveredRunRef,
                attemptId: attempt.id,
                correlationId,
              },
            });
          }
          return {
            status: "reconciled",
            action: "bound",
            attemptId: attempt.id,
            runRef: discoveredRunRef,
          };
        }
        db.prepare(
          `UPDATE attempts SET state = ?, updated_at = ? WHERE id = ?`
        ).run(AttemptState.launch_unknown, ts, attempt.id);
        db.prepare(
          `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
        ).run(WorkstreamState.recovery_required, ts, attempt.workstream_id);
        return {
          status: "launch_unknown",
          action: "operator_block",
          code: "E12",
          attemptId: attempt.id,
        };
      });
    },

    /**
     * Known launch failure after claim: release lease/locks/reservation and
     * return the workstream to ready so a later tick can retry.
     * Uncertain launches must use reconcileLaunch (no runRef) instead.
     */
    failLaunch(correlationId, { code = "launch_failed", message = "", countsAsFailure = true } = {}) {
      return withTransaction(db, () => {
        const attempt = db
          .prepare("SELECT * FROM attempts WHERE correlation_id = ?")
          .get(correlationId);
        if (!attempt) {
          throw Object.assign(new Error("attempt not found"), { status: 404 });
        }
        if (attempt.external_run_ref) {
          throw Object.assign(new Error("attempt already bound"), {
            status: 409,
            code: "E12",
          });
        }
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(attempt.workstream_id);
        if (!ws) throw Object.assign(new Error("workstream not found"), { status: 404 });
        if ([WorkstreamState.merged, WorkstreamState.cancelled].includes(ws.state) ||
            attempt.fence_token !== ws.fence_token || attempt.state === AttemptState.terminal) {
          return { released: false, stale: true, code: "E13", workstream: serializeWorkstream(ws) };
        }
        const ts = now();

        const held = db
          .prepare(
            `SELECT * FROM reservations WHERE workstream_id = ? AND state = 'held'`
          )
          .all(ws.id);
        for (const rsv of held) {
          db.prepare(
            `UPDATE budget_ledger SET metered_remaining_micros = metered_remaining_micros + ?, updated_at = ? WHERE org_id = ?`
          ).run(rsv.amount_micros, ts, orgId);
          db.prepare(
            `UPDATE reservations SET state = 'released' WHERE id = ?`
          ).run(rsv.id);
        }

        db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
        db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(ws.id);
        db.prepare(
          `UPDATE attempts SET state = ?, updated_at = ? WHERE id = ?`
        ).run(AttemptState.terminal, ts, attempt.id);
        // Stop retry storms: after N launch failures in a row (this one included), park for a human.
        const maxFailures = Math.max(1, Number(process.env.SEOS_V2_MAX_LAUNCH_FAILURES) || 3);
        const prior = db
          .prepare(
            `SELECT rl.state FROM remote_launches rl
               JOIN events e ON e.workstream_id = rl.workstream_id
                 AND e.type = 'progress'
                 AND json_extract(e.payload_json, '$.remoteLaunchId') = rl.id
             WHERE rl.workstream_id = ? AND rl.state IN ('done','failed')
               AND COALESCE(json_extract(rl.result_json, '$.code'), '') NOT IN ('auth_required', 'rate_limited')
               AND e.sequence > COALESCE((SELECT MAX(sequence) FROM events WHERE workstream_id = ? AND type = 'unblocked'
                 AND json_extract(payload_json, '$.actor') IS NOT NULL AND json_extract(payload_json, '$.steward') IS NULL), 0)
             ORDER BY e.sequence DESC LIMIT ?`
          )
          // An owner resume starts a fresh streak; a steward resume does not, so an agent cannot loop launches.
          .all(ws.id, ws.id, maxFailures - 1);
        const firstOk = prior.findIndex((r) => r.state !== "failed");
        // A lapsed worker login or a spent plan is not the stream's fault: requeued and not counted.
        const streak = countsAsFailure ? 1 + (firstOk === -1 ? prior.length : firstOk) : 0;
        const parked = countsAsFailure && streak >= maxFailures;
        db.prepare(
          `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`
        ).run(parked ? WorkstreamState.waiting_human : WorkstreamState.ready, ts, ws.id);

        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "blocker",
          payload: {
            summary: parked
              ? `Launch failed ${streak} times in a row; parked for a human (resume to retry): ${message || code}`
              : `Launch failed: ${message || code}`,
            code: parked ? "launch_failures" : code,
            ...(parked ? { cause: code } : {}), // what the last run died of, for metrics and the next prompt
            correlationId,
            attemptId: attempt.id,
            released: true,
            streak,
          },
        });

        return {
          released: true,
          parked,
          code,
          attemptId: attempt.id,
          workstream: serializeWorkstream(
            db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id)
          ),
        };
      });
    },

    /** E06: durable handoff — inbox + epic event + outbox publication. */
    promoteHandoff({
      epicId,
      workstreamId,
      recipientAgentId,
      summary,
      eventId,
    }) {
      return withTransaction(db, () => {
        const id = eventId || newId("evt");
        const existing = db
          .prepare("SELECT id, sequence FROM events WHERE id = ?")
          .get(id);
        const evt = existing
          ? { id: existing.id, sequence: existing.sequence }
          : appendEvent({
              id,
              orgId,
              epicId,
              workstreamId,
              type: "handoff",
              visibility: "epic_and_inbox",
              payload: { summary, recipientAgentId },
            });
        const wakeKey = `${evt.id}:${recipientAgentId}`;
        db.prepare(
          `INSERT INTO inbox_deliveries(id, event_id, recipient_agent_id, state, wake_dedupe_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(wake_dedupe_key) DO NOTHING`
        ).run(
          newId("inb"),
          evt.id,
          recipientAgentId,
          DeliveryState.delivered,
          wakeKey,
          now(),
          now()
        );
        const epicRow = db.prepare("SELECT github_issue_ref FROM epics WHERE id = ?").get(epicId);
        enqueueOutbox("github.comment", `handoff:${evt.id}`, {
          epicId,
          eventId: evt.id,
          marker: `<!-- seos:event:${evt.id} -->`,
          summary,
          githubIssueRef: epicRow?.github_issue_ref || null,
        });
        return { eventId: evt.id, sequence: evt.sequence, duplicate: Boolean(existing) };
      });
    },

    /** E07/E17: process outbox with idempotent dedupe keys. */
    async processOutbox({ publisher } = {}) {
      const pending = db
        .prepare(`SELECT * FROM outbox WHERE state = 'pending' ORDER BY created_at ASC`)
        .all();
      const results = [];
      for (const row of pending) {
        try {
          if (publisher) {
            await publisher(JSON.parse(row.payload_json), row);
          }
          db.prepare(
            `UPDATE outbox SET state = 'delivered', attempts = attempts + 1, updated_at = ? WHERE id = ?`
          ).run(now(), row.id);
          results.push({ id: row.id, state: "delivered" });
        } catch (err) {
          db.prepare(
            `UPDATE outbox SET state = 'failed', attempts = attempts + 1, updated_at = ? WHERE id = ?`
          ).run(now(), row.id);
          results.push({ id: row.id, state: "failed", error: err.message });
        }
      }
      return results;
    },

    listOutbox() {
      return db.prepare("SELECT * FROM outbox ORDER BY created_at").all().map((r) => ({
        id: r.id,
        kind: r.kind,
        dedupeKey: r.dedupe_key,
        state: r.state,
        attempts: r.attempts,
        payload: JSON.parse(r.payload_json),
      }));
    },

    backupToFile(targetPath) {
      db.pragma("wal_checkpoint(TRUNCATE)");
      // Prefer filesystem copy after WAL checkpoint (sync, portable).
      copyFileSync(db.name, targetPath);
      return { path: targetPath, ok: true };
    },

    /** V2 remote worker: heartbeat so scheduler can fail-closed without a Mac online. */
    upsertWorkerHeartbeat({
      id,
      capabilities = [],
      busy = false,
      meta = {},
      mergeMeta = false,
    } = {}) {
      if (!id) throw Object.assign(new Error("worker id required"), { status: 400 });
      const ts = now();
      let nextMeta = meta || {};
      let nextCaps = capabilities;
      if (mergeMeta) {
        const prev = this.getWorkerHeartbeat(id);
        // Claim polls send a thin meta. Keep v2/runtime from the last heartbeat.
        nextMeta = { ...(prev?.meta || {}), ...nextMeta };
        if (!nextCaps.length) nextCaps = prev?.capabilities || [];
      }
      db.prepare(
        `INSERT INTO worker_heartbeats(id, capabilities_json, busy, last_seen_at, meta_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           capabilities_json = excluded.capabilities_json,
           busy = excluded.busy,
           last_seen_at = excluded.last_seen_at,
           meta_json = excluded.meta_json`
      ).run(
        String(id),
        JSON.stringify(nextCaps),
        busy ? 1 : 0,
        ts,
        JSON.stringify(nextMeta)
      );
      return this.getWorkerHeartbeat(id);
    },

    getWorkerHeartbeat(id) {
      const row = db.prepare("SELECT * FROM worker_heartbeats WHERE id = ?").get(id);
      return row ? serializeWorkerHeartbeat(row) : null;
    },

    listWorkerHeartbeats({ staleSeconds = 90 } = {}) {
      const rows = db
        .prepare("SELECT * FROM worker_heartbeats ORDER BY last_seen_at DESC")
        .all()
        .map(serializeWorkerHeartbeat);
      const cutoff = Date.now() - Number(staleSeconds) * 1000;
      return rows.map((w) => ({
        ...w,
        healthy: Date.parse(w.lastSeenAt) >= cutoff,
        claudeLogin: this.claudeLoginState(w.id),
      }));
    },

    /** Durable dedupe for one-off GitHub issue updates (survives restarts). */
    hasIssueNotice(workstreamId, key) {
      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM events WHERE workstream_id = ? AND type = 'issue_notice'
             AND json_extract(payload_json, '$.key') = ? LIMIT 1`
          )
          .get(workstreamId, key)
      );
    },

    recordIssueNotice(workstreamId, key, summary) {
      const ws = db.prepare("SELECT epic_id FROM workstreams WHERE id = ?").get(workstreamId);
      appendEvent({
        orgId,
        epicId: ws?.epic_id || null,
        workstreamId,
        type: "issue_notice",
        payload: { key, summary },
      });
    },

    /** Org-wide durable notice keys (e.g. Slack posts already sent). */
    hasNotice(key) {
      return Boolean(db.prepare("SELECT 1 FROM notices WHERE key = ?").get(key));
    },

    recordNotice(key, kind) {
      db.prepare("INSERT OR IGNORE INTO notices (key, kind, created_at) VALUES (?, ?, ?)").run(key, kind, now());
    },

    listEventsByType(type, { sinceMs = 30 * 60_000, now = Date.now() } = {}) {
      return db
        .prepare(`SELECT id, payload_json, created_at FROM events WHERE type = ? AND created_at >= ? ORDER BY created_at`)
        .all(type, new Date(now - sinceMs).toISOString())
        .map((r) => ({ id: r.id, createdAt: r.created_at, payload: parseJson(r.payload_json, {}) }));
    },

    /** Latest P2 gate result for a stream (null when it never ran or the repo has no profile). */
    latestVerification(workstreamId) {
      const row = db
        .prepare(
          `SELECT payload_json FROM events WHERE workstream_id = ? AND type = 'verification'
           ORDER BY created_at DESC, sequence DESC LIMIT 1`
        )
        .get(workstreamId);
      return row ? parseJson(row.payload_json, null) : null;
    },

    latestSession(workstreamId) {
      const row = db
        .prepare(
          `SELECT payload_json FROM events WHERE workstream_id = ? AND type = 'session'
           ORDER BY created_at DESC, sequence DESC LIMIT 1`
        )
        .get(workstreamId);
      return row ? parseJson(row.payload_json, null) : null;
    },

    /** Outcome events of one workstream, oldest first (P5 escalation input). */
    workstreamHistory(workstreamId) {
      return db
        .prepare(
          `SELECT type, payload_json FROM events WHERE workstream_id = ?
           AND type IN ('verification','review_verdict','blocker','escalation') ORDER BY created_at, sequence`
        )
        .all(workstreamId)
        .map((e) => ({ type: e.type, payload: parseJson(e.payload_json, {}) }));
    },

    /** P5: record a model escalation once per level; level "park" stops further agent runs. */
    escalate(workstreamId, { level, reason, label = null, nonce = 0 }) {
      const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
      if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
      const evId = `evt_esc_${ws.id}_${level}_${nonce}`; // nonce = owner resumes so far: one event per budget
      if (db.prepare("SELECT 1 FROM events WHERE epic_id = ? AND id = ?").get(ws.epic_id, evId)) return { duplicate: true };
      const park = level === "park";
      if (park) {
        db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(WorkstreamState.waiting_human, now(), ws.id);
      }
      appendEvent({
        id: evId,
        orgId,
        epicId: ws.epic_id,
        workstreamId: ws.id,
        type: park ? "blocker" : "escalation",
        payload: park
          ? { summary: `Escalation exhausted: ${reason}`, code: "escalation_exhausted", reason }
          : { summary: `Escalated to ${label}: ${reason}`, level, label, reason },
      });
      return { escalated: true, park };
    },

    /**
     * Acceptance criteria proven by the No-LLM gate: the owning stream merged and its latest
     * verification passed every `command` criterion. { [milestoneId]: AC ids[] }.
     */
    provenCriteria(epicId) {
      const out = {};
      const plans = db
        .prepare(`SELECT plan_json FROM plan_revisions WHERE epic_id = ? AND approved = 1 ORDER BY revision`)
        .all(epicId)
        .map((r) => parseJson(r.plan_json, {}));
      const states = new Map(
        db.prepare("SELECT id, key, state FROM workstreams WHERE epic_id = ?").all(epicId).map((w) => [w.key, w])
      );
      for (const plan of plans) {
        const m = plan?.seed?.milestone;
        if (!m) continue;
        for (const entry of plan.workstreams || []) {
          if (!entry.acceptance?.length) continue;
          const ws = states.get(entry.key);
          if (ws?.state !== WorkstreamState.merged) continue;
          const v = this.latestVerification(ws.id);
          if (v?.status !== "passed") continue;
          for (const c of v.criteria || []) if (c.status === "passed") (out[m] ||= []).push(c.id);
        }
      }
      return out;
    },

    /** P8: store deterministic proposals once (stable ids); they change nothing until approved. */
    recordLessonProposals(proposals = []) {
      const created = [];
      for (const p of proposals) {
        if (db.prepare("SELECT 1 FROM lessons WHERE id = ?").get(p.id)) continue;
        db.prepare(
          `INSERT INTO lessons(id, org_id, epic_id, workstream_id, kind, summary, evidence_json, rule_version, created_at)
           VALUES (?, ?, NULL, NULL, 'proposal', ?, ?, ?, ?)`
        ).run(p.id, orgId, p.summary, JSON.stringify(p.evidence || {}), p.ruleVersion, now());
        created.push(p.id);
      }
      return { created };
    },

    /** Blocking findings whose reviewer named a deterministic check, grouped per repo + check. */
    recurringCheckHints() {
      const groups = new Map();
      const rows = db
        .prepare(
          `SELECT ev.workstream_id, ev.payload_json, r.full_name AS repo FROM events ev
           JOIN epics e ON e.id = ev.epic_id JOIN repositories r ON r.id = e.repo_id
           WHERE ev.org_id = ? AND ev.type = 'review_verdict'`
        )
        .all(orgId);
      for (const row of rows) {
        const p = parseJson(row.payload_json, {});
        if (p.accepted !== false) continue;
        for (const f of p.findings || []) {
          const h = f?.checkHint;
          if (!h?.kind || f.blocking === false) continue;
          const detail = String(h.detail || "").trim().replace(/\s+/g, " ").slice(0, 300);
          const key = `${row.repo}|${h.kind}|${detail.toLowerCase()}`;
          const g = groups.get(key) || { kind: h.kind, detail, repo: row.repo, count: 0, wsIds: new Set() };
          g.count += 1;
          g.wsIds.add(row.workstream_id);
          groups.set(key, g);
        }
      }
      return [...groups.values()].map(({ wsIds, ...g }) => ({ ...g, streams: wsIds.size }));
    },

    /**
     * P8: only the owner decides (append-only, versioned). Approving a check proposal drafts an
     * epic + plan that adds the check to the repository; the owner still approves that plan.
     */
    decideLesson(id, { decision, actor = "owner" }) {
      // One transaction: an approval never leaves a check epic without its decision row.
      return withTransaction(db, () => {
        const row = db.prepare("SELECT * FROM lessons WHERE id = ? AND org_id = ?").get(id, orgId);
        if (!row) throw Object.assign(new Error("lesson not found"), { status: 404 });
        const kind = { approve: "approved_rule", retire: "retired_rule" }[decision];
        if (!kind) throw Object.assign(new Error("decision must be approve or retire"), { status: 400 });
        const proposalId = row.kind === "proposal" ? row.id : parseJson(row.evidence_json, {}).proposalId;
        if (!proposalId) throw Object.assign(new Error("not a proposal or rule"), { status: 400 });
        const proposal = db.prepare("SELECT * FROM lessons WHERE id = ?").get(proposalId);
        const evidence = parseJson(proposal.evidence_json, {});
        const last = db
          .prepare(
            `SELECT * FROM lessons WHERE org_id = ? AND kind IN ('approved_rule','retired_rule')
             AND json_extract(evidence_json, '$.proposalId') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`
          )
          .get(orgId, proposalId);
        if (last?.kind === kind) {
          // Same decision again (double click, retry): no second rule or check epic.
          return { id: last.id, kind, summary: last.summary, createdAt: last.created_at, checkEpicId: parseJson(last.evidence_json, {}).checkEpicId || null, duplicate: true };
        }
        let checkEpicId = null;
        if (decision === "approve" && evidence.target === "repository" && evidence.repo) {
          const plan = checkPlan(evidence);
          const epic = this.createEpic({ title: proposal.summary.slice(0, 120), objective: plan.objective, repoFullName: evidence.repo });
          this.proposePlan(epic.id, plan, "learning-analyst");
          checkEpicId = epic.id;
        }
        const lesson = insertLesson(db, {
          orgId,
          kind,
          summary: proposal.summary,
          evidence: { ...evidence, proposalId, decidedBy: actor, ...(checkEpicId ? { checkEpicId } : {}) },
          ruleVersion: now().slice(0, 10),
        });
        return { ...lesson, checkEpicId };
    
      });
    },

    /**
     * Owner-approved prose rules not later retired, newest first, capped: the only lessons that
     * reach prompts. Check proposals become repository code instead.
     */
    activeRules() {
      const latest = new Map();
      for (const r of db
        .prepare(`SELECT * FROM lessons WHERE org_id = ? AND kind IN ('approved_rule','retired_rule') ORDER BY created_at, rowid`)
        .all(orgId)) {
        const ev = parseJson(r.evidence_json, {});
        latest.delete(ev.proposalId); // re-insert so Map order is decision order
        latest.set(ev.proposalId, { kind: r.kind, ruleKind: ev.kind || "prose", summary: r.summary, target: ev.target || "implementer", proposalId: ev.proposalId });
      }
      return [...latest.values()]
        .filter((r) => r.kind === "approved_rule" && r.ruleKind === "prose")
        .reverse()
        .slice(0, MAX_PROSE_RULES);
    },

    latestReviewVerdict(workstreamId) {
      const row = db
        .prepare(
          `SELECT payload_json FROM events WHERE workstream_id = ? AND type = 'review_verdict'
           ORDER BY created_at DESC, sequence DESC LIMIT 1`
        )
        .get(workstreamId);
      return row ? parseJson(row.payload_json, null) : null;
    },

    /**
     * Reviewer verdict on an implementer stream's PR.
     * approve → target awaiting_merge (human merges). request_changes → target
     * changes_requested (scheduler re-runs it with the findings) and the reviewer goes
     * back to blocked_dependency to re-review the fixup. Once maxRepairs
     * automatic repairs have been scheduled, another rejection waits for the owner.
     */
    applyReviewVerdict({
      reviewerWorkstreamId = null,
      targetWorkstreamId,
      verdict,
      summary = null,
      findings = [],
      headSha = null,
      prRef = null,
      published = null,
      kind = "review", // "conflict": PR went stale against base; never counts toward maxRepairs
      structured = null, // P3 review result: reviewed commit, per-criterion status, suggestions
      maxRepairs = Number(process.env.SEOS_V2_MAX_REPAIRS || 1),
    } = {}) {
      if (!["approve", "request_changes"].includes(verdict)) {
        throw Object.assign(new Error(`unknown verdict ${verdict}`), { status: 400 });
      }
      return withTransaction(db, () => {
        const target = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(targetWorkstreamId);
        if (!target) throw Object.assign(new Error("review target not found"), { status: 404 });
        const reviewable = [
          WorkstreamState.completed,
          WorkstreamState.review,
          WorkstreamState.awaiting_merge,
        ];
        if (!reviewable.includes(target.state)) {
          return { applied: false, reason: `target is ${target.state}` };
        }
        const ts = now();
        const accepted = verdict === "approve";
        const conflict = kind === "conflict";
        const priorRejections = accepted || conflict
          ? 0
          : db
              .prepare(
                `SELECT COUNT(*) AS n FROM events WHERE workstream_id = ? AND type = 'review_verdict'
                 AND json_extract(payload_json, '$.accepted') = 0
                 AND COALESCE(json_extract(payload_json, '$.kind'), 'review') <> 'conflict'
                 AND COALESCE(json_extract(payload_json, '$.scopeGap'), 0) = 0`
              )
              .get(target.id).n;
        const scopeAssessment = !accepted && !conflict && reviewRequiresScopeChange(summary, findings)
          ? assessReviewScopeGap(db, target, { summary, findings })
          : { scopeGap: false, scopePaths: [] };
        const { scopeGap, scopePaths, scopeClassification, scopePathsCovered } = scopeAssessment;
        const next = accepted
          ? WorkstreamState.awaiting_merge
          : scopeGap
            ? WorkstreamState.waiting_human
            : priorRejections < maxRepairs
              ? WorkstreamState.changes_requested
              : WorkstreamState.waiting_human;
        db.prepare(`UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`).run(
          next,
          ts,
          target.id
        );
        if ((next === WorkstreamState.changes_requested || scopeGap) && reviewerWorkstreamId) {
          db.prepare(
            `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ? AND state = ?`
          ).run(WorkstreamState.blocked_dependency, ts, reviewerWorkstreamId, WorkstreamState.completed);
        }
        appendEvent({
          orgId,
          epicId: target.epic_id,
          workstreamId: target.id,
          type: "review_verdict",
          payload: {
            summary: accepted
              ? `${target.key} review approved — awaiting human merge`
              : conflict
                ? `${target.key} PR conflicts with base — merge fixup scheduled`
                : scopeGap
                ? scopeClassification === "named_paths_already_covered"
                  ? `${target.key} review asks for a scope change, but named files are already allowed — confirm the requested scope or approve an in-scope repair`
                  : `${target.key} review needs a scope change — waiting for the owner${scopePaths.length ? ` to allow ${listPaths(scopePaths)}` : ""}`
                : scopeClassification === "in_scope_defect"
                  ? `${target.key} in-scope input validation defects — ${next === WorkstreamState.waiting_human ? "repair limit reached; approve one more fixup" : "fixup scheduled within the existing repair budget"}`
                  : next === WorkstreamState.waiting_human
                  ? `${target.key} changes requested again — repair limit reached, needs a human`
                  : `${target.key} changes requested — fixup scheduled`,
            accepted,
            verdict,
            kind,
            reviewSummary: summary ? String(summary).slice(0, 4000) : null,
            findings: (Array.isArray(findings) ? findings : []).slice(0, 50),
            ...(structured ? { structured } : {}),
            headSha,
            prRef,
            published,
            reviewerWorkstreamId,
            ...(scopeClassification ? { scopeClassification } : {}),
            ...(scopePathsCovered?.length ? { scopePathsCovered } : {}),
            ...(scopeGap ? { scopeGap: true, scopePaths, repairDisposition: "owner_action_required" } : {}),
            ...(accepted || conflict || scopeGap ? {} : {
              repairLimit: maxRepairs,
              repairsUsed: Math.min(maxRepairs, priorRejections + 1),
              repairDisposition: next === WorkstreamState.waiting_human ? "owner_action_required" : "scheduled",
            }),
          },
        });
        return {
          applied: true,
          verdict,
          targetState: next,
          targetWorkstreamId: target.id,
        };
      });
    },

    /**
     * Owner grants one more automatic fixup after the repair limit parked a stream
     * in waiting_human: the implementer re-runs with the latest findings and its
     * reviewer reviews again. Each grant buys exactly one more attempt.
     */
    allowFixup(workstreamId, { actor = "owner", reason = null, inScope = false } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        const { steward } = assertHumanOrSteward(actor, "allow_fixup", "only a human can grant a fixup");
        assertEpicOpen(db, ws.epic_id, `grant ${ws.key} a fixup`);
        if (steward) {
          const used = db
            .prepare(
              `SELECT COUNT(*) AS n FROM events WHERE workstream_id = ? AND type = 'fixup_granted'
               AND json_extract(payload_json, '$.steward') = 1`
            )
            .get(ws.id).n;
          const max = stewardMaxFixups();
          if (used >= max) {
            throw Object.assign(
              new Error(`${ws.key}: steward fixup budget used (${used}/${max}); the owner decides the next one`),
              { status: 403, code: "E08" }
            );
          }
        }
        const verdict = this.latestReviewVerdict(ws.id);
        if (ws.state !== WorkstreamState.waiting_human || verdict?.accepted !== false) {
          throw Object.assign(
            new Error(`${ws.key} is not waiting on a rejected review (state ${ws.state})`),
            { status: 409 }
          );
        }
        // A round that runs without the files it needs only parks again. Refuse while any file named
        // by this park or an earlier one is still outside the scope, or while a scope-gap review was
        // answered by nothing at all. inScope: true says to go on without them.
        const park = latestPark(db, ws.id);
        const request = scopeRequest(db, ws, { park });
        if (!inScope) {
          if (request.asked.length) throw outsideScopeError(ws.key, request.asked);
          if (verdict.scopeGap && !scopeWidenedSinceReview(db, ws.id)) {
            throw Object.assign(
              new Error(
                `${ws.key}'s review needs a scope change (${heldReason(request)}): ` +
                  "widen the scope first, or pass inScope: true to fix only the in-scope findings"
              ),
              { status: 409, code: "scope_gap", files: [] }
            );
          }
        }
        const ts = now();
        db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(
          WorkstreamState.changes_requested,
          ts,
          ws.id
        );
        if (verdict.reviewerWorkstreamId) {
          db.prepare(
            `UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ? AND state = ?`
          ).run(WorkstreamState.blocked_dependency, ts, verdict.reviewerWorkstreamId, WorkstreamState.completed);
        }
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "fixup_granted",
          payload: {
            summary: `${ws.key}: ${actor} allowed one more fixup${reason ? `: ${String(reason).slice(0, 500)}` : ""}`,
            actor,
            ...(request.asked.length ? { leftOutOfScope: request.asked } : {}),
            ...(steward ? { steward: true } : {}),
          },
        });
        return serializeWorkstream(db.prepare("SELECT * FROM workstreams WHERE id = ?").get(ws.id));
      });
    },

    /** Operator re-run: a completed reviewer (e.g. to re-review) or a failed stream. */
    rerunWorkstream(workstreamId, { actor = "operator", reason = null } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        assertEpicOpen(db, ws.epic_id, `re-run ${ws.key}`);
        const role = String(ws.role).toLowerCase();
        const ok =
          ws.state === WorkstreamState.failed ||
          (ws.state === WorkstreamState.completed && role === "reviewer") ||
          // An implementer that finished without opening a PR did not land anything.
          (ws.state === WorkstreamState.completed && ["implementer", "verification-author"].includes(role) && !ws.pr_ref);
        if (!ok) {
          throw Object.assign(new Error(`cannot re-run ${ws.key} in state ${ws.state}`), { status: 409 });
        }
        const next = hasUnmetDependencies(db, ws.id)
          ? WorkstreamState.blocked_dependency
          : WorkstreamState.ready;
        db.prepare(`UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`).run(next, now(), ws.id);
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "progress",
          payload: {
            summary: `${ws.key} re-run requested by ${actor}${reason ? `: ${String(reason).slice(0, 500)}` : ""}`,
            actor,
            ...(isStewardActor(actor) ? { steward: true } : {}),
          },
        });
        return this.getWorkstream(ws.id);
      });
    },

    /**
     * Add scope globs to a stream that is not running (e.g. a reviewer said the fix
     * needs files outside the approved scope). Add-only: nothing is ever removed.
     * Owner or a configured steward. Refused while leased/running and for finished
     * streams, and when a new glob is held by another stream's scope lock.
     */
    widenScope(workstreamId, { globs = [], actor = "owner", reason = null } = {}) {
      return withTransaction(db, () => {
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(workstreamId);
        if (!ws) throw Object.assign(new Error("not found"), { status: 404 });
        const { steward } = assertHumanOrSteward(actor, "widen_scope", "only a human can widen scope");
        const widenable = [
          WorkstreamState.waiting_human,
          WorkstreamState.changes_requested,
          WorkstreamState.ready,
          WorkstreamState.blocked_dependency,
          WorkstreamState.failed,
        ];
        if (!widenable.includes(ws.state)) {
          throw Object.assign(new Error(`cannot widen scope of ${ws.key} in state ${ws.state}`), { status: 409 });
        }
        if (steward && !reason) {
          throw Object.assign(new Error("a steward must give a reason to widen scope"), { status: 400 });
        }
        const requested = normalizeScope(Array.isArray(globs) ? globs : [globs]);
        if (!requested.length) throw Object.assign(new Error("globs required"), { status: 400 });
        for (const g of requested) {
          if (!isSafeScopeGlob(g)) {
            throw Object.assign(new Error(`invalid scope glob: ${g}`), { status: 400 });
          }
        }
        const current = normalizeScope(parseJson(ws.scope_globs, []));
        const added = requested.filter((g) => !current.includes(g));
        if (!added.length) {
          return { workstream: this.getWorkstream(ws.id), added: [] };
        }
        for (const g of added) {
          const held = db
            .prepare(
              `SELECT workstream_id FROM scope_locks
               WHERE resource_key = ? AND workstream_id <> ?
                 AND repo_id IS (SELECT repo_id FROM epics WHERE id = ?)`
            )
            .get(g, ws.id, ws.epic_id);
          if (held) {
            throw Object.assign(new Error(`scope locked: ${g}`), { status: 409, code: "E03" });
          }
        }
        const next = [...current, ...added];
        db.prepare("UPDATE workstreams SET scope_globs = ?, updated_at = ? WHERE id = ?").run(
          JSON.stringify(next),
          now(),
          ws.id
        );
        appendEvent({
          orgId,
          epicId: ws.epic_id,
          workstreamId: ws.id,
          type: "progress",
          payload: {
            summary: `${ws.key} scope widened by ${actor}: +${added.join(", ")}${reason ? ` (${String(reason).slice(0, 500)})` : ""}`,
            code: "scope_widened",
            actor,
            added,
            scopeGlobs: next,
            ...(steward ? { steward: true } : {}),
          },
        });
        return { workstream: this.getWorkstream(ws.id), added };
      });
    },

    isRemoteLaunchHeld(id, workerId) {
      const row = db
        .prepare(`SELECT r.state, r.claimed_by FROM remote_launches r
          JOIN workstreams w ON w.id = r.workstream_id
          WHERE r.id = ? AND w.state NOT IN ('merged', 'cancelled')`)
        .get(String(id));
      return Boolean(row && row.state === "claimed" && row.claimed_by === workerId);
    },

    /** Worker heartbeat for a held launch: record liveness and renew the lease. */
    heartbeatRemoteLaunch(id, workerId, { leaseMs = 15 * 60_000 } = {}) {
      // Cloud agents heartbeat between tool calls, so their lease runs past their silence window.
      if (isCloudWorkerId(workerId)) leaseMs = Math.max(leaseMs, (cloudTimings().silenceSeconds + 300) * 1000);
      if (!this.isRemoteLaunchHeld(id, workerId)) return false;
      const ts = now();
      const row = db
        .prepare("SELECT lease_id FROM remote_launches WHERE id = ?")
        .get(String(id));
      db.prepare("UPDATE remote_launches SET heartbeat_at = ? WHERE id = ?").run(ts, String(id));
      if (row?.lease_id) {
        db.prepare("UPDATE leases SET expires_at = ? WHERE id = ?").run(
          new Date(Date.now() + leaseMs).toISOString(),
          row.lease_id
        );
      }
      return true;
    },

    hasHealthyRemoteWorker({ staleSeconds = 90 } = {}) {
      return this.listWorkerHeartbeats({ staleSeconds }).some((w) => w.healthy && !w.busy);
    },

    enqueueRemoteLaunch({
      workstreamId,
      epicId,
      correlationId,
      leaseId = null,
      attemptId = null,
      intent = {},
    } = {}) {
      if (!workstreamId || !epicId || !correlationId) {
        throw Object.assign(new Error("workstreamId, epicId, correlationId required"), {
          status: 400,
        });
      }
      const wsState = db.prepare("SELECT state FROM workstreams WHERE id = ?").get(workstreamId);
      if (!wsState || ["merged", "cancelled"].includes(wsState.state)) {
        throw Object.assign(new Error("terminal workstream cannot enqueue"), { status: 409, code: "E13" });
      }
      const id = newId("rl");
      const ts = now();
      db.prepare(
        `INSERT INTO remote_launches(
           id, workstream_id, epic_id, correlation_id, lease_id, attempt_id,
           state, intent_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`
      ).run(
        id,
        workstreamId,
        epicId,
        correlationId,
        leaseId,
        attemptId,
        JSON.stringify(intent),
        ts,
        ts
      );
      const ws = db.prepare("SELECT key FROM workstreams WHERE id = ?").get(workstreamId);
      const moved = intent.fallbackReason === "opencode_limit";
      // The limit has not been cleared by a run that got through yet, so this launch finds out.
      const retry = intent.provider === "OpenCode Go" && this.opencodeLimit();
      const why = moved
        ? ` on ${intent.label} in place of ${intent.fallbackFrom}: OpenCode Go's limit is used up`
        : retry
          ? ` on ${intent.label}: trying OpenCode Go again after its limit`
          : "";
      appendEvent({
        orgId,
        epicId,
        workstreamId,
        type: "progress",
        payload: {
          summary: `Queued remote launch for ${ws?.key || workstreamId}${why}`,
          remoteLaunchId: id,
          correlationId,
        },
      });
      return this.getRemoteLaunch(id);
    },

    getRemoteLaunch(id) {
      const row = db.prepare("SELECT * FROM remote_launches WHERE id = ?").get(id);
      return row ? serializeRemoteLaunch(row) : null;
    },

    /**
     * Count failed remote launches per workstream in a recent window.
     * Used by the scheduler to cool down streams that keep timing out.
     */
    countRecentRemoteLaunchFailures({ windowMs = 45 * 60_000 } = {}) {
      const cutoff = new Date(Date.now() - Number(windowMs)).toISOString();
      const rows = db
        .prepare(
          `SELECT workstream_id AS workstreamId, COUNT(*) AS n
           FROM remote_launches
           WHERE state = 'failed' AND updated_at >= ?
             AND COALESCE(json_extract(result_json, '$.code'), '') NOT IN ('auth_required', 'rate_limited')
           GROUP BY workstream_id`
        )
        .all(cutoff);
      const out = {};
      for (const r of rows) out[r.workstreamId] = Number(r.n) || 0;
      return out;
    },

    listRemoteLaunches({ state, limit = 40, workstreamId } = {}) {
      const lim = Math.min(100, Math.max(1, Number(limit) || 40));
      const rows = workstreamId
        ? db
            .prepare(
              `SELECT * FROM remote_launches WHERE workstream_id = ? ORDER BY created_at DESC LIMIT ?`
            )
            .all(String(workstreamId), lim)
        : state
        ? db
            .prepare(
              `SELECT * FROM remote_launches WHERE state = ? ORDER BY created_at DESC LIMIT ?`
            )
            .all(String(state), lim)
        : db
            .prepare(`SELECT * FROM remote_launches ORDER BY created_at DESC LIMIT ?`)
            .all(lim);
      return rows.map(serializeRemoteLaunch);
    },

    /**
     * Idempotent: a worker that already holds a claim gets it back (lost-response retry
     * or restart), so it never silently orphans a second launch.
     * `repos` (owner/repo or "*\/name") limits claims to checkouts the worker has;
     * omitted = any repo (older workers).
     */
    /** Rejected reviews a stream has had: how many rounds it has gone. */
    rejectedReviewCount(workstreamId) {
      return db
        .prepare(
          `SELECT COUNT(*) AS n FROM events WHERE workstream_id = ? AND type = 'review_verdict'
             AND json_extract(payload_json, '$.accepted') = 0`
        )
        .get(workstreamId).n;
    },

    /**
     * A cloud agent's first job: unstick a parked stream it can fix. Uses the steward powers
     * (resume, one capped fixup) under `actor`, which must be a configured steward, so nothing
     * happens until the owner opts in. Streams with the most rejected review rounds go first.
     * Owner pauses, exhausted escalations and scope requests stay with the owner. Each park is
     * rescued once, and a stream at most `maxRescues` times between owner decisions. The stream
     * is then held for this worker for a few minutes so its fix launch reaches the same agent.
     */
    rescueParkedForCloud(workerId, { repos, actor, maxRescues = cloudTimings().maxRescues } = {}) {
      if (!isCloudWorkerId(workerId) || !actor || !isStewardActor(actor)) return null;
      // One rescue at a time per worker: claiming again before its launch arrives waits for it
      // instead of waking another parked stream.
      const pending = this.pendingCloudRescues();
      const mine = pending.find((r) => r.workerId === workerId);
      if (mine) return { ...mine, pending: true };
      // A rescue only helps when its launch can start: with every slot busy (or promised to an
      // earlier rescue) the woken stream would wait and could go to another worker instead.
      if (this.activeWorkstreamCount() + pending.length >= this.maxConcurrentWorkstreams()) return null;
      const rows = db
        .prepare(
          `SELECT w.id, w.key, w.role, r.full_name AS repo,
                  (SELECT COUNT(*) FROM events e WHERE e.workstream_id = w.id AND e.type = 'review_verdict'
                     AND json_extract(e.payload_json, '$.accepted') = 0) AS review_rounds
           FROM workstreams w JOIN epics e ON e.id = w.epic_id JOIN repositories r ON r.id = e.repo_id
           WHERE w.org_id = ? AND w.state = ?
           ORDER BY review_rounds DESC, w.updated_at ASC`
        )
        .all(orgId, WorkstreamState.waiting_human);
      for (const ws of rows) {
        if (!repoMatches(ws.repo, repos)) continue;
        if (String(ws.role || "").toLowerCase() === "reviewer") continue;
        const park = db
          .prepare(
            `SELECT id, type, payload_json FROM events WHERE workstream_id = ?
               AND (type = 'blocker'
                    OR (type = 'review_verdict' AND json_extract(payload_json, '$.repairDisposition') = 'owner_action_required'))
             ORDER BY created_at DESC, sequence DESC LIMIT 1`
          )
          .get(ws.id);
        if (!park) continue;
        const p = parseJson(park.payload_json, {});
        const how = park.type === "review_verdict" ? (p.scopeGap ? null : "fixup") : CLOUD_RESCUE_CODES.has(p.code) ? "resume" : null;
        if (!how) continue;
        const rescues = db
          .prepare(
            `SELECT json_extract(payload_json, '$.parkEventId') AS park FROM events WHERE workstream_id = ?
               AND json_extract(payload_json, '$.code') = 'cloud_rescue'
               AND created_at > COALESCE((SELECT MAX(created_at) FROM events WHERE workstream_id = ?
                 AND type IN ('unblocked','fixup_granted') AND json_extract(payload_json, '$.actor') IS NOT NULL
                 AND json_extract(payload_json, '$.steward') IS NULL), '')`
          )
          .all(ws.id, ws.id);
        if (rescues.some((x) => x.park === park.id) || rescues.length >= maxRescues) continue;
        const reason = `cloud worker ${workerId} takes the fix (${ws.review_rounds} review rounds)`;
        try {
          withTransaction(db, () => {
            // A plain latest rejection can still carry an earlier unresolved scope request.
            // Use the same guard as an owner action, without silently opting into an in-scope round.
            if (how === "fixup") this.allowFixup(ws.id, { actor, reason });
            else this.resumeWorkstream(ws.id, { actor, reason });
            appendEvent({
              orgId,
              epicId: db.prepare("SELECT epic_id FROM workstreams WHERE id = ?").get(ws.id).epic_id,
              workstreamId: ws.id,
              type: "progress",
              payload: {
                summary: `${ws.key}: ${how === "fixup" ? "fix round granted" : "resumed"} for cloud worker ${workerId}`,
                code: "cloud_rescue",
                workerId,
                parkEventId: park.id,
                parkCode: park.type === "review_verdict" ? "review_repair_limit" : p.code,
                how,
                reviewRounds: Number(ws.review_rounds) || 0,
              },
            });
          });
        } catch (err) {
          // A steward refusal (budget used, scope change needed) leaves it for the owner.
          if (err.status === 403 || err.status === 409) continue;
          throw err;
        }
        return { workstreamId: ws.id, key: ws.key, how, reviewRounds: Number(ws.review_rounds) || 0 };
      }
      return null;
    },

    /** Streams holding a scheduler slot (the same states the scheduler counts as active). */
    activeWorkstreamCount() {
      return db
        .prepare(`SELECT COUNT(*) AS n FROM workstreams WHERE org_id = ? AND state IN ('leased','running','validating','review')`)
        .get(orgId).n;
    },

    /**
     * Cloud rescues still waiting for their launch: within the hold, the stream is ready or has a
     * fix round, and the rescuing worker has not claimed a launch for it since the rescue.
     */
    pendingCloudRescues({ holdSeconds = cloudTimings().rescueHoldSeconds } = {}) {
      const since = new Date(Date.now() - holdSeconds * 1000).toISOString();
      const rows = db
        .prepare(
          `SELECT e.workstream_id, e.created_at, json_extract(e.payload_json, '$.workerId') AS worker_id,
                  json_extract(e.payload_json, '$.how') AS how, w.key, w.state
           FROM events e JOIN workstreams w ON w.id = e.workstream_id
           WHERE e.org_id = ? AND json_extract(e.payload_json, '$.code') = 'cloud_rescue' AND e.created_at > ?
           ORDER BY e.created_at DESC, e.sequence DESC`
        )
        .all(orgId, since);
      const seen = new Set();
      const out = [];
      for (const r of rows) {
        if (seen.has(r.workstream_id)) continue; // the newest rescue of a stream is the one that counts
        seen.add(r.workstream_id);
        if (![WorkstreamState.ready, WorkstreamState.changes_requested].includes(r.state)) continue;
        const taken = db
          .prepare(`SELECT 1 FROM remote_launches WHERE workstream_id = ? AND claimed_by = ? AND claimed_at >= ? LIMIT 1`)
          .get(r.workstream_id, r.worker_id, r.created_at);
        if (taken) continue;
        out.push({ workstreamId: r.workstream_id, key: r.key, how: r.how, workerId: r.worker_id, rescuedAt: r.created_at });
      }
      return out;
    },

    claimRemoteLaunch(workerId, { repos, accept, rank } = {}) {
      if (!workerId) {
        throw Object.assign(new Error("workerId required"), { status: 400 });
      }
      return withTransaction(db, () => {
        const held = db
          .prepare(
            `SELECT r.* FROM remote_launches r JOIN workstreams w ON w.id = r.workstream_id WHERE r.state = 'claimed' AND r.claimed_by = ? AND w.state NOT IN ('merged','cancelled') ORDER BY r.claimed_at ASC LIMIT 1`
          )
          .get(workerId);
        if (held) return serializeRemoteLaunch(held);
        const loginLapsed = Boolean(this.claudeLoginState(workerId)?.needed);
        const holdSince = new Date(Date.now() - cloudTimings().rescueHoldSeconds * 1000).toISOString();
        const candidates = db
          .prepare(
            `SELECT r.*, w.branch AS ws_branch, w.pr_ref AS ws_pr_ref,
                    (SELECT COUNT(*) FROM events e WHERE e.workstream_id = w.id AND e.type = 'review_verdict'
                       AND json_extract(e.payload_json, '$.accepted') = 0) AS review_rounds,
                    (SELECT COUNT(*) FROM remote_launches f WHERE f.workstream_id = w.id AND f.state = 'failed') AS failed_launches,
                    (SELECT json_extract(e.payload_json, '$.workerId') FROM events e WHERE e.workstream_id = w.id
                       AND json_extract(e.payload_json, '$.code') = 'cloud_rescue' AND e.created_at > ?
                       ORDER BY e.created_at DESC LIMIT 1) AS rescue_holder
             FROM remote_launches r JOIN workstreams w ON w.id = r.workstream_id
             WHERE r.state = 'queued' AND w.state NOT IN ('merged','cancelled') ORDER BY r.created_at ASC`
          )
          .all(holdSince)
          .filter((r) => {
            const intent = parseJson(r.intent_json, {});
            if (!repoMatches(intent?.repo, repos)) return false;
            if(standardDirectedClaimConflict({db,orgId},intent.repo,r.ws_branch||intent.branch,r.ws_pr_ref||intent.prRef))return false;
            // A stream a cloud agent just unstuck is held for that agent for a few minutes.
            if (r.rescue_holder && r.rescue_holder !== workerId) return false;
            const info = {
              branch: r.ws_branch || null,
              prRef: r.ws_pr_ref || null,
              reviewRounds: Number(r.review_rounds) || 0,
              failedLaunches: Number(r.failed_launches) || 0,
              rescuedForMe: r.rescue_holder === workerId,
            };
            r.info = info;
            // Cloud workers pass a filter (no reviews, branches they can push to).
            if (typeof accept === "function" && !accept(intent, info)) return false;
            // A worker whose Claude login lapsed takes no Claude launches until it is fixed.
            return !(loginLapsed && isClaudeIntent(intent));
          });
        // Optional priority (lower first); queue order breaks ties.
        const row =
          typeof rank === "function"
            ? candidates
                .map((r, i) => ({ r, i, score: Number(rank(parseJson(r.intent_json, {}), r.info)) || 0 }))
                .sort((a, b) => a.score - b.score || a.i - b.i)[0]?.r
            : candidates[0];
        if (!row) return null;
        const ts = now();
        db.prepare(
          `UPDATE remote_launches SET state = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ?
           WHERE id = ? AND state = 'queued'`
        ).run(workerId, ts, ts, row.id);
        db.prepare(
          `UPDATE worker_heartbeats SET busy = 1, last_seen_at = ? WHERE id = ?`
        ).run(ts, workerId);
        return serializeRemoteLaunch(
          db.prepare("SELECT * FROM remote_launches WHERE id = ?").get(row.id)
        );
      });
    },

    /**
     * Release claimed remote launches abandoned by a dead/stuck worker so the
     * workstream returns to ready and a later tick can re-queue.
     *
     * Reclaim when claim age ≥ maxAgeSeconds and the claiming worker is unhealthy,
     * when a launch that was heartbeating goes silent for staleWorkerSeconds
     * (worker alive but lost the run), or when claim age ≥ hardMaxSeconds. A launch no
     * worker claims is released after queuedMaxSeconds.
     */
    reclaimStaleRemoteLaunches({
      maxAgeSeconds = Number(process.env.SEOS_V2_REMOTE_CLAIM_STALE_S || 600),
      hardMaxSeconds = claimMaxSeconds(),
      queuedMaxSeconds = 1800,
      staleWorkerSeconds = 90,
      cloudSilenceSeconds = cloudTimings().silenceSeconds,
      cloudHardMaxSeconds = cloudTimings().hardMaxSeconds,
    } = {}) {
      const claimed = db
        .prepare(
          `SELECT * FROM remote_launches WHERE state IN ('claimed', 'queued') ORDER BY created_at ASC`
        )
        .all();
      const workers = this.listWorkerHeartbeats({ staleSeconds: staleWorkerSeconds });
      const byId = Object.fromEntries(workers.map((w) => [w.id, w]));
      const reclaimed = [];
      const ts = now();
      const maxAgeMs =
        Math.max(0, Number(maxAgeSeconds ?? 600)) * 1000;
      const hardMaxMs = Math.max(
        maxAgeMs,
        Math.max(0, Number(hardMaxSeconds ?? claimMaxSeconds())) * 1000,
      );

      for (const row of claimed) {
        const claimedAt = Date.parse(row.claimed_at || row.created_at || 0);
        const ageMs = Number.isFinite(claimedAt) ? Date.now() - claimedAt : hardMaxMs;
        const worker = row.claimed_by ? byId[row.claimed_by] : null;
        // A cloud agent only reports between tool calls: it gets its own silence window and run limit.
        const cloud = row.state === "claimed" && isCloudWorkerId(row.claimed_by);
        const silenceMs = (cloud ? Number(cloudSilenceSeconds) : Number(staleWorkerSeconds)) * 1000;
        const workerHealthy = cloud
          ? Boolean(worker && Date.now() - Date.parse(worker.lastSeenAt) < silenceMs)
          : Boolean(worker?.healthy);
        const hbAt = row.heartbeat_at ? Date.parse(row.heartbeat_at) : cloud ? claimedAt : NaN;
        // Only launches from workers that send launchId heartbeats can go silent.
        const launchSilent = Number.isFinite(hbAt) && Date.now() - hbAt >= silenceMs;
        const rowHardMaxMs = cloud ? Math.max(0, Number(cloudHardMaxSeconds)) * 1000 : hardMaxMs;
        // Queued this long = no worker serves this repo; free the lease so it surfaces.
        const unclaimed = row.state === "queued";
        const due = unclaimed
          ? ageMs >= Math.min(hardMaxMs, Number(queuedMaxSeconds) * 1000)
          : ageMs >= rowHardMaxMs || launchSilent || (ageMs >= maxAgeMs && !workerHealthy);
        if (!due) continue;
        const code = unclaimed ? "unclaimed_remote_launch" : "stale_remote_claim";

        let released = null;
        try {
          released = this.failLaunch(row.correlation_id, {
            code,
            message: unclaimed
              ? `No worker claimed launch after ${Math.round(ageMs / 1000)}s (does any worker have a checkout of this repo?)`
              : `Remote claim abandoned after ${Math.round(ageMs / 1000)}s (worker=${row.claimed_by || "none"}; healthy=${workerHealthy})`,
          });
        } catch (err) {
          // Attempt already bound / missing — still close the launch row + busy flag.
          released = {
            released: false,
            error: err?.message || String(err),
            code: err?.code || "reclaim_failed",
          };
        }

        db.prepare(
          `UPDATE remote_launches SET state = 'failed', result_json = ?, updated_at = ? WHERE id = ? AND state = ?`
        ).run(
          JSON.stringify({
            ok: false,
            code,
            ageSeconds: Math.round(ageMs / 1000),
            workerId: row.claimed_by || null,
            workerHealthy,
            failLaunch: released,
          }),
          ts,
          row.id,
          row.state
        );

        if (row.claimed_by) {
          db.prepare(
            `UPDATE worker_heartbeats SET busy = 0, last_seen_at = last_seen_at WHERE id = ?`
          ).run(row.claimed_by);
        }

        appendEvent({
          orgId,
          epicId: row.epic_id,
          workstreamId: row.workstream_id,
          type: "blocker",
          payload: {
            summary: unclaimed ? `No worker claimed remote launch ${row.id}` : `Reclaimed stale remote launch ${row.id}`,
            code,
            launchId: row.id,
            workerId: row.claimed_by || null,
            ageSeconds: Math.round(ageMs / 1000),
          },
        });

        reclaimed.push({
          launchId: row.id,
          workstreamId: row.workstream_id,
          epicId: row.epic_id,
          workerId: row.claimed_by || null,
          ageSeconds: Math.round(ageMs / 1000),
          released: Boolean(released?.released),
        });
      }

      // Unstick busy workers that are unhealthy and hold no claimed launches.
      for (const w of workers) {
        if (!w.busy || w.healthy) continue;
        const held = db
          .prepare(
            `SELECT id FROM remote_launches WHERE state = 'claimed' AND claimed_by = ? LIMIT 1`
          )
          .get(w.id);
        if (held) continue;
        db.prepare(`UPDATE worker_heartbeats SET busy = 0 WHERE id = ?`).run(w.id);
        reclaimed.push({
          launchId: null,
          workstreamId: null,
          epicId: null,
          workerId: w.id,
          ageSeconds: null,
          released: false,
          clearedBusy: true,
        });
      }

      return { reclaimed };
    },

    /**
     * Worker finished local CLI start. Bind attempt like local scheduler would.
     * Known failure → failLaunch (release for retry). Missing runRef → reconcile unknown.
     */
    completeRemoteLaunch(id, result = {}, { workerId = null } = {}) {
      const row = db.prepare("SELECT * FROM remote_launches WHERE id = ?").get(id);
      if (!row) throw Object.assign(new Error("not found"), { status: 404 });
      if (row.state === "done" || row.state === "failed") {
        return { launch: serializeRemoteLaunch(row), duplicate: true };
      }
      // Fence: only the current claim holder may report a result.
      if (row.state !== "claimed") {
        throw Object.assign(new Error(`launch not claimed (${row.state})`), {
          status: 409,
          code: "launch_not_claimed",
        });
      }
      if (workerId && row.claimed_by && workerId !== row.claimed_by) {
        throw Object.assign(new Error(`launch held by ${row.claimed_by}`), {
          status: 409,
          code: "stale_worker",
        });
      }
      const current = db.prepare("SELECT state FROM workstreams WHERE id = ?").get(row.workstream_id);
      if (!current || ["merged", "cancelled"].includes(current.state)) {
        return { launch: serializeRemoteLaunch(row), duplicate: true };
      }
      const ts = now();
      const correlationId = row.correlation_id;
      const opencodeLimit = opencodeLimitResult(parseJson(row.intent_json, {}), result);
      if (opencodeLimit) result = opencodeLimit;
      let bind = null;
      const obs = launchUsageObservation(orgId, row, result, ts);
      if (obs) {
        try {
          this.recordUsage(obs); // idempotent per launch (external event id)
        } catch (err) {
          // Accounting must never block completing a run; surface it on the timeline.
          appendEvent({
            orgId,
            epicId: row.epic_id,
            workstreamId: row.workstream_id,
            type: "usage_rejected",
            payload: { summary: `usage not recorded: ${err.message}`, launchId: row.id },
          });
        }
      }

      if (result?.verification) {
        // Evidence binds to the commit it ran on; one event per launch (idempotent on retry).
        const evId = `evt_verify_${row.id}`;
        if (!db.prepare("SELECT 1 FROM events WHERE epic_id = ? AND id = ?").get(row.epic_id, evId)) {
          const v = result.verification;
          appendEvent({
            id: evId,
            orgId,
            epicId: row.epic_id,
            workstreamId: row.workstream_id,
            type: "verification",
            payload: {
              schemaVersion: 1,
              summary: `Verification ${v.status}${v.headSha ? ` at ${String(v.headSha).slice(0, 12)}` : ""}`,
              status: v.status,
              headSha: v.headSha || null,
              launchId: row.id,
              attemptId: row.correlation_id || null,
              criteria: (v.criteria || []).slice(0, 50).map((c) => ({ id: c.id, status: c.status, exitCode: c.exitCode ?? null })),
              artifacts: (v.artifacts || []).slice(0, 40).map((a) => ({
                path: String(a.path),
                sha256: a.sha256 || null,
                bytes: a.bytes ?? null,
                feature: a.feature || null,
                name: a.name || null,
              })),
              proofRef: v.proofRef?.commit ? { commit: String(v.proofRef.commit), ref: String(v.proofRef.ref || "") } : null,
              results: (v.results || []).slice(0, 20).map((r) => ({
                name: r.name,
                command: r.command,
                exitCode: r.exitCode ?? null,
                durationMs: r.durationMs ?? null,
                class: r.class,
                tail: String(r.tail || "").slice(-2000),
              })),
            },
          });
        }
      }

      if (result?.revertScan?.repo && Array.isArray(result.revertScan.prNumbers)) {
        // Outcome after merge: link reverted PR numbers to the SEOS streams that opened them (once each).
        this.setMeta(`revert_scan:${orgId}`, ts);
        const repo = String(result.revertScan.repo);
        const link = (n, type, summary) => {
          const hit = db
            .prepare(
              `SELECT w.id, w.epic_id FROM workstreams w WHERE w.org_id = ? AND (w.pr_ref = ? OR w.pr_ref LIKE ?)`
            )
            .get(orgId, `https://github.com/${repo}/pull/${Number(n)}`, `%${repo}#${Number(n)}`);
          if (!hit) return;
          const evId = `evt_${type}_${hit.id}`;
          if (db.prepare("SELECT 1 FROM events WHERE epic_id = ? AND id = ?").get(hit.epic_id, evId)) return;
          appendEvent({ id: evId, orgId, epicId: hit.epic_id, workstreamId: hit.id, type, payload: { summary, pr: Number(n), repo, launchId: row.id } });
        };
        for (const n of result.revertScan.prNumbers.slice(0, 500)) link(n, "revert", `PR #${Number(n)} was reverted on the base branch`);
        if (Array.isArray(result.revertScan.fixedPrNumbers)) {
          this.setMeta(`fix_scan:${orgId}`, ts);
          for (const n of result.revertScan.fixedPrNumbers.slice(0, 500)) {
            link(n, "post_merge_fix", `A fix touched PR #${Number(n)}'s files within 14 days of merge`);
          }
        }
      }

      {
        // P4: which provider session this launch used, and whether a fix-up resumed the previous one.
        const intent = parseJson(row.intent_json, {});
        const evId = `evt_session_${row.id}`;
        if (
          String(intent.role || "").toLowerCase() !== "reviewer" &&
          (result?.sessionRef || intent.repair) &&
          !db.prepare("SELECT 1 FROM events WHERE epic_id = ? AND id = ?").get(row.epic_id, evId)
        ) {
          appendEvent({
            id: evId,
            orgId,
            epicId: row.epic_id,
            workstreamId: row.workstream_id,
            type: "session",
            payload: {
              summary: result?.resumed ? "Resumed previous session" : "Session started",
              sessionRef: result?.sessionRef || null,
              label: intent.label || null,
              model: result?.model || null,
              workerId: workerId || row.claimed_by || null,
              eligible: Boolean(intent.repair), // a fix-up of earlier work: resuming would have helped
              resumed: result?.resumed === true,
              contextManifestId: intent.contextManifest?.manifestDigest || null,
              launchId: row.id,
            },
          });
        }
      }

      const loginWorker = workerId || row.claimed_by || null;
      if (result && result.ok === false && String(result.code || "") === "auth_required") {
        bind = this.failLaunch(correlationId, {
          code: "claude_login",
          message: `Claude isn't logged in on ${loginWorker || "the worker"}; the launch went back in the queue. ${result.message || ""}`.trim(),
          countsAsFailure: false,
        });
        db.prepare(
          `UPDATE remote_launches SET state = 'failed', result_json = ?, updated_at = ? WHERE id = ?`
        ).run(JSON.stringify(result), ts, id);
        if (loginWorker) this.markClaudeLoginNeeded(loginWorker, { message: result.message || "", launchId: row.id });
      } else if (result && result.ok === false) {
        bind = this.failLaunch(correlationId, {
          code: result.code || "launch_failed",
          message: result.message || result.error || "remote launch failed",
          countsAsFailure: result.code !== "rate_limited",
        });
        db.prepare(
          `UPDATE remote_launches SET state = 'failed', result_json = ?, updated_at = ? WHERE id = ?`
        ).run(JSON.stringify(result), ts, id);
        // Environment failures (missing tool, timeout, broken profile): another agent run
        // or a stronger model cannot fix them, so park for a human instead of retrying.
        if (String(result.code || "") === "verification_env") {
          const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(row.workstream_id);
          if (ws && ws.state === WorkstreamState.ready) {
            db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(WorkstreamState.waiting_human, ts, ws.id);
            appendEvent({
              orgId,
              epicId: ws.epic_id,
              workstreamId: ws.id,
              type: "blocker",
              payload: { summary: `Verification environment problem; fix the environment, then resume: ${result.message || ""}`, code: "verification_env" },
            });
          }
        }
        // A scaffold stream whose packages already exist has nothing to build: count it done so the
        // slices that wait on it start, instead of retrying it until it parks on the owner.
        if (String(result.code || "") === "already_scaffolded" && parseJson(row.intent_json, {}).deliverable === "scaffold") {
          const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(row.workstream_id);
          if (ws && [WorkstreamState.ready, WorkstreamState.waiting_human].includes(ws.state) && !ws.pr_ref) {
            db.prepare("UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?").run(WorkstreamState.completed, ts, ws.id);
            db.prepare("UPDATE dependency_edges SET condition = 'completed' WHERE from_workstream_id = ?").run(ws.id);
            appendEvent({
              orgId,
              epicId: ws.epic_id,
              workstreamId: ws.id,
              type: "completed",
              payload: { summary: `${ws.key} had nothing to scaffold: ${result.message || "packages already exist"}`, code: "already_scaffolded" },
            });
            unlockDependents(db, appendEvent, orgId, ws, ts, "found its packages already scaffolded");
          }
        }
        // Claude Pro / subscription caps: do not bounce ready→retry until the owner resumes.
        // A Claude 5-hour limit instead sends later Claude launches to Sol and retries this stream,
        // and a used-up OpenCode Go limit does the same for OpenCode launches (opencodeLimitFallback).
        if (String(result.code || "") === "rate_limited") {
          const intent = parseJson(row.intent_json, {});
          const claudeHit = intent.provider === "Claude Pro" || /sonnet|opus|claude/i.test(String(intent.label || ""));
          if (claudeHit) {
            this.setMeta("claude_limited_until", String(Date.now() + 5 * 60 * 60 * 1000));
            this.releaseClaudeQuotaParks(row.workstream_id);
          } else if (opencodeLimit) {
            this.noteOpencodeLimit(row, result);
          } else {
            try {
              this.parkForQuota(row.workstream_id, {
                reason: result.message || "subscription rate limit",
              });
            } catch {
              /* already parked / terminal — keep the failed launch recorded */
            }
          }
        }
      } else if (!result?.runRef) {
        bind = this.reconcileLaunch(correlationId);
        db.prepare(
          `UPDATE remote_launches SET state = 'failed', result_json = ?, updated_at = ? WHERE id = ?`
        ).run(JSON.stringify({ ...result, code: "E12" }), ts, id);
      } else {
        bind = this.reconcileLaunch(correlationId, {
          discoveredRunRef: result.runRef,
        });
        const ws = db.prepare("SELECT * FROM workstreams WHERE id = ?").get(row.workstream_id);
        const approved = this.getApprovedPlan(row.epic_id);
        const planDigest = approved?.digest || null;
        this.bindSession({
          workstreamId: row.workstream_id,
          agentId: workerId || row.claimed_by || "remote-worker",
          sessionRef: result.sessionRef || result.runRef,
          planDigest,
          manifestDigest: result.manifestDigest || null,
        });
        const terminal =
          result.state === "terminal" ||
          result.finished === true ||
          result.state == null; // fire-and-forget CLIs omit ongoing session state
        if (planDigest && !terminal) {
          this.saveCheckpoint(row.workstream_id, {
            planDigest,
            sessionRef: result.sessionRef || result.runRef,
            runRef: result.runRef,
            model: result.model || null,
            nextAction: "continue",
            workerId: workerId || row.claimed_by || null,
          });
        }
        appendEvent({
          orgId,
          epicId: row.epic_id,
          workstreamId: row.workstream_id,
          type: "progress",
          payload: {
            summary: `Remote launch bound for ${ws?.key || row.workstream_id}`,
            runRef: result.runRef,
            model: result.model || null,
            workerId: workerId || row.claimed_by || null,
          },
        });
        if (terminal && result.scopeGap && String(parseJson(row.intent_json, {})?.role || "").toLowerCase() !== "reviewer") {
          bind = { ...bind, finished: this.parkScopeGap(row.workstream_id, result.scopeGap) };
        } else if (terminal) {
          bind = {
            ...bind,
            finished: this.finishTerminalAttempt(row.workstream_id, {
              runRef: result.runRef,
              model: result.model || null,
              actor: workerId || row.claimed_by || "remote-worker",
              summary: `Remote attempt finished for ${ws?.key || row.workstream_id}`,
              prRef: result.prRef || null,
              branch: result.branch || null,
            }),
          };
          // Reviewer verdict: target comes from the plane-authored intent, not the worker.
          const intent = parseJson(row.intent_json, {});
          const targetId = intent?.reviewTarget?.workstreamId;
          const v = result.review?.verdict;
          if (targetId && (v === "approve" || v === "request_changes")) {
            bind.review = this.applyReviewVerdict({
              reviewerWorkstreamId: row.workstream_id,
              targetWorkstreamId: targetId,
              verdict: v,
              summary: result.review.summary,
              findings: result.review.findings,
              structured: result.review.structured || null,
              headSha: result.review.headSha,
              prRef: intent.reviewTarget.prRef,
              published: result.review.published || null,
            });
          }
        }
        db.prepare(
          `UPDATE remote_launches SET state = 'done', result_json = ?, updated_at = ? WHERE id = ?`
        ).run(JSON.stringify(result), ts, id);
        // An OpenCode run that started after the last hit and got through: the limit has reset.
        const limit = this.opencodeLimit();
        if (limit && /^opencode/.test(String(result.model || "")) && Date.parse(row.claimed_at) > limit.at) this.setMeta("opencode_limit", "");
        // A Claude run that got this far proves the worker's login works again.
        if (loginWorker && isClaudeIntent(parseJson(row.intent_json, {}))) {
          this.clearClaudeLogin(loginWorker, { actor: "worker", reason: "Claude launch succeeded" });
        }
      }

      if (workerId || row.claimed_by) {
        db.prepare(
          `UPDATE worker_heartbeats SET busy = 0, last_seen_at = ? WHERE id = ?`
        ).run(ts, workerId || row.claimed_by);
      }

      return {
        launch: serializeRemoteLaunch(
          db.prepare("SELECT * FROM remote_launches WHERE id = ?").get(id)
        ),
        bind,
        duplicate: false,
      };
    },

    /**
     * Append CLI transcript lines from a Mac worker (Runtime attach).
     * Ring-buffer: keep the newest `keep` lines per launch.
     */
    appendRemoteLaunchStream(launchId, events = [], { workerId = null, keep = 400 } = {}) {
      const id = String(launchId || "");
      assertLaunchHolder(id, workerId);
      const list = Array.isArray(events) ? events : [];
      if (!list.length) {
        return { launchId: id, appended: 0, lastSeq: this.lastRemoteLaunchStreamSeq(id) };
      }
      const ts = now();
      let seq =
        db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM remote_launch_stream WHERE launch_id = ?").get(id)
          ?.m || 0;
      const insert = db.prepare(
        `INSERT INTO remote_launch_stream(launch_id, seq, at, kind, text) VALUES (?, ?, ?, ?, ?)`
      );
      const run = db.transaction(() => {
        let n = 0;
        for (const ev of list) {
          // A `diff` line is one edit as a unified diff, already cut by the worker with a note.
          const max = ev?.kind === "diff" ? 20_000 : 2000;
          const text = String(ev?.text ?? ev?.line ?? "").slice(0, max);
          if (!text) continue;
          seq += 1;
          insert.run(id, seq, ev?.at || ts, String(ev?.kind || "log").slice(0, 40), text);
          n += 1;
        }
        const maxKeep = Math.max(50, Number(keep) || 400);
        db.prepare(
          `DELETE FROM remote_launch_stream
           WHERE launch_id = ? AND seq <= (
             SELECT COALESCE(MAX(seq), 0) - ? FROM remote_launch_stream WHERE launch_id = ?
           )`
        ).run(id, maxKeep, id);
        return n;
      });
      const appended = run();
      return { launchId: id, appended, lastSeq: seq };
    },

    /** Replace a launch's whole-branch diff. Same holder rule as the transcript. */
    saveRemoteLaunchChanges(launchId, changes, { workerId = null } = {}) {
      const id = String(launchId || "");
      assertLaunchHolder(id, workerId);
      const json = JSON.stringify(changes);
      const { files, added, removed } = changes.totals;
      const row = db
        .prepare(
          `INSERT INTO remote_launch_changes(launch_id, rev, at, files, added, removed, changes_json)
           VALUES (?, 1, ?, ?, ?, ?, ?)
           ON CONFLICT(launch_id) DO UPDATE SET
             rev = rev + 1, at = excluded.at, files = excluded.files,
             added = excluded.added, removed = excluded.removed, changes_json = excluded.changes_json
           RETURNING rev`
        )
        .get(id, now(), files, added, removed, json);
      return { launchId: id, rev: row.rev };
    },

    getRemoteLaunchChanges(launchId) {
      const row = db.prepare("SELECT * FROM remote_launch_changes WHERE launch_id = ?").get(String(launchId));
      return row ? { rev: row.rev, at: row.at, changes: parseJson(row.changes_json, null) } : null;
    },

    /** Counts only, so the transcript poll can label the Changes tab without sending the diff. */
    remoteLaunchChangesSummary(launchId) {
      return (
        db
          .prepare("SELECT rev, at, files, added, removed FROM remote_launch_changes WHERE launch_id = ?")
          .get(String(launchId)) || null
      );
    },

    lastRemoteLaunchStreamSeq(launchId) {
      const row = db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM remote_launch_stream WHERE launch_id = ?")
        .get(String(launchId));
      return row?.m || 0;
    },

    listRemoteLaunchStream(launchId, { afterSeq = 0, limit = 200 } = {}) {
      const id = String(launchId || "");
      if (!id) throw Object.assign(new Error("launchId required"), { status: 400 });
      const exists = db.prepare("SELECT id FROM remote_launches WHERE id = ?").get(id);
      if (!exists) throw Object.assign(new Error("not found"), { status: 404 });
      const after = Math.max(0, Number(afterSeq) || 0);
      const lim = Math.min(500, Math.max(1, Number(limit) || 200));
      const rows = db
        .prepare(
          `SELECT seq, at, kind, text FROM remote_launch_stream
           WHERE launch_id = ? AND seq > ?
           ORDER BY seq ASC LIMIT ?`
        )
        .all(id, after, lim);
      return {
        launchId: id,
        events: rows.map((r) => ({
          seq: r.seq,
          at: r.at,
          kind: r.kind,
          text: r.text,
        })),
        lastSeq: this.lastRemoteLaunchStreamSeq(id),
        changes: this.remoteLaunchChangesSummary(id),
      };
    },

    close() {
      db.close();
    },
  };
}

function serializeWorkerHeartbeat(row) {
  return {
    id: row.id,
    capabilities: parseJson(row.capabilities_json, []),
    busy: Boolean(row.busy),
    lastSeenAt: row.last_seen_at,
    meta: parseJson(row.meta_json, {}),
  };
}

function serializeRemoteLaunch(row) {
  return {
    id: row.id,
    workstreamId: row.workstream_id,
    epicId: row.epic_id,
    correlationId: row.correlation_id,
    leaseId: row.lease_id,
    attemptId: row.attempt_id,
    state: row.state,
    intent: parseJson(row.intent_json, {}),
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    heartbeatAt: row.heartbeat_at || null,
    result: row.result_json ? parseJson(row.result_json, null) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function seedIfEmpty(db, orgId, orgName, policy) {
  const existing = db.prepare("SELECT id FROM organizations WHERE id = ?").get(orgId);
  if (existing) return;
  withTransaction(db, () => {
    const ts = now();
    db.prepare(
      `INSERT INTO organizations(id, name, created_at) VALUES (?, ?, ?)`
    ).run(orgId, orgName, ts);
    ensureRepo(db, orgId, "local/sandbox");
    // agents.id is a global key: the first org keeps the plain ids; later orgs on the same DB get org-scoped ones.
    const insertAgent = db.prepare(
      `INSERT INTO agents(id, org_id, role, display_name, status) VALUES (?, ?, ?, ?, ?)`
    );
    const idTaken = db.prepare("SELECT 1 FROM agents WHERE id = ?");
    for (const [role, name] of [
      ["backend", "Backend Engineer"],
      ["frontend", "Frontend Engineer"],
      ["coordinator", "Coordinator"],
    ]) {
      const id = `agent_${role}`;
      insertAgent.run(idTaken.get(id) ? `${orgId}:${id}` : id, orgId, role, name, "idle");
    }
    const micros = Math.round((policy.monthlyMeteredCapUsd || 50) * 1_000_000);
    db.prepare(
      `INSERT INTO budget_ledger(org_id, metered_remaining_micros, unknown_exposure_micros, updated_at)
       VALUES (?, ?, 0, ?)`
    ).run(orgId, micros, ts);
  });
}

function isAgentActor(actor = "") {
  const a = String(actor || "").toLowerCase();
  return a.startsWith("agent") || a.includes("agent:");
}

/**
 * Steward: a named agent identity the owner allows to unstick streams. Configured with
 * SEOS_V2_STEWARD_ACTORS (comma-separated, each must be an agent name such as
 * `agent:steward`). Empty by default, so nothing changes until the owner opts in.
 * A steward may only resume, grant a fixup and widen scope; approvals, merges,
 * pausing, cancelling, routing and auto-merge stay human-only.
 */
const STEWARD_ACTIONS = new Set(["resume", "allow_fixup", "widen_scope"]);
const STEWARD_RESUME_REFUSED = new Set(["paused", "escalation_exhausted", "epic_reopened"]);
/** Parks a cloud agent may resume: the run broke for a mechanical reason, not a decision. */
const CLOUD_RESCUE_CODES = new Set(["launch_failures", "stale_worker", "launch_not_claimed", "claude_login", "verification_env"]);

function stewardActors() {
  return String(process.env.SEOS_V2_STEWARD_ACTORS || "")
    .split(",")
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a && isAgentActor(a));
}

function isStewardActor(actor = "") {
  const a = String(actor || "").trim().toLowerCase();
  return Boolean(a) && stewardActors().includes(a);
}

function stewardMaxFixups() {
  const n = Number(process.env.SEOS_V2_STEWARD_MAX_FIXUPS);
  return Number.isInteger(n) && n >= 0 ? n : 1;
}

/** Humans pass; a configured steward passes for steward actions; other agents get E08. */
function assertHumanOrSteward(actor, action, message) {
  if (!isAgentActor(actor)) return { steward: false };
  if (STEWARD_ACTIONS.has(action) && isStewardActor(actor)) return { steward: true };
  throw Object.assign(new Error(message), { status: 403, code: "E08" });
}

/** Why a waiting_human stream is parked: its newest blocker or rejected review. */
/** Park events (blocker, or a review left for the owner), newest first. */
function parkHistory(db, workstreamId, limit = 10) {
  return db
    .prepare(
      `SELECT id, type, payload_json, created_at FROM events WHERE workstream_id = ?
         AND (type = 'blocker'
              OR (type = 'review_verdict' AND json_extract(payload_json, '$.repairDisposition') = 'owner_action_required'))
       ORDER BY created_at DESC, sequence DESC LIMIT ?`
    )
    .all(workstreamId, limit)
    .map((r) => ({ id: r.id, type: r.type, payload: parseJson(r.payload_json, {}), createdAt: r.created_at }));
}

/** One word for why a stream was parked, so repeats can be compared. */
function parkCode(ev) {
  if (ev.type === "review_verdict") return ev.payload?.scopeGap ? "scope_gap" : "review_rejected";
  return ev.payload?.code || "blocker";
}

function serializeLock(r) {
  return {
    glob: r.resource_key,
    workstreamId: r.id,
    key: r.key,
    state: r.state,
    epicId: r.epic_id,
    running: Boolean(r.leased) || ["leased", "running", "validating"].includes(r.state),
  };
}

/** True when `a` already waits (directly or through others) on `b`. */
function dependsOn(db, a, b, seen = new Set()) {
  if (seen.has(a)) return false;
  seen.add(a);
  const ups = db.prepare("SELECT from_workstream_id AS f FROM dependency_edges WHERE to_workstream_id = ?").all(a);
  return ups.some((u) => u.f === b || dependsOn(db, u.f, b, seen));
}

/** Owner-only steps: refuse agents and stewards. */
/**
 * Settings the owner can change in the Command Center. Spend settings stay in the policy file.
 * Scheduler on/off and interval need a restart, so they stay read-only too.
 */
const EDITABLE_SETTINGS = {
  maxConcurrentWorkstreams: { type: "int", min: 1, max: 10 },
  agentApprovals: { type: "bool" },
  milestoneAutoApprove: { type: "bool", envKey: "SEOS_V2_MILESTONE_AUTO_APPROVE" },
  codexFallback: { type: "enum", values: ["off", "claude", "opencode"], envKey: "SEOS_V2_CODEX_FALLBACK" },
  reviewerFallback: { type: "enum", values: ["off", "codex", "opencode"], envKey: "SEOS_V2_REVIEWER_FALLBACK" },
  opencodeFallback: { type: "enum", values: ["off", "codex", "claude"], envKey: "SEOS_V2_OPENCODE_FALLBACK" },
};

/** The environment's own value for each key, kept so a reset can put it back. */
const envAsDeployed = new WeakMap();

function applyEnvSetting(env, spec, value) {
  if (!envAsDeployed.has(env)) envAsDeployed.set(env, {});
  const saved = envAsDeployed.get(env);
  if (!(spec.envKey in saved)) saved[spec.envKey] = env[spec.envKey];
  if (value === null) {
    if (saved[spec.envKey] === undefined) delete env[spec.envKey];
    else env[spec.envKey] = saved[spec.envKey];
    return;
  }
  if (spec.type === "bool") env[spec.envKey] = value ? "1" : "0";
  else if (value === "off") delete env[spec.envKey];
  else env[spec.envKey] = String(value);
}

/** How long OpenCode launches stay elsewhere after a limit hit: with no reset time, and at most. */
const OPENCODE_RETRY_MS = 60 * 60_000;
const OPENCODE_RETRY_MAX_MS = 24 * 60 * 60_000;

/**
 * An OpenCode Go launch that ended on its used-up limit, as a `rate_limited` result, else null.
 * Reads the error text of a plain launch failure too: a worker on older code reports it that way.
 */
function opencodeLimitResult(intent, result) {
  if (intent?.provider !== "OpenCode Go" || !result || result.ok !== false) return null;
  if (result.code === "rate_limited") return result;
  const hit = result.code === "launch_failed" ? opencodeLimitHit(result.message || result.error) : null;
  return hit ? { ...result, code: "rate_limited", message: hit.message, ...(hit.resetsAt ? { resetsAt: hit.resetsAt } : {}) } : null;
}

function utcMinute(ms) {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Launch intent that runs on Claude (the same test the rate-limit path uses). */
function isClaudeIntent(intent = {}) {
  return intent.provider === "Claude Pro" || /sonnet|opus|claude/i.test(String(intent.label || ""));
}

function assertOwnerOnly(actor, what) {
  if (isAgentActor(actor) || isStewardActor(actor)) {
    throw Object.assign(new Error(`only the owner can ${what}`), { status: 403, code: "E08" });
  }
}

function latestParkReason(db, workstreamId) {
  const row = db
    .prepare(
      `SELECT type, json_extract(payload_json, '$.code') AS code FROM events
       WHERE workstream_id = ?
         AND (type = 'blocker'
              OR (type = 'review_verdict' AND json_extract(payload_json, '$.repairDisposition') = 'owner_action_required'))
       ORDER BY created_at DESC, sequence DESC LIMIT 1`
    )
    .get(workstreamId);
  return { type: row?.type || null, code: row?.code || null };
}

/** Safe to approve without the owner: no top-level wildcard, dotfiles, CI, dependencies or vendored code. */
export function isAutoScopeGlob(glob) {
  const g = String(glob || "").trim();
  if (!isSafeScopeGlob(g)) return false;
  if (/^[^/]+\/\*\*?$/.test(g)) return false;
  if (g.split("/").some((part) => part.startsWith(".") || part === "node_modules")) return false;
  return !/(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|Dockerfile[^/]*)$/.test(g);
}

function insertLesson(
  db,
  {
    orgId,
    epicId = null,
    workstreamId = null,
    kind = "note",
    summary,
    evidence = {},
    ruleVersion = "2026-12-01.proposed",
  }
) {
  if (!summary) {
    throw Object.assign(new Error("lesson summary required"), { status: 400 });
  }
  const id = newId("les");
  const ts = now();
  db.prepare(
    `INSERT INTO lessons(id, org_id, epic_id, workstream_id, kind, summary, evidence_json, rule_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    orgId,
    epicId,
    workstreamId,
    kind,
    summary,
    JSON.stringify(evidence),
    ruleVersion,
    ts
  );
  return { id, kind, summary, createdAt: ts };
}

function ensureRepo(db, orgId, fullName) {
  const found = db
    .prepare("SELECT * FROM repositories WHERE org_id = ? AND full_name = ?")
    .get(orgId, fullName);
  if (found) return found;
  const id = newId("repo");
  db.prepare(
    `INSERT INTO repositories(id, org_id, full_name, allowlisted) VALUES (?, ?, ?, 1)`
  ).run(id, orgId, fullName);
  return db.prepare("SELECT * FROM repositories WHERE id = ?").get(id);
}

/** Stream states a reopened epic returns to as they were: the scheduler starts nothing from them. */
const REOPEN_AS_IS = new Set([
  WorkstreamState.planned,
  WorkstreamState.awaiting_approval,
  WorkstreamState.waiting_human,
  WorkstreamState.awaiting_merge,
  WorkstreamState.completed,
  WorkstreamState.failed,
]);

/** Work that has not landed: anything not merged or cancelled, including a finished run whose PR isn't merged. */
function isOpenStream(w) {
  if ([WorkstreamState.merged, WorkstreamState.cancelled].includes(w.state)) return false;
  if (w.state !== WorkstreamState.completed) return true;
  return Boolean(w.prRef) && String(w.role || "").toLowerCase() !== "reviewer";
}

const CLOSED_EPIC = new Set([EpicState.completed, EpicState.cancelled]);

/** The newest "marked completed" or "closed" record of an epic, with the streams it cancelled. */
function latestCompletion(db, epicId) {
  const row = db
    .prepare("SELECT payload_json, created_at FROM events WHERE epic_id = ? AND type IN ('epic_completed', 'epic_closed') ORDER BY sequence DESC LIMIT 1")
    .get(epicId);
  if (!row) return null;
  const { summary, ...payload } = parseJson(row.payload_json, {});
  return { at: row.created_at, ...payload };
}

/** Nothing starts in a completed or closed epic; the owner reopens it first. */
export function assertEpicOpen(db, epicId, what) {
  const state = db.prepare("SELECT state FROM epics WHERE id = ?").get(epicId)?.state;
  if (!CLOSED_EPIC.has(state)) return;
  const completed = state === EpicState.completed;
  throw Object.assign(new Error(`can't ${what}: the epic is ${completed ? "marked completed" : "closed"}. Reopen it first.`), {
    status: 409,
    code: completed ? "epic_completed" : "epic_closed",
  });
}

function serializeEpic(e) {
  return {
    id: e.id,
    orgId: e.org_id,
    repoId: e.repo_id,
    repo: e.repo,
    title: e.title,
    objective: e.objective,
    state: e.state,
    githubIssueRef: e.github_issue_ref,
    createdAt: e.created_at,
    updatedAt: e.updated_at,
  };
}

function serializeWorkstream(w) {
  return {
    id: w.id,
    epicId: w.epic_id,
    key: w.key,
    title: w.title,
    role: w.role,
    state: w.state,
    status: w.state,
    agentId: w.agent_id,
    scopeGlobs: parseJson(w.scope_globs, []),
    baseSha: w.base_sha,
    branch: w.branch,
    prRef: w.pr_ref,
    githubIssueRef: w.github_issue_ref || null,
    githubIssueUrl: w.github_issue_url || null,
    fenceToken: w.fence_token,
    version: w.version,
    createdAt: w.created_at,
    updatedAt: w.updated_at,
  };
}

/** Workstream + live claim/attempt/session/checkpoint for console operators. */
function serializeWorkstreamDetailed(db, w) {
  const base = serializeWorkstream(w);
  const lease = db
    .prepare("SELECT * FROM leases WHERE workstream_id = ?")
    .get(w.id);
  const attempt = db
    .prepare(
      `SELECT * FROM attempts WHERE workstream_id = ? ORDER BY created_at DESC LIMIT 1`
    )
    .get(w.id);
  const session = db
    .prepare(
      `SELECT * FROM session_bindings WHERE workstream_id = ? AND status = 'active'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(w.id);
  const checkpoint = db
    .prepare(
      `SELECT * FROM checkpoints WHERE workstream_id = ? ORDER BY created_at DESC LIMIT 1`
    )
    .get(w.id);
  const cp = checkpoint ? parseJson(checkpoint.payload_json, {}) : null;
  return {
    ...base,
    lease: lease
      ? {
          id: lease.id,
          holder: lease.holder,
          expiresAt: lease.expires_at,
          fenceToken: lease.fence_token,
        }
      : null,
    attempt: attempt
      ? {
          id: attempt.id,
          state: attempt.state,
          correlationId: attempt.correlation_id,
          runRef: attempt.external_run_ref,
          updatedAt: attempt.updated_at,
        }
      : null,
    session: session
      ? {
          id: session.id,
          sessionRef: session.session_ref,
          agentId: session.agent_id,
          status: session.status,
        }
      : null,
    checkpoint: cp
      ? {
          model: cp.model || null,
          runRef: cp.runRef || null,
          sessionRef: cp.sessionRef || null,
          nextAction: cp.nextAction || null,
          savedAt: cp.savedAt || checkpoint.created_at,
        }
      : null,
  };
}

/** Cloud agents (Claude Code, Codex, Cursor sessions) register with ids that start "cloud-". */
export function isCloudWorkerId(id) {
  return /^cloud-[a-z0-9][a-z0-9._-]*$/i.test(String(id || ""));
}

/**
 * Longest an attached worker may hold one claim while it still reports. It covers a full agent run
 * (SEOS_WORKER_TIMEOUT_MS, 40 minutes), the repo checks, and one more run to fix them. A worker that
 * dies or loses the run stops its heartbeats and is reclaimed within minutes, whatever this says.
 */
export function claimMaxSeconds(env = process.env) {
  const s = Number(env.SEOS_V2_REMOTE_CLAIM_HARD_MAX_S);
  return Number.isFinite(s) && s > 0 ? s : 7200;
}

/** How long a cloud agent may go without a heartbeat, and the longest one claim may run. */
export function cloudTimings(env = process.env) {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    silenceSeconds: num(env.SEOS_V2_CLOUD_SILENCE_S, 1200),
    hardMaxSeconds: num(env.SEOS_V2_CLOUD_HARD_MAX_S, 7200),
    // A stream a cloud agent unstuck waits this long for that agent before others may take it.
    rescueHoldSeconds: num(env.SEOS_V2_CLOUD_RESCUE_HOLD_S, 600),
    // Cloud rescues per stream between owner decisions; each one is a steward resume or fixup.
    maxRescues: num(env.SEOS_V2_CLOUD_MAX_RESCUES, 2),
  };
}

function repoMatches(repo, repos) {
  if (!Array.isArray(repos) || !repo) return true;
  return repos.includes(repo) || repos.includes(`*/${String(repo).split("/").pop()}`);
}

/**
 * An edge is met when its upstream is merged. A reviewer waits only for the run it
 * reviews to finish (its PR is what gets reviewed), and an upstream that finished
 * with nothing to merge (no PR: research/no-change) counts as met. condition
 * "completed" opts any edge into finish-only.
 */
function hasUnmetDependencies(db, workstreamId) {
  const to = db.prepare("SELECT role FROM workstreams WHERE id = ?").get(workstreamId);
  const reviewer = String(to?.role || "").toLowerCase() === "reviewer";
  const edges = db
    .prepare(
      `SELECT w.state, w.pr_ref, w.role, d.condition FROM dependency_edges d
       JOIN workstreams w ON w.id = d.from_workstream_id
       WHERE d.to_workstream_id = ?`
    )
    .all(workstreamId);
  const finished = new Set([WorkstreamState.completed, WorkstreamState.review, WorkstreamState.awaiting_merge]);
  return edges.some((e) => {
    if (e.state === WorkstreamState.merged) return false;
    if (!finished.has(e.state)) return true;
    if (reviewer || e.condition === "completed") return false;
    // An implementer must land its work; finishing without a PR means it produced nothing.
    if (["implementer", "verification-author"].includes(String(e.role || "implementer").toLowerCase())) return true;
    return Boolean(e.pr_ref); // research/no-change streams with no PR have nothing to merge
  });
}

/**
 * True when every implementer (non-reviewer) stream from the latest approved plan is merged.
 */
/** Subscription plans bill a fixed fee; metered/API routes bill per token. */
export function billingModeForProvider(provider) {
  const p = String(provider || "").toLowerCase();
  if (!p) return "unknown";
  if (/metered|api reserve|overflow|bedrock|ergo/.test(p)) return "metered";
  if (/pro\b|plus\b|\bgo\b|subscription|max\b/.test(p)) return "subscription";
  return "unknown";
}

/**
 * Usage ledger entry for one remote launch (contract: usage-observation.schema.json).
 * Unknown stays null, never zero. A subscription run's reported price is an
 * API-equivalent estimate, never cash; only metered routes carry an actual charge.
 */
export function launchUsageObservation(orgId, row, result, ts) {
  const u = result?.usage;
  if (!u || typeof u !== "object") return null;
  const intent = parseJson(row.intent_json, {});
  const billingMode = billingModeForProvider(intent.provider);
  const num = (v) => (v == null || Number.isNaN(Number(v)) ? null : Math.trunc(Number(v)));
  const reported = num(u.reportedCostMicros ?? u.actualChargeMicros);
  const role = String(intent.role || "").toLowerCase();
  const modelId = result.model || intent.model || null;
  const inputTotal = num(u.inputTotal);
  const uncachedInput = num(u.uncachedInput);
  const cacheRead = num(u.cacheRead);
  const output = num(u.output);
  // Provider-reported $0 on a subscription run is not useful; fill an API-equivalent.
  let estimated = reported;
  let provenance = u.provenance || "worker-result";
  let confidence = u.confidence || (inputTotal == null ? "partial" : "reported");
  if ((estimated == null || estimated === 0) && (inputTotal || output)) {
    const card = estimateApiEquivalentMicros(modelId, {
      inputTotal,
      uncachedInput,
      cacheRead,
      output,
    });
    if (card) {
      estimated = card.micros;
      provenance = `${provenance}+rate-card`;
      confidence = "estimated";
    } else if (estimated === 0) {
      estimated = null;
    }
  }
  return {
    schemaVersion: 1,
    orgId,
    source: u.source || "worker",
    externalEventId: `launch:${row.id}`,
    attemptId: row.correlation_id || row.id,
    scope: "run",
    accountRef: intent.provider || "unknown",
    modelId,
    epoch: row.id,
    sequence: 0,
    mode: "delta",
    inputTotal,
    uncachedInput,
    cacheRead,
    cacheWriteByTtl: u.cacheWrite == null ? null : { unknown: num(u.cacheWrite) },
    output,
    reasoningSubset: num(u.reasoningSubset),
    usageClass: role === "reviewer" ? "review" : role.includes("verification") ? "verification" : role ? "work" : "unknown",
    actualChargeMicros: billingMode === "metered" ? reported : null,
    estimatedChargeMicros: estimated,
    currency: "USD",
    provenance,
    confidence,
    observedAt: ts,
    // SEOS attribution (beyond the contract minimum)
    billingMode,
    launchId: row.id,
    epicId: row.epic_id,
    workstreamId: row.workstream_id,
    workstreamKey: intent.workstreamKey || null,
    role: role || null,
    provider: intent.provider || null,
    outcome: result.ok === false ? result.code || "failed" : "ok",
  };
}

/** AC ids of one milestone proven by the gate (see store.provenCriteria). */
function provenForMilestone(db, epicId, milestone) {
  const plan = db
    .prepare(`SELECT plan_json FROM plan_revisions WHERE epic_id = ? AND approved = 1 ORDER BY revision DESC`)
    .all(epicId)
    .map((r) => parseJson(r.plan_json, {}))
    .find((p) => p?.seed?.milestone === milestone);
  const ids = [];
  for (const entry of plan?.workstreams || []) {
    if (!entry.acceptance?.length) continue;
    const ws = db.prepare("SELECT id, state FROM workstreams WHERE epic_id = ? AND key = ?").get(epicId, entry.key);
    if (ws?.state !== WorkstreamState.merged) continue;
    const ev = db
      .prepare(`SELECT payload_json FROM events WHERE workstream_id = ? AND type = 'verification' ORDER BY created_at DESC, sequence DESC LIMIT 1`)
      .get(ws.id);
    const v = ev ? parseJson(ev.payload_json, {}) : null;
    if (v?.status === "passed") for (const c of v.criteria || []) if (c.status === "passed") ids.push(c.id);
  }
  return ids;
}

// Must run inside the same transaction as the merge. Late worker results and
// retry callbacks must never resurrect a terminal stream or retain its write lease.
function settleMergedWorkstream(db, ws, ts, state = WorkstreamState.merged, code = "merged_elsewhere") {
  db.prepare(`UPDATE workstreams SET state = ?, fence_token = fence_token + 1,
    agent_id = NULL, updated_at = ? WHERE id = ?`).run(state, ts, ws.id);
  db.prepare("DELETE FROM leases WHERE workstream_id = ?").run(ws.id);
  db.prepare("DELETE FROM scope_locks WHERE workstream_id = ?").run(ws.id);
  db.prepare("UPDATE attempts SET state = ?, updated_at = ? WHERE workstream_id = ? AND state != ?")
    .run(AttemptState.terminal, ts, ws.id, AttemptState.terminal);
  db.prepare("UPDATE session_bindings SET status = 'superseded', updated_at = ? WHERE workstream_id = ? AND status = 'active'")
    .run(ts, ws.id);
  db.prepare(`UPDATE remote_launches SET state = 'failed', result_json = ?, updated_at = ?
    WHERE workstream_id = ? AND state IN ('queued','claimed')`)
    .run(JSON.stringify({ ok: false, code }), ts, ws.id);
}

// Both direct plan requests and approval of a previously drafted plan enforce
// the same ordering. A re-plan of the current milestone remains possible.
function assertMilestoneOrder(store, epicId, plan) {
  const target = plan?.seed?.milestone;
  if (!target) return;
  const epic = store.getEpic(epicId);
  if (!epic) return;
  const status = milestoneStatus(epic, store.listWorkstreams({ epicId }), store.provenCriteria(epicId));
  const index = status.milestones.findIndex(m => m.id === target);
  const blocked = status.milestones.slice(0, Math.max(0, index)).find(m => m.status !== "done");
  if (blocked) {
    throw Object.assign(new Error(`Cannot advance to ${target}: ${blocked.id} is ${blocked.status}`),
      { status: 409, code: "milestone_incomplete" });
  }
}

function detectMilestoneComplete(db, epicId) {
  const row = db
    .prepare(
      `SELECT plan_json, digest FROM plan_revisions WHERE epic_id = ? AND approved = 1
       ORDER BY revision DESC LIMIT 1`
    )
    .get(epicId);
  if (!row) return { complete: false };
  const plan = parseJson(row.plan_json, {});
  const milestone = plan?.seed?.milestone || null;
  const implKeys = (plan.workstreams || [])
    .filter((w) => w.role !== "reviewer")
    .map((w) => w.key);
  if (!implKeys.length) return { complete: false, milestone, digest: row.digest };
  const scaffoldKeys = new Set((plan.workstreams || []).filter((w) => w.deliverable === "scaffold").map((w) => w.key));
  const states = db
    .prepare(`SELECT key, state, role, pr_ref FROM workstreams WHERE epic_id = ?`)
    .all(epicId);
  const byKey = new Map(states.map((s) => [s.key, s]));
  const allMerged = implKeys.every((k) => {
    const s = byKey.get(k);
    // A scaffold that found its packages already there completes without a PR.
    return s && (s.state === WorkstreamState.merged || (scaffoldKeys.has(k) && s.state === WorkstreamState.completed && !s.pr_ref));
  });
  // Merged is not accepted: the next milestone only rolls forward once the owner ticks every Acceptance line.
  const objective = db.prepare("SELECT objective FROM epics WHERE id = ?").get(epicId)?.objective || "";
  const proven = milestone ? provenForMilestone(db, epicId, milestone) : [];
  const unaccepted = milestone ? unacceptedCriteria(objective, milestone, proven) : [];
  return { complete: allMerged && unaccepted.length === 0, allMerged, unaccepted, milestone, digest: row.digest, implKeys };
}

function unlockDependents(db, appendEvent, orgId, ws, ts, reasonLabel) {
  const dependents = db
    .prepare(
      `SELECT w.* FROM dependency_edges d
       JOIN workstreams w ON w.id = d.to_workstream_id
       WHERE d.from_workstream_id = ?`
    )
    .all(ws.id);
  const unlocked = [];
  for (const dep of dependents) {
    if (dep.state === WorkstreamState.blocked_dependency && !hasUnmetDependencies(db, dep.id)) {
      db.prepare(`UPDATE workstreams SET state = ?, updated_at = ? WHERE id = ?`).run(
        WorkstreamState.ready,
        ts,
        dep.id
      );
      unlocked.push(dep.id);
      appendEvent({
        orgId,
        epicId: dep.epic_id,
        workstreamId: dep.id,
        type: "unblocked",
        payload: { summary: `${dep.key} unblocked after ${ws.key} ${reasonLabel}` },
      });
    }
  }
  return unlocked;
}

function validatePlanDag(plan) {
  if (!plan?.workstreams?.length) {
    throw Object.assign(new Error("plan.workstreams required"), { status: 400 });
  }
  const keys = new Set(plan.workstreams.map((w) => w.key));
  const indeg = Object.fromEntries([...keys].map((k) => [k, 0]));
  const adj = Object.fromEntries([...keys].map((k) => [k, []]));
  for (const edge of plan.dependencies || []) {
    if (!keys.has(edge.from) || !keys.has(edge.to)) {
      throw Object.assign(new Error("dependency references unknown workstream"), {
        status: 400,
      });
    }
    adj[edge.from].push(edge.to);
    indeg[edge.to] += 1;
  }
  const q = Object.keys(indeg).filter((k) => indeg[k] === 0);
  let seen = 0;
  while (q.length) {
    const n = q.shift();
    seen += 1;
    for (const m of adj[n]) {
      indeg[m] -= 1;
      if (indeg[m] === 0) q.push(m);
    }
  }
  if (seen !== keys.size) {
    throw Object.assign(new Error("plan dependencies must be acyclic"), { status: 400 });
  }
  assertParallelReady(plan, adj);
}

/**
 * Writers the DAG lets run at once must not share a scope lock key, or the lock
 * silently serializes them. Ordered pairs (a dependency path) and reviewers are fine.
 */
function assertParallelReady(plan, adj) {
  const reach = (from) => {
    const seen = new Set();
    const stack = [...adj[from]];
    while (stack.length) {
      const n = stack.pop();
      if (!seen.has(n)) (seen.add(n), stack.push(...adj[n]));
    }
    return seen;
  };
  const writers = plan.workstreams.filter((w) => String(w.role || "").toLowerCase() !== "reviewer");
  const after = Object.fromEntries(writers.map((w) => [w.key, reach(w.key)]));
  const clashes = [];
  for (let i = 0; i < writers.length; i += 1) {
    for (let j = i + 1; j < writers.length; j += 1) {
      const [a, b] = [writers[i], writers[j]];
      if (after[a.key].has(b.key) || after[b.key].has(a.key)) continue;
      const bLocks = new Set(normalizeScope(b.scopeGlobs));
      const shared = normalizeScope(a.scopeGlobs).filter((g) => bLocks.has(g));
      if (shared.length) clashes.push(`${a.key}+${b.key} share ${shared.join(", ")}`);
    }
  }
  if (clashes.length) {
    throw Object.assign(
      new Error(`plan not parallel-ready: ${clashes.join("; ")}. Give them disjoint scopeGlobs or add a dependency.`),
      { status: 400, code: "E_NOT_PARALLEL" }
    );
  }
}

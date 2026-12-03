/**
 * Seed a draft plan DAG from epic objective/title/repo.
 * Heuristic only — never auto-approved; human must review digest.
 *
 * Supports milestone roll-forward: pass `{ milestone: "M1" }` or omit to pick
 * the first incomplete Mn section (unchecked bullets). Allocates non-colliding
 * keys after `usedKeys`. Pairs each implementer stream with a reviewer stream.
 */

function scopesForRepo(repo = "") {
  const r = String(repo).toLowerCase();
  if (r.includes("/seos") && !r.includes("sandbox") && !r.includes("lead")) {
    return ["docs/**", "packages/**", ".github/**"];
  }
  if (r.includes("lead-engine") || r.includes("360web")) {
    return [
      "docs/**",
      "README.md",
      "workflows/**",
      "tests/**",
      ".github/**",
      "AGENTS.md",
      "src/**",
    ];
  }
  return ["docs/**", "README.md", ".github/**", "tests/**"];
}

/** Shared index files every stream wants to touch; owned by one final wiring stream. */
function sharedFilesForRepo(repo = "") {
  const r = String(repo).toLowerCase();
  if (r.includes("lead-engine") || r.includes("360web")) {
    return ["README.md", "AGENTS.md", "docs/README.md", "docs/contracts/README.md", ".github/workflows/validate.yml"];
  }
  return null; // shortcut: per-area scopes only for repos with a known layout; add one here to parallelize it
}

/** Disjoint per-area globs so parallel writers never share a scope lock. */
function areaScopes(slug) {
  return [`src/${slug}/**`, `tests/${slug}-check.mjs`, `tests/fixtures/${slug}/**`, `docs/contracts/${slug.toUpperCase()}.md`];
}

const STOP = new Set(["a", "an", "and", "the", "of", "for", "to", "on", "in", "with", "add", "support", "build", "make"]);
export function areaSlug(text, taken = new Set()) {
  const words = String(text).toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w));
  const base = words.slice(0, 2).join("-") || "area";
  let slug = base;
  for (let i = 2; taken.has(slug); i += 1) slug = `${base}-${i}`;
  taken.add(slug);
  return slug;
}

function truncate(s, n) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  return `${t.slice(0, n - 1)}…`;
}

function extractSection(text, startIdx) {
  const from = text.slice(startIdx);
  const next = from.search(/\n#{2,3}\s+/);
  return next === -1 ? from : from.slice(0, next);
}

function listMilestones(objective) {
  const milestoneRe = /^#{2,3}\s*(M\d+)\s*[—–:\-]\s*(.+)$/gim;
  return [...String(objective).matchAll(milestoneRe)].map((m) => ({
    id: String(m[1]).toUpperCase(),
    title: String(m[2] || "").trim(),
    index: m.index ?? 0,
    match: m,
  }));
}

function sectionBullets(objective, milestone) {
  const section = extractSection(objective, milestone.index);
  return [...section.matchAll(/^- \[([ xX]?)\]\s+(.+)$/gm)].map((m) => ({
    checked: Boolean(m[1] && m[1].trim()),
    text: m[2].trim(),
  }));
}

/** Prefer unchecked implementation bullets; skip Acceptance lines. */
function implementationBullets(bullets) {
  return bullets
    .filter((b) => !b.checked)
    .map((b) => b.text)
    .filter((t) => !/^acceptance\b/i.test(t))
    .slice(0, 8); // shortcut: cap keeps a runaway section bounded; split milestones past 8 bullets
}

/**
 * Allocate sequential letter keys skipping used ones (A,B,… then AA…).
 * @param {Set<string>|string[]} used
 * @param {number} count
 */
export function allocateKeys(used = [], count = 1) {
  const taken = new Set(
    [...(used instanceof Set ? used : used)].map((k) => String(k).toUpperCase())
  );
  const out = [];
  let n = 0;
  while (out.length < count) {
    let key = "";
    let x = n;
    do {
      key = String.fromCharCode(65 + (x % 26)) + key;
      x = Math.floor(x / 26) - 1;
    } while (x >= 0);
    n += 1;
    if (!taken.has(key)) {
      taken.add(key);
      out.push(key);
    }
  }
  return out;
}

/**
 * Pick milestone id: explicit option, else first with unchecked bullets, else next after lastSeeded.
 */
export function resolveMilestoneId(objective, { milestone, lastSeeded } = {}) {
  const milestones = listMilestones(objective);
  if (!milestones.length) return null;
  if (milestone) {
    const want = String(milestone).toUpperCase();
    return milestones.find((m) => m.id === want)?.id || null;
  }
  // After an approved milestone seed, always advance to the next Mn even if the
  // objective snapshot still shows earlier boxes unchecked.
  if (lastSeeded) {
    const idx = milestones.findIndex((m) => m.id === String(lastSeeded).toUpperCase());
    if (idx >= 0) {
      for (let i = idx + 1; i < milestones.length; i += 1) {
        const bullets = sectionBullets(objective, milestones[i]);
        if (!bullets.length || bullets.some((b) => !b.checked)) {
          return milestones[i].id;
        }
      }
      if (idx + 1 < milestones.length) return milestones[idx + 1].id;
      return null;
    }
  }
  for (const m of milestones) {
    const bullets = sectionBullets(objective, m);
    if (bullets.some((b) => !b.checked)) return m.id;
  }
  return milestones[milestones.length - 1]?.id || null;
}

/**
 * Foundation milestones (M0/M1) fan in: first stream lands, the rest build on it.
 * Every other milestone runs its streams in parallel; order is not a dependency.
 */
function buildDependencies(implKeys, milestoneId) {
  const dependencies = [];
  if (implKeys.length <= 1) return dependencies;
  if (["M0", "M1"].includes(String(milestoneId).toUpperCase())) {
    for (let i = 1; i < implKeys.length; i += 1) {
      dependencies.push({ from: implKeys[0], to: implKeys[i], condition: "merged" });
    }
  }
  return dependencies;
}

/**
 * @param {{ title?: string, objective?: string, repo?: string, repoFullName?: string }} epic
 * @param {{ milestone?: string, usedKeys?: string[], lastSeeded?: string, includeReviewers?: boolean }} [opts]
 */
export function seedPlanFromEpic(epic = {}, opts = {}) {
  const title = epic.title || "Managed epic";
  const objective = String(epic.objective || title);
  const repo = epic.repo || epic.repoFullName || "";
  const scopes = scopesForRepo(repo);
  const includeReviewers = opts.includeReviewers !== false;
  const usedKeys = opts.usedKeys || [];

  const milestones = listMilestones(objective);
  const milestoneId = resolveMilestoneId(objective, {
    milestone: opts.milestone || opts.plan?.milestone,
    lastSeeded: opts.lastSeeded,
  });

  /** @type {Array<{ key: string, title: string, role: string, scopeGlobs: string[], reviewsKey?: string }>} */
  let workstreams;
  /** @type {Array<{ from: string, to: string, condition: string }>} */
  let dependencies = [];

  if (milestoneId) {
    const m = milestones.find((x) => x.id === milestoneId);
    const bullets = implementationBullets(sectionBullets(objective, m));
    const shared = bullets.length > 1 ? sharedFilesForRepo(repo) : null;
    const implCount = Math.max(1, bullets.length || 1) + (shared ? 1 : 0);
    const reviewSlots = includeReviewers ? implCount : 0;
    const keys = allocateKeys(usedKeys, implCount + reviewSlots);
    const implKeys = keys.slice(0, implCount);
    const reviewKeys = keys.slice(implCount);

    if (bullets.length) {
      const taken = new Set();
      workstreams = bullets.map((b, i) => ({
        key: implKeys[i],
        title: truncate(b, 96),
        task: shared
          ? `${b}\n\nOwn only your scope. Do not edit shared index files (${shared.join(", ")}); the wiring stream links your work.`
          : b, // full bullet: the title is truncated for display only
        role: i === 0 && milestoneId === "M0" ? "researcher" : "implementer",
        scopeGlobs: shared ? areaScopes(areaSlug(b, taken)) : [...scopes],
        milestone: milestoneId,
      }));
    } else {
      workstreams = [
        {
          key: implKeys[0],
          title: truncate(`${milestoneId} — ${m.title}`, 96),
          role: "implementer",
          scopeGlobs: [...scopes],
          milestone: milestoneId,
        },
      ];
    }

    dependencies = buildDependencies(
      workstreams.map((w) => w.key),
      milestoneId
    );

    if (shared) {
      const wiringKey = implKeys[implCount - 1];
      for (const w of workstreams) dependencies.push({ from: w.key, to: wiringKey, condition: "merged" });
      workstreams.push({
        key: wiringKey,
        title: truncate(`Wire ${milestoneId} work into indexes and CI`, 96),
        task: `Link every ${milestoneId} contract from the shared index files and add each new tests/*-check.mjs to CI. Make all checks pass on main. Change nothing else.`,
        role: "implementer",
        scopeGlobs: [...shared],
        milestone: milestoneId,
      });
    }

    if (includeReviewers) {
      const implOnly = [...workstreams];
      for (let i = 0; i < implOnly.length; i += 1) {
        const impl = implOnly[i];
        const rKey = reviewKeys[i];
        workstreams.push({
          key: rKey,
          title: truncate(`Review ${impl.key}: ${impl.title}`, 96),
          role: "reviewer",
          scopeGlobs: [...impl.scopeGlobs],
          milestone: milestoneId,
          reviewsKey: impl.key,
        });
        dependencies.push({
          from: impl.key,
          to: rKey,
          condition: "merged",
        });
      }
    }
  } else {
    const keys = allocateKeys(usedKeys, includeReviewers ? 3 : 2);
    workstreams = [
      {
        key: keys[0],
        title: "Contracts & baseline",
        role: "researcher",
        scopeGlobs: [...scopes],
      },
      {
        key: keys[1],
        title: "First implementation slice",
        role: "implementer",
        scopeGlobs: [...scopes],
      },
    ];
    dependencies = [{ from: keys[0], to: keys[1], condition: "merged" }];
    if (includeReviewers) {
      workstreams.push({
        key: keys[2],
        title: truncate(`Review ${keys[1]}: First implementation slice`, 96),
        role: "reviewer",
        scopeGlobs: [...scopes],
        reviewsKey: keys[1],
      });
      dependencies.push({ from: keys[1], to: keys[2], condition: "merged" });
    }
  }

  const header = milestoneId
    ? `Seeded ${milestoneId} plan from epic objective (review before approve).`
    : "Seeded plan from epic objective (review before approve).";

  return {
    objective: `${header}\nRepo: ${repo || "unknown"}\n\n${objective.slice(0, 12000)}`,
    workstreams,
    dependencies,
    seed: {
      source: "epic.objective",
      repo: repo || null,
      milestone: milestoneId,
      workstreamCount: workstreams.length,
      includeReviewers,
    },
  };
}

export function needsPlanSeed(plan) {
  if (!plan || typeof plan !== "object") return true;
  // Explicit milestone request with no workstreams → seed that milestone.
  if (plan.milestone && !Array.isArray(plan.workstreams)) return true;
  if (plan.milestone && Array.isArray(plan.workstreams) && plan.workstreams.length === 0) {
    return true;
  }
  if (Array.isArray(plan.workstreams) && plan.workstreams.length > 0) return false;
  return true;
}

/** List Mn ids present in objective (for console). */
export function listMilestoneIds(objective) {
  return listMilestones(objective).map((m) => m.id);
}

/** Milestones with their checklist bullets (for the console milestone view). */
export function describeMilestones(objective) {
  return listMilestones(objective).map((m) => ({
    id: m.id,
    title: m.title,
    bullets: sectionBullets(objective, m),
  }));
}

/**
 * Milestone lifecycle for an epic: done | running | draft | not_started, plus
 * which one is next to plan. Derived from plan revisions + workstream states.
 */
export function milestoneStatus(epic = {}, workstreams = []) {
  const plans = epic.plans || []; // newest revision first
  const byKey = new Map(workstreams.map((w) => [w.key, w]));
  const latestApproved = plans.find((p) => p.approved);
  const draftRev = plans.find(
    (p) => !p.approved && (!latestApproved || p.revision > latestApproved.revision)
  );
  const progress = (plan) => {
    const impl = (plan?.workstreams || []).filter((w) => w.role !== "reviewer");
    // Done = merged, or finished with nothing to merge (research / no-change streams).
    const done = (ws) => ws?.state === "merged" || (ws?.state === "completed" && !ws.prRef);
    const merged = impl.filter((w) => done(byKey.get(w.key))).length;
    return { merged, total: impl.length };
  };
  const out = describeMilestones(epic.objective || "").map((m) => {
    const approved = plans.find((p) => p.approved && p.plan?.seed?.milestone === m.id);
    const draft = draftRev?.plan?.seed?.milestone === m.id ? draftRev : null;
    let status = "not_started";
    let prog = null;
    if (draft) {
      status = "draft";
    } else if (approved) {
      prog = progress(approved.plan);
      status = prog.total && prog.merged === prog.total ? "done" : "running";
    } else if (m.bullets.length && m.bullets.every((b) => b.checked)) {
      status = "done";
    }
    return { ...m, status, progress: prog, digest: (draft || approved)?.digest || null };
  });
  const firstOpen = out.findIndex((m) => m.status !== "done");
  if (firstOpen !== -1 && out[firstOpen].status === "not_started") out[firstOpen].next = true;
  return {
    milestones: out,
    draft: draftRev
      ? {
          milestone: draftRev.plan?.seed?.milestone || null,
          revision: draftRev.revision,
          digest: draftRev.digest,
          plan: draftRev.plan,
        }
      : null,
  };
}

/**
 * Seed a draft plan DAG from epic objective/title/repo.
 * Heuristic only — never auto-approved; human must review digest.
 *
 * Supports milestone roll-forward: pass `{ milestone: "M1" }` or omit to pick
 * the first incomplete Mn section (unchecked bullets). Allocates non-colliding
 * keys after `usedKeys`. Pairs each implementer stream with a reviewer stream.
 */

import { createHash } from "node:crypto";

function scopesForRepo(repo = "") {
  if (isSeosRepo(repo)) {
    return ["docs/**", "packages/**", ".github/**"];
  }
  // No per-repo special cases: where runtime code lives comes from the epic (runtimeRoots).
  return ["docs/**", "README.md", ".github/**", "tests/**"];
}

/** Top-level dirs that hold runnable code (as opposed to docs, contracts and tests). */
const RUNTIME_TOP = "apps|packages|services|server|web|workers|functions|migrations|db|infra|src|lib|workflows|templates";

/**
 * Runtime roots the epic declares: an explicit `Scope: a/**, b/**` line wins; otherwise
 * every `apps/x`-style path the epic text names (e.g. its suggested repo layout).
 * @returns {string[]} roots without the trailing slash-glob, e.g. ["apps/api", "migrations"]
 */
export function runtimeRoots(objective = "") {
  const text = String(objective);
  const declared = text.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(?:allowed\s+)?scope(?:\*\*)?\s*:\s*(.+)$/im);
  const raw = declared
    ? declared[1].split(/[,;\s]+/).filter((g) => g.includes("/") || new RegExp(`^\`?(${RUNTIME_TOP})\`?$`, "i").test(g)) // paths only, not prose
    : [...text.matchAll(new RegExp(`(?<![\\w./-])((?:${RUNTIME_TOP})/[a-z0-9][\\w.-]*)`, "gi"))].map((m) => m[1]);
  const roots = raw
    .map((g) => g.replace(/[`*]+$/g, "").replace(/^`/, "").replace(/\/+$/, "").trim())
    .filter((g) => g && !/^(docs|tests?|\.github)(\/|$)/i.test(g) && !/\.(md|json|ya?ml)$/i.test(g));
  return [...new Set(roots)];
}

/** Bullet names something that has to run (not just a doc, contract or fixture). */
const RUNTIME_WORDS =
  /\b(api|apis|endpoints?|dashboard|ui|pages?|screens?|schema|migrations?|database|d1|r2|worker|server|service|app|frontend|backend|hosting|cli|runner|scheduler|queue|webhook)\b/i;
export function isRuntimeBullet(text = "") {
  return RUNTIME_WORDS.test(String(text));
}

/** Bullets (or whole milestones) whose deliverable really is a document, decision or design. */
const DOC_BULLET = /^(define|document|record|inventory|agree|evaluate|research|investigate|draft|propose|write up|design)\b/i;
const DOC_MILESTONE = /\b(contracts?|design only|research|baseline|threat model)\b/i;

/**
 * Deliverable kind for a bullet. Once the epic says where code lives, building code is the
 * default and a doc-only stream must be explicit; this is what stops a build epic from
 * being decomposed into contracts, fixtures and offline checks.
 */
function deliverableFor(bullet, milestoneTitle, roots) {
  if (!roots.length) return isRuntimeBullet(bullet) ? "runtime" : "docs";
  return DOC_BULLET.test(bullet) || DOC_MILESTONE.test(milestoneTitle) ? "docs" : "runtime";
}

/** File paths a bullet names, e.g. apps/api/test/m0/invitations.acceptance.test.ts. */
function namedFiles(bullet) {
  return [...String(bullet).matchAll(/\b((?:apps|packages|services|tests)\/[\w./-]+\.[\w]+)/g)].map((m) => m[1]);
}

/** Runtime roots this bullet points at (by name, named path, or server behavior), else the epic's first (primary) root. */
function runtimeRootsFor(bullet, roots) {
  const text = String(bullet);
  const words = new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const alias = { migrations: ["schema", "migration", "migrations", "database", "d1"], api: ["api", "endpoint", "endpoints", "ingestion"] };
  const hit = new Set(
    roots.filter((r) => {
      const base = r.split("/").pop().toLowerCase();
      return words.has(base) || (alias[base] || []).some((w) => words.has(w));
    })
  );
  for (const path of namedFiles(text)) {
    const root = roots.find((r) => r.includes("/") && (path === r || path.startsWith(`${r}/`)));
    if (root) hit.add(root);
  }
  // Server behavior is not always named "api". A folder name such as "client" must not hide it.
  if (/\b(routes?|middleware|jwt|tokens?|replay|requireClientAccess|access_sub)\b/i.test(text)) {
    for (const r of roots) if (r.includes("/") && r.split("/").pop().toLowerCase() === "api") hit.add(r);
  }
  const ordered = roots.filter((r) => hit.has(r));
  return ordered.length ? ordered : roots.slice(0, 1);
}

function globCovers(glob, path) {
  if (String(glob).endsWith("/**")) {
    const prefix = glob.slice(0, -3);
    return path === prefix || path.startsWith(`${prefix}/`);
  }
  return glob === path;
}

/**
 * A named app (`apps/api`) can be split into per-slice folders that lock independently;
 * a bare container (`apps`, `migrations`) cannot, so streams sharing it run in order.
 */
function sliceScopes(root, slug) {
  return root.includes("/") ? [`${root}/src/${slug}/**`, `${root}/test/${slug}/**`] : [`${root}/**`];
}

/**
 * Roots an approved plan for another milestone already scaffolded, so later milestones skip
 * that stream; re-planning the same milestone keeps its own scaffold.
 */
function scaffoldedRoots(epic, milestoneId) {
  return new Set(
    (epic.plans || [])
      .filter((p) => p.approved && p.plan?.seed?.milestone !== milestoneId)
      .flatMap((p) => p.plan?.workstreams || [])
      .filter((w) => w.deliverable === "scaffold")
      .flatMap((w) => w.scaffolds || [])
  );
}

/** `Acceptance: … (verify: `npm run x`)` → the command the No-LLM gate runs to prove it. */
const VERIFY_CMD = /\(?\s*verify:\s*`([^`]+)`\s*\)?/i;

/**
 * Milestone `Acceptance:` lines as blocking criteria. With a `verify:` command the worker's gate
 * proves it (status passed at the merged commit); without one the owner ticks the epic box.
 */
function acceptanceCriteria(bullets) {
  return bullets
    .filter((b) => /^acceptance\b/i.test(b.text))
    .map((b, i) => {
      const cmd = VERIFY_CMD.exec(b.text)?.[1]?.trim();
      return {
        id: `AC-${String(i + 1).padStart(3, "0")}`,
        requirement: b.text.replace(/^acceptance\s*:?\s*/i, "").replace(VERIFY_CMD, "").trim(),
        verification: cmd ? { type: "command", command: cmd } : { type: "manual" },
        blocking: true,
        // Feature-map ids (FT-…) the criterion is about: proof screenshots are judged against them.
        ...(b.text.match(/\bFT-[\w-]+/g) ? { features: [...new Set(b.text.match(/\bFT-[\w-]+/g))] } : {}),
      };
    });
}

function isSeosRepo(repo = "") {
  const r = String(repo).toLowerCase();
  return r.includes("/seos") && !r.includes("sandbox") && !r.includes("lead");
}

/** Shared index files every stream wants to touch; owned by one final wiring stream. */
function sharedFilesForRepo(repo = "") {
  const r = String(repo).toLowerCase();
  if (r.includes("lead-engine") || r.includes("360web")) {
    return ["README.md", "AGENTS.md", "docs/README.md", "docs/contracts/README.md", ".github/workflows/validate.yml"];
  }
  if (isSeosRepo(repo)) return ["README.md", "package.json", "package-lock.json", "docs/README.md", ".github/**"];
  return ["README.md", "AGENTS.md", "package.json", "docs/README.md", ".github/**"];
}

/** Disjoint per-area globs so parallel writers never share a scope lock (locks match exact keys). */
function areaScopes(slug, repo = "") {
  if (isSeosRepo(repo)) return [`packages/${slug}/**`, `docs/specs/${slug}/**`];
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
  const lines = extractSection(objective, milestone.index).split("\n");
  const out = [];
  lines.forEach((line, i) => {
    const box = line.match(/^- \[([ xX]?)\]\s+(.+)$/);
    if (box) return out.push({ checked: Boolean(box[1] && box[1].trim()), text: box[2].trim() });
    // `| Workstream | Deliverable | Dependencies |` rows (header and separator skipped).
    const cells = line.match(/^\|(.*)\|\s*$/)?.[1].split("|").map((c) => c.trim());
    if (!cells || cells.length < 2 || cells.every((c) => /^:?-+:?$/.test(c)) || /^\|[\s:|-]+\|\s*$/.test(lines[i + 1] || "")) return;
    const [name, deliverable, deps] = cells;
    out.push({ checked: false, text: `${name}: ${deliverable}${deps ? ` (Depends on: ${deps})` : ""}` });
  });
  return out;
}

/** `WS2 — …: … (Depends on: WS1, M0)` → edges to same-milestone streams; other refs (milestones, issues) are ignored. */
function declaredDependencies(bullets, keys) {
  const label = (b) => String(b).match(/^([A-Z]+\d+)\b/)?.[1];
  const byLabel = new Map(bullets.map((b, i) => [label(b), keys[i]]).filter(([l]) => l));
  return bullets.flatMap((b, i) => {
    const deps = String(b).match(/\(depends on:\s*([^)]*)\)/i)?.[1] || "";
    return [...new Set(deps.match(/\b[A-Z]+\d+\b/g) || [])]
      .filter((l) => byLabel.has(l) && byLabel.get(l) !== keys[i])
      .map((l) => ({ from: byLabel.get(l), to: keys[i], condition: "merged" }));
  });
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
 * @param {{ title?: string, objective?: string, repo?: string, repoFullName?: string }} epic
 * @param {{ milestone?: string, usedKeys?: string[], lastSeeded?: string, includeReviewers?: boolean }} [opts]
 */
export function seedPlanFromEpic(epic = {}, opts = {}) {
  const title = epic.title || "Managed epic";
  const objective = String(epic.objective || title);
  const repo = epic.repo || epic.repoFullName || "";
  const scopes = scopesForRepo(repo);
  const roots = runtimeRoots(objective);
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
  /** @type {Array<{ id: string, requirement: string, verification: { type: string }, blocking: boolean }>} */
  let acceptance = [];

  if (milestoneId) {
    const m = milestones.find((x) => x.id === milestoneId);
    const all = sectionBullets(objective, m);
    const bullets = implementationBullets(all);
    acceptance = acceptanceCriteria(all);
    const runtime = bullets.filter((b) => deliverableFor(b, m.title, roots) === "runtime");
    if (runtime.length && !roots.length) {
      throw Object.assign(
        new Error(
          `${milestoneId} needs running code (${runtime.map((b) => `"${truncate(b, 60)}"`).join(", ")}) but the epic declares no place for it. ` +
            "Add a line like `Scope: apps/**, migrations/**` to the epic (or name the paths, e.g. apps/api), then re-seed."
        ),
        { status: 400, code: "E_NO_RUNTIME_SCOPE" }
      );
    }
    const shared = bullets.length > 1 ? sharedFilesForRepo(repo) : null;
    // Runtime roots this milestone builds in; a named app not yet scaffolded gets one
    // scaffold stream first, so feature slices can then run in parallel in their own folders.
    const kinds = bullets.map((b) => deliverableFor(b, m.title, roots));
    const used = [...new Set(bullets.flatMap((b, i) => (kinds[i] === "runtime" ? runtimeRootsFor(b, roots) : [])))];
    const done = scaffoldedRoots(epic, milestoneId);
    const toScaffold = shared ? used.filter((r) => r.includes("/") && !done.has(r)) : [];
    const scaffold = toScaffold.length > 0;
    // Verification first: with acceptance criteria and runtime work, one stream writes the tests that
    // prove the criteria before features exist; runtime slices build against them.
    const testFirst = acceptance.length > 0 && kinds.includes("runtime") && used.length > 0;
    const implCount = Math.max(1, bullets.length || 1) + (shared ? 1 : 0) + (scaffold ? 1 : 0) + (testFirst ? 1 : 0);
    const reviewSlots = includeReviewers ? implCount : 0;
    const keys = allocateKeys(usedKeys, implCount + reviewSlots);
    const implKeys = keys.slice(0, implCount);
    const reviewKeys = keys.slice(implCount);
    const scaffoldKey = scaffold ? implKeys[bullets.length] : null;
    const testKey = testFirst ? implKeys[bullets.length + (scaffold ? 1 : 0)] : null;

    if (bullets.length) {
      const taken = new Set();
      const holder = new Map(); // shared (unsliceable) lock -> key of the stream that holds it
      workstreams = bullets.map((b, i) => {
        const slug = areaSlug(b, taken);
        const rt = kinds[i] === "runtime" ? runtimeRootsFor(b, roots).flatMap((r) => sliceScopes(r, slug)) : [];
        if (rt.length && scaffoldKey) dependencies.push({ from: scaffoldKey, to: implKeys[i], condition: "merged" });
        if (rt.length && testKey) dependencies.push({ from: testKey, to: implKeys[i], condition: "merged" });
        // Streams that share an unsliceable root run one after another instead of colliding.
        const after = new Set(rt.filter((g) => holder.has(g)).map((g) => holder.get(g)));
        for (const from of after) dependencies.push({ from, to: implKeys[i], condition: "merged" });
        for (const g of rt) holder.set(g, implKeys[i]);
        const sliced = rt.length ? (rt.some((g) => g.includes("/src/")) ? rt : [...rt, `tests/${slug}/**`]) : areaScopes(slug, repo);
        // A stream told to enable a named test file must be allowed to edit that file.
        const named = namedFiles(b).filter((p) => !sliced.some((g) => globCovers(g, p)));
        const area = [...sliced, ...named];
        return {
          key: implKeys[i],
          title: truncate(b, 96),
          task:
            (shared
              ? `${b}\n\nOwn only your scope. Do not edit shared files (${shared.join(", ")}, app manifests, config, entry points, routers, migration indexes); the wiring stream links your work.`
              : b) + // full bullet: the title is truncated for display only
            (rt.length && testKey
              ? `\n\nAcceptance tests already exist (skipped, named by AC id) from stream ${testKey}: enable the ones your slice satisfies and make them pass; do not weaken them.`
              : ""),
          role: i === 0 && milestoneId === "M0" ? "researcher" : "implementer",
          deliverable: rt.length ? "runtime" : "docs",
          ...(rt.length ? {} : { tier: "routine" }), // matrix: well-defined doc/contract work → DeepSeek Flash
          scopeGlobs: shared ? area : [...new Set([...scopes, ...(rt.length ? runtimeRootsFor(b, roots).map((r) => `${r}/**`) : [])])],
          milestone: milestoneId,
        };
      });
      const has = new Set(dependencies.map((d) => `${d.from}>${d.to}`));
      dependencies.push(...declaredDependencies(bullets, implKeys).filter((d) => !has.has(`${d.from}>${d.to}`)));
    } else {
      workstreams = [
        {
          key: implKeys[0],
          title: truncate(`${milestoneId} — ${m.title}`, 96),
          role: "implementer",
          scopeGlobs: [...new Set([...scopes, ...roots.map((r) => `${r}/**`)])],
          milestone: milestoneId,
        },
      ];
    }

    if (scaffold) {
      workstreams.push({
        key: scaffoldKey,
        title: truncate(`Scaffold ${toScaffold.join(", ")} for ${milestoneId}`, 96),
        task:
          `Create the runnable skeleton for ${toScaffold.join(", ")}: package manifest, config, entry point/router, ` +
          `an empty src/ and test/ layout that feature slices fill as src/<area>/ and test/<area>/, a test command, and its CI job. ` +
          "Show it starting and its test command passing. Build no features. If the skeleton already exists and runs, change nothing and finish without a PR.",
        role: "implementer",
        deliverable: "scaffold",
        scaffolds: toScaffold,
        scopeGlobs: [...new Set([...toScaffold.map((r) => `${r}/**`), ".github/**"])],
        milestone: milestoneId,
      });
    }

    if (testFirst) {
      if (scaffoldKey) dependencies.push({ from: scaffoldKey, to: testKey, condition: "merged" });
      const testDirs = used.flatMap((r) => [`${r}/test/**`, `${r}/tests/**`]);
      workstreams.push({
        key: testKey,
        title: truncate(`Acceptance tests for ${milestoneId} (verification first)`, 96),
        task: [
          `Write the tests that will prove ${milestoneId}'s acceptance criteria, before the features exist. Write no feature code.`,
          ...acceptance.map((a) => `- ${a.id}: ${a.requirement}${a.verification.type === "command" ? ` (gate runs \`${a.verification.command}\`)` : ""}`),
          "Name each test with its AC id. Mark them skipped/todo (test.todo, it.skip, pytest.mark.skip) so the repo checks stay green; feature streams enable them as they implement.",
          "Test behavior through public entry points (HTTP routes, CLI, exported functions), not internals. For pure rules (qualification, scoring, parsing, validation) prefer property-based tests (fast-check or the repo's equivalent) over hand-picked examples.",
          "For security or stateful provider integration, specify invariants and add adversarial cases: stale or replaced approval, cross-tenant identifiers, expiry between awaits, partial side effects, duplicate or concurrent retries, and changed resources before rollback. Use real public entry points and independent expected values; mocks must fail when a required guard is removed.",
          "Add shared fixtures and builders the feature streams can reuse.",
        ].join("\n"),
        role: "verification-author",
        deliverable: "tests",
        scopeGlobs: [...new Set([...testDirs, "tests/**", "test/**"])],
        milestone: milestoneId,
      });
    }

    if (shared) {
      const wiringKey = implKeys[implCount - 1];
      for (const w of workstreams) dependencies.push({ from: w.key, to: wiringKey, condition: "merged" });
      workstreams.push({
        key: wiringKey,
        title: truncate(`Wire ${milestoneId} work into indexes and CI`, 96),
        task: `For each ${milestoneId} stream, identify the index, router, app config and migration files it adds or reuses. Link the applicable paths from the shared indexes, including existing files that need no edits. Confirm the links resolve and each new suite runs through the existing CI entry point. Record which surfaces do not apply. Keep existing bindings and configuration values unless the approved milestone requires a change.`,
        role: "implementer",
        scopeGlobs: [...new Set([...shared, ...scopes, ...roots.map((r) => `${r}/**`)])], // integrator runs last, alone, so it may touch anything
        milestone: milestoneId,
      });
    }

    // The last implementer (wiring stream, or the only one) owns proving the milestone's acceptance.
    if (acceptance.length) {
      const owner = workstreams.filter((w) => w.deliverable !== "tests").at(-1); // tests prove nothing alone
      owner.acceptance = acceptance.map((a) => a.id);
      // Commands the worker gate runs after the repo profile; approved with the plan digest.
      const checks = acceptance.filter((a) => a.verification.type === "command");
      if (checks.length) owner.acceptanceChecks = checks.map((a) => ({ id: a.id, command: a.verification.command }));
      owner.task = `${owner.task || owner.title}\n\nYou own proving these acceptance criteria with running code and evidence (commands run, output):\n${acceptance
        .map((a) => `- ${a.id}: ${a.requirement}`)
        .join("\n")}`;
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
          // Matrix: routine reviews go to Sol; proving acceptance or a new app skeleton is complex (Sonnet).
          tier: impl.acceptance?.length || impl.deliverable === "scaffold" ? "complex" : "routine",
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
        scopeGlobs: [...new Set([...scopes, ...roots.map((r) => `${r}/**`)])],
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
    acceptance, // part of the plan digest: approving the plan approves these criteria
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
 * Acceptance lines of a milestone that the owner has not ticked yet. Merged PRs are
 * not acceptance: a milestone is done only when this list is empty.
 */
export function unacceptedCriteria(objective, milestoneId, proven = []) {
  const m = listMilestones(objective).find((x) => x.id === String(milestoneId || "").toUpperCase());
  if (!m) return [];
  const done = new Set(proven);
  // Same numbering as acceptanceCriteria: AC ids follow the order of Acceptance lines.
  return sectionBullets(objective, m)
    .filter((b) => /^acceptance\b/i.test(b.text))
    .filter((b, i) => !b.checked && !done.has(`AC-${String(i + 1).padStart(3, "0")}`))
    .map((b) => b.text);
}

/**
 * Milestone lifecycle for an epic: done | merged_unaccepted | running | draft | not_started, plus
 * which one is next to plan. Derived from plan revisions + workstream states.
 */
export function milestoneStatus(epic = {}, workstreams = [], proven = {}) {
  const plans = epic.plans || []; // newest revision first
  const byKey = new Map(workstreams.map((w) => [w.key, w]));
  const latestApproved = plans.find((p) => p.approved);
  const draftRev = plans.find(
    (p) => !p.approved && (!latestApproved || p.revision > latestApproved.revision)
  );
  const progress = (plan) => {
    const impl = (plan?.workstreams || []).filter((w) => w.role !== "reviewer");
    // Done = merged, or finished with nothing to merge (research / no-change streams).
    const done = (ws, entry) => ws?.state === "merged" ||
      (!["implementer", "verification-author"].includes(String(entry.role || "implementer").toLowerCase()) && ws?.state === "completed" && !ws.prRef);
    const merged = impl.filter((w) => done(byKey.get(w.key), w)).length;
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
      const allMerged = prog.total && prog.merged === prog.total;
      const open = unacceptedCriteria(epic.objective || "", m.id, proven[m.id] || []);
      status = !allMerged ? "running" : open.length ? "merged_unaccepted" : "done";
      if (status === "merged_unaccepted") prog = { ...prog, unaccepted: open };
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

/**
 * Apply owner milestone edits to an epic's objective text (the GitHub issue body).
 * Milestones are the `## Mn — title` sections; their checklist is the `- [ ]` lines.
 * ops (applied in order):
 *   { op: "add", title, bullets?: string[], after?: "Mn" }   new id is one past the highest
 *   { op: "rename", id, title }
 *   { op: "setBullets", id, bullets: (string | { text, checked })[] }  replaces the checklist
 *   { op: "move", id, before?: "Mn", after?: "Mn" }           moves the whole section
 * Throws { status: 400, code: "E_MILESTONE" } on an unknown id or an empty title.
 * Returns { objective, added: string[] }.
 */
export function editMilestoneText(objective = "", ops = []) {
  let text = String(objective || "");
  const added = [];
  const bad = (message) => Object.assign(new Error(message), { status: 400, code: "E_MILESTONE" });
  const cleanLine = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").trim();
  if (!Array.isArray(ops) || !ops.length) throw bad("changes must be a non-empty list");
  if (ops.length > 20) throw bad("at most 20 changes at once");

  // Sections: [start, end) of each milestone, ending at the next ##/### heading.
  const sections = () =>
    listMilestones(text).map((m) => {
      const rest = text.slice(m.index);
      const next = rest.slice(1).search(/\n#{2,3}\s+/);
      const end = next === -1 ? text.length : m.index + 1 + next + 1; // keep the newline before the next heading with this section
      return { ...m, start: m.index, end, level: (m.match[0].match(/^#+/) || ["##"])[0] };
    });
  const find = (id) => {
    const want = String(id || "").toUpperCase();
    const s = sections().find((x) => x.id === want);
    if (!s) throw bad(`no milestone ${id || "(none)"}`);
    return s;
  };
  const bulletLine = (b) => {
    const item = typeof b === "string" ? { text: b, checked: false } : b || {};
    const t = cleanLine(item.text);
    if (!t) throw bad("a checklist line can't be empty");
    return `- [${item.checked ? "x" : " "}] ${t}`;
  };
  const withNewline = (s) => (s.endsWith("\n") ? s : `${s}\n`);
  const asBlock = (s) => s.replace(/\n*$/, "\n\n");

  for (const op of ops) {
    const kind = op?.op;
    if (kind === "add") {
      const title = cleanLine(op.title);
      if (!title) throw bad("a new milestone needs a title");
      const all = sections();
      const nextNum = all.reduce((n, s) => Math.max(n, Number(s.id.slice(1)) || 0), -1) + 1;
      const id = `M${nextNum}`;
      const level = all[0]?.level || "##";
      const block = asBlock([`${level} ${id} — ${title}`, "", ...(op.bullets || []).map(bulletLine)].join("\n"));
      if (op.after) {
        const s = find(op.after);
        const head = withNewline(text.slice(0, s.end));
        text = `${head}${head.endsWith("\n\n") ? "" : "\n"}${block}${text.slice(s.end)}`;
      } else {
        text = `${withNewline(text)}${text.trim() ? "\n" : ""}${block}`;
      }
      added.push(id);
    } else if (kind === "rename") {
      const title = cleanLine(op.title);
      if (!title) throw bad("a milestone title can't be empty");
      const s = find(op.id);
      const headingEnd = text.indexOf("\n", s.start);
      const lineEnd = headingEnd === -1 ? text.length : headingEnd;
      text = `${text.slice(0, s.start)}${s.level} ${s.id} — ${title}${text.slice(lineEnd)}`;
    } else if (kind === "setBullets") {
      if (!Array.isArray(op.bullets)) throw bad("setBullets needs a bullets list");
      const s = find(op.id);
      const body = text.slice(s.start, s.end);
      const lines = body.split("\n");
      const first = lines.findIndex((l) => /^- \[[ xX]?\]\s+/.test(l));
      const kept = lines.filter((l) => !/^- \[[ xX]?\]\s+/.test(l));
      const fresh = op.bullets.map(bulletLine);
      let at = first === -1 ? -1 : lines.slice(0, first).filter((l) => !/^- \[[ xX]?\]\s+/.test(l)).length;
      if (at === -1) {
        // No checklist yet: put it after the heading and any blank line under it.
        at = 1;
        while (at < kept.length && kept[at].trim() === "") at += 1;
      }
      kept.splice(at, 0, ...fresh);
      text = `${text.slice(0, s.start)}${kept.join("\n")}${text.slice(s.end)}`;
    } else if (kind === "move") {
      const s = find(op.id);
      const anchorId = op.before || op.after;
      if (!anchorId) throw bad("move needs before or after");
      if (String(anchorId).toUpperCase() === s.id) throw bad("a milestone can't move next to itself");
      find(anchorId);
      const block = asBlock(text.slice(s.start, s.end));
      text = text.slice(0, s.start) + text.slice(s.end);
      const anchor = find(anchorId);
      const at = op.before ? anchor.start : anchor.end;
      const head = text.slice(0, at);
      text = `${head}${head && !head.endsWith("\n") ? "\n" : ""}${block}${text.slice(at)}`;
    } else {
      throw bad(`unknown change "${kind}"; use add, rename, setBullets or move`);
    }
  }
  // Inserted blocks end with a blank line; don't leave extra ones at the very end.
  text = text.replace(/\n{2,}$/, "\n");
  return { objective: text, added };
}

/** Short fingerprint of an epic's milestones, to pin an edit to what the person saw. */
export function milestonesDigest(objective = "") {
  const basis = describeMilestones(objective)
    .map((m) => `${m.id}|${m.title}|${m.bullets.map((b) => `${b.checked ? 1 : 0}${b.text}`).join("¦")}`)
    .join("\n");
  return createHash("sha256").update(basis).digest("hex").slice(0, 16);
}

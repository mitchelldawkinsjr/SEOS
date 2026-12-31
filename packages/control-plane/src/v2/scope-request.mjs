/**
 * Which files a parked stream needs the owner's OK for.
 *
 * One reader for every place that shows or checks a scope request: the waiting feed, the scope
 * card, auto-scope, allow-fixup, resume, the MCP tools and Slack. A request is what the current
 * park names plus what earlier parks of the same stream named and nobody added yet, so a later
 * park that names less cannot hide a file.
 *
 * Naming a file never grants it. Auto-scope may only add what scopePathsFromReview or the
 * worker's own list gives it; the wider reading here (root files, dotfiles, files without an
 * extension, a finding's own path) is shown to the owner and always left to them.
 */

const DONE_FINDING = new Set(["verified", "invalidated"]);

const KNOWN_EXT = new Set(
  ("js jsx ts tsx mjs cjs mts cts json jsonc json5 md mdx yml yaml toml sql sh bash zsh ps1 css scss sass less html htm svg png jpg " +
    "jpeg gif webp ico pdf py rb go rs java kt kts swift php c h cc cpp hpp cs txt lock ini cfg conf env xml csv tsv prisma graphql gql " +
    "proto tf vue svelte astro snap webmanifest plist gradle properties example template patch ejs hbs njk woff woff2 mp4 mp3 wav vtt srt").split(" ")
);

/** Files that sit at a repo root (or anywhere) without a folder or an extension to give them away. */
const ROOT_FILE = new RegExp(
  "^(?:" +
    [
      "package(?:-lock)?\\.json",
      "pnpm-(?:lock|workspace)\\.yaml",
      "yarn\\.lock",
      "bun\\.lockb?",
      "[jt]sconfig(?:\\.[\\w-]+)*\\.json",
      "[\\w-]+(?:\\.[\\w-]+)*\\.config\\.[cm]?[jt]s",
      "(?:docker-)?compose(?:[.-][\\w-]+)*\\.ya?ml",
      "Dockerfile(?:\\.[\\w-]+)?",
      "Makefile|Procfile|Justfile|Gemfile|Caddyfile|LICENSE|CODEOWNERS",
      "(?:README|AGENTS|CLAUDE|CHANGELOG|CONTRIBUTING|SECURITY|DESIGN)\\.md",
      "(?:turbo|vercel|netlify|nx|lerna|renovate|wrangler|app|manifest|components)\\.(?:jsonc?|toml)",
      "(?:pyproject|Cargo)\\.toml|requirements(?:-[\\w-]+)?\\.txt|go\\.(?:mod|sum)",
      "\\.env(?:\\.[\\w-]+)*",
      "\\.(?:git|docker|npm|eslint|prettier|vercel)ignore",
      "\\.git(?:attributes|modules)",
      "\\.(?:npm|nvm|yarn|eslint|prettier|babel|stylelint|swc|lintstaged)rc(?:\\.[a-z]+)?",
      "\\.(?:editorconfig|node-version|tool-versions|browserslistrc)",
    ].join("|") +
    ")$"
);

/** Answers to a yes-or-no question. They were typed into an empty scope box and saved as files. */
const ANSWER_WORD = /^(?:true|false|yes|no|y|n|ok|okay|approved?|allow(?:ed)?|all|none)$/i;

export function normalizeScope(globs) {
  const list = Array.isArray(globs) ? globs : globs == null ? [] : [globs];
  return [...new Set(list.map((g) => (g == null ? "" : String(g)).trim()).filter(Boolean))];
}

/** Repo-relative globs only: no absolute paths, parent segments, bare wildcards or yes/no answers. */
export function isSafeScopeGlob(glob) {
  const g = String(glob || "").trim();
  if (!g || g.length > 200) return false;
  if (g.startsWith("/") || g.startsWith("~") || /^[a-z]:/i.test(g) || g.includes("\\")) return false;
  if (g.split("/").some((part) => part === ".." || part === ".")) return false;
  if (/^[*/]+$/.test(g)) return false;
  return !ANSWER_WORD.test(g);
}

function globToRegExp(glob) {
  const body = glob
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) =>
      part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    )
    .join("");
  return new RegExp(`^${body}$`);
}

/** True when the scope already allows this path or glob. */
export function scopeCovers(scope, glob) {
  return scope.some((s) => {
    if (s === glob || (s.endsWith("/**") && glob.startsWith(s.slice(0, -2)))) return true;
    return s.includes("*") && !glob.includes("*") && globToRegExp(s).test(glob);
  });
}

function findingText(f) {
  return [f?.issue, f?.fix, f?.problem, f?.expected].filter(Boolean).join("\n");
}

/**
 * Repo paths a scope-gap review names in plain "folder/file.ext" or "folder/**" form. Auto-scope
 * grants from this list, so it stays narrow; see namedInReview for what the owner is shown.
 */
export function scopePathsFromReview(payload = {}) {
  const findings = Array.isArray(payload.findings) ? payload.findings : [];
  return plainPaths([payload.reviewSummary, ...findings.map(findingText)].filter(Boolean).join("\n"));
}

function plainPaths(text) {
  return [...text.matchAll(/(?<![\w@./:-])((?:[\w.-]+\/)+(?:\*\*|[\w*-]+(?:\.[\w-]+)*\.[A-Za-z0-9]+))(?![\w/])/g)]
    .map((m) => m[1])
    .filter((path) => !path.startsWith(".seos/")); // SEOS's own gap note, never a scope request
}

/** One word of prose as a repo path, or null. `bare` also accepts a root file such as package.json. */
function asPath(word, { bare = false } = {}) {
  const p = String(word)
    .replace(/[.,;:!?'"]+$/, "")
    .replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:[-:]\d+)*)$/, "")
    .replace(/^\.\//, "");
  if (!isSafeScopeGlob(p) || /[:=<>|&%…]|\.\.\.|\/\//.test(p) || /^[@$#-]/.test(p) || p.endsWith("/")) return null;
  if (p.startsWith(".seos/")) return null;
  const parts = p.split("/");
  const last = parts[parts.length - 1];
  if (parts.length === 1) return bare && ROOT_FILE.test(p) ? p : null;
  const ext = last.includes(".") ? last.split(".").pop().toLowerCase() : null;
  if (parts.every((s) => s.startsWith(".") && KNOWN_EXT.has(s.slice(1).toLowerCase()))) return null; // ".js/.ts"
  if (last === "*" || last === "**" || ROOT_FILE.test(last) || (ext && KNOWN_EXT.has(ext))) return p;
  return parts.slice(0, -1).some((s) => /^\.\w/.test(s)) ? p : null; // .husky/pre-commit, .pnpm-store/…
}

/** Does this sentence ask for scope (rather than say the change stayed in it)? */
function asksForScope(sentence) {
  const s = sentence.replace(/\b(?:in|within|inside)[\s-]+(?:the\s+|its\s+)?(?:approved\s+|current\s+)?(?:[\w-]+\s+)?scope\b/gi, "");
  return /\bscopes?\b|widen|outside|authori[sz]|wiring (?:stream|owner)|shared file|\b(?:owner|planner)\b.{0,60}\b(?:allow|approve)\b/i.test(s) || /^\s*(?:paths?|files?)\s*:/i.test(sentence);
}

function textWords(sentence) {
  return [
    ...[...sentence.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]),
    ...sentence.replace(/`/g, " ").split(/[\s,;(){}"'<>]+/),
  ];
}

/** Paths named in free text: [{ path, clear }]. `clear` = a scope ask or a root file in a suspect product-scope review. */
function namedInText(text, { includeBareRoots = false } = {}) {
  const out = [];
  for (const sentence of String(text || "").split(/\n|(?<=[.!?;])\s+/)) {
    const clear = asksForScope(sentence);
    const words = textWords(sentence);
    const paths = [...plainPaths(sentence).filter(isSafeScopeGlob), ...words.map((w) => asPath(w, { bare: clear })).filter(Boolean)];
    for (const path of paths) out.push({ path, clear });
    // On a suspected product-scope false positive only, ask the owner about named
    // root files even in a different sentence ("Update package.json"). Do not
    // add these to the narrow scopePathsFromReview list used by auto-scope.
    if (includeBareRoots) {
      for (const word of words) {
        const path = asPath(word, { bare: true });
        if (path && !path.includes("/")) out.push({ path, clear: true });
      }
    }
  }
  return out;
}

/** Every path a review names, including the ones only a person should decide on. */
export function namedInReview(payload = {}) {
  const open = (Array.isArray(payload.findings) ? payload.findings : []).filter((f) => f && !DONE_FINDING.has(f.status));
  const includeBareRoots = payload.scopeGap === true && open.some((f) =>
    f.blocking === true && reviewSentences([f.fix, f.expected]).some((sentence) => INPUT_SCOPE_RULE.test(sentence)));
  const options = { includeBareRoots };
  const out = namedInText(payload.reviewSummary, options);
  for (const f of open) {
    const text = findingText(f);
    if (f.blocking !== false && f.path) {
      const path = normalizeScope([f.path])[0]?.replace(/:\d+(?:[-:]\d+)*$/, "").replace(/^\.\//, "");
      if (path && isSafeScopeGlob(path) && !path.startsWith(".seos/")) out.push({ path, clear: asksForScope(text) });
    }
    out.push(...namedInText(text, options), ...namedInText(f.verification, options));
  }
  return out;
}

/**
 * A product acceptance rule about the scope of input data is not a request to modify
 * files outside a workstream. Only subtract a complete, unambiguous rejection instruction;
 * do not treat arbitrary "scope" prose, missing paths, or broad fix suggestions as safe.
 */
const INPUT_SCOPE_RULE = /^(?:reject|deny|refuse|block)\s+(?:the\s+)?(?:inputs?|payloads?|values?|data|content)\s+outside\s+(?:the\s+)?(?:approved|allowed|authori[sz]ed)\s+scope\s+with\s+(?:a\s+)?(?:structured|validation)\s+error(?:\s+before\s+returning\s+(?:a|the)\s+(?:spec|result|response))?[.!?;]?$/i;
const SCOPE_GAP_SIGNAL = /widen|scope expansion|outside .{0,40}scope|cannot close/i;
/*
 * Deliberately narrow positive evidence for this input-validation false-positive
 * case. These complete sentences describe the covered diagnostics or the verified
 * product behavior, not authorization to modify any other file. Unknown prose
 * (not merely text matching a known negative keyword) keeps the owner gate.
 * Do not expand this list to arbitrary natural-language interpretations.
 */
const COVERED_DIAGNOSTIC_FIX = /^Use fixed (?:error )?paths for unknown keys and keep caller data out of diagnostics[.!]?$/i;
const FOLLOW_PRODUCT_FIX = /^Apply the same policy to AI copy and prompt inputs[.!]?$/i;
const BENIGN_PRODUCT_OBSERVATION = [
  /^The offline adapter implements manual generation and optional AI through the existing provider[.!]?$/i,
  /^All(?: (?:\d+|one|two|three|four|five|six|seven|eight|nine|ten))? changed files are (?:already )?in (?:the approved )?scope(?: and matching-head CI passed)?[.!]?$/i,
  /^(?:Two|2) reproduced defects affect diagnostic privacy and WS\d+ compatibility[.!]?$/i,
  /^Unknown brief keys are copied into error paths[.!]?$/i,
  /^A synthetic (?:ghp_|credential) key appeared in errors and formattedErrors, which also exposes it in CLI JSON[.!]?$/i,
  /^The same pattern occurs for module keys and adapter options[.!]?$/i,
  /^Assert serialized errors and CLI output omit synthetic credentials used as unknown keys at all three levels[.!]?$/i,
  /^WS\d+ accepts about text containing 'Ask about Bearer example' and returns ok:true with the WS\d+ scope[.!]?$/i,
  /^WS\d+ review rejects that exact specJson with unsafe_content[.!]?$/i,
  /^WS\d+ requires a longer credential suffix than WS\d+[.!]?$/i,
  /^Test manual and mocked AI copy(?: containing Bearer example)? and check that every successful spec passes WS\d+ review with an authorized fixture[.!]?$/i,
];

function reviewSentences(parts) {
  return parts.filter(Boolean)
    .flatMap((part) => String(part).split(/\n|(?<=[.!?;])\s+/))
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/** A basename can be ambiguous (relative to a directory or the root). Never use it as proof of coverage. */
function hasUnresolvedFileWord(sentence, current) {
  return textWords(sentence).some((word) => {
    const path = asPath(word, { bare: true });
    if (path) return !scopeCovers(current, path);
    const bare = String(word).replace(/[.,;:!?'"\x60]+$/, "");
    // Slash-bearing paths which the parser could not resolve are not proof of a safe file either.
    if (bare.includes("/") && !/^https?:\/\//i.test(bare)) return true;
    return /^[\w.-]+\.[\w]+$/.test(bare) && KNOWN_EXT.has(bare.split(".").pop().toLowerCase());
  });
}

function remainingScopeUnclear(sentence, current) {
  if (hasUnresolvedFileWord(sentence, current) || SCOPE_GAP_SIGNAL.test(sentence)) return true;
  // Fail closed: not recognizing an instruction is not evidence of scope.
  return !BENIGN_PRODUCT_OBSERVATION.some((rule) => rule.test(sentence));
}

/** The existing conservative scope-gap suspicion, before checking concrete review evidence. */
export function reviewRequiresScopeChange(summary, findings = []) {
  const text = [summary, ...(Array.isArray(findings) ? findings : []).map(findingText)].filter(Boolean).join("\n");
  return /\bscope\b/i.test(text) && SCOPE_GAP_SIGNAL.test(text);
}

/** A concrete finding path, not a glob, a missing path, or an ambiguous prose fragment. */
function concreteFindingPath(finding) {
  if (typeof finding?.path !== "string") return null;
  const path = finding.path.trim().replace(/:\d+(?:[-:]\d+)*$/, "").replace(/^\.\//, "");
  return !path.includes("*") && asPath(path, { bare: true }) === path ? path : null;
}

/**
 * Classify a suspected scope gap. To take the ordinary repair path, every open blocking
 * finding must have a concrete in-scope file, there must be no outstanding earlier park or
 * request for outside files, and every trigger must be accounted for by explicit input-data
 * validation language. Otherwise keep the scope gate, even when every named path is covered.
 */
export function assessReviewScopeGap(db, ws, { summary, findings = [] }) {
  const payload = { scopeGap: true, reviewSummary: summary, findings };
  const request = scopeRequest(db, ws, { park: { type: "review_verdict", payload } });
  const held = {
    scopeGap: true,
    scopePaths: request.asked,
    ...(request.asked.length === 0 && request.alreadyAllowed.length
      ? { scopeClassification: "named_paths_already_covered" }
      : {}),
  };
  if (request.asked.length || openScopeParks(db, ws.id).length) return held;
  if (!Array.isArray(findings) || findings.length === 0 || findings.length > 50) return held;
  const open = findings.filter((f) => !DONE_FINDING.has(f?.status) && f?.blocking !== false);
  if (!open.length || open.some((f) => {
    const path = concreteFindingPath(f);
    return f?.blocking !== true || !path || !scopeCovers(request.current, path);
  })) return held;

  // Only remove the product rule from a blocking finding's actual expected fix,
  // never from a summary, an optional suggestion, or a separate verification note.
  const fixes = open.map((f) => reviewSentences([f.fix, f.expected]));
  if (!fixes.flat().some((sentence) => INPUT_SCOPE_RULE.test(sentence))) return held;
  // A covered finding location alone is not its remedy. Every blocker needs a
  // recognized standalone remedy. A follow-on product instruction is safe only
  // in the same finding as a standalone product validation rule.
  if (fixes.some((sentences) => {
    const hasProductRule = sentences.some((sentence) => INPUT_SCOPE_RULE.test(sentence));
    const hasDiagnosticFix = sentences.some((sentence) => COVERED_DIAGNOSTIC_FIX.test(sentence));
    return (!hasProductRule && !hasDiagnosticFix) || sentences.some((sentence) =>
      !INPUT_SCOPE_RULE.test(sentence) && !COVERED_DIAGNOSTIC_FIX.test(sentence) &&
      !(hasProductRule && FOLLOW_PRODUCT_FIX.test(sentence)));
  })) return held;
  // Every open remedy is accounted for above. Everything else must be a
  // recognized observation/test, including prose from nonblocking/closed findings.
  const remaining = reviewSentences([summary, ...findings.flatMap((f) => [f?.issue, f?.problem, f?.verification])])
    .concat(findings.filter((f) => !open.includes(f)).flatMap((f) => reviewSentences([f?.fix, f?.expected])));
  if (remaining.some((sentence) => remainingScopeUnclear(sentence, request.current))) return held;

  return {
    scopeGap: false,
    scopePaths: [],
    scopeClassification: "in_scope_defect",
    scopePathsCovered: normalizeScope(open.map(concreteFindingPath)),
  };
}

/** True when this park event waits for a scope decision. */
export function isScopePark(ev) {
  if (!ev) return false;
  return ev.type === "review_verdict" ? Boolean(ev.payload?.scopeGap) : ev.payload?.code === "scope_gap";
}

/** What one scope park names: the worker's own list, or what can be read from its text. */
function namedByPark(ev) {
  const p = ev.payload || {};
  if (ev.type === "review_verdict") return namedInReview(p);
  const listed = normalizeScope(p.paths)
    .map((path) => path.replace(/^\.\//, ""))
    .filter(isSafeScopeGlob);
  return listed.length ? listed.map((path) => ({ path, clear: true })) : namedInText(p.reason || p.summary);
}

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

const PARK_WHERE = `(type = 'blocker'
  OR (type = 'review_verdict' AND json_extract(payload_json, '$.repairDisposition') = 'owner_action_required'))`;

function toEvent(r) {
  return r ? { id: r.id, type: r.type, payload: parseJson(r.payload_json, {}), createdAt: r.created_at } : null;
}

/** The newest park of a stream, or null. */
export function latestPark(db, workstreamId) {
  return toEvent(
    db
      .prepare(
        `SELECT id, type, payload_json, created_at FROM events WHERE workstream_id = ? AND ${PARK_WHERE}
         ORDER BY created_at DESC, sequence DESC LIMIT 1`
      )
      .get(workstreamId)
  );
}

/** True when the stream's scope was widened after its latest review verdict. */
export function scopeWidenedSinceReview(db, workstreamId) {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM events w WHERE w.workstream_id = ? AND json_extract(w.payload_json, '$.code') = 'scope_widened'
           AND w.sequence > (SELECT MAX(sequence) FROM events WHERE workstream_id = ? AND type = 'review_verdict')`
      )
      .get(workstreamId, workstreamId)
  );
}

/** Scope parks since the last approved review, newest first. An approval closes what came before. */
function openScopeParks(db, workstreamId) {
  return db
    .prepare(
      `SELECT id, type, payload_json, created_at FROM events WHERE workstream_id = ? AND ${PARK_WHERE}
         AND sequence > COALESCE((SELECT MAX(sequence) FROM events WHERE workstream_id = ? AND type = 'review_verdict'
           AND json_extract(payload_json, '$.accepted') = 1), -1)
       ORDER BY created_at DESC, sequence DESC LIMIT 50`
    )
    .all(workstreamId, workstreamId)
    .map(toEvent)
    .filter(isScopePark);
}

/**
 * The scope request of a stream: { current, asked, earlier, alreadyAllowed, parkedBy }.
 * asked = every named path still outside the scope, the current park's first;
 * earlier = the ones only an earlier park named;
 * alreadyAllowed = paths this park asks for that the scope already has;
 * parkedBy = "review" (a fix round follows) or "worker" (a resume follows).
 * requiresInScopeDecision = a review scope gate holds even though no file remains named;
 * a plain fixup requires widening since the review or an explicit inScope choice.
 * `park` defaults to the newest park; pass one that is not saved yet to describe it.
 */
export function scopeRequest(db, ws, { park = latestPark(db, ws.id), current = null } = {}) {
  const scope = current || normalizeScope(parseJson(ws.scope_globs, []));
  const named = isScopePark(park) ? namedByPark(park) : [];
  const now = [...named.filter((n) => n.clear), ...named.filter((n) => !n.clear)]; // clear asks first
  const before = openScopeParks(db, ws.id)
    .filter((ev) => ev.id !== park?.id)
    .flatMap(namedByPark)
    .filter((n) => n.clear);
  const outside = (list) => normalizeScope(list.map((n) => n.path)).filter((g) => !scopeCovers(scope, g));
  const own = outside(now);
  const earlier = outside(before).filter((g) => !own.includes(g));
  return {
    current: scope,
    asked: [...own, ...earlier],
    earlier,
    alreadyAllowed: normalizeScope(now.filter((n) => n.clear).map((n) => n.path)).filter((g) => scopeCovers(scope, g)),
    parkedBy: park?.type === "review_verdict" ? "review" : "worker",
    ...(park?.id && park.type === "review_verdict" && isScopePark(park) && !own.length && !earlier.length &&
        !scopeWidenedSinceReview(db, ws.id) ? { requiresInScopeDecision: true } : {}),
  };
}

/** "a, b and 3 more", so a cut list never looks complete. */
export function listPaths(paths, max = 20) {
  const more = paths.length - max;
  return more > 0 ? `${paths.slice(0, max).join(", ")} and ${more} more` : paths.join(", ");
}

/** Why a request is the owner's to decide, in words that name the files. */
export function heldReason({ asked, alreadyAllowed }) {
  if (asked.length) return `only the owner can add ${listPaths(asked)}`;
  if (alreadyAllowed.length) return `every file it names is already allowed: ${listPaths(alreadyAllowed)}`;
  return "no file name found in the request; read the review or the worker's note for what it needs";
}

/** Auto-scope's note on a park, or the request's own reason when that note predates the names. */
export function heldBecause(db, workstreamId, park, request) {
  if (!park?.id) return null;
  const row = db
    .prepare(
      `SELECT payload_json FROM events WHERE workstream_id = ? AND json_extract(payload_json, '$.code') = 'auto_scope_skipped'
         AND json_extract(payload_json, '$.parkEventId') = ? ORDER BY sequence DESC LIMIT 1`
    )
    .get(workstreamId, park.id);
  if (!row) return null;
  const note = String(parseJson(row.payload_json, {}).summary || "").match(/left for the owner \((.*)\)$/s)?.[1] || null;
  return note && /^(?:the request names no|no file name|only the owner can add|every file it names)/.test(note) ? heldReason(request) : note;
}

/** 409 for a round that would run while named files are still outside the scope. */
export function outsideScopeError(key, asked) {
  return Object.assign(
    new Error(
      `${key} needs files outside its scope (${listPaths(asked)}): widen the scope first, or pass inScope: true to go on without them`
    ),
    { status: 409, code: "scope_gap", files: asked }
  );
}

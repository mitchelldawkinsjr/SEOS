/**
 * Shared harness for the M1 AC-001 acceptance tests (screenshots + two-page review).
 *
 * Contract expected from the one console command (`npm run review:ui` in
 * packages/console) once WS1/WS2/E land:
 *
 * 1. One command, run in packages/console with no live control plane, exits 0.
 * 2. It writes a PNG screenshot of every route in CONSOLE_ROUTES at desktop
 *    (1440px wide) and phone (390px wide) sizes under review/out/. The existing
 *    convention is review/out/<viewport>/<page>.png; viewport/page tokens may
 *    also be combined in the filename (e.g. review/out/runtime-desktop.png).
 * 3. It writes a machine-readable JSON review report under review/out/ (any
 *    .json file there) with:
 *      - `reviewed`: page/size pairs covering runtime and epic-workspace at
 *        desktop and phone;
 *      - `findings`: rows with page (runtime | epic-workspace), size (desktop |
 *        phone), severity (blocker | should | nice) and a human-readable detail;
 *      - `axe`: one run per reviewed page/size with an axe-core `violations`
 *        array (possibly empty); each violation lists its axe rule id (`rule`
 *        or `ruleId`, or axe-core's `id`) and page/size when not on the run.
 *    Aliases in the normalizer below accept a few equivalent field names, but
 *    the report must still expose all three things above.
 *
 * These helpers never talk to a live control plane. They start a sentinel
 * control plane, point the usual control-plane environment variables at it,
 * and fail if the command touches it.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { PNG } from "playwright-core/lib/utilsBundle";
import { basename, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { CONSOLE_ROUTES, REVIEW_PAGES, VIEWPORTS } from "./m1-console-fixture.mjs";

export {
  CONSOLE_ROUTES,
  REVIEW_PAGES,
  VIEWPORTS,
  buildConsoleFixture,
  buildWorkstream,
  createFixtureServer,
} from "./m1-console-fixture.mjs";

export const CONSOLE_DIR = fileURLToPath(new URL("../../", import.meta.url));
export const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
export const PACKAGE_JSON = join(CONSOLE_DIR, "package.json");
export const REVIEW_DIR = join(CONSOLE_DIR, "review");
export const REVIEW_OUT_DIR = join(REVIEW_DIR, "out");
export const ONE_COMMAND_SCRIPT = "review:ui";
export const SEVERITIES = Object.freeze(["blocker", "should", "nice"]);


export function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function readConsoleManifest(dir = CONSOLE_DIR) {
  return readJson(join(dir, "package.json"));
}

export function assertOneCommandWired(dir) {
  const manifest = readConsoleManifest(dir);
  const command = manifest.scripts?.[ONE_COMMAND_SCRIPT];
  if (!command || !String(command).trim()) {
    throw new Error(
      `packages/console/package.json has no "${ONE_COMMAND_SCRIPT}" script; ` +
        "the screenshots and the two-page review must run from one command.",
    );
  }
  return command;
}

/**
 * A control plane that answers every request with 503 and records hits.
 * The command must never contact it: fixtures are served by the command itself.
 */
export async function startControlPlaneSentinel() {
  const hits = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      hits.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization || null,
        body: Buffer.concat(chunks).toString("utf8").slice(0, 500),
      });
      const payload = JSON.stringify({
        error: "no live control plane is running for M1 fixtures",
      });
      res.writeHead(503, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function tail(text, max = 5000) {
  const value = String(text || "");
  return value.length <= max ? value : `…${value.slice(-max)}`;
}

export function assertCleanRun(response) {
  assert.equal(
    response.run.code,
    0,
    formatCommandFailure({ ...response.run, controlPlaneHits: response.controlPlaneHits }),
  );
  assert.deepEqual(
    response.controlPlaneHits,
    [],
    "the command must serve fixture data itself and never contact a live control plane",
  );
}

export function assertAxeCoverage(review, expectedRules = []) {
  const runs = [];
  for (const page of REVIEW_PAGES) {
    for (const { name: size } of VIEWPORTS) {
      const run = review.axeRuns.find((entry) => entry.page === page && entry.size === size);
      assert.ok(Array.isArray(run?.violations), `missing axe violations array for ${page} at ${size}`);
      for (const rule of expectedRules) {
        assert.ok(
          run.violations.some((item) => item.rule === rule),
          `missing ${rule} for ${page} at ${size}`,
        );
      }
      runs.push(run);
    }
  }
  return runs;
}

export function formatCommandFailure(run) {
  const lines = [
    `command "${run.commandLabel}" exited code=${run.code} signal=${run.signal ?? "none"} after ${run.durationMs}ms`,
  ];
  if (run.controlPlaneHits?.length) {
    lines.push(`live control-plane sentinel hits: ${JSON.stringify(run.controlPlaneHits)}`);
  }
  lines.push(`stdout tail:\n${tail(run.stdout)}`);
  lines.push(`stderr tail:\n${tail(run.stderr)}`);
  return lines.join("\n");
}

function runNpmScript(script, { cwd, timeoutMs = 180_000, env = {} } = {}) {
  const startedAt = Date.now();
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  return new Promise((resolve) => {
    const child = spawn(npm, ["run", "--silent", script], {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        commandLabel: `npm run ${script}`,
        script,
        code,
        signal,
        stdout,
        stderr,
        error: error ? String(error) : null,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    };

    const killTree = () => {
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      finish(null, null, error);
    });
    child.once("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

function commandEnvironment(sentinel, extraEnv) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(VITE_API_URL|VITE_API_TOKEN|SEOS_API_URL|SEOS_CONTROL_PLANE_URL|CONTROL_PLANE_URL|CONTROL_PLANE_TOKEN|API_TOKEN|PLAYWRIGHT_BASE_URL|PLAYWRIGHT_SKIP_WEBSERVER)$/i.test(
        key,
      )
    ) {
      delete env[key];
    }
  }
  // Point every usual live-control-plane knob at the sentinel. The command
  // must use its own fixture data and leave the sentinel untouched.
  env.VITE_API_URL = sentinel.url;
  env.VITE_API_TOKEN = "m1-fixture-token";
  env.SEOS_API_URL = sentinel.url;
  env.SEOS_CONTROL_PLANE_URL = sentinel.url;
  env.CONTROL_PLANE_URL = sentinel.url;
  env.CONTROL_PLANE_TOKEN = "m1-fixture-token";
  env.CI = "1";
  env.NO_COLOR = "1";
  return { ...env, ...extraEnv };
}

/**
 * Run the one command once from a clean review/out, with a fresh sentinel
 * control plane, and load the screenshots/report it produced.
 */
export async function runReviewCommandOnce({
  timeoutMs = 180_000,
  env = {},
  source = CONSOLE_DIR,
  prepareCopy,
  startSentinel = startControlPlaneSentinel,
} = {}) {
  assertOneCommandWired(source);
  const cwd = mkdtempSync(join(tmpdir(), "m1-review-"));
  const root = join(cwd, "review/out");
  try {
    // The existing Playwright spec resolves review/out relative to its own file.
    cpSync(source, cwd, {
      recursive: true,
      filter: (file) => {
        const path = relative(source, file);
        return !["node_modules", "review/out", "test-results"].includes(path)
          && !/^review\/.*\.json$/i.test(path);
      },
    });
    await prepareCopy?.(cwd);
    for (const modules of [join(source, "node_modules"), join(source, "../../node_modules")]) {
      // Vite leaves a cache-only node_modules in the console; link the folder that holds Playwright.
      if (existsSync(join(modules, "@playwright/test"))) {
        symlinkSync(modules, join(cwd, "node_modules"), "junction");
        break;
      }
    }
    mkdirSync(root, { recursive: true });
    const sentinel = await startSentinel();
    try {
      const result = await runNpmScript(ONE_COMMAND_SCRIPT, {
        cwd,
        timeoutMs,
        env: commandEnvironment(sentinel, env),
      });
      const controlPlaneHits = [...sentinel.hits];
      return {
        run: { ...result, controlPlaneHits, controlPlaneSentinelUrl: sentinel.url },
        controlPlaneHits,
        screenshots: inspectScreenshots(root),
        review: loadReviewArtifacts({ root, stdout: result.stdout }),
      };
    } finally {
      await sentinel.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function listFilesRecursive(root) {
  if (!existsSync(root)) return [];
  const out = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  visit(root);
  return out.sort();
}

export function readPngSize(file) {
  const bytes = readFileSync(file);
  try {
    const { width, height } = PNG.sync.read(bytes);
    return { width, height, bytes: bytes.length };
  } catch {
    return null;
  }
}

function pathTokens(value) {
  return String(value)
    .toLowerCase()
    .replace(/\.png$/i, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchesViewport(relPath, baseName, viewport) {
  const tokens = new Set([
    ...pathTokens(relPath),
    ...pathTokens(baseName),
  ]);
  return viewport.aliases.some((alias) => tokens.has(String(alias).toLowerCase()));
}

function matchesRoute(baseName, route, relPath = "") {
  const base = String(baseName)
    .toLowerCase()
    .replace(/[_\s]+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
  const aliases = route.aliases.map((alias) =>
    String(alias).toLowerCase().replace(/[_\s]+/g, "-"),
  );
  const baseMatches = aliases.some(
    (name) =>
      base === name ||
      base.startsWith(`${name}-`) ||
      base.endsWith(`-${name}`) ||
      base.includes(`-${name}-`),
  );
  if (baseMatches) return true;
  const directorySegments = String(relPath || "")
    .replace(/\\/g, "/")
    .split("/")
    .slice(0, -1)
    .map((segment) => segment.toLowerCase().replace(/[_\s]+/g, "-"));
  return directorySegments.some((segment) => aliases.includes(segment));
}

/**
 * Check that every CONSOLE_ROUTES entry has a valid PNG at both VIEWPORTS sizes.
 * Returns per-route/viewport matches plus a flat list of human-readable issues.
 */
export function inspectScreenshots(root = REVIEW_OUT_DIR) {
  const files = listFilesRecursive(root).filter((file) =>
    file.toLowerCase().endsWith(".png"),
  );
  const entries = [];
  const issues = [];
  const claimed = new Set();
  // The workspace path can also contain the epics route name.
  const routes = [...CONSOLE_ROUTES].sort((a, b) => b.path.length - a.path.length);

  for (const viewport of VIEWPORTS) {
    for (const route of routes) {
      const candidates = files.filter((file) => {
        const relPath = relative(root, file).replace(/\\/g, "/");
        const name = basename(file, extname(file));
        return (
          !claimed.has(file) &&
          matchesViewport(relPath, name, viewport) &&
          matchesRoute(name, route, relPath)
        );
      });
      const valid = [];
      const reasons = [];
      for (const file of candidates) {
        const size = readPngSize(file);
        if (!size) {
          reasons.push(`${relative(root, file)} is not a valid PNG`);
          continue;
        }
        if (size.width !== viewport.width) {
          reasons.push(
            `${relative(root, file)} is ${size.width}px wide, expected ${viewport.width}px for ${viewport.name}`,
          );
          continue;
        }
        if (size.height <= 0) {
          reasons.push(`${relative(root, file)} has no height`);
          continue;
        }
        valid.push({
          file,
          relative: relative(root, file).replace(/\\/g, "/"),
          ...size,
        });
      }
      if (!valid.length) {
        issues.push(
          `missing ${viewport.name} (${viewport.width}px) screenshot for ${route.name} (${route.path})${
            reasons.length ? `: ${reasons.join("; ")}` : ""
          }`,
        );
      } else {
        claimed.add(valid[0].file);
        entries.push({
          route: route.name,
          path: route.path,
          viewport: viewport.name,
          width: viewport.width,
          height: viewport.height,
          screenshot: valid[0],
          candidates: valid,
        });
      }
    }
  }

  return { root, files, entries, issues };
}

function parseJsonLoose(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through to line/substring extraction */
  }
  const lines = trimmed.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{") && !line.startsWith("[")) continue;
    try {
      return JSON.parse(line);
    } catch {
      /* keep looking */
    }
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      /* not JSON */
    }
  }
  return null;
}

const REPORT_ROOT_KEYS = [
  "findings",
  "reviewed",
  "reviewedPages",
  "pagesReviewed",
  "coverage",
  "axe",
  "axeResults",
  "axeRuns",
  "axeViolations",
  "a11y",
  "accessibility",
  "accessibilityViolations",
];

function isReportDocument(doc) {
  if (Array.isArray(doc)) {
    return doc.some(
      (row) =>
        row &&
        typeof row === "object" &&
        (("page" in row && "severity" in row) ||
          "rule" in row ||
          "ruleId" in row ||
          "rule_id" in row ||
          "axeRule" in row ||
          Array.isArray(row.violations)),
    );
  }
  if (!doc || typeof doc !== "object") return false;
  if (REPORT_ROOT_KEYS.some((key) => key in doc)) return true;
  for (const nested of [doc.review, doc.report, doc.result]) {
    if (nested && typeof nested === "object" && isReportDocument(nested)) return true;
  }
  return false;
}

function reportRoots(doc) {
  const roots = [];
  const add = (value) => {
    if (value && typeof value === "object" && !roots.includes(value)) roots.push(value);
  };
  add(doc);
  if (doc && !Array.isArray(doc) && typeof doc === "object") {
    add(doc.review);
    add(doc.report);
    add(doc.result);
  }
  return roots;
}

function normalizePage(value) {
  if (value == null) return null;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;
  if (raw.includes("runtime")) return "runtime";
  if (raw.includes("epic") || raw.includes("workspace")) return "epic-workspace";
  return raw.replace(/^\/+/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function normalizeSize(value) {
  if (value == null) return null;
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;
  if (raw.includes("desktop") || raw.includes("1440")) return "desktop";
  if (raw.includes("phone") || raw.includes("mobile") || raw.includes("390")) return "phone";
  return raw.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function normalizeReviewedInput(input, out, depth = 0) {
  if (input == null || depth > 4) return;
  if (Array.isArray(input)) {
    for (const item of input) normalizeReviewedInput(item, out, depth + 1);
    return;
  }
  if (typeof input === "string") {
    const parts = input.toLowerCase().split(/[@:|/\s]+/).filter(Boolean);
    const page =
      parts.map(normalizePage).find((p) => REVIEW_PAGES.includes(p)) ||
      normalizePage(input);
    const size =
      parts.map(normalizeSize).find((s) => VIEWPORTS.some((v) => v.name === s)) ||
      normalizeSize(input);
    if (REVIEW_PAGES.includes(page) && VIEWPORTS.some((v) => v.name === size)) {
      out.reviewed.push({ page, size });
    }
    return;
  }
  if (typeof input !== "object") return;

  const directPage = normalizePage(
    input.page ?? input.name ?? input.route ?? input.slug ?? input.path,
  );
  const directSize = normalizeSize(
    input.size ?? input.viewport ?? input.width ?? input.resolution,
  );
  const sizeList = input.sizes ?? input.viewports;
  if (Array.isArray(sizeList) && directPage) {
    for (const item of sizeList) {
      const size = normalizeSize(item);
      if (REVIEW_PAGES.includes(directPage) && VIEWPORTS.some((v) => v.name === size)) {
        out.reviewed.push({ page: directPage, size });
      }
    }
    return;
  }
  if (REVIEW_PAGES.includes(directPage) && VIEWPORTS.some((v) => v.name === directSize)) {
    out.reviewed.push({ page: directPage, size: directSize });
    return;
  }
  if (Array.isArray(input.reviewed)) {
    normalizeReviewedInput(input.reviewed, out, depth + 1);
  }
  for (const [key, value] of Object.entries(input)) {
    if (["reviewed", "reviewedPages", "pagesReviewed", "coverage", "pages"].includes(key)) {
      if (key === "reviewed" && Array.isArray(value)) continue;
      normalizeReviewedInput(value, out, depth + 1);
      continue;
    }
    if (Array.isArray(value) && value.every((v) => typeof v === "boolean")) continue;
    const pageKey = normalizePage(key);
    if (REVIEW_PAGES.includes(pageKey)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          const size = normalizeSize(item);
          if (VIEWPORTS.some((v) => v.name === size)) {
            out.reviewed.push({ page: pageKey, size });
          } else {
            normalizeReviewedInput({ ...(item && typeof item === "object" ? item : {}), page: pageKey }, out, depth + 1);
          }
        }
      } else if (value && typeof value === "object") {
        for (const [sizeKey, sizeValue] of Object.entries(value)) {
          const size = normalizeSize(sizeKey);
          if (VIEWPORTS.some((v) => v.name === size)) {
            if (sizeValue === true || (sizeValue && typeof sizeValue === "object")) {
              out.reviewed.push({ page: pageKey, size });
            }
          }
        }
        if (!Object.keys(value).some((k) => VIEWPORTS.some((v) => v.name === normalizeSize(k)))) {
          normalizeReviewedInput({ ...value, page: pageKey }, out, depth + 1);
        }
      } else if (value === true) {
        normalizeReviewedInput({ page: pageKey, sizes: input.sizes ?? input.viewports }, out, depth + 1);
      }
      continue;
    }
    const sizeKey = normalizeSize(key);
    if (VIEWPORTS.some((v) => v.name === sizeKey) && value && typeof value === "object") {
      if (value.page || value.route) {
        normalizeReviewedInput({ ...value, size: sizeKey }, out, depth + 1);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (REVIEW_PAGES.includes(normalizePage(item))) {
            out.reviewed.push({ page: normalizePage(item), size: sizeKey });
          }
        }
      }
    }
  }
}

function findingDetail(raw) {
  const values = [
    raw.what,
    raw.message,
    raw.description,
    raw.detail,
    raw.finding,
    raw.issue,
    raw.summary,
    raw.title,
    raw.fix,
    raw.recommendation,
  ];
  const text = values.find((v) => typeof v === "string" && v.trim());
  return text ? text.trim() : "";
}

function normalizeFinding(raw, fallback = {}) {
  if (!raw || typeof raw !== "object") {
    return {
      page: fallback.page ?? null,
      size: fallback.size ?? null,
      severity: null,
      detail: typeof raw === "string" ? raw.trim() : "",
      rule: null,
      raw,
    };
  }
  const ruleRaw = raw.rule ?? raw.ruleId ?? raw.rule_id ?? raw.axeRule ?? null;
  return {
    page: normalizePage(raw.page ?? raw.route ?? raw.slug ?? fallback.page),
    size: normalizeSize(raw.size ?? raw.viewport ?? raw.width ?? fallback.size),
    severity: raw.severity != null ? String(raw.severity).trim().toLowerCase() : null,
    detail: findingDetail(raw),
    rule: ruleRaw != null ? String(ruleRaw) : null,
    raw,
  };
}

function normalizeRule(raw) {
  if (raw == null) return null;
  if (typeof raw === "string") return raw.trim() || null;
  const value =
    raw.rule ?? raw.ruleId ?? raw.rule_id ?? raw.axeRule ?? raw.id ?? null;
  return value != null && String(value).trim() ? String(value).trim() : null;
}

function normalizeViolation(raw, fallback = {}) {
  if (typeof raw === "string") {
    return {
      rule: raw.trim() || null,
      page: fallback.page ?? null,
      size: fallback.size ?? null,
      impact: null,
      help: null,
      raw,
    };
  }
  if (!raw || typeof raw !== "object") {
    return {
      rule: null,
      page: fallback.page ?? null,
      size: fallback.size ?? null,
      impact: null,
      help: null,
      raw,
    };
  }
  const page = normalizePage(raw.page ?? raw.route ?? fallback.page);
  const size = normalizeSize(raw.size ?? raw.viewport ?? fallback.size);
  return {
    rule: normalizeRule(raw),
    page,
    size,
    impact: raw.impact ?? raw.severity ?? null,
    help: raw.help ?? raw.message ?? raw.description ?? raw.summary ?? null,
    raw,
  };
}

function isKnownPage(value) {
  return REVIEW_PAGES.includes(value);
}
function isKnownSize(value) {
  return VIEWPORTS.some((v) => v.name === value);
}

function normalizeAxe(input, out, ctx = {}, depth = 0) {
  if (input == null || depth > 6) return;
  if (Array.isArray(input)) {
    for (const item of input) normalizeAxe(item, out, ctx, depth + 1);
    return;
  }
  if (typeof input !== "object") return;

  const engine =
    input.engine ?? input.axeVersion ?? input.results?.engine ?? ctx.engine ?? null;
  const hasViolations =
    Array.isArray(input.violations) ||
    Array.isArray(input.results?.violations) ||
    Array.isArray(input.checks);
  const violationsList = Array.isArray(input.violations)
    ? input.violations
    : Array.isArray(input.results?.violations)
      ? input.results.violations
      : null;
  const looksLikeViolation =
    !hasViolations &&
    !Array.isArray(input.runs) &&
    ("rule" in input ||
      "ruleId" in input ||
      "rule_id" in input ||
      "axeRule" in input ||
      (typeof input.id === "string" &&
        (input.page || input.route || input.impact || input.nodes || input.help)));
  if (looksLikeViolation) {
    out.violations.push(normalizeViolation(input, ctx));
    return;
  }

  const explicitPage = normalizePage(
    input.page ?? input.route ?? input.slug ?? input.name ?? ctx.page,
  );
  const explicitSize = normalizeSize(
    input.size ?? input.viewport ?? input.width ?? ctx.size,
  );

  if (violationsList) {
    if (isKnownPage(explicitPage) && isKnownSize(explicitSize)) {
      out.runs.push({
        page: explicitPage,
        size: explicitSize,
        engine: engine != null ? String(engine) : null,
        violations: violationsList.map((v) =>
          normalizeViolation(v, { page: explicitPage, size: explicitSize }),
        ),
        raw: input,
      });
      return;
    }
    const groups = new Map();
    for (const item of violationsList) {
      const violation = normalizeViolation(item, {
        page: explicitPage,
        size: explicitSize,
      });
      if (isKnownPage(violation.page) && isKnownSize(violation.size)) {
        const key = `${violation.page}:${violation.size}`;
        if (!groups.has(key)) {
          groups.set(key, { page: violation.page, size: violation.size, violations: [] });
        }
        groups.get(key).violations.push(violation);
      } else {
        out.looseViolations.push(violation);
      }
    }
    for (const group of groups.values()) {
      out.runs.push({
        page: group.page,
        size: group.size,
        engine: engine != null ? String(engine) : null,
        violations: group.violations,
        raw: input,
      });
    }
    if (!violationsList.length && isKnownPage(explicitPage) && isKnownSize(explicitSize)) {
      out.runs.push({
        page: explicitPage,
        size: explicitSize,
        engine: engine != null ? String(engine) : null,
        violations: [],
        raw: input,
      });
    }
    return;
  }

  if (Array.isArray(input.runs)) {
    const next = {
      ...ctx,
      engine: engine != null ? String(engine) : ctx.engine,
    };
    for (const item of input.runs) normalizeAxe(item, out, next, depth + 1);
    return;
  }

  if (Array.isArray(input.pages)) {
    for (const item of input.pages) {
      normalizeAxe(item, out, { ...ctx, engine }, depth + 1);
    }
    return;
  }

  const skipKeys = new Set([
    "page",
    "route",
    "slug",
    "size",
    "viewport",
    "width",
    "height",
    "engine",
    "axeVersion",
    "version",
    "url",
    "timestamp",
    "checks",
    "passes",
    "incomplete",
    "inapplicable",
    "violations",
    "rules",
  ]);
  for (const [key, value] of Object.entries(input)) {
    if (skipKeys.has(key)) continue;
    if (!value || typeof value !== "object") continue;
    const pageKey = normalizePage(key);
    if (isKnownPage(pageKey)) {
      normalizeAxe(value, out, { ...ctx, page: pageKey, engine }, depth + 1);
      continue;
    }
    const sizeKey = normalizeSize(key);
    if (isKnownSize(sizeKey)) {
      normalizeAxe(value, out, { ...ctx, size: sizeKey, engine }, depth + 1);
      continue;
    }
    if (key === "results" || key === "data" || key === "report" || key === "axe") {
      normalizeAxe(
        value,
        out,
        {
          ...ctx,
          page: explicitPage ?? ctx.page,
          size: explicitSize ?? ctx.size,
          engine,
        },
        depth + 1,
      );
    }
  }
}

function dedupeByKey(items, keyOf) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Read all JSON reports under review/out (and a JSON object printed to stdout
 * as a fallback), then normalize findings/reviewed/axe data.
 */
export function loadReviewArtifacts({ root = REVIEW_OUT_DIR, stdout = "" } = {}) {
  const documents = [];
  for (const file of listFilesRecursive(root)) {
    if (!file.toLowerCase().endsWith(".json")) continue;
    try {
      const doc = JSON.parse(readFileSync(file, "utf8"));
      documents.push({ source: relative(root, file).replace(/\\/g, "/"), doc });
    } catch {
      /* ignore non-JSON files */
    }
  }
  const stdoutDoc = parseJsonLoose(stdout);
  if (stdoutDoc) documents.push({ source: "<stdout>", doc: stdoutDoc });

  const reportDocuments = documents.filter(({ doc }) => isReportDocument(doc));
  const merged = {
    sources: reportDocuments.map(({ source }) => source),
    hasFindingsField: false,
    findings: [],
    reviewed: [],
    axeRuns: [],
    looseViolations: [],
    axeViolations: [],
  };
  const axeScratch = { runs: [], violations: [] };

  for (const { doc } of reportDocuments) {
    const roots = reportRoots(doc);
    if (Array.isArray(doc) && isReportDocument(doc)) {
      merged.hasFindingsField = true;
      merged.findings.push(...doc.map((row) => normalizeFinding(row)));
    }
    for (const rootObj of roots) {
      if (!rootObj || Array.isArray(rootObj) || typeof rootObj !== "object") continue;
      if (Array.isArray(rootObj.findings)) {
        merged.hasFindingsField = true;
        merged.findings.push(...rootObj.findings.map((row) => normalizeFinding(row)));
      }
      for (const key of ["reviewed", "reviewedPages", "pagesReviewed", "coverage", "pages"]) {
        if (key in rootObj) normalizeReviewedInput(rootObj[key], merged);
      }
      for (const key of [
        "axe",
        "axeResults",
        "axeRuns",
        "a11y",
        "accessibility",
      ]) {
        if (key in rootObj) normalizeAxe(rootObj[key], axeScratch, {});
      }
      for (const key of ["axeViolations", "accessibilityViolations"]) {
        if (Array.isArray(rootObj[key])) {
          for (const row of rootObj[key]) {
            axeScratch.violations.push(normalizeViolation(row, {}));
          }
        }
      }
      for (const key of ["runs", "violations"]) {
        if (key in rootObj) {
          normalizeAxe(rootObj, axeScratch, {});
          break;
        }
      }
    }
  }
  merged.looseViolations.push(...axeScratch.violations);
  merged.axeRuns.push(...axeScratch.runs);

  merged.findings = dedupeByKey(merged.findings, (finding) =>
    JSON.stringify([
      finding.page,
      finding.size,
      finding.severity,
      finding.detail,
      finding.rule,
    ]),
  );
  merged.reviewed = dedupeByKey(merged.reviewed, (entry) => `${entry.page}:${entry.size}`);

  // Combine repeated axe runs for the same page/size and dedupe rules.
  const runMap = new Map();
  for (const run of merged.axeRuns) {
    if (!run.page || !run.size) continue;
    const key = `${run.page}:${run.size}`;
    if (!runMap.has(key)) {
      runMap.set(key, {
        page: run.page,
        size: run.size,
        engines: [],
        violations: [],
      });
    }
    const target = runMap.get(key);
    if (run.engine) target.engines.push(run.engine);
    target.violations.push(...run.violations);
  }
  merged.axeRuns = [...runMap.values()]
    .map((run) => ({
      page: run.page,
      size: run.size,
      engines: [...new Set(run.engines)],
      violations: dedupeByKey(
        run.violations,
        (violation) =>
          `${violation.rule ?? ""}|${violation.impact ?? ""}|${violation.help ?? ""}`,
      ),
    }))
    .sort((a, b) => `${a.page}:${a.size}`.localeCompare(`${b.page}:${b.size}`));

  merged.axeViolations = dedupeByKey(
    [
      ...merged.axeRuns.flatMap((run) => run.violations),
      ...merged.looseViolations.map((violation) => violation),
    ],
    (violation) =>
      JSON.stringify([
        violation.page,
        violation.size,
        violation.rule,
        violation.impact,
        violation.help,
      ]),
  );
  delete merged.looseViolations;
  return merged;
}

/** Canonical, order-independent signature for the reproducibility test. */
export function reportSignature(report) {
  const findings = [...report.findings]
    .map((finding) => ({
      page: finding.page,
      size: finding.size,
      severity: finding.severity,
      detail: finding.detail,
      rule: finding.rule,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const axe = [...report.axeRuns]
    .map((run) => ({
      page: run.page,
      size: run.size,
      rules: [...new Set(run.violations.map((violation) => violation.rule))].sort(),
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const reviewed = [...report.reviewed]
    .map((entry) => `${entry.page}:${entry.size}`)
    .sort();
  return JSON.stringify({ findings, axe, reviewed });
}

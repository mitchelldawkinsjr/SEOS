/**
 * Shared fixture data and route map for the M1 console screenshots + review workstreams.
 *
 * The console normally talks to the control plane over HTTP. M1 screenshots and the
 * two-page review must run without a live control plane, so the fixture server (WS1)
 * can serve these responses in place of the control plane. The same route list and
 * review coverage is used by the AC-001 acceptance tests in
 * test/acceptance/m1-screenshots-review.test.mjs.
 *
 * Public entry points for feature streams:
 * - CONSOLE_ROUTES: every top-level route plus the epic workspace route.
 * - VIEWPORTS: the desktop (1440x900) and phone (390x844) capture sizes.
 * - REVIEW_PAGES: the two pages WS2 reviews (Runtime + epic workspace).
 * - buildConsoleFixture(): deterministic response bodies for every page.
 * - resolveFixtureRequest(): maps an HTTP method/path/query to a fixture response.
 * - buildWorkstream(): builder for extra workstream rows in tests.
 * - createFixtureServer(): a tiny HTTP server around resolveFixtureRequest().
 */
import { createServer } from "node:http";

export const M1_EPIC_ID = "epic-m1";
export const M1_ROUTE_ID = "epic-m1";
export const M1_NOW = "2026-12-26T20:00:00.000Z";

export const VIEWPORTS = Object.freeze([
  {
    name: "desktop",
    width: 1440,
    height: 900,
    aliases: ["desktop", "1440"],
  },
  {
    name: "phone",
    width: 390,
    height: 844,
    aliases: ["phone", "mobile", "390"],
  },
]);

export const CONSOLE_ROUTES = Object.freeze([
  {
    name: "home",
    path: "/",
    aliases: ["home", "status", "index", "onboarding"],
  },
  { name: "runtime", path: "/runtime", aliases: ["runtime"] },
  { name: "epics", path: "/epics", aliases: ["epics", "portfolio"] },
  {
    name: "epic-workspace",
    path: `/epics/${M1_ROUTE_ID}`,
    aliases: ["epic-workspace", "epic", "workspace", "epic-m1"],
  },
  { name: "economics", path: "/economics", aliases: ["economics"] },
  { name: "context", path: "/context", aliases: ["context"] },
  { name: "inbox", path: "/inbox", aliases: ["inbox"] },
  { name: "needs-you", path: "/needs-you", aliases: ["needs-you", "needs_you"] },
  { name: "plane", path: "/integrations/plane", aliases: ["plane"] },
  { name: "settings", path: "/settings", aliases: ["settings"] },
]);

/** The two pages WS2 reviews from both desktop and phone screenshots. */
export const REVIEW_PAGES = Object.freeze(["runtime", "epic-workspace"]);

const clone = (value) => JSON.parse(JSON.stringify(value));

/** Build one workstream row matching the fields the console normalizes. */
export function buildWorkstream(overrides = {}) {
  const key = overrides.key ?? "W";
  return {
    id: overrides.id ?? `ws-m1-${String(key).toLowerCase()}`,
    epicId: overrides.epicId ?? M1_EPIC_ID,
    key,
    title: overrides.title ?? `Workstream ${key}`,
    state: overrides.state ?? "ready",
    role: overrides.role ?? "implementer",
    scopeGlobs: overrides.scopeGlobs ?? ["packages/console/test/**"],
    branch: overrides.branch ?? null,
    prRef: overrides.prRef ?? null,
    githubIssueRef: overrides.githubIssueRef ?? "#112",
    updatedAt: overrides.updatedAt ?? M1_NOW,
    ...overrides,
  };
}

/** Deterministic response bodies for every console page. */
export function buildConsoleFixture({
  epicId = M1_EPIC_ID,
  now = M1_NOW,
} = {}) {
  const at = (offsetMinutes) =>
    new Date(Date.parse(now) + offsetMinutes * 60_000).toISOString();

  const workstreams = [
    buildWorkstream({
      id: "ws-m1-a",
      key: "A",
      title: "Capture every route at desktop and phone",
      state: "running",
      role: "implementer",
      scopeGlobs: ["packages/console/src/ws1-page/**", "packages/console/test/ws1-page/**"],
      branch: "seos/A-153cbe59",
      githubIssueRef: "#109",
      updatedAt: at(-1),
      lease: {
        id: "lease-m1-a",
        holder: "mac-mini-1",
        expiresAt: at(2),
        fenceToken: 7,
      },
      attempt: {
        id: "attempt-m1-a",
        state: "running",
        correlationId: "corr-m1-a",
        runRef: "run-m1-a",
        updatedAt: at(-2),
      },
      session: {
        id: "session-m1-a",
        sessionRef: "ses-m1-a",
        agentId: "opencode:worker",
        status: "running",
      },
      checkpoint: {
        model: "opencode/deepseek-v4.1-flash",
        runRef: "run-m1-a",
        sessionRef: "ses-m1-a",
        nextAction: "Capture desktop and phone screenshots",
        savedAt: at(-1),
      },
    }),
    buildWorkstream({
      id: "ws-m1-b",
      key: "B",
      title: "Review Runtime and the epic workspace",
      state: "ready",
      role: "implementer",
      scopeGlobs: ["packages/console/src/ws2-review/**", "packages/console/test/ws2-review/**"],
      githubIssueRef: "#110",
      updatedAt: at(-3),
    }),
    buildWorkstream({
      id: "ws-m1-c",
      key: "C",
      title: "Scaffold packages/console",
      state: "completed",
      role: "implementer",
      scopeGlobs: ["packages/console/**"],
      branch: "seos/C-b4d31c4e",
      prRef: "https://github.com/acme/console/pull/121",
      githubIssueRef: "#111",
      updatedAt: at(-18),
    }),
    buildWorkstream({
      id: "ws-m1-d",
      key: "D",
      title: "Acceptance tests for M1",
      state: "waiting_human",
      role: "verification-author",
      scopeGlobs: ["packages/console/test/**"],
      githubIssueRef: "#112",
      updatedAt: at(-4),
      checkpoint: {
        model: "opencode/deepseek-v4.1-flash",
        nextAction: "Awaiting owner review",
        savedAt: at(-4),
      },
    }),
  ];

  const epic = {
    id: epicId,
    title: "M1 — Screenshots and review of Runtime and the epic workspace",
    state: "running",
    objective:
      "### M1 — Screenshots and review of Runtime and the epic workspace\n- [ ] WS1 — Page screenshots\n- [ ] WS2 — Two-page review",
    repo: "acme/console",
    githubIssueRef: "https://github.com/acme/console/issues/65",
    updatedAt: at(-5),
    plans: [
      {
        revision: 4,
        digest: "c217a61efe008c3cae4d6665ff00138347ff96452559918f4986573c00f8e1af",
        approved: true,
        createdAt: at(-120),
        plan: {
          objective: "Screenshots and review of Runtime and the epic workspace",
          workstreams: workstreams.map((w) => ({
            key: w.key,
            title: w.title,
            role: w.role,
            scopeGlobs: w.scopeGlobs,
          })),
          dependencies: [
            { from: "A", to: "B", condition: "merged" },
            { from: "B", to: "D", condition: "merged" },
          ],
        },
      },
    ],
    dependencies: [
      { from: "A", to: "B", condition: "merged" },
      { from: "B", to: "D", condition: "merged" },
    ],
    workstreams,
  };

  const launches = [
    {
      id: "launch-m1-live",
      workstreamId: "ws-m1-a",
      epicId,
      state: "claimed",
      correlationId: "corr-m1-a",
      claimedBy: "mac-mini-1",
      claimedAt: at(-2),
      intent: {
        repo: "acme/console",
        branch: "seos/A-153cbe59",
        role: "implementer",
        workstreamKey: "A",
        label: "DeepSeek Flash",
        provider: "OpenCode Go",
        model: "opencode/deepseek-v4.1-flash",
        prompt: "Capture every route at desktop and phone sizes.",
      },
      result: null,
      createdAt: at(-3),
      updatedAt: at(-1),
    },
    {
      id: "launch-m1-done",
      workstreamId: "ws-m1-c",
      epicId,
      state: "done",
      correlationId: "corr-m1-c",
      claimedBy: "mac-mini-2",
      claimedAt: at(-45),
      intent: {
        repo: "acme/console",
        branch: "seos/C-b4d31c4e",
        role: "implementer",
        workstreamKey: "C",
        label: "DeepSeek Flash",
        provider: "OpenCode Go",
      },
      result: {
        ok: true,
        model: "opencode/deepseek-v4.1-flash",
        branch: "seos/C-b4d31c4e",
        state: "terminal",
        runRef: "run-m1-c",
      },
      createdAt: at(-46),
      updatedAt: at(-18),
    },
    {
      id: "launch-m1-failed",
      workstreamId: "ws-m1-d",
      epicId,
      state: "failed",
      correlationId: "corr-m1-d",
      claimedBy: "mac-mini-2",
      claimedAt: at(-25),
      intent: {
        repo: "acme/console",
        branch: "seos/D-bc6585e2",
        role: "verification-author",
        workstreamKey: "D",
        label: "Sonnet 5.5",
        provider: "Claude Pro",
      },
      result: {
        ok: false,
        error: "Verification failed: npm test",
        state: "terminal",
      },
      createdAt: at(-26),
      updatedAt: at(-20),
    },
  ];

  const timelineEvents = [
    {
      id: "evt-m1-1",
      type: "plan_approved",
      workstreamId: null,
      createdAt: at(-120),
      publication: "published",
      payload: { actor: "owner", summary: "Plan approved for M1." },
    },
    {
      id: "evt-m1-2",
      type: "handoff",
      workstreamId: "ws-m1-c",
      createdAt: at(-90),
      publication: "published",
      payload: { actor: "agent:steward", summary: "C scaffold is ready for review." },
    },
    {
      id: "evt-m1-3",
      type: "progress",
      workstreamId: "ws-m1-a",
      createdAt: at(-3),
      publication: "published",
      payload: { actor: "worker:mac-mini-1", summary: "A claimed launch-m1-live." },
    },
    {
      id: "evt-m1-4",
      type: "review_verdict",
      workstreamId: "ws-m1-b",
      createdAt: at(-1),
      publication: "published",
      payload: { actor: "agent:reviewer", summary: "Waiting on screenshots before review." },
    },
  ];

  const responses = {
    "/v1/capabilities": {
      mode: "mock",
      mockMode: true,
      meteredEnabled: false,
      autoMerge: false,
      adapters: {
        runtime: "mock",
        github: "mock",
        opencode: "mock",
        cezar: "unsupported",
      },
      cezar: {
        auth: "unsupported",
        correlation: "unsupported",
        live: false,
        nativeInbox: "unsupported",
        pin: "unsupported",
      },
      opencode: { live: false, bedrockRoutesAuthorized: false },
      subscriptions: { claudePro: { live: false }, chatGptPlus: { live: false } },
      probes: [
        { name: "github", ok: true, detail: "mock fixture" },
        { name: "opencode", ok: true, detail: "mock fixture" },
        { name: "cezar.auth", ok: false, detail: "unsupported in fixture mode" },
      ],
      notes: ["Fixture data — no live control plane."],
      asOf: now,
    },
    "/v1/agents": {
      asOf: now,
      agents: [
        {
          id: "agent:m1-a",
          displayName: "M1-A implementer",
          role: "implementer",
          status: "running",
          modelAlias: "DeepSeek Flash",
          currentAssignment: "Capture every route",
          wakeReason: "claimed launch",
          runtime: "opencode",
          since: at(-10),
          lastSeenAt: at(-1),
          epicId,
          workstreamId: "ws-m1-a",
        },
        {
          id: "agent:m1-b",
          displayName: "M1-B implementer",
          role: "implementer",
          status: "idle",
          modelAlias: "DeepSeek Flash",
          currentAssignment: null,
          wakeReason: null,
          runtime: "opencode",
          since: at(-30),
          lastSeenAt: at(-2),
          epicId,
          workstreamId: "ws-m1-b",
        },
      ],
    },
    "/v1/doctor": {
      asOf: now,
      checks: [
        { name: "control-plane", ok: true, detail: "fixture server" },
        { name: "github", ok: true, detail: "mock mode" },
        { name: "opencode", ok: true, detail: "mock mode" },
        { name: "cezar", ok: false, detail: "unsupported in current runtime" },
      ],
    },
    "/v1/needs-you": {
      count: 1,
      asOf: now,
      items: [
        {
          id: "needs-plan-epic-m1",
          kind: "plan",
          epicId,
          epicTitle: epic.title,
          title: "Review the M1 plan before it runs",
          summary: "Four streams are ready once the plan is approved.",
          since: at(-15),
        },
      ],
    },
    "/v1/portfolio": {
      asOf: now,
      epics: [
        {
          id: epicId,
          title: epic.title,
          state: "running",
          repo: "acme/console",
          budgetMicros: 250_000_000,
          actualCostMicros: 12_400_000,
          estimatedCostMicros: 31_000_000,
          updatedAt: at(-5),
        },
        {
          id: "epic-m0",
          title: "M0 — Console scaffold",
          state: "completed",
          repo: "acme/console",
          budgetMicros: 50_000_000,
          actualCostMicros: 3_200_000,
          estimatedCostMicros: null,
          updatedAt: at(-600),
        },
      ],
    },
    "/v1/epics": {
      asOf: now,
      epics: [
        {
          id: epicId,
          title: epic.title,
          state: "running",
          repo: "acme/console",
          budgetMicros: 250_000_000,
          actualCostMicros: 12_400_000,
          estimatedCostMicros: 31_000_000,
          updatedAt: at(-5),
        },
        {
          id: "epic-m0",
          title: "M0 — Console scaffold",
          state: "completed",
          repo: "acme/console",
          budgetMicros: 50_000_000,
          actualCostMicros: 3_200_000,
          estimatedCostMicros: null,
          updatedAt: at(-600),
        },
      ],
    },
    [`/v1/epics/${epicId}`]: { epic },
    [`/v1/epics/${epicId}/timeline`]: { events: timelineEvents },
    [`/v1/epics/${epicId}/milestones`]: {
      epicId,
      autoApprove: false,
      digest: "milestone-digest-m1",
      nextPicked: null,
      milestones: [
        {
          id: "M0",
          title: "Console scaffold",
          status: "done",
          next: false,
          bullets: [{ checked: true, text: "Scaffold packages/console" }],
          progress: { merged: 1, total: 1 },
          digest: "milestone-digest-m0",
        },
        {
          id: "M1",
          title: "Screenshots and review of Runtime and the epic workspace",
          status: "running",
          next: true,
          bullets: [
            { checked: false, text: "WS1 — Page screenshots" },
            { checked: false, text: "WS2 — Two-page review" },
          ],
          progress: { merged: 0, total: 2 },
          digest: "milestone-digest-m1",
        },
      ],
      draft: null,
    },
    "/v1/epics/epic-m0/milestones": {
      epicId: "epic-m0",
      autoApprove: false,
      digest: "milestone-digest-m0-done",
      nextPicked: null,
      milestones: [
        {
          id: "M0",
          title: "Console scaffold",
          status: "done",
          next: false,
          bullets: [{ checked: true, text: "Scaffold packages/console" }],
          progress: { merged: 1, total: 1 },
          digest: "milestone-digest-m0",
        },
      ],
      draft: null,
    },
    "/v1/workstreams": { workstreams },
    "/v1/scheduler/status": {
      enabled: true,
      running: true,
      intervalMs: 15_000,
      holder: "vps-m1",
      inFlight: false,
      execution: "remote",
      workers: [
        {
          id: "mac-mini-1",
          busy: true,
          healthy: true,
          lastSeenAt: at(-1),
          capabilities: ["opencode", "claude", "playwright"],
          meta: { hostname: "mac-mini-1", claudeLogin: { needed: false } },
        },
        {
          id: "mac-mini-2",
          busy: false,
          healthy: true,
          lastSeenAt: at(-2),
          capabilities: ["opencode", "claude"],
          meta: { hostname: "mac-mini-2", claudeLogin: { needed: false } },
        },
      ],
      last: {
        at: at(-1),
        ok: true,
        launched: 1,
        deferred: 0,
        error: null,
        durationMs: 812,
      },
    },
    "/v1/remote-launches": { launches },
    "/v1/remote-launches/launch-m1-live/events": {
      launchId: "launch-m1-live",
      lastSeq: 3,
      events: [
        {
          seq: 1,
          at: at(-2),
          kind: "assistant",
          text: "Starting the screenshot capture for every console route.",
        },
        {
          seq: 2,
          at: at(-1),
          kind: "tool",
          text: "npm run review:ui -- --fixture",
        },
        {
          seq: 3,
          at: at(-1),
          kind: "assistant",
          text: "Waiting for desktop and phone captures to finish.",
        },
      ],
    },
    "/v1/remote-launches/launch-m1-done/events": {
      launchId: "launch-m1-done",
      lastSeq: 1,
      events: [
        {
          seq: 1,
          at: at(-18),
          kind: "assistant",
          text: "Console scaffold finished and pushed.",
        },
      ],
    },
    "/v1/remote-launches/launch-m1-failed/events": {
      launchId: "launch-m1-failed",
      lastSeq: 1,
      events: [
        {
          seq: 1,
          at: at(-20),
          kind: "err",
          text: "Verification failed: npm test",
        },
      ],
    },
    "/v1/workers/v2": {
      asOf: now,
      workers: [
        {
          id: "mac-mini-1",
          busy: true,
          healthy: true,
          lastSeenAt: at(-1),
          capabilities: ["opencode", "claude", "playwright"],
          meta: { hostname: "mac-mini-1" },
          claudeLogin: { needed: false },
        },
        {
          id: "mac-mini-2",
          busy: false,
          healthy: true,
          lastSeenAt: at(-2),
          capabilities: ["opencode", "claude"],
          meta: { hostname: "mac-mini-2" },
          claudeLogin: { needed: false },
        },
      ],
    },
    "/v1/usage": {
      asOf: now,
      slices: [
        {
          id: "usage-m1-a",
          modelId: "opencode/deepseek-v4.1-flash",
          provider: "OpenCode Go",
          epicId,
          workstreamId: "ws-m1-a",
          workstreamKey: "A",
          role: "implementer",
          usageClass: "implementation",
          outcome: "running",
          confidence: "observed",
          inputTokens: 18_400,
          cacheReadTokens: 9_600,
          cacheWriteTokens: 2_100,
          outputTokens: 3_200,
          actualCostMicros: null,
          estimatedCostMicros: 1_240_000,
          billingMode: "subscription",
          provenance: "fixture",
          asOf: at(-2),
        },
        {
          id: "usage-m1-c",
          modelId: "opencode/deepseek-v4.1-flash",
          provider: "OpenCode Go",
          epicId,
          workstreamId: "ws-m1-c",
          workstreamKey: "C",
          role: "implementer",
          usageClass: "implementation",
          outcome: "completed",
          confidence: "observed",
          inputTokens: 12_300,
          cacheReadTokens: 5_400,
          cacheWriteTokens: 1_200,
          outputTokens: 2_500,
          actualCostMicros: 0,
          estimatedCostMicros: 860_000,
          billingMode: "subscription",
          provenance: "fixture",
          asOf: at(-18),
        },
      ],
    },
    "/v1/budgets": {
      policy: { meteredEnabled: false, monthlyMeteredCapUsd: 250 },
      meteredRemainingUsd: 250,
      unknownExposureUsd: null,
      observedAt: now,
    },
    "/v1/intelligence": {
      implementerStreams: 2,
      acceptedStreams: 1,
      reviewedStreams: 2,
      firstPassAcceptance: 0.5,
      attemptsPerStream: 1,
      repeatedBlockerRate: 0,
      verification: {
        passed: 1,
        failed: 0,
        env_failed: 0,
        not_configured: 1,
        compliance: 0.5,
      },
      cacheHitRate: 0.42,
      sessionReuse: 1,
      sessionReuseEligible: 1,
      revertRate: 0,
      verificationTokenShare: 0.25,
      mergedPrs: 1,
      postMergeFixRate: 0,
      escalations: 0,
      repeatReasons: [],
      acceptedPerHundredUsdApiEquivalent: null,
      estimatedApiEquivalentMicros: 2_100_000,
      asOf: now,
    },
    "/v1/learning": { proposals: [], active: [] },
    "/v1/context": {
      freshness: "fixture",
      asOf: now,
      ledgerSeparated: true,
      baseline: {
        periodStartUtc: at(-7 * 24 * 60),
        periodEndUtc: now,
        uncachedInput: 28_000,
        cacheRead: 15_000,
        cacheWrite: 3_300,
        output: 5_700,
        total: 52_000,
        numericChargesUsd: "2.10",
        missingEvents: 0,
        reportedEvents: 12,
      },
      scenarios: [
        {
          name: "current",
          model: "DeepSeek Flash",
          runs: "4",
          tokens: "52000",
          estimate: "$2.10",
        },
        {
          name: "all-sonnet",
          model: "Sonnet 5.5",
          runs: "4",
          tokens: "52000",
          estimate: "$9.80",
        },
      ],
    },
    "/v1/settings": {
      settings: [
        {
          key: "autoMerge",
          group: "Automation",
          label: "Auto-merge review-approved PRs",
          value: false,
          source: "policy",
          editable: true,
          notes: "Merges PRs after review approval without a second click.",
        },
        {
          key: "autoScope",
          group: "Automation",
          label: "Auto-approve narrow scope requests",
          value: false,
          source: "policy",
          editable: true,
          notes: "Approves scope changes that stay inside the approved area.",
        },
        {
          key: "scheduler.intervalSec",
          group: "Runtime",
          label: "Scheduler interval",
          value: 15,
          source: "default",
          envKey: "SEOS_SCHEDULER_INTERVAL_MS",
          editable: true,
          min: 5,
          max: 300,
          notes: "Seconds between scheduler admissions.",
        },
      ],
    },
    "/v1/settings/model-matrix": {
      revision: 3,
      updatedAt: at(-300),
      overrides: {},
      options: [
        { label: "DeepSeek Flash", provider: "OpenCode Go" },
        { label: "GLM 5.3", provider: "OpenCode Go" },
        { label: "Sonnet 5.5", provider: "Claude Pro" },
        { label: "GPT-6.2 Sol", provider: "ChatGPT Plus" },
      ],
      rows: [
        {
          role: "Coordinator",
          label: "DeepSeek Flash",
          provider: "OpenCode Go",
          defaultLabel: "DeepSeek Flash",
          editable: true,
          notes: "",
        },
        {
          role: "Routine implementation",
          label: "DeepSeek Flash",
          provider: "OpenCode Go",
          defaultLabel: "DeepSeek Flash",
          editable: true,
          notes: "",
        },
        {
          role: "Verification author",
          label: "DeepSeek Flash",
          provider: "OpenCode Go",
          defaultLabel: "DeepSeek Flash",
          editable: true,
          notes: "",
        },
        {
          role: "Complex implementation",
          label: "Sonnet 5.5",
          provider: "Claude Pro",
          defaultLabel: "Sonnet 5.5",
          editable: true,
          notes: "",
        },
        {
          role: "Reviewer",
          label: "GPT-6.2 Sol",
          provider: "ChatGPT Plus",
          defaultLabel: "GPT-6.2 Sol",
          editable: true,
          notes: "",
        },
      ],
    },
    "/v1/scope-locks": { locks: [] },
    "/v1/integrations/plane": {
      configured: false,
      baseUrl: "https://api.plane.so",
      workspace: null,
      schedule: { enabled: false, intervalMin: 30, lastTickAt: null },
      epicSchedule: { enabled: false, intervalMin: 15, lastTickAt: null },
      repos: [],
      runs: [],
    },
  };

  function resolveFixtureRequest({ method = "GET", pathname, search = "", searchParams } = {}) {
    const url = new URL(pathname + search, "http://fixture.local");
    const params = searchParams || url.searchParams;
    if (String(method).toUpperCase() !== "GET") {
      return { status: 405, body: { message: "Fixture server is read-only." } };
    }
    const path = url.pathname;
    if (path === "/v1/cloud-improvements") return { status: 200, body: { enabled: true, repo: "fixture/SEOS", everyHours: 24, tasks: [] } };
    if (path === "/v1/workstreams") {
      const epicFilter = params.get("epicId");
      const rows = epicFilter
        ? workstreams.filter((w) => w.epicId === epicFilter)
        : workstreams;
      return { status: 200, body: { workstreams: clone(rows) } };
    }
    if (path === "/v1/scope-locks") {
      const epicFilter = params.get("epicId");
      return {
        status: 200,
        body: { locks: epicFilter && epicFilter !== epicId ? [] : clone(responses["/v1/scope-locks"].locks) },
      };
    }
    if (path === "/v1/remote-launches") {
      let rows = launches;
      const epicFilter = params.get("epicId");
      const stateFilter = params.get("state");
      const wsFilter = params.get("workstreamId");
      if (epicFilter) rows = rows.filter((row) => row.epicId === epicFilter);
      if (stateFilter) rows = rows.filter((row) => row.state === stateFilter);
      if (wsFilter) rows = rows.filter((row) => row.workstreamId === wsFilter);
      const limit = Number(params.get("limit"));
      if (Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);
      return { status: 200, body: { launches: clone(rows) } };
    }
    if (path.startsWith("/v1/remote-launches/") && path.endsWith("/events")) {
      const launchId = decodeURIComponent(path.slice("/v1/remote-launches/".length, -"/events".length));
      const events = responses[`/v1/remote-launches/${launchId}/events`];
      if (!events) return { status: 404, body: { message: `Unknown launch ${launchId}` } };
      const after = Number(params.get("after") || 0);
      const limit = Number(params.get("limit") || 0);
      let rows = events.events.filter((event) => Number(event.seq) > after);
      if (Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);
      return {
        status: 200,
        body: { ...clone(events), events: clone(rows) },
      };
    }
    const summaryPath = path.replace(/\/+$/, "") || "/";
    if (summaryPath === "/v1/epics-summary") {
      return { status: 200, body: clone(responses["/v1/portfolio"]) };
    }
    if (summaryPath === "/v1/epics" || summaryPath === "/v1/portfolio") {
      return { status: 200, body: clone(responses[summaryPath]) };
    }
    if (path.startsWith("/v1/epics/")) {
      const rest = path.slice("/v1/epics/".length);
      const [rawId, suffix] = rest.split("/");
      const id = decodeURIComponent(rawId || "");
      const key = suffix ? `/v1/epics/${id}/${suffix}` : `/v1/epics/${id}`;
      if (!responses[key]) return { status: 404, body: { message: `Unknown epic ${id}` } };
      return { status: 200, body: clone(responses[key]) };
    }
    if (path === "/v1/scheduler/status" || path === "/v1/settings/model-matrix") {
      return { status: 200, body: clone(responses[path]) };
    }
    if (path === "/v1/workers/v2") return { status: 200, body: clone(responses[path]) };
    if (responses[path]) return { status: 200, body: clone(responses[path]) };
    return { status: 404, body: { message: `Unknown fixture route ${path}` } };
  }

  return {
    epicId,
    now,
    epic,
    workstreams,
    launches,
    timelineEvents,
    responses,
    resolveFixtureRequest,
  };
}

/** Tiny HTTP server around the fixture, for tests or a local screenshot harness. */
export async function createFixtureServer({ host = "127.0.0.1", port = 0, fixture } = {}) {
  const data = fixture || buildConsoleFixture();
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || host}`);
    requests.push({ method: req.method, path: `${url.pathname}${url.search}` });
    const result = data.resolveFixtureRequest({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      searchParams: url.searchParams,
    });
    const payload = JSON.stringify(result.body);
    res.writeHead(result.status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const url = `http://${host}:${address.port}`;
  return {
    url,
    fixture: data,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

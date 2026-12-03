/**
 * Minimal SEOS review board for It.
 * Actions come back to the agent via It.action — not to the VPS scheduler.
 */

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * @param {object} ctx
 * @param {string} ctx.kind - launch | epic | workstream | worker
 * @param {string} [ctx.title]
 * @param {string} [ctx.epicId]
 * @param {string} [ctx.workstreamId]
 * @param {string} [ctx.workstreamKey]
 * @param {string} [ctx.launchId]
 * @param {string} [ctx.workerId]
 * @param {string} [ctx.state]
 * @param {string} [ctx.consoleUrl]
 * @param {string} [ctx.summary]
 * @param {Record<string, unknown>} [ctx.extra]
 */
export function renderBoardHtml(ctx = {}) {
  const kind = String(ctx.kind || "launch");
  const title = ctx.title || `SEOS ${kind}`;
  const consoleUrl = ctx.consoleUrl || "";
  const stateJson = JSON.stringify(
    {
      status: "Ready for your call",
      kind,
      epicId: ctx.epicId || null,
      workstreamId: ctx.workstreamId || null,
      workstreamKey: ctx.workstreamKey || null,
      launchId: ctx.launchId || null,
      workerId: ctx.workerId || null,
      state: ctx.state || null,
      summary: ctx.summary || "",
      note: "",
      decided: null,
      ...(ctx.extra && typeof ctx.extra === "object" ? { extra: ctx.extra } : {}),
    },
    null,
    0,
  );

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(title)}</title>
  <style>
    :root {
      --bg: #0b0f0d;
      --panel: #151b18;
      --text: #dfe8e2;
      --muted: #a4ada8;
      --line: #414a46;
      --accent: #a0d1bb;
      --warn: #fdba45;
      --danger: #ff706d;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font: 15px/1.45 ui-sans-serif, system-ui, sans-serif;
      background: radial-gradient(1200px 600px at 10% -10%, #1a3028, var(--bg));
      color: var(--text);
      min-height: 100vh;
      padding: 24px;
    }
    main {
      max-width: 720px;
      margin: 0 auto;
      background: color-mix(in srgb, var(--panel) 92%, transparent);
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 20px 22px 24px;
    }
    .kicker { color: var(--muted); font-size: 12px; letter-spacing: 0.04em; text-transform: uppercase; }
    h1 { margin: 6px 0 8px; font-size: 1.45rem; font-weight: 650; }
    .status {
      margin: 0 0 16px;
      padding: 10px 12px;
      border-radius: 8px;
      background: #101612;
      border: 1px solid var(--line);
      color: var(--accent);
      white-space: pre-wrap;
    }
    .meta {
      display: grid;
      grid-template-columns: 120px 1fr;
      gap: 6px 10px;
      margin: 0 0 18px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
    }
    .meta dt { color: var(--muted); }
    .meta dd { margin: 0; word-break: break-all; }
    .summary { color: var(--muted); margin: 0 0 18px; white-space: pre-wrap; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 14px; }
    button {
      appearance: none;
      border: 1px solid var(--line);
      background: #1a211e;
      color: var(--text);
      border-radius: 8px;
      padding: 9px 12px;
      font: inherit;
      cursor: pointer;
    }
    button.primary { background: var(--accent); color: #194838; border-color: transparent; font-weight: 600; }
    button.warn { border-color: color-mix(in srgb, var(--warn) 50%, var(--line)); color: var(--warn); }
    button.danger { border-color: color-mix(in srgb, var(--danger) 50%, var(--line)); color: var(--danger); }
    button:disabled { opacity: 0.55; cursor: default; }
    label { display: block; color: var(--muted); font-size: 12px; margin-bottom: 6px; }
    textarea {
      width: 100%;
      min-height: 88px;
      resize: vertical;
      border-radius: 8px;
      border: 1px solid var(--line);
      background: #101612;
      color: var(--text);
      padding: 10px;
      font: inherit;
      margin-bottom: 12px;
    }
    .foot { color: var(--muted); font-size: 12px; }
    a { color: var(--accent); }
  </style>
</head>
<body>
  <main>
    <p class="kicker">SEOS · It board · ${esc(kind)}</p>
    <h1>${esc(title)}</h1>
    <p class="status" data-it-bind="status"></p>
    <dl class="meta">
      <dt>epic</dt><dd data-it-bind="epicId">—</dd>
      <dt>workstream</dt><dd><span data-it-bind="workstreamKey"></span> <span data-it-bind="workstreamId"></span></dd>
      <dt>launch</dt><dd data-it-bind="launchId">—</dd>
      <dt>worker</dt><dd data-it-bind="workerId">—</dd>
      <dt>state</dt><dd data-it-bind="state">—</dd>
    </dl>
    <p class="summary" data-it-bind="summary"></p>
    <label for="note">Note for the agent</label>
    <textarea id="note" placeholder="What should happen next?"></textarea>
    <div class="actions">
      <button class="primary" type="button" onclick="decide('accept')">Accept / continue</button>
      <button class="warn" type="button" onclick="decide('revise')">Ask for revise</button>
      <button class="danger" type="button" onclick="decide('block')">Mark blocked</button>
      <button type="button" onclick="decide('refresh')">Refresh context</button>
    </div>
    <p class="foot">
      Actions return to the agent chat via It — they do not drive the VPS scheduler.
      ${
        consoleUrl
          ? `Command Center: <a href="${esc(consoleUrl)}" target="_blank" rel="noopener">${esc(consoleUrl)}</a>.`
          : "Open the SEOS Runtime board for orchestration status."
      }
    </p>
    <p class="foot" data-it-bind="note"></p>
    <p class="foot">Last decision: <span data-it-bind="decided"></span></p>
  </main>
  <script>
    const initial = ${stateJson};
    function noteText() {
      const el = document.getElementById("note");
      return el && typeof el.value === "string" ? el.value.trim() : "";
    }
    async function decide(decision) {
      const note = noteText();
      const payload = {
        decision,
        note,
        kind: initial.kind,
        epicId: initial.epicId,
        workstreamId: initial.workstreamId,
        workstreamKey: initial.workstreamKey,
        launchId: initial.launchId,
        workerId: initial.workerId,
        state: initial.state,
      };
      try {
        await It.action(decision, payload);
        It.store.set("draftNote", note);
      } catch (err) {
        console.error(err);
      }
    }
    It.onState((state) => {
      const draft = It.store.get("draftNote");
      const el = document.getElementById("note");
      if (el && draft != null && !el.value) el.value = String(draft);
      if (!state || typeof state !== "object") return;
    });
  </script>
</body>
</html>
`;
}

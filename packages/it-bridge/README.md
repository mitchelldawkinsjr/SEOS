# @seos/it-bridge

Operator boards for [It](https://github.com/Aaryan-Kapoor/it) (`itcan.do`) — a **local** two-way agent workspace, not a replacement for Command Center.

## What this is

- Stable page ids: `seos-launch-*`, `seos-epic-*`, `seos-ws-*`, `seos-worker-*`
- HTML review board with Accept / Revise / Block actions (returned to the agent via It)
- CLI to write + publish boards with `it create`
- Handoff file (`~/.seos/it-handoff.json`) written by the Mac worker on claim/complete

## Install It (once, on the Mac)

```bash
curl -fsSL https://github.com/Aaryan-Kapoor/it/releases/latest/download/install.sh | sh
it setup
```

## Publish a board

```bash
# HTML only (no it binary required)
npm run it:publish -- publish launch launch_abc --no-publish --epic epic_1

# Live publish + open on your It displays
npm run it:publish -- publish launch launch_abc --epic epic_1 --worker mac-studio --summary "Review A output"
```

Page URL shape: `http://127.0.0.1:4700/p/<slug>`

## Console

Command Center “Open in It” links use the same slugs (`VITE_IT_BASE_URL`, default `http://127.0.0.1:4700`). The browser must be on a machine that can reach It (usually the Mac).

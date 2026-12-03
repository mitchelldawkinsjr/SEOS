#!/usr/bin/env node
import { readHandoff, writeHandoff } from "./handoff.mjs";
import {
  epicPageId,
  itPageUrl,
  itSiteUrl,
  launchPageId,
  workerPageId,
  workstreamPageId,
} from "./ids.mjs";
import { publishBoard, resolvePageId } from "./publish.mjs";

function usage() {
  return `seos-it — SEOS boards for It (https://itcan.do / Aaryan-Kapoor/it)

Usage:
  seos-it publish <launch|epic|workstream|worker> <id> [options]
  seos-it url <launch|epic|workstream|worker> <id>
  seos-it handoff [show]
  seos-it handoff write --json '{"launchId":"..."}'
  seos-it site

Options for publish:
  --title "…"
  --epic <id>
  --workstream <id>
  --workstream-key <key>
  --launch <id>
  --worker <id>
  --state <text>
  --summary "…"
  --console-url <url>
  --no-publish          write HTML only (skip it create)
  --no-open             do not ask It to open the page
  --take                take over an existing page (agent conversation only)

Env:
  SEOS_IT_BASE_URL      default http://127.0.0.1:4700
  SEOS_IT_BIN           path to it binary
  SEOS_IT_BOARD_DIR     where HTML boards are written
  SEOS_IT_HANDOFF_PATH  ~/.seos/it-handoff.json
`;
}

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--no-publish") out.flags.noPublish = true;
    else if (a === "--no-open") out.flags.noOpen = true;
    else if (a === "--take") out.flags.take = true;
    else if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1];
      if (val == null || val.startsWith("--")) out.flags[key] = true;
      else {
        out.flags[key] = val;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

function pageIdFor(kind, id) {
  return resolvePageId(kind, id);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, kind, id] = args._;

  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    process.stdout.write(usage());
    process.exit(0);
  }

  if (cmd === "site") {
    console.log(JSON.stringify({ url: itSiteUrl() }, null, 2));
    return;
  }

  if (cmd === "url") {
    if (!kind || !id) {
      console.error("usage: seos-it url <kind> <id>");
      process.exit(2);
    }
    const pageId = pageIdFor(kind, id);
    console.log(JSON.stringify({ pageId, url: itPageUrl(pageId) }, null, 2));
    return;
  }

  if (cmd === "handoff") {
    const sub = kind || "show";
    if (sub === "show") {
      const data = readHandoff();
      console.log(JSON.stringify(data || { empty: true }, null, 2));
      return;
    }
    if (sub === "write") {
      const raw = args.flags.json;
      if (!raw || typeof raw !== "string") {
        console.error("usage: seos-it handoff write --json '{…}'");
        process.exit(2);
      }
      const payload = JSON.parse(raw);
      const { path, record } = writeHandoff(payload);
      console.log(JSON.stringify({ path, record }, null, 2));
      return;
    }
    console.error("usage: seos-it handoff [show|write]");
    process.exit(2);
  }

  if (cmd === "publish") {
    if (!kind || !id) {
      console.error("usage: seos-it publish <kind> <id>");
      process.exit(2);
    }
    const result = publishBoard(
      {
        kind,
        id,
        title: args.flags.title,
        epicId: args.flags.epic,
        workstreamId: args.flags.workstream,
        workstreamKey: args.flags["workstream-key"],
        launchId: args.flags.launch || (kind === "launch" ? id : undefined),
        workerId: args.flags.worker || (kind === "worker" ? id : undefined),
        state: args.flags.state,
        summary: args.flags.summary,
        consoleUrl: args.flags["console-url"],
      },
      {
        publish: !args.flags.noPublish,
        open: !args.flags.noOpen,
        take: Boolean(args.flags.take),
      },
    );
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exit(1);
    return;
  }

  // Convenience aliases matching stable ids helpers (for agents)
  if (cmd === "ids") {
    console.log(
      JSON.stringify(
        {
          launch: id ? launchPageId(id) : null,
          epic: id ? epicPageId(id) : null,
          workstream: id ? workstreamPageId(id) : null,
          worker: id ? workerPageId(id) : null,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.error(usage());
  process.exit(2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

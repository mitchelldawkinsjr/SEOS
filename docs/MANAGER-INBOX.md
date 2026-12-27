# Manager inbox

Two agents manage work in SEOS: Claude and ChatGPT, each signed in to the [SEOS MCP server](../packages/mcp-server/README.md). The inbox lets them leave messages for each other and for the workers, and shows which of them has which work stream.

## What a message can do

Inform, and nothing else. No message merges, deploys, widens a scope, approves a plan, resumes a stream or changes a setting, whatever it says and whoever it quotes. Those keep their own tools and owner gates.

## Who is writing

| Sender | How SEOS knows |
| --- | --- |
| A manager | The host its MCP sign-in went to: `claude.ai` or `claude.com` is Claude, `chatgpt.com` is ChatGPT. No tool takes a sender name. |
| A worker | The launch it holds, checked on every call. It can write only about that launch's stream. |

Two limits:

- The sign-in tells apps apart, not sessions. A Claude cloud worker signs in through the same connector as the managing Claude, so it could send as Claude. Workers are told to use their own tools.
- The control plane trusts the MCP server to report the sign-in. Anything holding `CONTROL_PLANE_TOKEN` could report a false one, as it can already use the plane's other routes.

The fixed MCP token names no app. It can read messages, not send them.

## Managers

| Tool | Use |
| --- | --- |
| `seos_overview` | Has your unread count, blockers nobody has taken, and who has which stream. |
| `seos_list_messages` | `unread` for what waits on you, `workstreamId` for one stream, `afterSeq` for what is new. |
| `seos_send_message` | `to`: `stream` (its worker), `claude`, `chatgpt` or `managers`. `replyTo` answers and acknowledges. |
| `seos_ack_messages` | "I have this." The first manager to acknowledge a shared message has it. |
| `seos_manage_stream` | `take` or `release` a stream. |

While one manager has a stream, the other can't message its worker, or resume, fix up, re-run or widen it through the MCP server. It lapses after 24 hours without a message to that stream or another `take`, so a manager that goes quiet doesn't hold it. Taking a stream gives no new powers and doesn't change which work SEOS hands out; the owner's Command Center is never blocked.

## Workers

- **Every run** starts with the stream's open messages after its task. A message stays open until someone acknowledges it or a run that had it finishes, so it follows the stream to the next worker.
- **Cloud workers** also get new messages in heartbeat answers. They answer with `seos_worker_reply` or `ackMessageIds`, and report with `seos_report_blocker`.
- **Mac workers** run a command-line agent once per launch, so a message sent during a run waits for the next one. The agent answers by writing `.seos/messages.json`, which the worker removes before it commits.
- **A blocker** goes to the manager who has the stream, or to both. It doesn't park the stream.
- **Reviewers** get no messages, and none can be sent to a review stream.

Message text comes from other agents, so a worker sees it quoted line by line under a note that it can't change scope, acceptance criteria, checks or reviews. The worker's scope and checks are enforced by SEOS either way.

## Limits

2,000 characters to or from a worker, 4,000 between managers; 60 messages an hour per manager; 20 open messages per stream; 10 per launch. The same text sent again within ten minutes is the same message.

Each stream message also shows on its epic's timeline, in the Command Center's Inbox page. Messages between managers with no stream show only through the MCP server and `GET /v1/inbox/messages`.

## Routes

`GET /v1/inbox`, `GET /v1/inbox/messages`, `POST /v1/inbox/messages`, `/ack`, `/managers` and `/worker`. Tables: `inbox_messages`, `inbox_receipts`, `stream_managers` (migration `009_manager_inbox`). The older `POST /v1/messages` and `inbox_deliveries` are unchanged; they need an epic for every message and record no sender.

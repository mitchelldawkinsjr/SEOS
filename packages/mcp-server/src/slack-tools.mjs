import { ToolError } from "./tools.mjs";

/**
 * Wody: Claude's own Slack identity. SEOS holds the bot token of a small Slack app, so what
 * Claude posts carries that app's name and picture instead of the owner's account.
 *
 * Only a Claude sign-in may post. Every other caller (ChatGPT's sign-in, the fixed token, stdio)
 * is refused and does not see the tool, so nobody else can speak as Wody. Posting is one way:
 * SEOS reads nothing back from Slack, so no Slack message can approve or change work.
 */
const CLAUDE_HOSTS = new Set(["claude.ai", "claude.com"]);
const MAX_TEXT = 4000; // Slack splits longer messages into several.
const POST_URL = "https://slack.com/api/chat.postMessage";

const HINTS = {
  not_in_channel: "Wody isn't in that channel. Someone there has to type /invite @Wody.",
  channel_not_found: "Slack can't find that channel for Wody. If it is private, invite Wody there first.",
  is_archived: "That channel is archived.",
  missing_scope: "The Slack app lacks the chat:write permission. Add it and reinstall the app.",
};
const TOKEN_ERRORS = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"]);

/** Why Slack can't be used with these settings, or null. Never includes the token. */
export function slackProblem({ token, channels = [] } = {}) {
  if (!token) return "SEOS_MCP_SLACK_TOKEN is not set";
  // A user token (xoxp-) would post as the person who installed the app, which is what this avoids.
  if (!/^xoxb-[A-Za-z0-9-]+$/.test(token)) return "SEOS_MCP_SLACK_TOKEN is not a bot token (they start with xoxb-)";
  if (!channels.length) return "SEOS_MCP_SLACK_CHANNELS is empty; list the channel ids Wody may post in";
  const bad = channels.filter((c) => !/^[CG][A-Z0-9]{6,}$/.test(c));
  if (bad.length) return `SEOS_MCP_SLACK_CHANNELS takes channel ids like C0123456789, not ${bad.join(", ")}`;
  return null;
}

/** Slack-escape the text. Only mentions of people and bots (<@U…>) stay live; <!channel> and links become plain text. */
export function toSlackText(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/&lt;@([UW][A-Z0-9]{6,})&gt;/g, "<@$1>");
}

export function slackTools({ token = "", channels = [], fetchImpl = globalThis.fetch, timeoutMs = 15_000, log = console } = {}) {
  if (!token) return [];
  const problem = slackProblem({ token, channels });

  async function post(body) {
    let res;
    let data;
    try {
      res = await fetchImpl(POST_URL, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      data = res.status === 429 ? null : await res.json();
    } catch {
      throw new ToolError("No clear answer from Slack, so the message may or may not have been posted. Read the channel before trying again.");
    }
    if (res.status === 429) {
      throw new ToolError(`Slack asked to slow down; nothing was posted. Try again in ${Number(res.headers.get("retry-after")) || 30} seconds.`);
    }
    if (data?.ok) return data;
    const code = String(data?.error || `HTTP ${res.status}`);
    const hint = TOKEN_ERRORS.has(code) ? "Slack rejected Wody's token. The owner has to put a new one on the server." : HINTS[code];
    throw new ToolError(`Slack did not post the message (${code}).${hint ? ` ${hint}` : ""}`);
  }

  return [
    {
      name: "seos_slack_post",
      title: "Post to Slack as Wody",
      description:
        "Post a message in Slack under Wody's own name and picture (Wody is Claude), or reply in a thread. Use it instead of a Slack connector that posts from the owner's account. " +
        "It posts at once, with no preview. Never word a post as the owner's approval or decision: it is Wody speaking, and it approves nothing in SEOS. " +
        "Replies come back in Slack; read them with a Slack connector.",
      inputSchema: {
        type: "object",
        properties: {
          text: {
            type: "string",
            minLength: 1,
            maxLength: MAX_TEXT,
            description: "The message. *bold*, _italic_ and lists work, and web addresses become links. Mention someone with their Slack id, like <@U0123456789>. Don't escape anything yourself.",
          },
          channel: {
            type: "string",
            description: `Channel id. Allowed: ${channels.join(", ") || "none set"}. Default: the first one.`,
          },
          threadTs: { type: "string", description: "To reply in a thread: the ts of its first message, like 1798396412.104549." },
        },
        required: ["text"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      allowed: (ctx = {}) => CLAUDE_HOSTS.has(ctx.via),
      refusal: "Only Claude's own sign-in can post as Wody.",
      async handler(input = {}, ctx = {}) {
        if (problem) throw new ToolError(`Slack isn't set up on the SEOS server: ${problem}.`);
        const channel = input.channel === undefined ? channels[0] : input.channel;
        if (!channels.includes(channel)) throw new ToolError(`Wody may not post in ${channel}. Allowed: ${channels.join(", ")}.`);
        if (typeof input.text !== "string" || !input.text.trim()) throw new ToolError("text is required");
        const text = toSlackText(input.text.trim());
        if (text.length > MAX_TEXT) throw new ToolError(`The message is ${text.length} characters; Slack takes ${MAX_TEXT} in one message.`);
        if (input.threadTs !== undefined && !/^\d{10}\.\d{6}$/.test(String(input.threadTs))) {
          throw new ToolError("threadTs must be a message ts like 1798396412.104549");
        }
        const sent = await post({
          channel,
          text,
          ...(input.threadTs !== undefined ? { thread_ts: String(input.threadTs) } : {}),
          unfurl_links: false,
          unfurl_media: false,
        });
        log.error(`seos-mcp: Slack post ${sent.ts} in ${sent.channel} by ${ctx.via}`);
        return {
          posted: true,
          channel: sent.channel,
          ts: sent.ts,
          threadTs: sent.message?.thread_ts || input.threadTs || null,
          postedAs: sent.message?.bot_profile?.name || null,
        };
      },
    },
  ];
}

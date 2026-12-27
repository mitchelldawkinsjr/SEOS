# Wody in Slack

Wody is what the owner calls Claude. Without this, Claude's Slack posts go out from the owner's account, so another agent in the channel can take Claude's words for the owner's. With it, they come from a small Slack app named Wody, with its own name and picture.

## How it works

- The SEOS MCP server holds the app's bot token and offers one tool, `seos_slack_post`: post a message, or reply in a thread, in a channel the owner listed.
- **Only Claude can use it.** The server knows which app signed in, by the host the sign-in code went to. ChatGPT's sign-in, the fixed bearer token and stdio don't see the tool, and a call from them is refused.
- **A post approves nothing.** SEOS reads nothing from Slack. Merges, scope changes, plans and deploys still need the owner, in SEOS or GitHub. In Slack, an approval is one the owner posts from their own account.
- Mentions of people and bots work (`<@U…>`). `@channel`, `@here` and links that hide their address are turned into plain text.
- The server refuses a user token (`xoxp-`), because that would post as the person who installed the app.

## Set it up

1. Open <https://api.slack.com/apps?new_app=1>, choose **From a manifest**, pick the workspace, and paste [`slack/wody-app-manifest.json`](slack/wody-app-manifest.json) on the JSON tab. It asks for one permission, `chat:write`.
2. Under **Basic Information > Display Information**, add Wody's picture.
3. Under **Install App**, install it to the workspace, then copy the **Bot User OAuth Token** (`xoxb-…`). Keep it in a password manager; it goes nowhere but the next step.
4. Once this version of SEOS is on the server, put the token there from your own terminal, with the id of the channel Wody may post in (several ids go in one argument, with commas):

   ```bash
   ssh -t -i ~/.ssh/github_actions_deploy root@82.25.91.63 bash /opt/apps/seos-v2/scripts/set-wody-slack-token.sh C0123456789
   ```

   It asks for the token without showing it, checks it with Slack, saves it in `/etc/seos-mcp-public.env` and restarts the MCP server. It posts nothing.
5. In the channel, type `/invite @Wody`.

If Claude doesn't see the new tool, reconnect the SEOS connector in Claude so it reads the tool list again.

## Replace or remove the token

Run step 4 again with a new token. To stop Wody at once, remove the app in Slack; its token dies with it.

## Limits

- The sign-in tells apps apart, not sessions, so any Claude session the owner connected to SEOS, a cloud worker included, can post as Wody in the listed channels.
- The server posts and doesn't read. Claude reads replies with a Slack connector.
- Whether another agent's Slack app answers a mention from a bot is up to that app.

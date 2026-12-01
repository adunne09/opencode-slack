# opencode-slack

Control OpenCode on your machine from Slack. DM the bot, and it starts an OpenCode session, posts tool progress and the reply in the thread, and asks for approvals with buttons.

- Bot scopes: `chat:write`, `im:history`. Bot event: `message.im`. Socket Mode, no user token, no public endpoint.
- Based on the removed `packages/slack` from [anomalyco/opencode](https://github.com/anomalyco/opencode/tree/97ccafce3bc294cc6b8f43e628acfc4e9c62f273/packages/slack), ported to the V2 client (`@opencode/client`). It connects to the existing OpenCode background service instead of starting its own server, so Slack sessions also show up in the OpenCode app.

## Setup

Needs Node 24 or later (it runs the TypeScript directly). Bun is only used to install packages, because Slack's Socket Mode client needs a Node networking API that Bun lacks.

1. Create a Slack app from `manifest.json` at https://api.slack.com/apps (From a manifest).
2. Under Basic Information > App-Level Tokens, generate a token with the `connections:write` scope.
3. Install the app to your workspace and copy the Bot User OAuth Token.
4. Configure and run:

```sh
bun install
cp .env.example .env
chmod 600 .env
# fill in .env (see the comments in .env.example)
bun run start
```

## Running in the background (macOS)

Run it from a LaunchAgent so it starts at login and restarts if it exits. Wrapping it in `caffeinate -is` stops the Mac from idle-sleeping while the bot runs (and from sleeping at all on power). The display can still sleep, and closing the lid still sleeps the Mac unless it's on power with an external display.

The LaunchAgent is machine-specific config, so it's not in this repo. Point it at your own paths:

- `ProgramArguments`: `/usr/bin/caffeinate`, `-is`, `<path to node>`, `--env-file=.env`, `src/index.ts`
- `WorkingDirectory`: this folder
- `EnvironmentVariables` > `PATH`: include the folder with the `opencode` binary
- `RunAtLoad` and `KeepAlive`: `true`
- `StandardOutPath` and `StandardErrorPath`: a log file

## Using it

- A new DM starts a new session in `OPENCODE_DIRECTORY`.
- Replies in that thread go to the same session.
- `stop` in a thread interrupts the session. `help` in a new DM shows these notes.
- Permission requests and questions from the agent show up as buttons in the thread.
- Only `SLACK_ALLOWED_USER_ID` is listened to. Everyone else is ignored.
- Actions in `OPENCODE_ASK_FIRST` always ask first, even if the global config allows them. Use it for tools that post to Slack as you.

Sessions use your normal OpenCode permissions otherwise. OpenCode's default policy allows shell commands and edits without asking.

`state.json` maps Slack threads to sessions so threads keep working after a restart. It's gitignored.

## Manifest

`manifest.json` is the source of truth for scopes and events. If your workspace requires app approval, scope changes need a new approval.

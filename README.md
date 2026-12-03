# opencode-slack

Control OpenCode on your machine from Slack. DM the bot to start a session or open an existing one. Each session gets its own thread, which shows your messages and the agent's answers, with buttons for approvals.

- Bot scopes: `chat:write`, `im:history`. Bot event: `message.im`. Socket Mode, no user token, no public endpoint.
- Based on the removed `packages/slack` from [anomalyco/opencode](https://github.com/anomalyco/opencode/tree/97ccafce3bc294cc6b8f43e628acfc4e9c62f273/packages/slack), ported to the V2 Effect client (`@opencode/client/effect`). It connects to the existing OpenCode background service instead of starting its own server, so Slack sessions also show up in the OpenCode app.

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

- A new DM starts a new session in `OPENCODE_DIRECTORY`, using the model and variant of the session you used most recently from any client. `OPENCODE_MODEL` is only the fallback.
- Send `sessions` (or `sessions <search>`) to list recent sessions as buttons labelled with their titles, or send a session ID (`ses_…`, optionally after `attach`). This works for sessions started anywhere, such as the OpenCode app or terminal. Picking one from the list replaces the list with that session, and its thread starts there.
- Each session has one thread. Replies in that thread go to the session, and `stop` interrupts it. `last` posts the agent's latest answer, even one from another client, without sending anything to the agent or bringing a quiet thread back. If the agent is still working, it posts the most recent finished answer now and that run's answer once it finishes, then stays quiet. Opening a session again moves it to a new thread; the old thread isn't told.
- Opening a session posts its latest message and answer as one catch-up message.
- While a session is working, a "Working…" message at the bottom of the thread counts up the minutes. It's removed when the answer arrives, and while the agent waits on a button.
- The thread only shows the agent's final answer for each turn. Tool calls and in-between narration aren't posted.
- The thread follows where you're working. If your latest message in the session came from another client, such as the OpenCode app, the thread goes quiet: it posts nothing (no answers, "Working…" or buttons) until you reply in the thread again. A session you open from elsewhere starts quiet in the same way.
- Permission requests and questions from the agent show up as buttons in the thread. Errors are added to the end of the answer. Stopping a run with `stop` posts nothing. Every post is a notification, so the bot keeps them to a minimum.
- `help` in a new DM shows these notes.
- Only `SLACK_ALLOWED_USER_ID` is listened to. Everyone else is ignored.
- Actions in `OPENCODE_ASK_FIRST` always ask first in sessions started from Slack, even if the global config allows them. Use it for tools that post to Slack as you. Sessions opened from elsewhere keep their own permissions.

Sessions use your normal OpenCode permissions otherwise. OpenCode's default policy allows shell commands and edits without asking.

`state.json` maps Slack threads to sessions so threads keep working after a restart. It's gitignored.

## Code

- `src/index.ts`: OpenCode events, Slack handlers, and startup.
- `src/working.ts`: the "Working…" message.
- `src/opencode.ts`, `src/slack.ts`, `src/state.ts`: the OpenCode client, Slack helpers, and the thread-to-session map, each as an Effect service.
- `src/config.ts`: settings from `.env`.

## Manifest

`manifest.json` is the source of truth for scopes and events. If your workspace requires app approval, scope changes need a new approval.

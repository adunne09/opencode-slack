# opencode-slack

Control OpenCode on your machine from Slack. DM the bot to start a session or open an existing one. Each session gets its own thread, which shows your messages and the agent's answers, with buttons for approvals.

- Bot scopes: `chat:write`, `im:history`, `assistant:write`, `commands`. Bot events: `message.im`, `agent_session_stopped`. The app is declared as an agent (`agent_view`) and has one slash command, `/opencode`. Socket Mode, no user token, no public endpoint. The bot checks its scopes when it starts: without `assistant:write` it posts a "Working…" message instead of Slack's agent status, and without `commands` it accepts the typed commands listed below.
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
- `/opencode new` opens a form for the message and one of your three most recent models. Its message becomes the thread's first message.
- `/opencode sessions [search]` lists recent sessions as buttons labelled with their titles, and also takes a session ID (`ses_…`). This works for sessions started anywhere, such as the OpenCode app or terminal. `/opencode running` lists the ones working right now. Both lists are only shown to you. Picking a session gives it a new thread with its title.
- `/opencode` or `/opencode help` shows these notes. Slack doesn't allow app slash commands in threads, so these work in the main DM only.
- Without the `commands` scope, send `sessions`, `sessions <search>`, a session ID or `help` as a new DM instead. Picking from that list replaces the list with the session.
- Each session has one thread. Everything you type in it goes to the session. Opening a session again moves it to a new thread; the old thread isn't told.
- The bot's newest answer in a thread has a **Refresh** button. It posts the agent's latest answer if the thread hasn't shown it yet, even one from another client, without sending anything to the agent or bringing a quiet thread back. If there's nothing newer, only you see the reply. If the agent is still working, it also posts that run's answer once it finishes.
- While a session is working, the thread shows Slack's agent status, with a stop button that interrupts it. Without `assistant:write`, a "Working…" message with an **Interrupt** button sits at the bottom of the thread instead, counting up the minutes. Either is cleared when the answer arrives, and shows that the agent is waiting while it waits on a button.
- With `assistant:write`, each thread is titled with its OpenCode session title in the DM's list of threads.
- Opening a session posts its latest message and answer as one catch-up message.
- The thread only shows the agent's final answer for each turn. Tool calls and in-between narration aren't posted.
- The thread follows where you're working. If your latest message in the session came from another client, such as the OpenCode app, the thread goes quiet: it posts nothing (no answers, status or buttons) until you reply in the thread again. A session you open from elsewhere starts quiet in the same way.
- Permission requests show up as buttons in the thread. Questions show their options as buttons, or as checkboxes with **Submit** when you can pick several, plus **Write my own…**, which opens a Slack form where you can type your own answer. Questions with several parts, or that need a number, are answered in that form too. Once settled, from Slack or another client, the buttons come off and the message says how it went.
- Replying in the thread while the agent is waiting on a question or permission skips it (a permission is rejected) and sends your message straight away. Otherwise the message would wait behind a question that's never answered.
- A message you send while the agent is working waits until the run ends. If you interrupt the run instead, the bot sends it again so it isn't left in OpenCode's queue.
- Errors are added to the end of the answer. Interrupting a run posts nothing. Every post is a notification, so the bot keeps them to a minimum.
- Only `SLACK_ALLOWED_USER_ID` is listened to. Everyone else is ignored.
- Actions in `OPENCODE_ASK_FIRST` always ask first in sessions started from Slack, even if the global config allows them. Use it for tools that post to Slack as you. Sessions opened from elsewhere keep their own permissions.

Sessions use your normal OpenCode permissions otherwise. OpenCode's default policy allows shell commands and edits without asking.

`state.json` maps Slack threads to sessions so threads keep working after a restart. It's gitignored.

## Code

- `src/index.ts`: OpenCode events, Slack handlers, and startup.
- `src/working.ts`: the working indicator, Slack's agent status or the "Working…" message.
- `src/opencode.ts`, `src/slack.ts`, `src/state.ts`: the OpenCode client, Slack helpers, and the thread-to-session map, each as an Effect service.
- `src/config.ts`: settings from `.env`.

## Manifest

`manifest.json` is the source of truth for scopes and events. If your workspace requires app approval, scope changes need a new approval.

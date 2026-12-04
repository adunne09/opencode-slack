import { Context, Effect, Fiber, Layer } from "effect"
import { OpenCodeApi } from "./opencode.ts"
import { Slack, call, post } from "./slack.ts"
import { Threads, type Thread } from "./state.ts"

// Marks a thread whose Slack agent status is set, instead of a message ts.
const STATUS = "status"

function label(since: number) {
  const minutes = Math.floor((Date.now() - since) / 60_000)
  return `:hourglass_flowing_sand: _Working…${minutes ? ` ${minutes}m` : ""}_`
}

function blocks(since: number, sessionID: string) {
  return [
    { type: "section", text: { type: "mrkdwn", text: label(since) } },
    {
      type: "actions",
      elements: [{ type: "button", text: { type: "plain_text", text: "Interrupt" }, action_id: "interrupt", value: sessionID }],
    },
  ]
}

// Shows that a session is working while it runs, and clears it when the run
// ends. With Slack's agent features that's the thread's built-in status, which
// has a stop button and doesn't notify. Without them it's a "Working…" message
// at the bottom of the thread, with an Interrupt button, counting up the
// minutes. Keyed by the root session, since that's what owns the thread.
export class Working extends Context.Service<
  Working,
  {
    // A run started: show it.
    readonly start: (sessionID: string) => Effect.Effect<void>
    // The run ended: clear it.
    readonly stop: (sessionID: string) => Effect.Effect<void>
    // Clear it for now. `waiting` means the agent is waiting on you, for
    // example for an approval, which Slack's status can show.
    readonly hide: (sessionID: string, waiting?: boolean) => Effect.Effect<void>
    // Show it again (at the bottom of the thread) if the session is still
    // running and the thread isn't quiet.
    readonly show: (sessionID: string) => Effect.Effect<void>
    // On startup: clear what a previous run of the bot left behind, then show
    // it again for sessions that are still running.
    readonly restore: Effect.Effect<void>
  }
>()("Working") {
  static readonly layer = Layer.effect(
    Working,
    Effect.gen(function* () {
      const threads = yield* Threads
      const opencode = yield* OpenCodeApi
      const slack = yield* Slack
      const scope = yield* Effect.scope
      const withSlack = <A, E>(effect: Effect.Effect<A, E, Slack>) => Effect.provideService(effect, Slack, slack)
      const runs = new Map<string, { since: number; ticker?: Fiber.Fiber<void> }>()

      const setStatus = (thread: Thread, status: "processing" | "suspended" | "active") =>
        call((client) => client.agents.sessions.setStatus({ channel_id: thread.channel, thread_ts: thread.thread, status })).pipe(
          Effect.catch((error) => Effect.logWarning(`Couldn't set the thread's status to ${status}`, error)),
        )

      const clear = Effect.fn("Working.clear")(function* (sessionID: string) {
        const thread = threads.bySession(sessionID)
        const ts = thread?.working
        if (!thread || !ts) return
        threads.setWorking(thread, undefined)
        if (ts === STATUS) yield* setStatus(thread, "active")
        else yield* call((client) => client.chat.delete({ channel: thread.channel, ts })).pipe(Effect.ignore)
      })

      const stopTicker = Effect.fn("Working.stopTicker")(function* (sessionID: string) {
        const run = runs.get(sessionID)
        if (!run?.ticker) return
        yield* Fiber.interrupt(run.ticker)
        run.ticker = undefined
      })

      const hide = Effect.fn("Working.hide")(function* (sessionID: string, waiting = false) {
        yield* stopTicker(sessionID)
        const thread = threads.bySession(sessionID)
        if (waiting && thread?.working === STATUS) return yield* setStatus(thread, "suspended")
        yield* clear(sessionID)
      })

      const show = Effect.fn("Working.show")(function* (sessionID: string) {
        const thread = threads.bySession(sessionID)
        const run = runs.get(sessionID)
        if (!thread || thread.sessionID !== sessionID || !run) return
        yield* stopTicker(sessionID)
        if (thread.quiet) return yield* clear(sessionID)

        if (slack.features.agent) {
          if (thread.working && thread.working !== STATUS) yield* clear(sessionID)
          threads.setWorking(thread, STATUS)
          yield* setStatus(thread, "processing")
          // Slack drops a status after an hour, so keep renewing it.
          const renew = Effect.sleep("50 minutes").pipe(Effect.andThen(setStatus(thread, "processing")), Effect.forever)
          run.ticker = yield* Effect.forkIn(renew, scope)
          return
        }

        yield* clear(sessionID)
        const ts = yield* post(thread, label(run.since), blocks(run.since, sessionID)).pipe(
          Effect.orElseSucceed(() => undefined),
        )
        if (!ts) return
        threads.setWorking(thread, ts)
        const tick = Effect.sleep("1 minute").pipe(
          Effect.andThen(
            call((client) =>
              client.chat.update({
                channel: thread.channel,
                ts,
                text: label(run.since),
                blocks: blocks(run.since, sessionID) as never,
              }),
            ),
          ),
          Effect.ignore,
          Effect.forever,
        )
        run.ticker = yield* Effect.forkIn(tick, scope)
      })

      const start = Effect.fn("Working.start")(function* (sessionID: string) {
        if (runs.has(sessionID)) return
        runs.set(sessionID, { since: Date.now() })
        yield* show(sessionID)
      })

      const stop = Effect.fn("Working.stop")(function* (sessionID: string) {
        yield* hide(sessionID)
        runs.delete(sessionID)
      })

      const restore = Effect.gen(function* () {
        for (const thread of threads.all()) yield* clear(thread.sessionID)
        const active = yield* opencode.session.active().pipe(Effect.orElseSucceed(() => ({})))
        for (const sessionID of Object.keys(active)) {
          if (threads.bySession(sessionID)?.sessionID === sessionID) yield* start(sessionID)
        }
      })

      return {
        start: (sessionID: string) => withSlack(start(sessionID)),
        stop: (sessionID: string) => withSlack(stop(sessionID)),
        hide: (sessionID: string, waiting?: boolean) => withSlack(hide(sessionID, waiting)),
        show: (sessionID: string) => withSlack(show(sessionID)),
        restore: withSlack(restore),
      }
    }),
  )
}

import { Context, Effect, Fiber, Layer } from "effect"
import { OpenCodeApi } from "./opencode.ts"
import { Slack, call, post } from "./slack.ts"
import { Threads } from "./state.ts"

function label(since: number) {
  const minutes = Math.floor((Date.now() - since) / 60_000)
  return `:hourglass_flowing_sand: _Working…${minutes ? ` ${minutes}m` : ""}_`
}

// Shows a "Working…" message at the bottom of a session's thread while it runs,
// counting up the minutes, and deletes it when the run ends. Keyed by the root
// session, since that's what owns the thread.
export class Working extends Context.Service<
  Working,
  {
    // A run started: show the message.
    readonly start: (sessionID: string) => Effect.Effect<void>
    // The run ended: remove the message.
    readonly stop: (sessionID: string) => Effect.Effect<void>
    // Remove the message for now, for example while waiting on a question.
    readonly hide: (sessionID: string) => Effect.Effect<void>
    // Show it again (at the bottom of the thread) if the session is still
    // running and the thread isn't quiet.
    readonly show: (sessionID: string) => Effect.Effect<void>
    // On startup: clear messages left by a previous run of the bot, then show
    // them again for sessions that are still running.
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

      const clear = Effect.fn("Working.clear")(function* (sessionID: string) {
        const thread = threads.bySession(sessionID)
        const ts = thread?.working
        if (!thread || !ts) return
        threads.setWorking(thread, undefined)
        yield* call((client) => client.chat.delete({ channel: thread.channel, ts })).pipe(Effect.ignore)
      })

      const hide = Effect.fn("Working.hide")(function* (sessionID: string) {
        const run = runs.get(sessionID)
        if (run?.ticker) {
          yield* Fiber.interrupt(run.ticker)
          run.ticker = undefined
        }
        yield* clear(sessionID)
      })

      const show = Effect.fn("Working.show")(function* (sessionID: string) {
        const thread = threads.bySession(sessionID)
        const run = runs.get(sessionID)
        if (!thread || thread.sessionID !== sessionID || !run) return
        yield* hide(sessionID)
        if (thread.quiet) return
        const ts = yield* post(thread, label(run.since)).pipe(Effect.orElseSucceed(() => undefined))
        if (!ts) return
        threads.setWorking(thread, ts)
        const tick = Effect.sleep("1 minute").pipe(
          Effect.andThen(call((client) => client.chat.update({ channel: thread.channel, ts, text: label(run.since) }))),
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
        hide: (sessionID: string) => withSlack(hide(sessionID)),
        show: (sessionID: string) => withSlack(show(sessionID)),
        restore: withSlack(restore),
      }
    }),
  )
}

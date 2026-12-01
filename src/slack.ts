import { App } from "@slack/bolt"
import { Cause, Context, Effect, Layer } from "effect"
import { config } from "./config.ts"
import type { Thread } from "./state.ts"

type WebClient = App["client"]

export class Slack extends Context.Service<Slack, { readonly app: App }>()("Slack") {
  static readonly layer = Layer.sync(Slack, () => ({
    app: new App({ token: config.botToken, appToken: config.appToken, socketMode: true }),
  }))
}

export const call = <A>(f: (client: WebClient) => Promise<A>) =>
  Effect.gen(function* () {
    const { app } = yield* Slack
    return yield* Effect.tryPromise(() => f(app.client))
  })

const BLOCK_LIMIT = 11_000

function chunks(text: string) {
  const out: string[] = []
  let rest = text
  while (rest.length > BLOCK_LIMIT) {
    const cut = rest.lastIndexOf("\n", BLOCK_LIMIT)
    const at = cut > BLOCK_LIMIT / 2 ? cut : BLOCK_LIMIT
    out.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  if (rest.trim()) out.push(rest)
  return out
}

export const post = (thread: Thread, text: string, blocks?: unknown[]) =>
  call((client) =>
    client.chat.postMessage({
      channel: thread.channel,
      thread_ts: thread.thread,
      text: text.slice(0, 3000),
      blocks: blocks as never,
    }),
  ).pipe(Effect.map((result) => result.ts))

export const postMarkdown = Effect.fn("postMarkdown")(function* (thread: Thread, markdown: string) {
  for (const part of chunks(markdown)) {
    yield* post(thread, part, [{ type: "markdown", text: part }])
  }
})

export function escape(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

export function short(text: string, max = 120) {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

// A short, readable reason for an OpenCode or Slack failure.
export function describe(error: unknown): string {
  const value = Cause.isCause(error) ? Cause.squash(error) : error
  if (value && typeof value === "object") {
    const { message, _tag } = value as { message?: unknown; _tag?: unknown }
    if (typeof message === "string" && message) return message
    if (typeof _tag === "string") return _tag
  }
  return String(value)
}

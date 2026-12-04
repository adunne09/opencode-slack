import { Context, Effect, Layer } from "effect"
import { existsSync } from "node:fs"
import { readFile, rename, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

// A question (form) or permission request the agent is waiting on, and the
// Slack message that shows it, if it was posted. `text` is that message's
// text, so its buttons can be taken off once it's settled.
export type Waiting = { kind: "form" | "permission"; sessionID: string; id: string; ts?: string; text?: string }

export type Thread = {
  sessionID: string
  channel: string
  thread: string
  waiting?: Waiting[]
  // The "Working…" message currently shown in the thread, if any, or
  // "status" while Slack's own agent status is set.
  working?: string
  // Your latest message in the session came from another client, so the
  // thread is left alone until you reply in Slack again.
  quiet?: boolean
  // You sent `last` while the agent was working, so the answer to that run is
  // posted even though the thread is quiet.
  followUp?: boolean
  // The bot's latest answer in the thread, the only message with a Refresh
  // button, and the OpenCode message it showed.
  refresh?: string
  shown?: string
}

// Maps Slack DM threads to OpenCode sessions, one thread per session, and saves
// them so threads keep working after a restart. Child sessions (subagents)
// point at their root thread so their permission requests and questions reach
// Slack too.
export class State {
  private threads = new Map<string, Thread>()
  private sessions = new Map<string, Thread>()
  private file: string
  private saving: Promise<void> = Promise.resolve()

  private constructor(file: string) {
    this.file = file
  }

  static async load(file: string) {
    const state = new State(file)
    if (existsSync(file)) {
      const threads = JSON.parse(await readFile(file, "utf8")) as Thread[]
      for (const thread of threads) state.index(thread)
    }
    return state
  }

  all() {
    return [...this.threads.values()]
  }

  byThread(channel: string, thread: string) {
    return this.threads.get(`${channel}:${thread}`)
  }

  bySession(sessionID: string) {
    return this.sessions.get(sessionID)
  }

  add(thread: Thread) {
    const previous = this.sessions.get(thread.sessionID)
    if (previous) this.threads.delete(`${previous.channel}:${previous.thread}`)
    this.index(thread)
    this.save()
    return thread
  }

  link(sessionID: string, thread: Thread) {
    this.sessions.set(sessionID, thread)
  }

  addWaiting(thread: Thread, waiting: Waiting) {
    thread.waiting = [...(thread.waiting ?? []).filter((item) => item.id !== waiting.id), waiting]
    this.save()
  }

  // Returns what was removed, so only one caller settles its message.
  removeWaiting(thread: Thread, id: string) {
    const found = thread.waiting?.find((item) => item.id === id)
    if (!found) return undefined
    thread.waiting = thread.waiting!.filter((item) => item.id !== id)
    if (!thread.waiting.length) delete thread.waiting
    this.save()
    return found
  }

  setQuiet(thread: Thread, quiet: boolean) {
    if (Boolean(thread.quiet) === quiet) return
    thread.quiet = quiet || undefined
    this.save()
  }

  setFollowUp(thread: Thread, followUp: boolean) {
    if (Boolean(thread.followUp) === followUp) return
    thread.followUp = followUp || undefined
    this.save()
  }

  setShown(thread: Thread, refresh: string | undefined, shown: string | undefined) {
    thread.refresh = refresh
    if (shown) thread.shown = shown
    this.save()
  }

  setWorking(thread: Thread, ts: string | undefined) {
    thread.working = ts
    this.save()
  }

  private index(thread: Thread) {
    this.threads.set(`${thread.channel}:${thread.thread}`, thread)
    this.sessions.set(thread.sessionID, thread)
  }

  // Saves run one at a time, and each replaces the file in one step, so
  // overlapping saves can't leave a half-written file behind.
  private save() {
    const data = JSON.stringify([...this.threads.values()], null, 2)
    const temp = `${this.file}.tmp`
    this.saving = this.saving
      .then(() => writeFile(temp, data, { mode: 0o600 }))
      .then(() => rename(temp, this.file))
      .catch((error) => console.error("Couldn't save state:", error))
  }
}

export class Threads extends Context.Service<Threads, State>()("Threads") {
  static readonly layer = Layer.effect(
    Threads,
    Effect.promise(() => State.load(process.env.STATE_FILE || fileURLToPath(new URL("../state.json", import.meta.url)))),
  )
}

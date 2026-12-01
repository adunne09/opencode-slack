import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"

export type PendingForm = { sessionID: string; formID: string; key: string }

export type Thread = {
  sessionID: string
  channel: string
  thread: string
  pendingForm?: PendingForm
}

// Maps Slack DM threads to OpenCode sessions, one thread per session, and saves
// them so threads keep working after a restart. Child sessions (subagents)
// point at their root thread so their permission requests and questions reach
// Slack too.
export class State {
  private threads = new Map<string, Thread>()
  private sessions = new Map<string, Thread>()
  private file: string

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

  setPendingForm(thread: Thread, form: PendingForm | undefined) {
    thread.pendingForm = form
    this.save()
  }

  private index(thread: Thread) {
    this.threads.set(`${thread.channel}:${thread.thread}`, thread)
    this.sessions.set(thread.sessionID, thread)
  }

  private save() {
    void writeFile(this.file, JSON.stringify([...this.threads.values()], null, 2), { mode: 0o600 })
  }
}

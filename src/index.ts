import { NodeRuntime } from "@effect/platform-node"
import { AbsolutePath, Agent, Form, Model, Session, type OpenCodeEvent } from "@opencode/client/effect"
import type { AllMiddlewareArgs, BlockAction, ButtonAction, SlackActionMiddlewareArgs } from "@slack/bolt"
import { Effect, Layer, Stream } from "effect"
import { homedir } from "node:os"
import { config } from "./config.ts"
import { OpenCodeApi } from "./opencode.ts"
import { Slack, call, describe, escape, post, postMarkdown, short } from "./slack.ts"
import { Threads, type Thread } from "./state.ts"
import { Working } from "./working.ts"

type Services = OpenCodeApi | Slack | Threads | Working

// ---------- Replies ----------

// Only the agent's final answer is posted. Text written before a tool call is
// narration ("Let me check…"), so it's dropped once the agent calls a tool.
type Reply = { text: string[]; fallback?: string }

const replies = new Map<string, Reply>()

function reply(sessionID: string) {
  let current = replies.get(sessionID)
  if (!current) {
    current = { text: [] }
    replies.set(sessionID, current)
  }
  return current
}

const finish = Effect.fn("finish")(function* (sessionID: string, note?: string) {
  const threads = yield* Threads
  const working = yield* Working
  const current = replies.get(sessionID)
  replies.delete(sessionID)
  yield* working.stop(sessionID)
  const thread = threads.bySession(sessionID)
  if (!thread) return
  const followUp = thread.followUp
  threads.setFollowUp(thread, false)
  if (thread.quiet && !followUp) return
  // If the bot restarted mid-run it missed the answer's text, so a follow-up
  // reads it back from the session instead.
  const answer =
    current?.text.join("\n\n").trim() ||
    current?.fallback ||
    (followUp ? (yield* latestExchange(Session.ID.make(sessionID)).pipe(Effect.orElseSucceed(() => undefined)))?.answer : undefined)
  // The answer and any note go out as one message, so one notification.
  const text = [answer, note].filter(Boolean).join("\n\n")
  if (text) yield* postMarkdown(thread, text)
})

function quote(text: string, label = "You, in OpenCode") {
  return `**${label}:**\n${text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}`
}

// ---------- OpenCode events ----------

const eventTypes = [
  "session.created",
  "session.inbox.enqueued",
  "session.tool.input.started",
  "session.text.ended",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
] as const

function sessionOf(event: OpenCodeEvent): string | undefined {
  const data = (event as { data?: { sessionID?: string; form?: { sessionID?: string } } }).data
  return data?.sessionID ?? data?.form?.sessionID
}

const handle = Effect.fn("handle")(function* (event: OpenCodeEvent) {
  const threads = yield* Threads
  const working = yield* Working

  if (event.type === "session.created") {
    const parent = event.data.parentID && threads.bySession(event.data.parentID)
    if (parent) threads.link(event.data.sessionID, parent)
    return
  }

  const sessionID = sessionOf(event)
  if (!sessionID) return
  const thread = threads.bySession(sessionID)
  if (!thread) return
  const isRoot = thread.sessionID === sessionID

  switch (event.type) {
    case "session.inbox.enqueued": {
      // A message from another client makes the thread quiet until you reply
      // in Slack again. Only your own messages count, not synthetic ones.
      const item = event.data.item
      if (!isRoot || item.type !== "user") return
      if (item.payload.metadata?.source === "slack") return threads.setQuiet(thread, false)
      if (thread.quiet) return
      threads.setQuiet(thread, true)
      yield* working.hide(sessionID)
      return
    }
    case "session.execution.started": {
      if (isRoot) yield* working.start(sessionID)
      return
    }
    case "session.tool.input.started": {
      if (!isRoot) return
      const current = reply(sessionID)
      const said = current.text.join("\n\n").trim()
      if (said) current.fallback = said
      current.text = []
      return
    }
    case "session.text.ended": {
      if (isRoot && event.data.text.trim()) reply(sessionID).text.push(event.data.text)
      return
    }
    case "session.execution.succeeded": {
      if (isRoot) yield* finish(sessionID)
      return
    }
    case "session.execution.failed": {
      if (isRoot) yield* finish(sessionID, `⚠️ ${event.data.error.message}`)
      return
    }
    case "session.execution.interrupted": {
      if (isRoot) yield* finish(sessionID, event.data.reason === "user" ? undefined : `_Stopped (${event.data.reason})._`)
      return
    }
    case "permission.asked": {
      if (thread.quiet) return
      yield* working.hide(thread.sessionID)
      yield* askPermission(thread, event.data)
      return
    }
    case "form.created": {
      if (thread.quiet) return
      yield* working.hide(thread.sessionID)
      yield* askForm(thread, event.data.form)
      return
    }
    case "form.replied":
    case "form.cancelled": {
      if (thread.pendingForm?.formID === event.data.id) threads.setPendingForm(thread, undefined)
      yield* working.show(thread.sessionID)
      return
    }
    case "permission.replied": {
      yield* working.show(thread.sessionID)
      return
    }
  }
})

// The event stream ends when the OpenCode service restarts, so keep
// reconnecting.
const listen = Effect.gen(function* () {
  const opencode = yield* OpenCodeApi
  yield* opencode.event.subscribe({ types: eventTypes }).pipe(
    Stream.runForEach((event) =>
      handle(event).pipe(Effect.catchCause((cause) => Effect.logError("Event handler failed", cause))),
    ),
    Effect.catchCause((cause) => Effect.logError("OpenCode event stream failed", cause)),
    Effect.andThen(Effect.sleep("2 seconds")),
    Effect.forever,
  )
})

// ---------- Permissions ----------

type Permission = Extract<OpenCodeEvent, { type: "permission.asked" }>["data"]

const askPermission = Effect.fn("askPermission")(function* (thread: Thread, permission: Permission) {
  const resources = permission.resources.map((resource) => `\`${escape(short(resource, 300))}\``).join("\n")
  const text = `*OpenCode wants to use \`${permission.action}\`*\n${resources}${permission.message ? `\n${escape(permission.message)}` : ""}`
  const value = JSON.stringify({ sessionID: permission.sessionID, requestID: permission.id })
  yield* post(thread, `OpenCode wants to use ${permission.action}`, [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      elements: [
        { type: "button", text: { type: "plain_text", text: "Allow once" }, style: "primary", action_id: "perm_once", value },
        { type: "button", text: { type: "plain_text", text: "Always allow" }, action_id: "perm_always", value },
        { type: "button", text: { type: "plain_text", text: "Reject" }, style: "danger", action_id: "perm_reject", value },
      ],
    },
  ])
})

type ButtonArgs = SlackActionMiddlewareArgs<BlockAction<ButtonAction>> & AllMiddlewareArgs

const respond = (args: ButtonArgs, message: Parameters<ButtonArgs["respond"]>[0]) =>
  Effect.tryPromise(() => args.respond(message)).pipe(Effect.ignore)

const decisions = { perm_once: "once", perm_always: "always", perm_reject: "reject" } as const

const answerPermission = Effect.fn("answerPermission")(function* (args: ButtonArgs) {
  const opencode = yield* OpenCodeApi
  const { action, body } = args
  const decision = decisions[action.action_id as keyof typeof decisions]
  const { sessionID, requestID } = JSON.parse(action.value ?? "{}")
  const label = { once: "Allowed once", always: "Always allowed", reject: "Rejected" }[decision]
  const original = (body.message?.blocks?.[0] as { text?: { text?: string } } | undefined)?.text?.text ?? ""
  yield* opencode.permission.reply({ sessionID, requestID, decision }).pipe(
    Effect.andThen(respond(args, { replace_original: true, text: `${original}\n*${label}*` })),
    Effect.catch((error) => respond(args, { replace_original: false, text: `:warning: Couldn't reply: ${describe(error)}` })),
  )
})

// ---------- Questions (forms) ----------

type Form = Extract<OpenCodeEvent, { type: "form.created" }>["data"]["form"]

const askForm = Effect.fn("askForm")(function* (thread: Thread, form: Form) {
  const threads = yield* Threads
  const fields = form.fields.filter((field) => !("hidden" in field && field.hidden))
  const lines = [`*${escape(form.title)}*`]
  for (const field of fields) {
    lines.push(`• *${escape(field.title ?? field.key)}*${field.description ? ` ${escape(field.description)}` : ""}`)
  }
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: lines.join("\n") } }]
  const [only] = fields
  const choices =
    fields.length !== 1 || !only
      ? undefined
      : only.type === "boolean"
        ? [
            { label: "Yes", answer: true },
            { label: "No", answer: false },
          ]
        : (only.type === "string" || only.type === "multiselect") && only.options
          ? only.options.map((option) => ({
              label: option.label ?? String(option.value),
              answer: only.type === "multiselect" ? [String(option.value)] : String(option.value),
            }))
          : undefined
  if (only && choices?.length) {
    blocks.push({
      type: "actions",
      elements: choices.slice(0, 25).map((choice, index) => ({
        type: "button",
        text: { type: "plain_text", text: short(choice.label, 70) },
        action_id: `form_${index}`,
        value: JSON.stringify({ sessionID: form.sessionID, formID: form.id, key: only.key, answer: choice.answer }),
      })),
    })
  }
  const textField = fields.find((field) => field.type === "string")
  if (textField) {
    threads.setPendingForm(thread, { sessionID: form.sessionID, formID: form.id, key: textField.key })
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Or reply in this thread to answer." }] })
  } else if (!choices?.length) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Answer this one in the OpenCode app." }] })
  }
  yield* post(thread, form.title, blocks)
})

const answerForm = Effect.fn("answerForm")(function* (args: ButtonArgs) {
  const opencode = yield* OpenCodeApi
  const { sessionID, formID, key, answer } = JSON.parse(args.action.value ?? "{}")
  yield* opencode.session.form.reply({ sessionID, formID: Form.ID.make(formID), answer: { [key]: answer } }).pipe(
    Effect.andThen(respond(args, { replace_original: true, text: `Answered: *${escape(args.action.text.text)}*` })),
    Effect.catch((error) => respond(args, { replace_original: false, text: `:warning: Couldn't answer: ${describe(error)}` })),
  )
})

// ---------- Existing sessions ----------

function home(path: string) {
  const dir = homedir()
  return path === dir || path.startsWith(`${dir}/`) ? `~${path.slice(dir.length)}` : path
}

const listSessions = Effect.fn("listSessions")(function* (channel: string, search?: string) {
  const opencode = yield* OpenCodeApi
  const result = yield* opencode.session.list({ limit: 10, order: "desc", parentID: null, archived: false, search })
  if (!result.data.length) {
    yield* call((client) =>
      client.chat.postMessage({ channel, text: search ? `No sessions match "${search}".` : "No sessions yet." }),
    )
    return
  }
  // One button per row, labelled with the session title.
  const blocks = result.data.map((session) => ({
    type: "actions",
    elements: [
      {
        type: "button",
        text: { type: "plain_text", text: short(session.title || "Untitled", 75) },
        action_id: "attach",
        value: session.id,
      },
    ],
  }))
  yield* call((client) => client.chat.postMessage({ channel, text: "Recent OpenCode sessions", blocks: blocks as never }))
})

// The session's latest message from you, and the agent's final answer to it.
// While the session is running that answer isn't finished, so `previous` is
// the answer to the message before it.
const latestExchange = Effect.fn("latestExchange")(function* (sessionID: Session.ID) {
  const opencode = yield* OpenCodeApi
  const running = sessionID in (yield* opencode.session.active())
  // Newest first.
  const recent = yield* opencode.message.list({ sessionID, limit: 100, order: "desc" })
  const latest = recent.data.findIndex((message) => message.type === "user")
  const found = recent.data[latest]
  const finalAnswer = (messages: typeof recent.data) =>
    messages
      .flatMap((message) => (message.type === "assistant" ? [message] : []))
      .map((message) =>
        message.content.flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text] : [])).join("\n\n"),
      )
      .find(Boolean)
  const current = finalAnswer(latest === -1 ? recent.data : recent.data.slice(0, latest))
  const user = found?.type === "user" ? found : undefined
  return {
    running,
    user,
    answer: running ? undefined : current,
    previous: latest === -1 ? undefined : finalAnswer(recent.data.slice(latest + 1)),
  }
})

// `last` in a thread: posts the agent's latest answer, wherever it came from.
// It's only a look, so a quiet thread stays quiet, but if the agent is still
// working, that run's answer is posted once it finishes.
const postLast = Effect.fn("postLast")(function* (thread: Thread) {
  const threads = yield* Threads
  const { running, answer, previous } = yield* latestExchange(Session.ID.make(thread.sessionID))
  if (running) threads.setFollowUp(thread, true)
  const text = running
    ? [previous, "_Still working on your latest message. The answer will be posted here when it’s done._"].filter(Boolean).join("\n\n")
    : answer || "_No answer yet._"
  yield* postMarkdown(thread, text)
})

// Gives the session a fresh thread in the DM and catches it up with the latest
// exchange. The thread starts quiet unless that message came from Slack, so a
// run you started elsewhere stays there until you reply. A session only ever has one
// thread, so attaching again moves it. When picked from the session list, the
// list message is replaced with the session and becomes the thread's root.
const attach = Effect.fn("attach")(function* (channel: string, id: string, replace?: string) {
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const working = yield* Working
  const sessionID = Session.ID.make(id)
  const session = yield* opencode.session.get({ sessionID })
  const previous = threads.bySession(sessionID)
  const text = `*${escape(short(session.title || "Untitled", 120))}*`
  const blocks = [{ type: "section", text: { type: "mrkdwn", text } }]
  const rootTs = replace
    ? (yield* call((client) => client.chat.update({ channel, ts: replace, text, blocks }))).ts
    : (yield* call((client) => client.chat.postMessage({ channel, text, blocks }))).ts
  if (!rootTs) return
  if (previous && previous.thread !== rootTs) yield* working.hide(sessionID)
  const thread = threads.add({ sessionID, channel, thread: rootTs })

  // A running session's latest answer is still in progress, so it arrives
  // when the run ends instead.
  const { running, user, answer } = yield* latestExchange(sessionID)
  const catchUp = [
    user?.text.trim() ? quote(user.text, user.metadata?.source === "slack" ? "You" : undefined) : undefined,
    answer,
  ].filter(Boolean)
  if (catchUp.length) yield* postMarkdown(thread, catchUp.join("\n\n"))
  threads.setQuiet(thread, !!user && user.metadata?.source !== "slack")
  if (running) yield* working.start(sessionID)
})

// ---------- Incoming DMs ----------

const help = [
  "*OpenCode*",
  "• Send a new message to start a new OpenCode session.",
  "• Send `sessions` (or `sessions <search>`) to pick an existing one, or send its ID (`ses_…`).",
  "• Each session gets one thread. Reply in it to keep going, reply `stop` to interrupt, or reply `last` to see the agent's latest answer.",
  "• If you carry on in the OpenCode app, the thread goes quiet until you reply in it again.",
  `• New sessions start in \`${home(config.directory)}\`.`,
].join("\n")

const fallbackModel = config.model
  ? { ...Model.Ref.parse(config.model), ...(config.variant ? { variant: Model.VariantID.make(config.variant) } : {}) }
  : undefined

// New sessions use the model, including its variant, of the main session you
// used most recently from any client. If none has one, the configured model.
const recentModel = Effect.gen(function* () {
  const opencode = yield* OpenCodeApi
  const recent = yield* opencode.session
    .list({ limit: 20, order: "desc", parentID: null })
    .pipe(Effect.orElseSucceed(() => undefined))
  return recent?.data.find((session) => session.model)?.model ?? fallbackModel
})

const onMessage = Effect.fn("onMessage")(function* (channel: string, text: string, threadTs: string) {
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const working = yield* Working
  const existing = threads.byThread(channel, threadTs)
  const say = (message: string) => call((client) => client.chat.postMessage({ channel, text: message }))

  if (!existing) {
    if (/^(help|\?)$/i.test(text)) return yield* say(help)
    const list = text.match(/^sessions(?:\s+(.+))?$/i)
    if (list) return yield* listSessions(channel, list[1]?.trim())
    const id = text.match(/^(?:attach\s+)?(ses_[A-Za-z0-9]+)$/)?.[1]
    if (id) {
      return yield* attach(channel, id).pipe(
        Effect.catch((error) => say(`:warning: Couldn't open \`${id}\`: ${escape(describe(error))}`)),
      )
    }
  }

  if (existing && /^last$/i.test(text)) return yield* postLast(existing)

  if (existing && /^(stop|cancel|interrupt)$/i.test(text)) {
    return yield* opencode.session.interrupt({ sessionID: Session.ID.make(existing.sessionID) })
  }

  if (existing?.pendingForm) {
    const form = existing.pendingForm
    threads.setPendingForm(existing, undefined)
    return yield* opencode.session.form.reply({
      sessionID: form.sessionID,
      formID: Form.ID.make(form.formID),
      answer: { [form.key]: text },
    })
  }

  let thread = existing
  if (!thread) {
    const session = yield* opencode.session.create({
      location: { directory: AbsolutePath.make(config.directory) },
      model: yield* recentModel,
      agent: config.agent ? Agent.ID.make(config.agent) : undefined,
      metadata: { source: "slack", channel, thread: threadTs },
      permissions: config.askFirst.map((action) => ({ action, resource: "*", effect: "ask" as const })),
    })
    thread = threads.add({ sessionID: session.id, channel, thread: threadTs })
  }

  const target = thread
  threads.setQuiet(target, false)
  yield* working.show(target.sessionID)
  yield* opencode.session.prompt({ sessionID: Session.ID.make(target.sessionID), text, metadata: { source: "slack" } }).pipe(
    Effect.catch((error) => post(target, `:warning: Couldn't send that to OpenCode: ${escape(describe(error))}`)),
  )
})

// While the bot was down you may have switched clients, so work out each
// thread's mode again from the session's latest message.
const syncQuiet = Effect.gen(function* () {
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const active = yield* opencode.session.active().pipe(Effect.orElseSucceed(() => ({})))
  for (const thread of threads.all()) {
    // A run that ended while the bot was down can't be followed up any more.
    if (!(thread.sessionID in active)) threads.setFollowUp(thread, false)
    const latest = yield* opencode.message
      .list({ sessionID: Session.ID.make(thread.sessionID), limit: 1, order: "desc", type: "user" })
      .pipe(Effect.orElseSucceed(() => undefined))
    const user = latest?.data[0]
    if (user?.type === "user") threads.setQuiet(thread, user.metadata?.source !== "slack")
  }
})

// ---------- Main ----------

const main = Effect.gen(function* () {
  const { app } = yield* Slack
  const working = yield* Working
  const run = Effect.runPromiseWith(yield* Effect.context<Services>())
  const handler =
    <A extends unknown[]>(name: string, f: (...args: A) => Effect.Effect<unknown, unknown, Services>) =>
    (...args: A) =>
      run(f(...args).pipe(Effect.catchCause((cause) => Effect.logError(`${name} failed`, cause))))

  app.action<BlockAction<ButtonAction>>(/^perm_/, async (args) => {
    await args.ack()
    if (args.body.user.id === config.allowedUser) await handler("Permission reply", answerPermission)(args)
  })

  app.action<BlockAction<ButtonAction>>(/^form_/, async (args) => {
    await args.ack()
    if (args.body.user.id === config.allowedUser) await handler("Form reply", answerForm)(args)
  })

  app.action<BlockAction<ButtonAction>>("attach", async (args) => {
    await args.ack()
    const channel = args.body.channel?.id
    const sessionID = args.action.value
    if (args.body.user.id !== config.allowedUser || !channel || !sessionID) return
    await handler("Attach", () =>
      attach(channel, sessionID, args.body.message?.ts).pipe(
        Effect.catch((error) =>
          respond(args, { replace_original: false, text: `:warning: Couldn't open that session: ${describe(error)}` }),
        ),
      ),
    )()
  })

  app.message(async ({ message }) => {
    if (message.channel_type !== "im") return
    if (message.subtype || !("user" in message) || message.user !== config.allowedUser) return
    const text = ("text" in message && message.text?.trim()) || ""
    if (!text) return
    const threadTs = ("thread_ts" in message && message.thread_ts) || message.ts
    await handler("Message", onMessage)(message.channel, text, threadTs)
  })

  app.error(async (error) => {
    console.error("Slack error:", error)
  })

  yield* Effect.forkScoped(listen)
  yield* syncQuiet
  yield* working.restore
  yield* Effect.acquireRelease(
    Effect.tryPromise(() => app.start()),
    () => Effect.promise(() => app.stop()).pipe(Effect.ignore),
  )
  yield* Effect.log(`Slack bot is running. Listening for DMs from ${config.allowedUser}.`)
  return yield* Effect.never
})

const services = Working.layer.pipe(Layer.provideMerge(Layer.mergeAll(OpenCodeApi.layer, Threads.layer, Slack.layer)))

main.pipe(Effect.scoped, Effect.provide(services), NodeRuntime.runMain)

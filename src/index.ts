import { NodeRuntime } from "@effect/platform-node"
import { AbsolutePath, Agent, Form, Model, Session, type OpenCodeEvent } from "@opencode/client/effect"
import type {
  AllMiddlewareArgs,
  BlockAction,
  ButtonAction,
  SlackActionMiddlewareArgs,
  SlackCommandMiddlewareArgs,
  ViewOutput,
} from "@slack/bolt"
import { Effect, Layer, Stream } from "effect"
import { homedir } from "node:os"
import { config } from "./config.ts"
import { OpenCodeApi } from "./opencode.ts"
import { Slack, call, describe, escape, post, postEphemeral, postMarkdown, short } from "./slack.ts"
import { Threads, type Thread } from "./state.ts"
import { Working } from "./working.ts"

type Services = OpenCodeApi | Slack | Threads | Working

// ---------- Replies ----------

// Only the agent's final answer is posted. Text written before a tool call is
// narration ("Let me check…"), so it's dropped once the agent calls a tool.
type Answer = { text: string; id?: string }
type Reply = { text: string[]; id?: string; fallback?: Answer }

const replies = new Map<string, Reply>()

function reply(sessionID: string) {
  let current = replies.get(sessionID)
  if (!current) {
    current = { text: [] }
    replies.set(sessionID, current)
  }
  return current
}

// Answers carry a Refresh button. Only the newest one keeps it, so the
// previous answer's blocks are kept to take the button off again.
const answers = new Map<string, { text: string; blocks: unknown[] }>()

const refreshButton = (sessionID: string) => ({
  type: "actions",
  block_id: "refresh",
  elements: [{ type: "button", text: { type: "plain_text", text: "Refresh" }, action_id: "refresh", value: sessionID }],
})

// `shown` is the OpenCode message the answer shows, so Refresh can tell
// whether there's a newer one.
const postAnswer = Effect.fn("postAnswer")(function* (thread: Thread, markdown: string, shown?: string) {
  const threads = yield* Threads
  const previous = thread.refresh
  const ts = yield* postMarkdown(thread, markdown, [refreshButton(thread.sessionID)])
  if (!ts) return
  const last = markdown.slice(-11_000)
  answers.set(ts, { text: last.slice(0, 3000), blocks: [{ type: "markdown", text: last }] })
  threads.setShown(thread, ts, shown)
  const before = previous && answers.get(previous)
  if (!previous || !before) return
  answers.delete(previous)
  yield* call((client) =>
    client.chat.update({ channel: thread.channel, ts: previous, text: before.text, blocks: before.blocks as never }),
  ).pipe(Effect.ignore)
})

const finish = Effect.fn("finish")(function* (sessionID: string, note?: string) {
  skipping.delete(sessionID)
  const threads = yield* Threads
  const working = yield* Working
  const current = replies.get(sessionID)
  replies.delete(sessionID)
  const thread = threads.bySession(sessionID)
  const followUp = thread?.followUp
  if (thread) threads.setFollowUp(thread, false)
  if (thread && (!thread.quiet || followUp)) {
    const said = current?.text.join("\n\n").trim()
    let answer: Answer | undefined = said ? { text: said, id: current?.id } : current?.fallback
    // If the bot restarted mid-run it missed the answer's text, so a follow-up
    // reads it back from the session instead.
    if (!answer && followUp) {
      answer = (yield* latestExchange(Session.ID.make(sessionID)).pipe(Effect.orElseSucceed(() => undefined)))?.answer
    }
    // The answer and any note go out as one message, so one notification.
    const text = [answer?.text, note].filter(Boolean).join("\n\n")
    if (text) yield* postAnswer(thread, text, answer?.id)
  }
  // After the answer, so Slack's status clears once it's there.
  yield* working.stop(sessionID)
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
  "session.renamed",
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
      if (said) current.fallback = { text: said, id: current.id }
      current.text = []
      current.id = undefined
      return
    }
    case "session.text.ended": {
      if (!isRoot || !event.data.text.trim()) return
      const current = reply(sessionID)
      current.text.push(event.data.text)
      current.id = event.data.assistantMessageID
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
      if (!isRoot) return
      // Skipping a question for your message ends the run that asked it.
      // That's expected, so it posts nothing.
      if (skipping.delete(sessionID)) {
        replies.delete(sessionID)
        yield* finish(sessionID)
      } else yield* finish(sessionID, event.data.reason === "user" ? undefined : `_Stopped (${event.data.reason})._`)
      yield* redeliver(sessionID)
      return
    }
    case "session.renamed": {
      if (isRoot) yield* renameThread(thread, event.data.title)
      return
    }
    // Questions and permission requests are tracked even in a quiet thread,
    // so a reply from Slack can clear them out of the way.
    case "permission.asked": {
      const waiting = { kind: "permission" as const, sessionID, id: event.data.id }
      if (thread.quiet) return threads.addWaiting(thread, waiting)
      yield* working.hide(thread.sessionID, true)
      threads.addWaiting(thread, { ...waiting, ...(yield* askPermission(thread, event.data)) })
      return
    }
    case "form.created": {
      const waiting = { kind: "form" as const, sessionID, id: event.data.form.id }
      if (thread.quiet) return threads.addWaiting(thread, waiting)
      yield* working.hide(thread.sessionID, true)
      threads.addWaiting(thread, { ...waiting, ...(yield* askForm(thread, event.data.form)) })
      return
    }
    case "form.replied": {
      yield* settled(thread, event.data.id, `*Answered:* ${escape(describeAnswer(event.data.answer))}`)
      yield* working.show(thread.sessionID)
      return
    }
    case "form.cancelled": {
      yield* settled(thread, event.data.id, "_Skipped._")
      yield* working.show(thread.sessionID)
      return
    }
    case "permission.replied": {
      const label = { once: "Allowed once", always: "Always allowed", reject: "Rejected" }[event.data.reply]
      yield* settled(thread, event.data.requestID, `*${label}*`)
      yield* working.show(thread.sessionID)
      return
    }
  }
})

// A message sent while the agent was busy waits in OpenCode's queue for the
// run to end. If the run is interrupted instead, it stays queued until the next
// message, so Slack messages in the queue are sent again to start a new run.
const redeliver = Effect.fn("redeliver")(function* (sessionID: string) {
  const opencode = yield* OpenCodeApi
  const id = Session.ID.make(sessionID)
  const queued = yield* opencode.session.inbox.list({ sessionID: id }).pipe(Effect.orElseSucceed(() => []))
  for (const item of queued) {
    if (item.type !== "user" || item.payload.metadata?.source !== "slack") continue
    // If OpenCode delivered it in the meantime, it can't be cancelled.
    const cancelled = yield* opencode.session.inbox
      .cancel({ sessionID: id, inboxID: item.id })
      .pipe(Effect.as(true), Effect.orElseSucceed(() => false))
    if (cancelled) yield* opencode.session.prompt({ sessionID: id, text: item.payload.text, metadata: item.payload.metadata })
  }
})

// With Slack's agent features, the DM's list of threads shows each session's
// OpenCode title.
const renameThread = Effect.fn("renameThread")(function* (thread: Thread, title: string) {
  const { features } = yield* Slack
  if (!features.agent || !title.trim()) return
  yield* call((client) =>
    client.agents.sessions.rename({ channel_id: thread.channel, thread_ts: thread.thread, title: short(title, 200) }),
  ).pipe(Effect.catch((error) => Effect.logWarning("Couldn't rename the thread", error)))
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
  const ts = yield* post(thread, `OpenCode wants to use ${permission.action}`, [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      elements: [
        { type: "button", text: { type: "plain_text", text: "Allow once" }, style: "primary", action_id: "perm_once", value },
        { type: "button", text: { type: "plain_text", text: "Always allow" }, action_id: "perm_always", value },
        { type: "button", text: { type: "plain_text", text: "Reject" }, style: "danger", action_id: "perm_reject", value },
      ],
    },
    skipNote,
  ]).pipe(Effect.orElseSucceed(() => undefined))
  return { ts, text }
})

// A reply in the thread while the agent waits on a question or permission
// would otherwise sit in OpenCode's queue until the agent moves on, which it
// can't until the question is answered. So the reply skips the question
// first, and the agent gets the message right away.
const skipNote = {
  type: "context",
  elements: [{ type: "mrkdwn", text: "Or reply in the thread to skip this and send a message instead." }],
}

// Once a question or permission is settled, from Slack or anywhere else, its
// buttons come off and the message says how it went.
const settled = Effect.fn("settled")(function* (thread: Thread, id: string, outcome: string) {
  const threads = yield* Threads
  const waiting = threads.removeWaiting(thread, id)
  if (!waiting?.ts) return
  const text = `${waiting.text ?? ""}\n${outcome}`.trim()
  yield* call((client) =>
    client.chat.update({
      channel: thread.channel,
      ts: waiting.ts!,
      text: short(text, 3000),
      blocks: [{ type: "section", text: { type: "mrkdwn", text: short(text, 3000) } }] as never,
    }),
  ).pipe(Effect.ignore)
})

function describeAnswer(answer: Record<string, unknown>) {
  return Object.values(answer)
    .map((value) => (Array.isArray(value) ? value.join(", ") : String(value)))
    .join("; ")
}

// Clears whatever the agent is waiting on in this thread: open questions are
// skipped and permission requests rejected. Checks OpenCode too, since a
// question asked before the bot started isn't tracked.
const skipping = new Set<string>()

const skipWaiting = Effect.fn("skipWaiting")(function* (thread: Thread) {
  const opencode = yield* OpenCodeApi
  const sessionID = Session.ID.make(thread.sessionID)
  const forms = yield* opencode.session.form.list({ sessionID }).pipe(Effect.orElseSucceed(() => []))
  const permissions = yield* opencode.permission.list({ sessionID }).pipe(Effect.orElseSucceed(() => []))
  const items = new Map<string, { kind: "form" | "permission"; sessionID: string }>()
  for (const item of thread.waiting ?? []) items.set(item.id, item)
  for (const form of forms) items.set(form.id, { kind: "form", sessionID: form.sessionID })
  for (const permission of permissions) items.set(permission.id, { kind: "permission", sessionID: permission.sessionID })
  if (items.size && thread.sessionID in (yield* opencode.session.active().pipe(Effect.orElseSucceed(() => ({}))))) {
    skipping.add(thread.sessionID)
  }
  for (const [id, item] of items) {
    const skip: Effect.Effect<void, unknown> =
      item.kind === "form"
        ? opencode.session.form.cancel({ sessionID: item.sessionID, formID: Form.ID.make(id) })
        : opencode.permission.reply({ sessionID: Session.ID.make(item.sessionID), requestID: id as never, decision: "reject" })
    yield* skip.pipe(Effect.catch((error) => Effect.logWarning(`Couldn't skip ${id}`, error)))
  }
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
  void body
  yield* opencode.permission.reply({ sessionID, requestID, decision }).pipe(
    Effect.catch((error) => respond(args, { replace_original: false, text: `:warning: Couldn't reply: ${describe(error)}` })),
  )
})

// ---------- Questions (forms) ----------

type Form = Extract<OpenCodeEvent, { type: "form.created" }>["data"]["form"]
type Field = Form["fields"][number]

type Answerable = Exclude<Field, { type: "external" }>
const visible = (form: Form) =>
  form.fields.filter((field): field is Answerable => field.type !== "external" && !field.hidden)
const optionsOf = (field: Field) => ("options" in field && field.options) || []
// Whether the field takes an answer you type yourself.
const takesText = (field: Field) =>
  (field.type === "string" && (!field.options?.length || field.custom !== false)) ||
  (field.type === "multiselect" && field.custom !== false)

const formValue = (form: Form) => JSON.stringify({ sessionID: form.sessionID, formID: form.id })

// Questions show their options as buttons, or as checkboxes when you can pick
// several, plus "Write my own…", which opens a form where you can type an
// answer instead. A question with several fields, or one that needs a number,
// is answered in that form.
const askForm = Effect.fn("askForm")(function* (thread: Thread, form: Form) {
  const fields = visible(form)
  const lines = [`*${escape(form.title)}*`]
  for (const field of fields) {
    lines.push(`• *${escape(field.title ?? field.key)}*${field.description ? ` ${escape(field.description)}` : ""}`)
    for (const option of optionsOf(field)) {
      if (option.description && option.description !== option.label) lines.push(`    ◦ *${escape(option.label)}:* ${escape(option.description)}`)
    }
  }
  for (const field of form.fields) {
    if (field.type === "external") lines.push(`• <${field.url}|Open ${escape(field.title ?? field.key)}> to answer.`)
  }
  const text = short(lines.join("\n"), 3000)
  const value = formValue(form)
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text } }]
  const [only] = fields
  const single = fields.length === 1 ? only : undefined
  const buttons: unknown[] = []
  if (single?.type === "boolean") {
    buttons.push(
      { type: "button", text: { type: "plain_text", text: "Yes" }, action_id: "form_pick_yes", value: JSON.stringify({ ...JSON.parse(value), answer: true }) },
      { type: "button", text: { type: "plain_text", text: "No" }, action_id: "form_pick_no", value: JSON.stringify({ ...JSON.parse(value), answer: false }) },
    )
  } else if (single?.type === "string" && single.options?.length) {
    single.options.slice(0, 23).forEach((option, index) =>
      buttons.push({
        type: "button",
        text: { type: "plain_text", text: short(option.label, 75) },
        action_id: `form_pick_${index}`,
        value: JSON.stringify({ ...JSON.parse(value), index }),
      }),
    )
  } else if (single?.type === "multiselect") {
    const options = single.options.slice(0, 100).map((option, index) => ({
      text: { type: "plain_text", text: short(option.label, 75) },
      value: String(index),
    }))
    blocks.push({
      type: "actions",
      block_id: "form_choices",
      elements: [
        options.length <= 10
          ? { type: "checkboxes", action_id: "form_choices", options }
          : { type: "multi_static_select", action_id: "form_choices", options, placeholder: { type: "plain_text", text: "Pick" } },
      ],
    })
    buttons.push({ type: "button", text: { type: "plain_text", text: "Submit" }, style: "primary", action_id: "form_submit", value })
  }
  const choices = buttons.length > 0
  if (fields.length && (!single || !choices || takesText(single))) {
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: choices ? "Write my own…" : "Answer…" },
      action_id: "form_open",
      value,
    })
  }
  if (buttons.length) blocks.push({ type: "actions", elements: buttons })
  blocks.push(skipNote)
  const ts = yield* post(thread, form.title, blocks).pipe(Effect.orElseSucceed(() => undefined))
  return { ts, text }
})

// The question as OpenCode has it now, if it's still open.
const openForm = Effect.fn("openForm")(function* (sessionID: string, formID: string) {
  const opencode = yield* OpenCodeApi
  const forms = yield* opencode.session.form.list({ sessionID: Session.ID.make(sessionID) })
  return forms.find((form) => form.id === formID)
})

const replyForm = Effect.fn("replyForm")(function* (args: ButtonArgs, form: Form, answer: Record<string, unknown>) {
  const opencode = yield* OpenCodeApi
  yield* opencode.session.form
    .reply({ sessionID: form.sessionID, formID: form.id, answer: answer as never })
    .pipe(Effect.catch((error) => respond(args, { replace_original: false, text: `:warning: Couldn't answer: ${describe(error)}` })))
})

const notOpen = (args: ButtonArgs) =>
  respond(args, { replace_original: false, response_type: "ephemeral", text: "That question isn't open any more." })

// A button for one of the options, or Yes/No.
const pickForm = Effect.fn("pickForm")(function* (args: ButtonArgs) {
  const { sessionID, formID, index, answer } = JSON.parse(args.action.value ?? "{}")
  const form = yield* openForm(sessionID, formID)
  const field = form && visible(form)[0]
  if (!form || !field) return yield* notOpen(args)
  const value = answer ?? optionsOf(field)[index]?.value
  if (value === undefined) return yield* notOpen(args)
  yield* replyForm(args, form, { [field.key]: value })
})

// Submit under a question's checkboxes.
const submitChoices = Effect.fn("submitChoices")(function* (args: ButtonArgs) {
  const { sessionID, formID } = JSON.parse(args.action.value ?? "{}")
  const form = yield* openForm(sessionID, formID)
  const field = form && visible(form)[0]
  if (!form || !field) return yield* notOpen(args)
  const state = (args.body as { state?: { values?: Record<string, Record<string, { selected_options?: { value: string }[] }>> } }).state
  const picked = state?.values?.form_choices?.form_choices?.selected_options ?? []
  if (!picked.length) {
    return yield* respond(args, { replace_original: false, response_type: "ephemeral", text: "Pick at least one, or use *Write my own…*." })
  }
  yield* replyForm(args, form, { [field.key]: picked.map((option) => optionsOf(field)[Number(option.value)]?.value).filter(Boolean) })
})

// "Write my own…" or "Answer…": a Slack form with every field of the question.
// Fields with options also take your own answer, which wins if you write one.
const openAnswerForm = Effect.fn("openAnswerForm")(function* (args: ButtonArgs) {
  const { sessionID, formID } = JSON.parse(args.action.value ?? "{}")
  const form = yield* openForm(sessionID, formID)
  if (!form) return yield* notOpen(args)
  const blocks: unknown[] = []
  for (const [index, field] of visible(form).entries()) {
    const label = short(field.title ?? field.key, 150)
    const hint = field.description ? { hint: { type: "plain_text", text: short(field.description, 2000) } } : {}
    const options = optionsOf(field)
      .slice(0, 100)
      .map((option, i) => ({ text: { type: "plain_text", text: short(option.label, 75) }, value: String(i) }))
    const input = (element: unknown, suffix = "", text = label) => ({
      type: "input",
      block_id: `f${index}${suffix}`,
      optional: true,
      label: { type: "plain_text", text },
      element: { action_id: "value", ...(element as object) },
      ...(suffix ? {} : hint),
    })
    if (field.type === "boolean") {
      blocks.push(input({ type: "radio_buttons", options: [{ text: { type: "plain_text", text: "Yes" }, value: "true" }, { text: { type: "plain_text", text: "No" }, value: "false" }] }))
    } else if (field.type === "number" || field.type === "integer") {
      blocks.push(input({ type: "number_input", is_decimal_allowed: field.type === "number" }))
    } else if (field.type === "multiselect") {
      if (options.length) blocks.push(input(options.length <= 10 ? { type: "checkboxes", options } : { type: "multi_static_select", options }))
    } else if (field.type === "string" && options.length) {
      blocks.push(input({ type: "radio_buttons", options: options.slice(0, 10) }))
    }
    if (takesText(field)) {
      const own = options.length ? "Or write your own" : label
      blocks.push(input({ type: "plain_text_input", multiline: true }, options.length ? "_own" : "", own))
    }
  }
  yield* call((client) =>
    client.views.open({
      trigger_id: args.body.trigger_id,
      view: {
        type: "modal",
        callback_id: "form_answer",
        private_metadata: formValue(form),
        title: { type: "plain_text", text: "Answer" },
        submit: { type: "plain_text", text: "Send" },
        close: { type: "plain_text", text: "Cancel" },
        blocks: blocks as never,
      },
    }),
  )
})

type ViewValue = {
  value?: string | null
  selected_option?: { value: string } | null
  selected_options?: { value: string }[]
}

// Reads the Slack form back into OpenCode's answer. Returns errors by block
// for required fields left empty.
const readAnswerForm = (form: Form, values: Record<string, Record<string, ViewValue>>) => {
  const answer: Record<string, unknown> = {}
  const errors: Record<string, string> = {}
  for (const [index, field] of visible(form).entries()) {
    const main = values[`f${index}`]?.value
    const own = (values[`f${index}_own`]?.value?.value ?? (optionsOf(field).length ? undefined : main?.value))?.trim()
    const options = optionsOf(field)
    let value: unknown
    if (field.type === "boolean") value = main?.selected_option ? main.selected_option.value === "true" : undefined
    else if (field.type === "number" || field.type === "integer") value = main?.value ? Number(main.value) : undefined
    else if (field.type === "multiselect") {
      const picked = (main?.selected_options ?? []).map((option) => options[Number(option.value)]?.value).filter(Boolean)
      value = own ? [...picked, own] : picked.length ? picked : undefined
    } else if (field.type === "string") value = own || (main?.selected_option ? options[Number(main.selected_option.value)]?.value : undefined)
    if (value === undefined) {
      if (field.required) errors[optionsOf(field).length && takesText(field) && field.type === "string" ? `f${index}_own` : `f${index}`] = "Needs an answer."
      continue
    }
    answer[field.key] = value
  }
  return { answer, errors }
}

// ---------- Existing sessions ----------
// ---------- Existing sessions ----------

function home(path: string) {
  const dir = homedir()
  return path === dir || path.startsWith(`${dir}/`) ? `~${path.slice(dir.length)}` : path
}

// One button per row, labelled with the session title.
function pickerBlocks(sessions: ReadonlyArray<{ id: string; title?: string }>) {
  return sessions.map((session) => ({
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
}

const heading = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: `*${text}*` } })

const findSessions = (search?: string) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCodeApi
    const result = yield* opencode.session.list({ limit: 10, order: "desc", parentID: null, archived: false, search })
    return result.data
  })

// Main sessions working right now, in any client.
const runningSessions = Effect.gen(function* () {
  const opencode = yield* OpenCodeApi
  const active = Object.keys(yield* opencode.session.active())
  const sessions = yield* Effect.forEach(active, (id) =>
    opencode.session.get({ sessionID: Session.ID.make(id) }).pipe(Effect.orElseSucceed(() => undefined)),
  )
  return sessions.filter((session) => session && !session.parentID).map((session) => session!)
})

// Before the slash command is installed, typing `sessions` posts the list.
const listSessions = Effect.fn("listSessions")(function* (channel: string, search?: string) {
  const sessions = yield* findSessions(search)
  const text = sessions.length ? "Recent OpenCode sessions" : search ? `No sessions match "${search}".` : "No sessions yet."
  const blocks = sessions.length ? pickerBlocks(sessions) : undefined
  yield* call((client) => client.chat.postMessage({ channel, text, blocks: blocks as never }))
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
  const finalAnswer = (messages: typeof recent.data): Answer | undefined =>
    messages
      .flatMap((message) => (message.type === "assistant" ? [message] : []))
      .map((message) => ({
        id: message.id,
        text: message.content
          .flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text] : []))
          .join("\n\n"),
      }))
      .find((answer) => answer.text)
  const current = finalAnswer(latest === -1 ? recent.data : recent.data.slice(0, latest))
  const user = found?.type === "user" ? found : undefined
  return {
    running,
    user,
    answer: running ? undefined : current,
    previous: latest === -1 ? undefined : finalAnswer(recent.data.slice(latest + 1)),
  }
})

// The Refresh button: posts the agent's latest answer if the thread hasn't
// shown it yet, wherever it came from. It's only a look, so a quiet thread
// stays quiet, but if the agent is still working, that run's answer is posted
// once it finishes. When there's nothing new, only you see the reply.
const refresh = Effect.fn("refresh")(function* (thread: Thread) {
  const threads = yield* Threads
  const { running, answer, previous } = yield* latestExchange(Session.ID.make(thread.sessionID))
  if (running) {
    threads.setFollowUp(thread, true)
    const note = "_Still working on your latest message. The answer will be posted here when it’s done._"
    if (previous && previous.id !== thread.shown) return yield* postAnswer(thread, `${previous.text}\n\n${note}`, previous.id)
    return yield* postEphemeral(thread, note)
  }
  if (answer && answer.id !== thread.shown) return yield* postAnswer(thread, answer.text, answer.id)
  yield* postEphemeral(thread, "_No newer answer._")
})

// Gives the session a fresh thread in the DM and catches it up with the latest
// exchange. The thread starts quiet unless that message came from Slack, so a
// run you started elsewhere stays there until you reply. A session only ever has one
// thread, so attaching again moves it. A session list typed as `sessions` is
// replaced with the session, which becomes the thread's root.
const attach = Effect.fn("attach")(function* (id: string, replace?: { channel: string; ts: string }) {
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const working = yield* Working
  const { features } = yield* Slack
  const sessionID = Session.ID.make(id)
  const session = yield* opencode.session.get({ sessionID })
  const previous = threads.bySession(sessionID)
  const title = session.title || "Untitled"
  const text = `*${escape(short(title, 120))}*`
  const blocks = [{ type: "section", text: { type: "mrkdwn", text } }]
  const root = replace
    ? yield* call((client) => client.chat.update({ channel: replace.channel, ts: replace.ts, text, blocks }))
    : yield* call((client) => client.chat.postMessage({ channel: config.allowedUser, text, blocks }))
  if (!root.ts || !root.channel) return
  if (previous && previous.thread !== root.ts) yield* working.hide(sessionID)
  const thread = threads.add({ sessionID, channel: root.channel, thread: root.ts })
  if (features.agent) {
    yield* call((client) =>
      client.agents.sessions.setStatus({ channel_id: thread.channel, thread_ts: thread.thread, status: "active", title: short(title, 200) }),
    ).pipe(Effect.ignore)
  }

  // A running session's latest answer is still in progress, so it arrives
  // when the run ends instead.
  const { running, user, answer } = yield* latestExchange(sessionID)
  const catchUp = [
    user?.text.trim() ? quote(user.text, user.metadata?.source === "slack" ? "You" : undefined) : undefined,
    answer?.text,
  ].filter(Boolean)
  if (catchUp.length) yield* postAnswer(thread, catchUp.join("\n\n"), answer?.id)
  threads.setQuiet(thread, !!user && user.metadata?.source !== "slack")
  if (running) yield* working.start(sessionID)
})

// ---------- New sessions ----------

const fallbackModel = config.model
  ? { ...Model.Ref.parse(config.model), ...(config.variant ? { variant: Model.VariantID.make(config.variant) } : {}) }
  : undefined

// The models, with their variants, of the main sessions you used most
// recently from any client, newest first.
const recentModels = Effect.fn("recentModels")(function* (count: number) {
  const opencode = yield* OpenCodeApi
  const recent = yield* opencode.session
    .list({ limit: 50, order: "desc", parentID: null })
    .pipe(Effect.orElseSucceed(() => undefined))
  const models: Model.Ref[] = []
  const seen = new Set<string>()
  for (const session of recent?.data ?? []) {
    const model = session.model
    const key = model && `${model.providerID}/${model.id}/${model.variant ?? ""}`
    if (!model || !key || seen.has(key)) continue
    seen.add(key)
    models.push(model)
    if (models.length === count) break
  }
  return models
})

// A plain DM uses your most recent model. If no session has one, the
// configured model.
const recentModel = recentModels(1).pipe(Effect.map(([model]) => model ?? fallbackModel))

const startSession = Effect.fn("startSession")(function* (channel: string, threadTs: string, model?: Model.Ref) {
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const session = yield* opencode.session.create({
    location: { directory: AbsolutePath.make(config.directory) },
    model: model ?? (yield* recentModel),
    agent: config.agent ? Agent.ID.make(config.agent) : undefined,
    metadata: { source: "slack", channel, thread: threadTs },
    permissions: config.askFirst.map((action) => ({ action, resource: "*", effect: "ask" as const })),
  })
  return threads.add({ sessionID: session.id, channel, thread: threadTs })
})

const send = Effect.fn("send")(function* (thread: Thread, text: string) {
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const working = yield* Working
  threads.setQuiet(thread, false)
  yield* working.show(thread.sessionID)
  yield* opencode.session.prompt({ sessionID: Session.ID.make(thread.sessionID), text, metadata: { source: "slack" } }).pipe(
    Effect.catch((error) => post(thread, `:warning: Couldn't send that to OpenCode: ${escape(describe(error))}`)),
  )
})

// `/opencode new`: a form for the message and one of your three most recent
// models. New sessions always start in OPENCODE_DIRECTORY.
const openNewForm = Effect.fn("openNewForm")(function* (triggerId: string, prompt: string) {
  const opencode = yield* OpenCodeApi
  const models = yield* recentModels(3)
  const names = yield* opencode.model.list({ location: { directory: config.directory } }).pipe(
    Effect.map((list) => new Map(list.data.map((model) => [`${model.providerID}/${model.id}`, model.name]))),
    Effect.orElseSucceed(() => new Map<string, string>()),
  )
  const options = models.map((model, index) => ({
    text: {
      type: "plain_text" as const,
      text: short(`${names.get(`${model.providerID}/${model.id}`) ?? model.id}${model.variant && model.variant !== "default" ? ` · ${model.variant}` : ""}`, 75),
    },
    value: String(index),
  }))
  const blocks: unknown[] = [
    {
      type: "input",
      block_id: "prompt",
      label: { type: "plain_text", text: "Message" },
      element: { type: "plain_text_input", action_id: "value", multiline: true, ...(prompt ? { initial_value: prompt } : {}) },
    },
  ]
  if (options.length) {
    blocks.push({
      type: "input",
      block_id: "model",
      label: { type: "plain_text", text: "Model" },
      element: { type: "radio_buttons", action_id: "value", options, initial_option: options[0] },
    })
  }
  yield* call((client) =>
    client.views.open({
      trigger_id: triggerId,
      view: {
        type: "modal",
        callback_id: "new_session",
        private_metadata: JSON.stringify(models),
        title: { type: "plain_text", text: "New session" },
        submit: { type: "plain_text", text: "Start" },
        close: { type: "plain_text", text: "Cancel" },
        blocks: blocks as never,
      },
    }),
  )
})

// The form's message becomes the root of a new thread in the DM.
const submitNewForm = Effect.fn("submitNewForm")(function* (view: ViewOutput) {
  const values = view.state.values
  const text = values.prompt?.value?.value?.trim()
  if (!text) return
  const models = JSON.parse(view.private_metadata || "[]") as Model.Ref[]
  const picked = values.model?.value?.selected_option?.value
  const model = picked === undefined ? undefined : models[Number(picked)]
  const root = yield* call((client) =>
    client.chat.postMessage({ channel: config.allowedUser, text: short(text, 3000), blocks: [{ type: "markdown", text: quote(text, "You") }] as never }),
  )
  if (!root.ts || !root.channel) return
  const thread = yield* startSession(root.channel, root.ts, model)
  yield* send(thread, text)
})

// ---------- Incoming DMs and commands ----------

const help = (commands: boolean, agent = commands) =>
  [
    "*OpenCode*",
    "• Send a message here to start a new session with your most recent model.",
    ...(commands
      ? [
          "• `/opencode new` starts a session with one of your recent models.",
          "• `/opencode sessions [search]` opens an existing session. It also takes a session ID (`ses_…`).",
          "• `/opencode running` lists sessions that are working right now.",
        ]
      : ["• Send `sessions` (or `sessions <search>`) to pick an existing one, or send its ID (`ses_…`)."]),
    `• Each session gets one thread. Reply in it to keep going. *Refresh* checks for a newer answer, and ${agent ? "the stop button on the working status" : "*Interrupt*"} stops a run.`,
    "• If you carry on in the OpenCode app, the thread goes quiet until you reply in it again.",
    `• New sessions start in \`${home(config.directory)}\`.`,
  ].join("\n")

const onMessage = Effect.fn("onMessage")(function* (channel: string, text: string, threadTs: string) {
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const { features } = yield* Slack
  const existing = threads.byThread(channel, threadTs)
  const say = (message: string) => call((client) => client.chat.postMessage({ channel, text: message }))

  // Until the slash command is installed, a few typed commands stand in for it.
  if (!existing && !features.commands) {
    if (/^(help|\?)$/i.test(text)) return yield* say(help(false))
    const list = text.match(/^sessions(?:\s+(.+))?$/i)
    if (list) return yield* listSessions(channel, list[1]?.trim())
    const id = text.match(/^(?:attach\s+)?(ses_[A-Za-z0-9]+)$/)?.[1]
    if (id) {
      return yield* attach(id).pipe(
        Effect.catch((error) => say(`:warning: Couldn't open \`${id}\`: ${escape(describe(error))}`)),
      )
    }
  }

  // The agent can't read a message while it's waiting on you, so skip what
  // it's waiting on first.
  if (existing) yield* skipWaiting(existing)

  const thread = existing ?? (yield* startSession(channel, threadTs))
  yield* send(thread, text)
})

type CommandArgs = SlackCommandMiddlewareArgs & AllMiddlewareArgs

// `/opencode …`. Replies are only shown to you, so they don't notify.
const onCommand = Effect.fn("onCommand")(function* (args: CommandArgs) {
  const say = (text: string, blocks?: unknown[]) =>
    Effect.tryPromise(() => args.respond({ response_type: "ephemeral", text, blocks: blocks as never })).pipe(Effect.ignore)
  const [name = "", ...rest] = args.command.text.trim().split(/\s+/)
  const arg = rest.join(" ")
  switch (name.toLowerCase()) {
    case "":
    case "help":
      return yield* say(help(true))
    case "new":
      return yield* openNewForm(args.command.trigger_id, arg)
    case "sessions": {
      const id = arg.match(/^ses_[A-Za-z0-9]+$/)?.[0]
      if (id) {
        return yield* attach(id).pipe(Effect.catch((error) => say(`:warning: Couldn't open \`${id}\`: ${escape(describe(error))}`)))
      }
      const sessions = yield* findSessions(arg || undefined)
      if (!sessions.length) return yield* say(arg ? `No sessions match "${escape(arg)}".` : "No sessions yet.")
      return yield* say("Recent OpenCode sessions", [heading("Recent OpenCode sessions"), ...pickerBlocks(sessions)])
    }
    case "running": {
      const sessions = yield* runningSessions
      if (!sessions.length) return yield* say("Nothing is running right now.")
      return yield* say("Running OpenCode sessions", [heading("Running OpenCode sessions"), ...pickerBlocks(sessions)])
    }
    default:
      return yield* say(`I don't know \`${escape(name)}\`.\n\n${help(true)}`)
  }
})

// Slack's stop button on a thread's status.
const onStopped = Effect.fn("onStopped")(function* (channel: string, threadTs: string) {
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const thread = threads.byThread(channel, threadTs)
  if (!thread) {
    return yield* call((client) =>
      client.agents.sessions.setStatus({ channel_id: channel, thread_ts: threadTs, status: "active" }),
    ).pipe(Effect.ignore)
  }
  yield* opencode.session.interrupt({ sessionID: Session.ID.make(thread.sessionID) })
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
    // Questions and permissions settled while the bot was down.
    for (const item of thread.waiting ?? []) {
      const sessionID = Session.ID.make(item.sessionID)
      const open =
        item.kind === "form"
          ? yield* opencode.session.form.list({ sessionID }).pipe(Effect.map((forms) => forms.some((form) => form.id === item.id)), Effect.orElseSucceed(() => false))
          : yield* opencode.permission.list({ sessionID }).pipe(Effect.map((list) => list.some((request) => request.id === item.id)), Effect.orElseSucceed(() => false))
      if (!open) yield* settled(thread, item.id, "_No longer open._")
    }
  }
})

// ---------- Main ----------

const main = Effect.gen(function* () {
  const { app, features } = yield* Slack
  const opencode = yield* OpenCodeApi
  const threads = yield* Threads
  const working = yield* Working
  const run = Effect.runPromiseWith(yield* Effect.context<Services>())
  const handler =
    <A extends unknown[]>(name: string, f: (...args: A) => Effect.Effect<unknown, unknown, Services>) =>
    (...args: A) =>
      run(f(...args).pipe(Effect.catchCause((cause) => Effect.logError(`${name} failed`, cause))))
  const allowed = (user?: string) => user === config.allowedUser

  app.action<BlockAction<ButtonAction>>(/^perm_/, async (args) => {
    await args.ack()
    if (allowed(args.body.user.id)) await handler("Permission reply", answerPermission)(args)
  })

  app.action<BlockAction<ButtonAction>>(/^form_pick_/, async (args) => {
    await args.ack()
    if (allowed(args.body.user.id)) await handler("Form reply", pickForm)(args)
  })

  app.action<BlockAction<ButtonAction>>("form_submit", async (args) => {
    await args.ack()
    if (allowed(args.body.user.id)) await handler("Form reply", submitChoices)(args)
  })

  app.action<BlockAction<ButtonAction>>("form_open", async (args) => {
    await args.ack()
    if (allowed(args.body.user.id)) await handler("Form", openAnswerForm)(args)
  })

  // Ticking a checkbox only changes the message's state until Submit.
  app.action("form_choices", async ({ ack }) => {
    await ack()
  })

  app.view("form_answer", async ({ ack, body, view }) => {
    if (!allowed(body.user.id)) return ack()
    const { sessionID, formID } = JSON.parse(view.private_metadata || "{}")
    await handler("Form answer", () =>
      Effect.gen(function* () {
        const form = yield* openForm(sessionID, formID)
        if (!form) {
          return yield* Effect.promise(() =>
            ack({ response_action: "errors", errors: { [view.blocks[0]?.block_id ?? "f0"]: "That question isn't open any more." } }),
          )
        }
        const { answer, errors } = readAnswerForm(form, view.state.values as never)
        if (Object.keys(errors).length) return yield* Effect.promise(() => ack({ response_action: "errors", errors }))
        yield* Effect.promise(() => ack())
        yield* opencode.session.form
          .reply({ sessionID: form.sessionID, formID: form.id, answer: answer as never })
          .pipe(Effect.catch((error) => Effect.logWarning("Couldn't answer the question", error)))
      }).pipe(Effect.onError(() => Effect.promise(() => ack()).pipe(Effect.ignore))),
    )()
  })

  app.action<BlockAction<ButtonAction>>("attach", async (args) => {
    await args.ack()
    const channel = args.body.channel?.id
    const ts = args.body.message?.ts
    const sessionID = args.action.value
    if (!allowed(args.body.user.id) || !sessionID) return
    // A list from `/opencode` is only shown to you and can't become a thread,
    // so it's removed and the session gets a new message.
    const ephemeral = (args.body.container as { is_ephemeral?: boolean } | undefined)?.is_ephemeral
    await handler("Attach", () =>
      (ephemeral ? respond(args, { delete_original: true }) : Effect.void).pipe(
        Effect.andThen(attach(sessionID, !ephemeral && channel && ts ? { channel, ts } : undefined)),
        Effect.catch((error) =>
          respond(args, { replace_original: false, text: `:warning: Couldn't open that session: ${describe(error)}` }),
        ),
      ),
    )()
  })

  app.action<BlockAction<ButtonAction>>("refresh", async (args) => {
    await args.ack()
    const thread = args.action.value ? threads.bySession(args.action.value) : undefined
    if (!allowed(args.body.user.id) || !thread || thread.channel !== args.body.channel?.id) return
    await handler("Refresh", refresh)(thread)
  })

  app.action<BlockAction<ButtonAction>>("interrupt", async (args) => {
    await args.ack()
    const sessionID = args.action.value
    if (!allowed(args.body.user.id) || !sessionID) return
    await handler("Interrupt", () => opencode.session.interrupt({ sessionID: Session.ID.make(sessionID) }))()
  })

  app.command("/opencode", async (args) => {
    await args.ack()
    if (allowed(args.command.user_id)) await handler("Command", onCommand)(args)
  })

  app.view("new_session", async ({ ack, body, view }) => {
    await ack()
    if (allowed(body.user.id)) await handler("New session", submitNewForm)(view)
  })

  app.event("agent_session_stopped" as never, async ({ event }: { event: { channel: string; thread_ts: string; user: string } }) => {
    if (allowed(event.user)) await handler("Stop", onStopped)(event.channel, event.thread_ts)
  })

  app.message(async ({ message }) => {
    if (message.channel_type !== "im") return
    if (message.subtype || !("user" in message) || !allowed(message.user)) return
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
  yield* Effect.log(
    `Slack bot is running. Listening for DMs from ${config.allowedUser}. ` +
      `Agent status: ${features.agent ? "on" : "off"}. Slash command: ${features.commands ? "on" : "off"}.`,
  )
  return yield* Effect.never
})

const services = Working.layer.pipe(Layer.provideMerge(Layer.mergeAll(OpenCodeApi.layer, Threads.layer, Slack.layer)))

main.pipe(Effect.scoped, Effect.provide(services), NodeRuntime.runMain)

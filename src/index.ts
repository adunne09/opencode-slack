import { App, type BlockAction, type ButtonAction } from "@slack/bolt"
import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { State, type Thread } from "./state.ts"

function required(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}. See .env.example.`)
  return value
}

const config = {
  botToken: required("SLACK_BOT_TOKEN"),
  appToken: required("SLACK_APP_TOKEN"),
  allowedUser: required("SLACK_ALLOWED_USER_ID"),
  directory: (process.env.OPENCODE_DIRECTORY || "~").replace(/^~(?=$|\/)/, homedir()),
  model: process.env.OPENCODE_MODEL,
  variant: process.env.OPENCODE_MODEL_VARIANT,
  agent: process.env.OPENCODE_AGENT,
  // Permission actions that always need a button press, even when the global
  // config allows them. Use this for tools that post to Slack as you.
  askFirst: (process.env.OPENCODE_ASK_FIRST ?? "")
    .split(",")
    .map((action) => action.trim())
    .filter(Boolean),
}

async function connect(): Promise<OpenCodeClient> {
  const url = process.env.OPENCODE_SERVER_URL
  if (url) {
    const username = process.env.OPENCODE_SERVER_USERNAME || "opencode"
    const password = process.env.OPENCODE_SERVER_PASSWORD
    const headers: Record<string, string> = password
      ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` }
      : {}
    return OpenCode.make({ baseUrl: url, headers })
  }
  const endpoint = await Service.ensure()
  return OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
}

const opencode = await connect()
const info = await opencode.server.info()
console.log(`Connected to OpenCode ${info.version} (pid ${info.pid})`)

const state = await State.load(fileURLToPath(new URL("../state.json", import.meta.url)))

const app = new App({
  token: config.botToken,
  appToken: config.appToken,
  socketMode: true,
})

// ---------- Slack output helpers ----------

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

async function post(thread: Thread, text: string, blocks?: unknown[]) {
  const result = await app.client.chat.postMessage({
    channel: thread.channel,
    thread_ts: thread.thread,
    text: text.slice(0, 3000),
    blocks: blocks as never,
  })
  return result.ts
}

async function postMarkdown(thread: Thread, markdown: string) {
  for (const part of chunks(markdown)) {
    await post(thread, part, [{ type: "markdown", text: part }])
  }
}

function escape(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function short(text: string, max = 120) {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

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

async function finish(sessionID: string, note?: string) {
  const current = replies.get(sessionID)
  const thread = state.bySession(sessionID)
  replies.delete(sessionID)
  if (!thread) return
  const text = current?.text.join("\n\n").trim() || current?.fallback
  if (text) await postMarkdown(thread, text)
  if (note) await post(thread, note)
}

// ---------- OpenCode events ----------

function sessionOf(event: OpenCodeEvent): string | undefined {
  const data = (event as { data?: { sessionID?: string; form?: { sessionID?: string } } }).data
  return data?.sessionID ?? data?.form?.sessionID
}

async function handle(event: OpenCodeEvent) {
  if (event.type === "session.created") {
    const parent = event.data.parentID && state.bySession(event.data.parentID)
    if (parent) state.link(event.data.sessionID, parent)
    return
  }

  const sessionID = sessionOf(event)
  if (!sessionID) return
  const thread = state.bySession(sessionID)
  if (!thread) return
  const isRoot = thread.sessionID === sessionID

  switch (event.type) {
    case "session.inbox.enqueued": {
      // Messages typed in another OpenCode client are mirrored into the thread.
      const item = event.data.item
      if (!isRoot || item.type !== "user" || item.payload.metadata?.source === "slack") return
      if (item.payload.text.trim()) await postMarkdown(thread, quote(item.payload.text))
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
      if (isRoot) await finish(sessionID)
      return
    }
    case "session.execution.failed": {
      if (isRoot) await finish(sessionID, `:warning: ${escape(event.data.error.message)}`)
      return
    }
    case "session.execution.interrupted": {
      if (isRoot) await finish(sessionID, event.data.reason === "user" ? "_Stopped._" : `_Stopped (${event.data.reason})._`)
      return
    }
    case "permission.asked": {
      await askPermission(thread, event.data)
      return
    }
    case "form.created": {
      await askForm(thread, event.data.form)
      return
    }
  }
}

function quote(text: string, label = "You, in OpenCode") {
  return `**${label}:**\n${text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}`
}

async function listen() {
  for (;;) {
    try {
      for await (const event of opencode.event.subscribe()) {
        await handle(event).catch((error) => console.error("Event handler failed:", error))
      }
    } catch (error) {
      console.error("OpenCode event stream ended:", error)
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
}

// ---------- Permissions ----------

type Permission = Extract<OpenCodeEvent, { type: "permission.asked" }>["data"]

async function askPermission(thread: Thread, permission: Permission) {
  const resources = permission.resources.map((resource) => `\`${escape(short(resource, 300))}\``).join("\n")
  const text = `*OpenCode wants to use \`${permission.action}\`*\n${resources}${permission.message ? `\n${escape(permission.message)}` : ""}`
  const value = JSON.stringify({ sessionID: permission.sessionID, requestID: permission.id })
  await post(thread, `OpenCode wants to use ${permission.action}`, [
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
}

const decisions = { perm_once: "once", perm_always: "always", perm_reject: "reject" } as const

app.action<BlockAction<ButtonAction>>(/^perm_/, async ({ ack, body, action, respond }) => {
  await ack()
  if (body.user.id !== config.allowedUser) return
  const decision = decisions[action.action_id as keyof typeof decisions]
  const { sessionID, requestID } = JSON.parse(action.value ?? "{}")
  const label = { once: "Allowed once", always: "Always allowed", reject: "Rejected" }[decision]
  const original = (body.message?.blocks?.[0] as { text?: { text?: string } } | undefined)?.text?.text ?? ""
  try {
    await opencode.permission.reply({ sessionID, requestID, decision })
    await respond({ replace_original: true, text: `${original}\n*${label}*` })
  } catch (error) {
    await respond({ replace_original: false, text: `:warning: Couldn't reply: ${String(error)}` })
  }
})

// ---------- Questions (forms) ----------

type Form = Extract<OpenCodeEvent, { type: "form.created" }>["data"]["form"]

async function askForm(thread: Thread, form: Form) {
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
    state.setPendingForm(thread, { sessionID: form.sessionID, formID: form.id, key: textField.key })
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Or reply in this thread to answer." }] })
  } else if (!choices?.length) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Answer this one in the OpenCode app." }] })
  }
  await post(thread, form.title, blocks)
}

app.action<BlockAction<ButtonAction>>(/^form_/, async ({ ack, body, action, respond }) => {
  await ack()
  if (body.user.id !== config.allowedUser) return
  const { sessionID, formID, key, answer } = JSON.parse(action.value ?? "{}")
  try {
    await opencode.session.form.reply({ sessionID, formID, answer: { [key]: answer } })
    const thread = state.bySession(sessionID)
    if (thread) state.setPendingForm(thread, undefined)
    await respond({ replace_original: true, text: `Answered: *${escape(action.text.text)}*` })
  } catch (error) {
    await respond({ replace_original: false, text: `:warning: Couldn't answer: ${String(error)}` })
  }
})

// ---------- Existing sessions ----------

function ago(time: number) {
  const minutes = Math.round((Date.now() - time) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

function home(path: string) {
  const dir = homedir()
  return path === dir || path.startsWith(`${dir}/`) ? `~${path.slice(dir.length)}` : path
}

async function listSessions(channel: string, search?: string) {
  const result = await opencode.session.list({ limit: 10, order: "desc", parentID: null, archived: false, search })
  if (!result.data.length) {
    await app.client.chat.postMessage({ channel, text: search ? `No sessions match "${search}".` : "No sessions yet." })
    return
  }
  const blocks = result.data.map((session) => ({
    type: "section",
    text: {
      type: "mrkdwn",
      text: `*${escape(short(session.title || "Untitled", 80))}*\n\`${escape(home(session.location.directory))}\` · ${ago(session.time.updated)}${state.bySession(session.id) ? " · in Slack" : ""}`,
    },
    accessory: {
      type: "button",
      text: { type: "plain_text", text: "Open here" },
      action_id: "attach",
      value: session.id,
    },
  }))
  await app.client.chat.postMessage({ channel, text: "Recent OpenCode sessions", blocks: blocks as never })
}

// Gives the session a fresh thread in the DM, catches it up with the latest
// exchange, and from then on mirrors it both ways. A session only ever has one
// thread, so attaching again moves it.
async function attach(channel: string, sessionID: string) {
  const session = await opencode.session.get({ sessionID })
  const previous = state.bySession(sessionID)
  const root = await app.client.chat.postMessage({
    channel,
    text: `*${escape(short(session.title || "Untitled", 120))}*\n\`${escape(home(session.location.directory))}\``,
  })
  if (!root.ts) return
  const thread = state.add({ sessionID, channel, thread: root.ts })
  if (previous && previous.thread !== root.ts) {
    await app.client.chat
      .postMessage({ channel: previous.channel, thread_ts: previous.thread, text: "_This session moved to a newer thread._" })
      .catch(() => {})
  }

  const recent = await opencode.message.list({ sessionID, limit: 30, order: "desc" })
  const user = recent.data.find((message) => message.type === "user")
  const answer = recent.data
    .filter((message) => message.type === "assistant")
    .map((message) => message.content.flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text] : [])).join("\n\n"))
    .find(Boolean)
  if (user?.text.trim()) await postMarkdown(thread, quote(user.text, user.metadata?.source === "slack" ? "You" : undefined))
  if (answer) await postMarkdown(thread, answer)
}

app.action<BlockAction<ButtonAction>>("attach", async ({ ack, body, action, respond }) => {
  await ack()
  if (body.user.id !== config.allowedUser || !body.channel?.id || !action.value) return
  await attach(body.channel.id, action.value).catch((error) =>
    respond({ replace_original: false, text: `:warning: Couldn't open that session: ${String(error)}` }),
  )
})

// ---------- Incoming DMs ----------

const help = [
  "*OpenCode*",
  "• Send a new message to start a new OpenCode session.",
  "• Send `sessions` (or `sessions <search>`) to pick an existing one, or send its ID (`ses_…`).",
  "• Each session gets one thread. Reply in it to keep going, or reply `stop` to interrupt.",
  "• Messages you send from the OpenCode app also show up in the thread.",
  `• New sessions start in \`${home(config.directory)}\`.`,
].join("\n")

function modelRef() {
  if (!config.model) return undefined
  const [providerID, ...rest] = config.model.split("/")
  if (!providerID || !rest.length) throw new Error("OPENCODE_MODEL must look like provider/model")
  return { providerID, id: rest.join("/"), ...(config.variant ? { variant: config.variant } : {}) }
}

app.message(async ({ message, say }) => {
  if (message.channel_type !== "im") return
  if (message.subtype || !("user" in message) || message.user !== config.allowedUser) return
  const text = ("text" in message && message.text?.trim()) || ""
  if (!text) return

  const threadTs = ("thread_ts" in message && message.thread_ts) || message.ts
  const existing = state.byThread(message.channel, threadTs)

  if (!existing) {
    if (/^(help|\?)$/i.test(text)) {
      await say({ text: help })
      return
    }
    const list = text.match(/^sessions(?:\s+(.+))?$/i)
    if (list) {
      await listSessions(message.channel, list[1]?.trim())
      return
    }
    const id = text.match(/^(?:attach\s+)?(ses_[A-Za-z0-9]+)$/)
    if (id?.[1]) {
      await attach(message.channel, id[1]).catch((error) =>
        say({ text: `:warning: Couldn't open \`${id[1]}\`: ${escape(String(error))}` }),
      )
      return
    }
  }

  if (existing && /^(stop|cancel|interrupt)$/i.test(text)) {
    await opencode.session.interrupt({ sessionID: existing.sessionID })
    return
  }

  if (existing?.pendingForm) {
    const form = existing.pendingForm
    state.setPendingForm(existing, undefined)
    await opencode.session.form.reply({ sessionID: form.sessionID, formID: form.formID, answer: { [form.key]: text } })
    return
  }

  let thread = existing
  if (!thread) {
    const session = await opencode.session.create({
      title: `Slack: ${short(text, 60)}`,
      location: { directory: config.directory },
      model: modelRef(),
      agent: config.agent,
      metadata: { source: "slack", channel: message.channel, thread: threadTs },
      permissions: config.askFirst.map((action) => ({ action, resource: "*", effect: "ask" as const })),
    })
    thread = state.add({ sessionID: session.id, channel: message.channel, thread: threadTs })
  }

  try {
    await opencode.session.prompt({ sessionID: thread.sessionID, text, metadata: { source: "slack" } })
  } catch (error) {
    await post(thread, `:warning: Couldn't send that to OpenCode: ${escape(String(error))}`)
  }
})

app.error(async (error) => {
  console.error("Slack error:", error)
})

void listen()
await app.start()
console.log(`Slack bot is running. Listening for DMs from ${config.allowedUser}.`)

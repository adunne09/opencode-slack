import { homedir } from "node:os"

function required(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}. See .env.example.`)
  return value
}

export const config = {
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
  server: process.env.OPENCODE_SERVER_URL
    ? {
        url: process.env.OPENCODE_SERVER_URL,
        username: process.env.OPENCODE_SERVER_USERNAME || "opencode",
        password: process.env.OPENCODE_SERVER_PASSWORD,
      }
    : undefined,
}

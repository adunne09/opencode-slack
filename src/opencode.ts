import { NodeFileSystem } from "@effect/platform-node"
import { OpenCode, type OpenCodeClient } from "@opencode/client/effect"
import { Service } from "@opencode/client/effect/service"
import { Context, Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { config } from "./config.ts"

// Uses OPENCODE_SERVER_URL when set, otherwise the local background service
// (started if it isn't running).
const endpoint = Effect.gen(function* () {
  const server = config.server
  if (server) {
    const headers: Record<string, string> = server.password
      ? { authorization: `Basic ${Buffer.from(`${server.username}:${server.password}`).toString("base64")}` }
      : {}
    return { url: server.url, headers }
  }
  const service = yield* Service.ensure()
  return { url: service.url, headers: Service.headers(service) ?? {} }
})

export class OpenCodeApi extends Context.Service<OpenCodeApi, OpenCodeClient>()("OpenCodeApi") {
  static readonly layer = Layer.effect(
    OpenCodeApi,
    Effect.gen(function* () {
      const { url, headers } = yield* endpoint
      const http = yield* HttpClient.HttpClient
      const client = yield* OpenCode.make({ baseUrl: url }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.mapRequest(http, (request) => HttpClientRequest.setHeaders(request, headers)),
        ),
      )
      const info = yield* client.server.info()
      yield* Effect.log(`Connected to OpenCode ${info.version} (pid ${info.pid})`)
      return client
    }),
  ).pipe(Layer.provide([FetchHttpClient.layer, NodeFileSystem.layer]))
}

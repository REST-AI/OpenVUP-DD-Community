import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import type { TestContext } from 'node:test'
import type { createLiveMiddleware } from '../server/live-feed.ts'

export async function backendHttp(t: TestContext, middleware: ReturnType<typeof createLiveMiddleware>) {
  const server = createHttpServer((request, response) => middleware(request, response, () => {
    response.writeHead(404).end()
  }))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}/api/dd/live/`
}

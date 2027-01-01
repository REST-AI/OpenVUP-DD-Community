// The native host owns this process. Its private stdin closes when the app exits.
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { createRoomCooldown, createTicketBroker, createAccountSubscriptions, workbenchSession } from './room-event-source.mjs'
import { createAccountRoomApi } from './room-api.mjs'
import { parseBiliJson } from '../web/server/bilibili-json.ts'
import { openAccountSocket } from '../web/server/account-room-socket.ts'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { subscribeRoom } from '../web/server/bilibili.ts'
import { createDecoder, packFrames } from './ws-decoder.mjs'
import { configuredAsrGateway } from '../web/server/asr/gateway.ts'
import { clipPath, createClipper } from '../web/server/clipper.ts'
import { createLiveMiddleware } from '../web/server/live-feed.ts'

const host = '127.0.0.1'
const port = process.argv[2] === '--ephemeral-port' ? 0 : 5341
const pages = join(import.meta.dirname, 'pages')
const assets = new Map()
const mime = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.wasm':'application/wasm', '.tflite':'application/octet-stream', '.svg':'image/svg+xml',
  '.woff2':'font/woff2', '.png':'image/png', '.json':'application/json', '.txt':'text/plain; charset=utf-8' }
async function indexAssets(prefix = '') {
  for (const entry of await readdir(join(pages, prefix), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const relative = prefix + entry.name
    if (entry.isDirectory()) await indexAssets(relative + '/')
    if (entry.isFile()) assets.set('/' + relative, join(pages, relative))
  }
}
await indexAssets()
if (!assets.has('/index.html')) throw Error('DD 页面资源不完整')
assets.set('/', assets.get('/index.html'))

// The desktop account is scoped to the native WebView. Public room reads share the Web backend.
const decoder = process.env.OPENVUP_DD_CORE_EXE ? createDecoder(process.env.OPENVUP_DD_CORE_EXE) : undefined
const decode = decoder ? (frames, archive) => decoder.decode(packFrames(frames), archive) : undefined
function connectRoom(room, sink, signal) {
  subscribeRoom(room, sink, signal, decode)
  // Overlap process startup with the first room connection, before its acknowledgement arrives.
  decoder?.prepare()
}
const local = { requireLogin: false, verifySession: async () => ({ status:401 }) }
const publicMiddleware = createLiveMiddleware(connectRoom, local)
const writeParent = value => process.stdout.write(JSON.stringify(value) + '\n')
let workbenchKey
let source
const privateResponses = new Set()
function changeSource(generation, mode) {
  if (!Number.isSafeInteger(generation) || generation < 0 || !['guest','verifying','expired','account'].includes(mode)) return
  if (process.env.OPENVUP_DD_GUEST_EVENTS === '1') mode = 'guest'
  if (source && (generation < source.generation || (source.generation === generation && source.mode === mode))) return
  const previous = source
  previous?.controller.abort()
  previous?.clipper?.close()
  for (const response of privateResponses) response.destroy()
  privateResponses.clear()
  const controller = new AbortController()
  let subscribe
  const cooldown = createRoomCooldown()
  const broker = createTicketBroker(writeParent, cooldown, controller.signal)
  const roomApi = mode === 'account' ? createAccountRoomApi(writeParent, generation, controller.signal, cooldown) : undefined
  if (mode === 'account') {
    subscribe = createAccountSubscriptions({generation, broker, lifetime:controller.signal, read:roomApi.read, decode, open:openAccountSocket, observe:entry => writeParent({type:'socketTrace',...entry}), prepare:() => decoder?.prepare()})
  } else if (mode !== 'guest') {
    subscribe = (roomId, sink) => sink.state({roomId, phase:mode === 'expired'?'unavailable':'connecting',
      authMode:mode, reason:mode === 'expired'?'B 站登录已失效，请重新授权':'正在验证 B 站账号'})
  }
  const connect = (room,sink,signal) => connectRoom(room,sink,AbortSignal.any([signal,controller.signal]))
  const clipper = mode === 'guest' || mode === 'account' ? createClipper(true) : undefined
  source = {generation, mode, controller, roomApi, broker, retry:subscribe?.retry, clipper, middleware:createLiveMiddleware(connect, {
    clipper,
    ...local, subscribe, readApi:mode === 'guest' ? undefined : roomApi?.read ?? (async () => { throw Error('B 站账号尚未就绪') }),
    lifetime:controller.signal,
  })}
  if (previous?.mode === 'account') writeParent({type:'clearViews'})
}
const control = createInterface({input:process.stdin,crlfDelay:Infinity})
control.on('line', line => {
  if (line.length > 10 * 1024 * 1024) return
  let msg
  try { msg = parseBiliJson(line) } catch { return }
  if (msg?.type === 'workbench' && !workbenchKey && /^[a-f0-9]{32}$/.test(msg.key)) workbenchKey = msg.key
  else if (msg?.type === 'source') changeSource(msg.generation, msg.mode)
  else if (msg?.type === 'roomData') source?.roomApi?.accept(msg)
  else if (msg?.type === 'binding') source?.broker.accept(msg)
})
function middleware(req, res, next) {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  if (clipPath(path)) {
    if (workbenchSession(req, workbenchKey) !== 'verified') return res.writeHead(403).end()
    if (!source?.clipper) return res.writeHead(503).end()
    void source.clipper.proxy(req, res).catch(() => { if (!res.headersSent) res.writeHead(502); res.end() })
    return
  }
  if (!path.startsWith('/api/dd/live/')) return publicMiddleware(req,res,next)
  const session = workbenchSession(req, workbenchKey)
  // The sidecar redeems a one-shot ticket in the active workbench engine.
  // Without this split an unauthenticated read sees the unrelated public engine.
  const handoff = path.startsWith('/api/dd/live/handoff/')
  if (handoff) {
    const native = path.endsWith('/claim') || path.endsWith('/ack')
    if (session !== (native ? 'public' : 'verified')) return res.writeHead(403).end()
  } else if (session === 'public') return publicMiddleware(req,res,next)
  if (session === 'invalid') {
    res.writeHead(403, {'Content-Type':'application/json', 'Cache-Control':'no-store'})
    res.end(JSON.stringify({error:'桌面工作台凭据已失效，请重新打开窗口'}))
    return
  }
  if (!source) {res.writeHead(503);res.end();return}
  if ((source.mode === 'verifying' || source.mode === 'expired')
      && /^\/api\/dd\/live\/(?:directory|search|channels|avatars|watch|statuses)$/.test(path)) {
    res.writeHead(source.mode === 'expired' ? 401 : 503, {'Content-Type':'application/json', 'Cache-Control':'no-store'})
    res.end(JSON.stringify({authMode:source.mode, error:source.mode === 'expired' ? 'B 站登录已失效' : '正在核对 B 站账号'}))
    return
  }
  if (path === '/api/dd/live/retry') {
    const room = new URL(req.url, 'http://127.0.0.1').searchParams.get('room')
    const token = req.headers['x-dd-retry']
    if (req.method !== 'POST' || typeof token !== 'string') return res.writeHead(400).end()
    return res.writeHead(source.retry?.(room, token) ? 204 : 409).end()
  }
  privateResponses.add(res)
  res.once('close', () => privateResponses.delete(res))
  source.middleware(req,res,next)
}
const asr = configuredAsrGateway()
const server = createServer((request, response) => {
  const origin = 'http://' + host + ':' + server.address()?.port
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  if (request.headers.host !== origin.slice(7) || (request.headers.origin && request.headers.origin !== origin)
    || request.headers['sec-fetch-site'] === 'cross-site') return response.writeHead(403).end()
  if (!request.url?.startsWith('/') || request.url.startsWith('//')) return response.writeHead(400).end()
  let path
  try { path = new URL(request.url, origin).pathname }
  catch { return response.writeHead(400).end() }
  asr.middleware(request, response, () => middleware(request, response, () => {
    if (!['GET', 'HEAD'].includes(request.method)) return response.writeHead(405, { Allow:'GET, HEAD' }).end()
    const file = assets.get(path)
    if (!file) return response.writeHead(404).end()
    void (async () => {
      const { size } = await stat(file)
      response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' ipc: http: https: blob: ws://127.0.0.1:*; media-src 'self' http: https: blob:; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
      response.writeHead(200, { 'Content-Type':mime[extname(file)] ?? 'application/octet-stream', 'Content-Length':size, 'Cache-Control':'no-cache' })
      if (request.method === 'HEAD') return response.end()
      await pipeline(createReadStream(file), response)
    })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end() })
  }))
})
const detachAsr = asr.attach(server)
server.requestTimeout = 15_000
server.headersTimeout = 10_000
const ready = once(server, 'listening')
server.listen(port, host)
await ready
process.stdout.write('OPENVUP_DD_READY http://' + host + ':' + server.address().port + '\n')
process.stdin.resume()
function close() {
  source?.clipper?.close()
  source?.controller.abort()
  control.close()
  detachAsr()
  decoder?.close()
  server.close()
  server.closeAllConnections()
}
process.stdin.once('end', close)
process.once('SIGTERM', close)
process.once('SIGINT', close)

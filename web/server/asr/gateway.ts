import type { EventEmitter } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { Plugin } from 'vite'
import { configuredProviders, overloaded, pcmBytesPerSecond, unavailable, type AsrProvider, type Problem } from './providers.ts'

const catalogPath = '/api/dd/asr/providers'
const streamPath = '/api/dd/asr/stream'
const maxFrameBytes = pcmBytesPerSecond / 5
const lostAudio: Problem = { code: 'audio_idle', message: '暂时没有收到房间音频。', retryable: true }
const invalidAudio: Problem = { code: 'audio_invalid', message: '房间音频格式无效。', retryable: false }
const invalidProvider: Problem = { code: 'provider_unavailable', message: '语音识别服务尚未配置。', retryable: false }
const atCapacity: Problem = { code: 'gateway_busy', message: '同时识别的房间已达上限。', retryable: true }

function requestUrl(request: IncomingMessage) {
  if (!request.url?.startsWith('/') || request.url.startsWith('//')) return
  try { return new URL(request.url, 'http://dd.invalid') } catch { return }
}

function permitted(request: IncomingMessage, origins: Set<string>) {
  const { host, origin } = request.headers
  if (!host || !origin || request.headers['sec-fetch-site'] === 'cross-site') return false
  try {
    const url = new URL(origin)
    if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) return false
    if (origins.has(origin)) return true
    return url.host === host && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && (request.socket.remoteAddress === '::1' || request.socket.remoteAddress === '127.0.0.1'
        || request.socket.remoteAddress === '::ffff:127.0.0.1')
  } catch { return false }
}

function rawPcm(data: RawData) {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

export function createAsrGateway(providers: AsrProvider[], {
  maxStreams = 8,
  allowedOrigins = [] as string[],
  defaultProvider,
}: { maxStreams?: number; allowedOrigins?: string[]; defaultProvider?: string } = {}) {
  const byId = new Map<string, AsrProvider>(providers.map(provider => [provider.info.id, provider]))
  const origins = new Set(allowedOrigins)
  const catalog = JSON.stringify({ providers: providers.map(provider => provider.info),
    defaultProvider: byId.has(defaultProvider ?? '') ? defaultProvider : providers[0]?.info.id ?? null, maxStreams })
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxFrameBytes, perMessageDeflate: false })
  const sessions = new Map<WebSocket, () => void>()

  function serve(ws: WebSocket, query: URLSearchParams) {
    let stream: ReturnType<AsrProvider['open']> | undefined
    let ready = false
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let availableBytes = pcmBytesPerSecond
    let lastRefill = performance.now()

    function stop() {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      sessions.delete(ws)
      stream?.close()
    }
    function send(event: unknown) {
      if (ws.readyState !== WebSocket.OPEN) return
      ws.send(JSON.stringify(event))
    }
    function fail(problem: Problem) {
      if (stopped) return
      send({ type: 'error', ...problem })
      stop()
      ws.close(problem.retryable ? 1013 : 1008)
      const timeout = setTimeout(() => ws.terminate(), 500)
      timeout.unref()
      ws.once('close', () => clearTimeout(timeout))
    }
    function idleAfter(ms: number, problem: Problem) {
      clearTimeout(timer)
      timer = setTimeout(() => fail(problem), ms)
      timer.unref()
    }

    ws.once('close', stop)
    ws.on('error', stop)
    const provider = byId.get(query.get('provider') ?? '')
    const fillers = query.get('fillers') ?? 'clean'
    if (!provider) { fail(invalidProvider); return }
    if (fillers !== 'keep' && fillers !== 'clean') { fail(invalidAudio); return }
    if (sessions.size >= maxStreams) { fail(atCapacity); return }
    sessions.set(ws, stop)
    idleAfter(8500, unavailable)

    ws.on('message', (raw, binary) => {
      if (!ready || !binary) { fail(invalidAudio); return }
      const pcm = rawPcm(raw)
      if (pcm.length < 2 || pcm.length > maxFrameBytes || pcm.length % 2) { fail(invalidAudio); return }
      const now = performance.now()
      availableBytes = Math.min(pcmBytesPerSecond, availableBytes + (now - lastRefill) * pcmBytesPerSecond / 1000)
      lastRefill = now
      if (availableBytes < pcm.length) { fail(invalidAudio); return }
      availableBytes -= pcm.length
      idleAfter(12_000, lostAudio)
      try { stream?.push(pcm) } catch { fail(unavailable) }
    })

    try {
      stream = provider.open(fillers === 'keep', {
        ready() {
          if (stopped || ready) return
          ready = true
          idleAfter(12_000, lostAudio)
          send({ type: 'ready' })
        },
        caption(caption) {
          if (stopped) return
          if (ws.bufferedAmount > 64 * 1024) { fail(overloaded); return }
          send({ type: 'caption', ...caption, text: caption.text.slice(0, 2000) })
        },
        fail,
      })
      if (stopped) stream.close()
    } catch { fail(unavailable) }
  }

  return {
    middleware(request: IncomingMessage, response: ServerResponse, next: () => void) {
      const path = requestUrl(request)?.pathname
      if (path !== catalogPath && path !== streamPath) { next(); return }
      if (request.method !== 'GET') { response.writeHead(405, { Allow: 'GET' }).end(); return }
      if (path === streamPath) { response.writeHead(426, { Upgrade: 'websocket' }).end(); return }
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(catalog)
    },
    attach(server: EventEmitter) {
      const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        const url = requestUrl(request)
        if (url?.pathname !== streamPath) return
        if (!permitted(request, origins)) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return
        }
        wss.handleUpgrade(request, socket, head, ws => serve(ws, url.searchParams))
      }
      let attached = true
      const detach = () => {
        if (!attached) return
        attached = false
        server.off('close', detach)
        server.off('upgrade', upgrade)
        for (const stop of sessions.values()) stop()
        for (const ws of wss.clients) ws.terminate()
        wss.close()
      }
      server.on('upgrade', upgrade)
      server.once('close', detach)
      return detach
    },
  }
}

export function configuredAsrGateway() {
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  try { process.loadEnvFile(join(configDir, 'openvup-dd', 'asr.env')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('DD ASR: unable to read the local provider configuration')
  }
  const env = process.env
  const streams = Number(env.DD_ASR_MAX_STREAMS ?? 8)
  return createAsrGateway(configuredProviders(env), {
    maxStreams: Number.isInteger(streams) && streams >= 1 && streams <= 32 ? streams : 8,
    allowedOrigins: env.DD_ASR_ALLOWED_ORIGINS?.split(',').map(value => value.trim()),
    defaultProvider: env.DD_ASR_DEFAULT_PROVIDER,
  })
}

export function asrGateway(): Plugin {
  let close: (() => void) | undefined
  return {
    name: 'dd-asr-gateway',
    configureServer(server) {
      if (!server.httpServer) return
      const gateway = configuredAsrGateway()
      server.middlewares.use(gateway.middleware)
      close = gateway.attach(server.httpServer)
    },
    configurePreviewServer(server) {
      const gateway = configuredAsrGateway()
      server.middlewares.use(gateway.middleware)
      gateway.attach(server.httpServer)
    },
    closeBundle() { close?.() },
  }
}

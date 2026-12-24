// The gateway admits watched rooms. Rust owns the bounded rings, recording and export.
// The HTTP boundary never accepts URLs or filenames for capture.
import { incomingJson } from './dd-account.ts'
import { DvrScheduler, parsePolicy, validPlayback, type Renew } from './dvr-scheduler.ts'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { LiveChannel } from '../src/live-danmaku.ts'
import type { DDEvent } from '../src/dd-events.ts'

type Input = {
  sourceId: string
  name: string
  sourceType: 'local' | 'hls' | 'bilibili'
  url: string
  roomId?: string
  qualityLabel?: string
}

export function clipPath(path: string) {
  return path.startsWith('/api/dd/dvr/') || path.startsWith('/api/dd/clips/')
}

function localInputs(): Input[] {
  if (!process.env.DD_CLIP_SOURCES) return []
  const list: Input[] = JSON.parse(readFileSync(process.env.DD_CLIP_SOURCES, 'utf8'))
  if (
    !Array.isArray(list) ||
    list.length > 16 ||
    list.some((s) => !s?.sourceId || !s.name || !s.url || !['local', 'hls'].includes(s.sourceType))
  )
    throw Error('Invalid local DVR configuration')
  return list
}

function tool(name: string) {
  const override = process.env['DD_' + name.toUpperCase()]
  if (override) return override
  if (process.platform === 'darwin') {
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return name
}

export function createClipper(desktop = false) {
  const binary = process.env.DD_CLIPPER_BIN || (desktop ? process.env.OPENVUP_DD_CORE_EXE : undefined)
  if (!binary || process.env.DD_CLIPPER === '0' || (!desktop && process.env.DD_REQUIRE_LOGIN === '1')) return
  let fixed: Input[]
  try {
    fixed = localInputs()
  } catch {
    console.warn('DD: 无法读取快切来源配置')
    return
  }
  const token = randomBytes(32).toString('hex')
  const output =
    process.env.DD_CLIP_OUTPUT || join(homedir(), process.platform === 'darwin' ? 'Movies' : 'Videos', 'OpenVUP DD')
  const worker = spawn(binary, process.env.DD_CLIPPER_BIN ? [] : ['--dd-clipper'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      TMPDIR: process.env.TMPDIR,
      HOME: homedir(),
      DD_CLIP_TOKEN: token,
      DD_CLIP_EVENTS: '1',
      DD_CLIP_OUTPUT: output,
      DD_CLIP_LIBRARY: desktop ? process.env.OPENVUP_DD_DATA : undefined,
      DD_FFMPEG: tool('ffmpeg'),
      DD_FFPROBE: tool('ffprobe'),
    },
  })
  let closed = false
  let port = 0
  let pending: { roomId: string; at: number; text: string }[] = []
  let previous = ''
  const catalog = new Map<string, Input>()
  const viewers = new Map<AbortSignal, string[]>()
  const scheduler = new DvrScheduler()
  let renew: Renew | undefined
  const refreshing = new Set<string>()
  const seen = new Set<string>()
  const requests = new Set<ReturnType<typeof request>>()
  const send = (payload: object) => {
    if (closed || !worker.stdin.writable || worker.stdin.writableLength > 512 * 1024) return false
    worker.stdin.write(JSON.stringify(payload) + '\n')
    return true
  }
  const reconcile = () => {
    if (closed) return
    const ids = scheduler.select([...viewers.values()].flat(), (id) => catalog.has(id), fixed.length)
    const sources = [...fixed, ...ids.map((id) => catalog.get(id)!)]
    const payload = {
      type: 'sources',
      sources,
      preferRelay: true,
      maxSources: [4, 8, 16].find((n) => n >= Math.max(scheduler.policy.maxSources, fixed.length)),
      budgetGiB: scheduler.policy.budgetGiB,
    }
    const signature = JSON.stringify(payload)
    if (signature !== previous && send(payload)) previous = signature
  }
  async function refresh(id: string) {
    const old = catalog.get(id)
    if (!old || !renew || refreshing.has(id) || closed) return
    refreshing.add(id)
    try {
      const url = await renew(id, new URL(old.url).hostname)
      if (!closed && old === catalog.get(id) && url && validPlayback(url)) {
        catalog.set(id, { ...old, url })
        reconcile()
      }
    } catch {
      /* The worker retries independently. */
    } finally {
      refreshing.delete(id)
    }
  }
  const tick = setInterval(reconcile, 5000).unref()
  const flush = setInterval(() => {
    if (pending.length) {
      send({ type: 'comments', comments: pending })
      pending = []
    }
  }, 250).unref()
  function close() {
    if (closed) return
    closed = true
    clearInterval(flush)
    clearInterval(tick)
    for (const req of requests) req.destroy()
    worker.stdin.end()
    const timer = setTimeout(() => worker.kill(), 3000).unref()
    worker.once('exit', () => clearTimeout(timer))
  }
  worker.stdin.on('error', close)
  worker.stdin.on('drain', reconcile)
  worker.once('error', close)
  worker.once('exit', close)
  const ready = new Promise<void>((resolve) => {
    worker.once('error', () => resolve())
    worker.once('exit', () => resolve())
    createInterface({ input: worker.stdout }).on('line', (line) => {
      if (port) {
        try {
          const { room, state } = JSON.parse(line)
          if (!scheduler.selected.has(room) || !['failed', 'direct', 'shared', 'fallback'].includes(state)) return
          scheduler.report(room, state)
          if (state === 'failed') {
            void refresh(room)
            reconcile()
          }
        } catch {
          /* Ignore malformed diagnostic lines. */
        }
        return
      }
      if (/^[1-9]\d{0,4}$/.test(line)) port = Number(line)
      resolve()
    })
    setTimeout(() => resolve(), 4000).unref()
  })
  reconcile()
  return {
    close,
    onRenew(fn: Renew) {
      renew = fn
    },
    channels(channels: LiveChannel[]) {
      if (closed) return
      for (const room of channels) {
        if (room.live === false) catalog.delete(room.id)
        if (!room.playback || !room.live) continue
        if (!validPlayback(room.playback)) continue
        catalog.set(room.id, {
          sourceId: 'bili-' + room.id,
          sourceType: 'bilibili',
          name: room.name,
          roomId: room.id,
          url: room.playback,
          qualityLabel: room.currentQn ? 'QN ' + room.currentQn : undefined,
        })
        if (catalog.size > 256) catalog.delete(catalog.keys().next().value!)
      }
      reconcile()
    },
    watch(ids: string[], signal: AbortSignal) {
      if (closed || signal.aborted) return
      viewers.set(signal, ids)
      reconcile()
      signal.addEventListener(
        'abort',
        () => {
          // Engine reconnects briefly overlap; preserve the ring across that gap.
          setTimeout(() => {
            viewers.delete(signal)
            reconcile()
          }, 3000).unref()
        },
        { once: true },
      )
    },
    comments(events: DDEvent[]) {
      if (closed || !scheduler.selected.size) return
      for (const ev of events) {
        if (pending.length >= 256) break
        if (ev.kind !== 'danmaku' || !scheduler.selected.has(ev.roomId) || seen.has(ev.id)) continue
        seen.add(ev.id)
        if (seen.size > 5000) seen.delete(seen.values().next().value!)
        pending.push({ roomId: ev.roomId, at: ev.occurredAt, text: ev.text.slice(0, 200) })
      }
    },
    async proxy(req: IncomingMessage, res: ServerResponse) {
      const host = req.headers.host ?? ''
      const site = req.headers['sec-fetch-site']
      if (
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
        !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host) ||
        (req.headers.origin && !['http://' + host, 'https://' + host].includes(req.headers.origin)) ||
        (site && !['same-origin', 'none'].includes(site))
      )
        return res.writeHead(403).end()
      const url = new URL(req.url || '/', 'http://localhost')
      if (!clipPath(url.pathname)) return res.writeHead(404).end()
      if (!['GET', 'HEAD', 'POST', 'DELETE'].includes(req.method || '')) return res.writeHead(405).end()
      const fragment = /^\/api\/dd\/dvr\/fragment\/([1-9]\d{0,11})\/[a-f0-9]{32}\/\d{1,12}$/.exec(url.pathname)
      if (fragment) {
        if (req.method !== 'POST' || req.headers['content-type'] !== 'application/octet-stream')
          return res.writeHead(415).end()
        if (!scheduler.selected.has(fragment[1])) return res.writeHead(404).end()
        if (!(Number(req.headers['content-length']) <= 12 * 1024 * 1024)) return res.writeHead(413).end()
      } else if (
        url.pathname.startsWith('/api/dd/dvr/fragment') ||
        (req.method === 'POST' && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
      ) {
        return res.writeHead(415).end()
      }
      await ready
      if (closed || !port || res.destroyed) return res.writeHead(503).end()
      if (url.pathname === '/api/dd/dvr/policy') {
        if (req.method !== 'POST') return res.writeHead(405).end()
        const policy = parsePolicy(await incomingJson(req, 4096).catch(() => ({})))
        if (!policy) return res.writeHead(400).end()
        scheduler.policy = policy
        reconcile()
        return res
          .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify(scheduler.snapshot()))
      }
      const upstream = request(
        {
          hostname: '127.0.0.1',
          port,
          path: url.pathname + url.search,
          method: req.method,
          headers: {
            'x-dd-clipper': token,
            'content-type': fragment ? 'application/octet-stream' : 'application/json',
          },
        },
        (response) => {
          if (res.destroyed) {
            response.destroy()
            return
          }
          res.writeHead(response.statusCode || 502, response.headers)
          res.flushHeaders()
          response.on('error', () => res.destroy())
          response.pipe(res)
        },
      )
      if (req.method === 'GET' && req.headers.range && url.pathname.startsWith('/api/dd/clips/files/')) {
        upstream.setHeader('range', req.headers.range)
      }
      requests.add(upstream)
      res.once('close', () => {
        requests.delete(upstream)
        upstream.destroy()
      })
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
      req.pipe(upstream)
    },
  }
}
export type Clipper = NonNullable<ReturnType<typeof createClipper>>

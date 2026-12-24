import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { incomingJson } from './dd-account.ts'
import type { DDEventEngine } from './dd-event-engine.ts'
import { roomIdPattern } from '../src/live-danmaku.ts'

type Target = { roomId: string; at: number; seq?: number; roomSessionId?: string }
type Entry = { target: Target; expires: number; status: string; allowed?: string }
const path = '/api/dd/live/handoff/'
const validKeys = (body: Record<string, unknown>, keys: string[]) =>
  Object.keys(body).every(key => keys.includes(key))

function parseTarget(body: Record<string, unknown>): Target | undefined {
  const { roomId, at, seq, roomSessionId } = body
  if (!validKeys(body, ['roomId', 'at', 'seq', 'roomSessionId'])
    || typeof roomId !== 'string' || !roomIdPattern.test(roomId)
    || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 1e12 || at >= 1e13) return
  if (seq === undefined && roomSessionId === undefined) return { roomId, at }
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1
    || typeof roomSessionId !== 'string' || !roomSessionId.startsWith(roomId + ':s')
    || !/^[1-9]\d{0,15}$/.test(roomSessionId.slice(roomId.length + 2))) return
  return { roomId, at, seq, roomSessionId }
}

// Scope each ticket to one live engine. Resolve on claim so a retraction received
// during cold startup is applied. Never pass seq to the engine (it overrides roomId).
export function createHandoff(engine: DDEventEngine, lifetime?: AbortSignal, port = 5341) {
  const host = `127.0.0.1:${port}`
  const records = new Map<string, Entry>()
  lifetime?.addEventListener('abort', () => records.clear(), { once: true })
  return async (req: IncomingMessage, res: ServerResponse, operation: string) => {
    const reply = (code: number, value: unknown = {error:'交接请求不可用'}) => {
      res.writeHead(code, {'Content-Type':'application/json', 'Cache-Control':'no-store',
        'Cross-Origin-Resource-Policy':'same-origin'})
      res.end(JSON.stringify(value))
    }
    const { headers, socket } = req
    if (lifetime?.aborted || req.url !== path + operation || headers.host !== host
      || socket.localPort !== port || socket.remoteAddress !== '127.0.0.1') return reply(403)
    if (req.method !== 'POST') return reply(405)
    if (!/^application\/json(?:;|$)/i.test(headers['content-type'] ?? '')) return reply(415)
    if (operation === 'claim' || operation === 'ack') {
      if (headers.origin !== undefined || headers.referer !== undefined || headers.cookie !== undefined
        || headers['sec-fetch-site'] !== undefined || headers['x-openvup-handoff'] !== '1') return reply(403)
    } else if (operation === 'create' || operation === 'status') {
      if (headers.origin !== 'http://' + host) return reply(403)
    } else return reply(404)
    const body = await incomingJson(req, 1024).catch(() => null)
    if (!body || lifetime?.aborted) return reply(400)
    const now = Date.now()
    for (const [key, record] of records) if (record.expires <= now) records.delete(key)
    if (operation === 'create') {
      const target = parseTarget(body)
      if (!target) return reply(400)
      if (records.size >= 64) return reply(429)
      const ticket = randomBytes(16).toString('hex')
      records.set(ticket, { target, expires: now + 60_000, status: 'pending' })
      return reply(200, { ticket })
    }
    const ticket = body.ticket
    if (typeof ticket !== 'string' || !/^[0-9a-f]{32}$/.test(ticket)
      || !validKeys(body, operation === 'ack' ? ['ticket','status'] : ['ticket'])) return reply(400)
    const record = records.get(ticket)
    if (operation === 'status') return reply(200, { status: record?.status ?? 'expired' })
    if (!record) return reply(410)
    if (operation === 'ack') {
      if (record.status !== 'claimed' || typeof body.status !== 'string'
        || (body.status !== 'failed' && body.status !== record.allowed)) return reply(409)
      record.status = body.status
      return reply(200, { ok: true })
    }
    if (record.status !== 'pending') return reply(409)
    const { roomId, at, seq, roomSessionId } = record.target
    const context = engine.getContextWindow({ roomId, at, windowMs: 300_000 })
    const items = context.items
      .filter(e => e.roomId === roomId && (!roomSessionId || e.roomSessionId === roomSessionId))
      .map(e => ({
        seq: e.seq, roomId, roomSessionId: e.roomSessionId, occurredAt: e.occurredAt, kind: e.kind,
        ...(e.retracted ? { text:'', retracted:true } : {
          text:e.text, sender:e.sender, senderUid:e.senderUid, giftName:e.giftName, quantity:e.quantity,
        }),
      }))
    const targetSeq = items.find(e => e.seq === seq && e.occurredAt === at && !('retracted' in e))?.seq ?? null
    const result = { ...context, items, targetSeq }
    if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024) {
      record.status = 'failed'
      return reply(413)
    }
    record.status = 'claimed'
    record.allowed = targetSeq ? 'exact' : items.length ? 'nearby' : 'empty'
    return reply(200, result)
  }
}

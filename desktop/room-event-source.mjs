// Each instance is scoped to one native account generation and one workbench cookie.
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { UpstreamError, subscribeRoom } from '../web/server/bilibili.ts'
import { createRoomPool } from '../web/server/room-subscriptions.ts'

export function workbenchSession(request, key) {
  const parts = (request.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith('dd_workbench='))
  if (!parts.length) return 'public'
  if (!key || parts.length !== 1) return 'invalid'
  const actual = Buffer.from(parts[0].slice('dd_workbench='.length))
  const expected = Buffer.from(key)
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? 'verified' : 'invalid'
}

function checkTicket(ticket) {
  if (!ticket || !Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= Date.now() || ticket.expiresAt > Date.now()+300_000
    || typeof ticket.ua !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(ticket.ua)
    || typeof ticket.url !== 'string' || !/^wss:\/\/(?:[a-z0-9-]+\.)+chat\.bilibili\.com:(?:443|2245)\/sub$/.test(ticket.url)) return false
  const a = ticket.auth
  return a && Number.isSafeInteger(a.uid) && a.uid > 0 && Number.isSafeInteger(a.roomid) && a.roomid > 0 && a.roomid < 1e12
    && a.protover === 3 && a.platform === 'web' && a.type === 2
    && typeof a.buvid === 'string' && /^[\w-]{1,256}$/.test(a.buvid)
    && typeof a.key === 'string' && /^[\x21-\x7e]{1,8192}$/.test(a.key)
}

const ticketErrors = new Map([
  ['expired', 'B 站登录已失效，请重新授权'],
  ['challenge', 'B 站可能需要验证，请前往确认后重试'],
  ['denied', '请求被拒绝，请核对房间权限后重试'],
  ['room-denied', 'B 站暂未接受该房间的登录请求'],
  ['limited', '请求受限，稍后重试'],
  ['unavailable', '暂时无法获取登录票'],
  ['unknown', '登录票状态未知'],
])

// Generation-scoped cooldown shared with room data when the identity check
// itself is throttled. No queue timeout runs while a request is cooling down.
export function createRoomCooldown() {
  let tickets = 0, identity = 0, blocked
  return {
    get blocked() { return blocked },
    resume() {
      if (blocked !== 'expired') blocked = undefined
    },
    observe(reply) {
      if (reply.error === 'expired' || (reply.scope === 'identity' && ['challenge', 'denied'].includes(reply.error))) {
        blocked = reply.error
      }
      const limited = reply.error === 'limited'
      if (!limited && !reply.retryAfterMs) return
      const ms = Number.isSafeInteger(reply.retryAfterMs) && reply.retryAfterMs > 0
        ? reply.retryAfterMs : 15_000
      const until = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + ms)
      if (reply.scope === 'identity') identity = Math.max(identity, until)
      else tickets = Math.max(tickets, until)
    },
    remaining(ticket = false) {
      return Math.max(0, (ticket ? Math.max(tickets, identity) : identity) - Date.now())
    },
  }
}

function ticketError(kind, wait, canonical) {
  const retry = ['limited','unavailable','unknown','room-denied'].includes(kind)
  const error = new UpstreamError(ticketErrors.get(kind), retry, kind === 'limited')
  error.manual = kind === 'challenge' || kind === 'denied'
  error.retryAfterMs = wait
  error.kind = kind
  error.canonical = canonical
  return error
}

let nextId = 0
export function createTicketBroker(send, cooldown = createRoomCooldown(), lifetime) {
  let active, wake
  const queue = new Set()
  function advance() {
    clearTimeout(wake)
    if (lifetime?.aborted || active || !queue.size) return
    if (cooldown.blocked) {
      const job = queue.values().next().value
      return job.finish(ticketError(cooldown.blocked, cooldown.remaining(true)))
    }
    const wait = cooldown.remaining(true)
    if (wait) {
      wake = setTimeout(advance, Math.min(wait, 2_147_483_647))
      return
    }
    active = queue.values().next().value
    queue.delete(active)
    const job = active
    job.timer = setTimeout(() => {
      if (job !== active) return
      send({type:'cancel', id:job.id})
      job.finish(new UpstreamError('获取房间登录票超时', true))
    }, 65_000)
    send({type:'bind', id:job.id, generation:job.generation, room:job.room})
  }
  lifetime?.addEventListener('abort', () => {
    clearTimeout(wake)
    if (active) {
      send({type:'cancel', id:active.id})
      active.finish(lifetime.reason)
    }
    for (const job of queue) job.finish(lifetime.reason)
  }, { once: true })
  return {
    resume: cooldown.resume,
    limited() {
      cooldown.observe({ error: 'limited' })
      return cooldown.remaining(true)
    },
    request(room, generation, signal, onRequest) {
      lifetime?.throwIfAborted()
      signal.throwIfAborted()
      if (queue.size >= 32) return Promise.reject(new UpstreamError('登录取票队列已满', true))
      return new Promise((resolve, reject) => {
        const job = {id:++nextId, room, generation, finish(error, ticket) {
          clearTimeout(job.timer)
          signal.removeEventListener('abort', cancel)
          queue.delete(job)
          if (active === job) active = undefined
          if (error) reject(error)
          else resolve(ticket)
          // Let the awaiting room merge its aliases before issuing the next
          // bind. The queued canonical viewer may now share this very result.
          const resolved = ticket?.auth.roomid ?? error?.canonical
          if (resolved && String(resolved) !== room) queueMicrotask(advance)
          else advance()
        }}
        const cancel = () => {
          if (active === job) send({type:'cancel', id:job.id})
          job.finish(signal.reason)
        }
        onRequest?.(job.id, cooldown.remaining(true))
        signal.addEventListener('abort', cancel, {once:true})
        queue.add(job)
        advance()
      })
    },
    accept(reply) {
      if (!active || reply.id !== active.id || reply.generation !== active.generation || reply.room !== active.room) return
      if (checkTicket(reply.ticket) && !reply.error) return active.finish(null, reply.ticket)
      cooldown.observe(reply)
      const kind = ticketErrors.has(reply.error) ? reply.error : 'unknown'
      active.finish(ticketError(kind, cooldown.remaining(true), reply.canonical))
    },
  }
}

export function createAccountSubscriptions({generation, broker, lifetime, decode, open, prepare, read, observe}) {
  const active = new Map()
  const pool = createRoomPool((id, sink, signal) => {
    let canonical, requestId, started
    function trace(event, code, detail, delayMs, scalar) {
      observe?.({room:canonical ?? id, generation, event, code, detail, delayMs, scalar, id:requestId,
        elapsedMs:Date.now() - started, rooms:active.size})
    }
    const handle = {trace}
    active.set(signal, handle)
    signal.addEventListener('abort', () => {
      active.delete(signal)
      trace('release')
    }, {once:true})
    const transport = {
      open, read, observe:trace,
      limited: broker.limited,
      captureClose() {
        // A close event may follow error/abort after another ticket was issued.
        const room = canonical ?? id, start = started, attempt = requestId
        return code => observe?.({room, generation, event:'close', code, id:attempt,
          elapsedMs:Date.now() - start, rooms:active.size})
      },
      offerRetry(retry) {
        handle.retry = retry
        handle.retryId = retry && randomUUID()
        return handle.retryId
      },
      async binding() {
        const room = canonical ?? id
        started = Date.now()
        requestId = undefined
        let ticket
        try {
          ticket = await broker.request(room, generation, signal, (next, wait) => {
            requestId = next
            trace('request', undefined, canonical ? 'renew' : 'initial', wait)
          })
        } catch (error) {
          signal.throwIfAborted()
          trace('failure', undefined, error.kind ?? 'unknown')
          if (!canonical && typeof error.canonical === 'string' && /^[1-9]\d{0,11}$/.test(error.canonical)) {
            canonical = error.canonical
            pool.resolve(id, canonical, signal, error.retryable ? 'recoverable' : 'blocked')
          }
          throw error
        }
        signal.throwIfAborted()
        const real = String(ticket.auth.roomid)
        if (canonical && canonical !== real) throw new UpstreamError('真实房号已变化，请重新加入', false)
        canonical = real
        pool.resolve(id, real, signal)
        signal.throwIfAborted()
        trace('ticket')
        return ticket
      },
    }
    subscribeRoom(id, sink, signal, decode, transport)
    prepare?.()
  })
  lifetime.addEventListener('abort', pool.clear, {once:true})
  function subscribe(id, sink, viewer) {
    if (lifetime.aborted || viewer.aborted) return
    active.get(pool.signal(id))?.trace('reuse')
    pool.subscribe(id, sink, viewer)
  }
  subscribe.retry = (id, retryId) => {
    const handle = active.get(pool.signal(id))
    if (!handle?.retry || handle.retryId !== retryId || lifetime.aborted) return false
    handle.trace('manual')
    broker.resume?.()
    handle.retry()
    return true
  }
  return subscribe
}

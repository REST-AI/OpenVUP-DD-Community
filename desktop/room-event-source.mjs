// Each instance is scoped to one native account generation and one workbench cookie.
import { timingSafeEqual } from 'node:crypto'
import { UpstreamError, subscribeRoom } from '../web/server/bilibili.ts'
import { createRoomSubscriptions } from '../web/server/room-subscriptions.ts'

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

export function createTicketBroker(send) {
  let next = 0, active
  const queue = new Set()
  function advance() {
    if (active || !queue.size) return
    active = queue.values().next().value
    queue.delete(active)
    const job = active
    job.timer = setTimeout(() => {
      send({type:'cancel', id:job.id})
      job.finish(new UpstreamError('获取房间登录票超时', true))
    }, 65_000)
    send({type:'bind', id:job.id, generation:job.generation, room:job.room})
  }
  return {
    request(room, generation, signal) {
      signal.throwIfAborted()
      if (queue.size >= 32) return Promise.reject(new UpstreamError('登录取票队列已满', true))
      return new Promise((resolve, reject) => {
        const job = {id:++next, room, generation, finish(error, ticket) {
          clearTimeout(job.timer)
          signal.removeEventListener('abort', cancel)
          queue.delete(job)
          if (active === job) active = undefined
          if (error) reject(error)
          else resolve(ticket)
          advance()
        }}
        const cancel = () => {
          if (active === job) send({type:'cancel', id:job.id})
          job.finish(signal.reason)
        }
        signal.addEventListener('abort', cancel, {once:true})
        queue.add(job)
        advance()
      })
    },
    accept(reply) {
      if (!active || reply.id !== active.id || reply.generation !== active.generation || reply.room !== active.room) return
      if (checkTicket(reply.ticket)) active.finish(null, reply.ticket)
      else {
        const reason = {'room-denied':'B 站暂未接受该房间的登录请求', expired:'B 站登录已失效', limited:'B 站暂时限制登录取票', unavailable:'暂时无法获取登录票'}[reply.error]
        active.finish(new UpstreamError(reason ?? 'B 站没有提供此房间的登录票', reply.error === 'unavailable' || reply.error === 'room-denied'))
      }
    },
  }
}

// Resolve short IDs once per active subscription, then pool the actual socket by canonical room.
export function createAccountSubscriptions({generation, broker, lifetime, decode, open, prepare, read, observe}) {
  const discovering = new Map(), aliases = new Map(), initial = new Map()
  const rooms = new Set()
  const transport = {open, read, observe: (room, event, code) => observe?.({room, event, code, rooms:rooms.size, generation}), async binding(room, signal) {
    const cached = initial.get(room)
    initial.delete(room)
    if (cached && cached.expiresAt > Date.now()) return cached
    const ticket = await broker.request(room, generation, signal)
    if (String(ticket.auth.roomid) !== room) throw new UpstreamError('真实房号已变化，请重新加入', false)
    return ticket
  }}
  const share = createRoomSubscriptions((room, sink, signal) => {
    rooms.add(room)
    signal.addEventListener('abort', () => rooms.delete(room), {once:true})
    subscribeRoom(room, sink, AbortSignal.any([lifetime, signal]), decode, transport)
    prepare?.()
  })
  function resolveRoom(id, signal) {
    if (aliases.has(id)) return Promise.resolve(aliases.get(id))
    let discovery = discovering.get(id)
    if (!discovery) {
      const controller = new AbortController()
      const entry = {controller, refs:0}
      entry.promise = broker.request(id, generation, AbortSignal.any([controller.signal, lifetime])).then(ticket => {
        controller.signal.throwIfAborted()
        lifetime.throwIfAborted()
        const canonical = String(ticket.auth.roomid)
        // A simultaneous short/long ID lookup may resolve after the shared socket
        // consumed its first ticket. A rejected join must always request a new one.
        if (!aliases.has(canonical)) {
          if (initial.size >= 32) initial.delete(initial.keys().next().value)
          initial.set(canonical, ticket)
        }
        if (aliases.size >= 256) aliases.delete(aliases.keys().next().value)
        aliases.set(id, canonical)
        if (!aliases.has(canonical)) aliases.set(canonical, canonical)
        return canonical
      }).finally(() => { if (discovering.get(id) === entry) discovering.delete(id) })
      discovering.set(id, entry)
      discovery = entry
    }
    discovery.refs++
    const release = () => {
      if (--discovery.refs === 0 && discovering.get(id) === discovery) {
        discovering.delete(id)
        discovery.controller.abort()
      }
    }
    signal.addEventListener('abort', release, {once:true})
    return discovery.promise.finally(() => signal.removeEventListener('abort', release))
  }
  return (id, sink, viewer) => {
    const signal = AbortSignal.any([viewer, lifetime])
    if (signal.aborted) return
    let delay = 2000
    async function attach() {
      try {
        const room = await resolveRoom(id, signal)
        if (!signal.aborted) share(room, {...sink, state:update => sink.state({...update, roomId:id})}, signal)
      } catch (e) {
        if (signal.aborted) return
        const retry = e instanceof UpstreamError && e.retryable
        sink.state({roomId:id, phase:retry?'retrying':'unavailable', authMode:'verifying', reason:e.message})
        if (retry) {
          const cancel = () => clearTimeout(timer)
          const timer = setTimeout(() => { signal.removeEventListener('abort',cancel); void attach() }, delay)
          signal.addEventListener('abort',cancel,{once:true})
          delay = Math.min(60_000, delay*2)
        }
      }
    }
    sink.state({roomId:id,phase:'connecting',authMode:'verifying'})
    void attach()
  }
}

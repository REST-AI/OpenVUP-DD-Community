// Keep room HTTP reads separate from the admission-ticket queue so a large
// watch list cannot occupy the slot needed to reconnect a WebSocket.
import { UpstreamError } from '../web/server/bilibili.ts'

let nextId = 2 ** 40
const errors = {
  'room-denied': 'B 站暂未接受该房间的登录请求', expired: 'B 站登录已失效', limited: 'B 站暂时限制房间查询',
  rejected: 'B 站没有提供房间数据', unavailable: '暂时无法读取房间数据',
}

export function createAccountRoomApi(send, generation, lifetime, cooldown) {
  const pending = new Set()
  let batch, scheduled
  function schedule() {
    if (!scheduled && !batch && pending.size && !lifetime.aborted) scheduled = setImmediate(flush)
  }
  function complete(results, error) {
    const current = batch
    batch = undefined
    clearTimeout(current.timer)
    current.groups.forEach((jobs, index) => {
      const result = results?.[index]
      for (const job of jobs) {
        if (error) job.finish(error)
        else if (result && Object.hasOwn(result,'data')) job.finish(null, result.data)
        else job.finish(new UpstreamError(errors[result?.error] ?? errors.unavailable, result?.error === 'unavailable', result?.error === 'limited'))
      }
    })
    schedule()
  }
  function flush() {
    scheduled = undefined
    if (!pending.size || lifetime.aborted) return
    if (cooldown?.blocked || cooldown?.remaining()) {
      const reason = cooldown.blocked ? '请先在 B 站核对账号授权' : errors.limited
      for (const job of pending) job.finish(new UpstreamError(reason, false, !cooldown.blocked))
      pending.clear()
      return
    }
    const groups = new Map()
    // An SC visible at join can expire during a large watch-list refresh.
    const waiting = [...pending]
    waiting.sort((a,b) => Number(b.snapshot) - Number(a.snapshot))
    const limit = waiting.every(job => job.url.startsWith('https://api.live.bilibili.com/room/v1/Room/room_init?id=')) ? 16 : 8
    for (const job of waiting) {
      if (groups.size === limit && !groups.has(job.url)) continue
      if (!groups.has(job.url)) groups.set(job.url, new Set())
      groups.get(job.url).add(job)
      job.group = groups.get(job.url)
      pending.delete(job)
    }
    const id = ++nextId
    const timer = setTimeout(() => {
      send({type:'cancel', id})
      complete(undefined, new UpstreamError('房间查询超时', true))
    }, 45_000)
    batch = {id, groups:[...groups.values()], timer}
    send({type:'roomRead', id, generation, urls:[...groups.keys()]})
  }
  lifetime.addEventListener('abort', () => {
    clearImmediate(scheduled)
    for (const job of pending) job.finish(lifetime.reason)
    pending.clear()
    if (batch) {
      send({type:'cancel', id:batch.id})
      complete(undefined, lifetime.reason)
    }
  }, {once:true})
  return {
    async read(url, signal) {
      lifetime.throwIfAborted()
      signal?.throwIfAborted()
      if (pending.size >= 384) throw new UpstreamError('房间查询队列已满', true)
      return new Promise((resolve, reject) => {
        const job = {url, snapshot:url.startsWith('https://api.live.bilibili.com/av/v1/SuperChat/getMessageList?'), finish(error, data) {
          signal?.removeEventListener('abort', cancel)
          if (error) reject(error)
          else resolve(data)
        }}
        const cancel = () => {
          pending.delete(job)
          job.group?.delete(job)
          job.finish(signal.reason)
          if (batch && batch.groups.every(group => !group.size)) {
            send({type:'cancel',id:batch.id})
            complete(undefined, signal.reason)
          }
        }
        signal?.addEventListener('abort', cancel, {once:true})
        pending.add(job)
        schedule()
      })
    },
    accept(reply) {
      if (!batch || reply.id !== batch.id || reply.generation !== generation) return
      if (reply.scope === 'identity' || reply.error === 'expired') cooldown?.observe(reply)
      const results = reply.results
      if (Array.isArray(results) && results.length === batch.groups.length) complete(results)
      else complete(undefined, new UpstreamError(errors[reply.error] ?? errors.unavailable, reply.error === 'unavailable', reply.error === 'limited'))
    },
  }
}

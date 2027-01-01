import { subscribeRoom } from './bilibili.ts'
import { createRoomSessions } from './room-sessions.ts'
import type { LiveUpdate } from '../src/live-danmaku.ts'

type RoomSink = Parameters<typeof subscribeRoom>[1]
type Chat = Parameters<RoomSink['superChat']>[0]
type Subscription = {
  controller: AbortController
  canonical?: string
  awaitingAck?: boolean
  aliases: Set<string>
  delivery: Set<RoomSink>
  viewers: Map<RoomSink, { order: number; id: string; signal: AbortSignal; release: () => void }>
  eventViewers: Set<RoomSink>
  allEventViewers: Set<RoomSink>
  chats: Map<string, { chat: Chat; start?: number }>
  state?: LiveUpdate
  audience?: { count: number; cappedDisplay?: string }
}

export function createRoomSubscriptions(connect = subscribeRoom) {
  return createRoomPool(connect).subscribe
}

// Register before the first ticket. A provisional room owns its retry loop and
// viewers until room_init identifies it, even if the first request fails.
export function createRoomPool(connect: typeof subscribeRoom) {
  const rooms = new Map<string, Subscription>()
  const sessions = createRoomSessions()

  let sequence = 0

  // One SSE stream (or one event engine) can contain both aliases. Fan out
  // state per requested ID, but project the payload only once per consumer.
  function refreshDelivery(room: Subscription) {
    // A callback may synchronously detach or rebind a sink mid-delivery.
    room.delivery = new Set()
    room.eventViewers = new Set()
    room.allEventViewers = new Set()
    const groups = new Set<object>()
    for (const sink of room.viewers.keys()) {
      if (sink.deliveryGroup) {
        if (groups.has(sink.deliveryGroup)) continue
        groups.add(sink.deliveryGroup)
      }
      room.delivery.add(sink)
      if (sink.event) {
        room.eventViewers.add(sink)
        if (sink.includeUnknown) room.allEventViewers.add(sink)
      }
    }
  }

  function attach(room: Subscription, id: string, sink: RoomSink, signal: AbortSignal, order = ++sequence) {
    const previous = room.viewers.get(sink)
    if (previous && (previous.order > order || previous.signal === signal)) return
    previous?.signal.removeEventListener('abort', previous.release)
    const release = () => {
      if (room.viewers.get(sink)?.release !== release) return
      room.viewers.delete(sink)
      refreshDelivery(room)
      if (!room.viewers.size) {
        for (const alias of room.aliases) rooms.delete(alias)
        room.controller.abort()
      }
    }
    room.viewers.set(sink, { order, id, signal, release })
    signal.addEventListener('abort', release, { once: true })
    refreshDelivery(room)
    if (room.state) sink.state({ ...room.state, roomId: id })
    if (previous || signal.aborted || !room.delivery.has(sink)) return
    if (room.audience) sink.audience?.(room.audience.count, room.audience.cappedDisplay)
    const now = Date.now()
    for (const { chat } of room.chats.values()) {
      if (chat.expiresAt && chat.expiresAt > now) sink.superChat(chat)
    }
  }

  function resolve(id: string, canonical: string, signal: AbortSignal,
    result: 'issued' | 'recoverable' | 'blocked' = 'issued') {
    const room = rooms.get(id)
    if (!room || room.controller.signal !== signal || signal.aborted) return
    const other = rooms.get(canonical)
    room.canonical = canonical
    room.awaitingAck = result === 'issued'
    room.aliases.add(canonical)
    if (!other || other === room) {
      rooms.set(canonical, room)
      return
    }
    // A queued renewal and an open socket awaiting OP8 both say connecting.
    // A new ticket supersedes a queue, a denial supersedes automatic retry,
    // and neither displaces a confirmed connection.
    const preferOther = other.state?.phase === 'joined' || other.state?.blocked
      || (result !== 'blocked' && other.awaitingAck)
      || (result === 'recoverable' && other.canonical)
    const [keep, drop] = preferOther ? [other, room] : [room, other]
    for (const key of drop.aliases) {
      keep.aliases.add(key)
      rooms.set(key, keep)
    }
    for (const [sink, viewer] of drop.viewers) {
      viewer.signal.removeEventListener('abort', viewer.release)
      if (!viewer.signal.aborted) attach(keep, viewer.id, sink, viewer.signal, viewer.order)
    }
    drop.viewers.clear()
    refreshDelivery(drop)
    drop.controller.abort()
  }

  function subscribe(id: string, sink: RoomSink, signal: AbortSignal) {
    if (signal.aborted) return
    const existing = rooms.get(id)
    if (existing) return attach(existing, id, sink, signal)
    const room: Subscription = {
      controller: new AbortController(), aliases: new Set([id]), viewers: new Map(), delivery: new Set(),
      eventViewers: new Set(), allEventViewers: new Set(), chats: new Map(),
    }
    rooms.set(id, room)
    attach(room, id, sink, signal)
    connect(id, {
      wantsEvents: () => room.allEventViewers.size ? 'all' : room.eventViewers.size > 0,
      event: event => {
        const audience = event.kind === 'unknown' ? room.allEventViewers : room.eventViewers
        for (const viewer of audience) if (room.viewers.has(viewer)) viewer.event!(event)
      },
      lifecycle: cmd => sessions.observe(room.canonical ?? id, cmd),
      gift: gift => {
        const sessionId = sessions.id(room.canonical ?? id)
        for (const viewer of room.delivery) if (room.viewers.has(viewer)) viewer.gift?.(gift, sessionId)
      },
      audience: (count, cappedDisplay) => {
        if (count === (room.audience?.count ?? null) && cappedDisplay === room.audience?.cappedDisplay) return
        room.audience = count === null ? undefined : { count, cappedDisplay }
        for (const viewer of room.delivery) if (room.viewers.has(viewer)) viewer.audience?.(count, cappedDisplay)
      },
      state: update => {
        room.awaitingAck = false
        if (update.phase !== 'joined') room.audience = undefined
        if (room.canonical) update = { ...update, canonicalId: room.canonical }
        room.state = update
        for (const [viewer, ref] of room.viewers) viewer.state({ ...update, roomId: ref.id })
      },
      message: comment => { for (const viewer of room.delivery) if (room.viewers.has(viewer)) viewer.message(comment) },
      hasSuperChat: id => room.chats.has(id),
      superChat: (chat, source) => {
        const previous = room.chats.get(chat.upstreamId)
        const now = Date.now()
        // Resolve start and deadline independently; a snapshot can correct either one.
        // The local receipt used for history ordering never becomes an upstream start.
        const snapshot = source === 'snapshot'
        const start = snapshot ? chat.occurredAt ?? previous?.start : previous?.start ?? chat.occurredAt
        const priorEnd = previous?.chat.expiresAt
        // An incomplete replay cannot reopen a card whose deadline has already passed.
        if (priorEnd !== undefined && priorEnd <= now && chat.expiresAt && chat.expiresAt > now && !chat.durationSec) return
        const end = snapshot ? chat.expiresAt ?? priorEnd : priorEnd ?? chat.expiresAt
        const first = previous?.chat
        const compatible = !first?.senderUid || !chat.senderUid || first.senderUid === chat.senderUid
        const enrich = compatible && first && (
          (!first.senderUid && chat.senderUid) || (!first.sender && chat.sender) ||
          (!first.avatar && chat.avatar) || (!first.medal && chat.medal)
        )
        if (previous && start === previous.start && end === priorEnd && !enrich) return
        const durationSec = start && end && end > start ? (end - start) / 1000 : undefined
        const current: Chat = {
          ...(previous?.chat ?? chat), occurredAt: start ?? previous?.chat.occurredAt ?? now, expiresAt: end,
          ...(enrich ? { senderUid:first.senderUid ?? chat.senderUid, sender:first.sender ?? chat.sender,
            avatar:first.avatar ?? chat.avatar, medal:first.medal ?? chat.medal } : {}),
          durationSec, timingUnavailable: end ? undefined : true, durationUnknown: end && !durationSec ? true : undefined,
        }
        room.chats.set(chat.upstreamId, { chat: current, start })
        if (room.chats.size > 128) room.chats.delete(room.chats.keys().next().value!)
        if (!previous && current.expiresAt && current.expiresAt <= now) return
        for (const viewer of room.delivery) if (room.viewers.has(viewer)) viewer.superChat(current)
      },
    }, room.controller.signal)
  }
  function clear() {
    for (const room of new Set(rooms.values())) {
      for (const ref of room.viewers.values()) {
        ref.signal.removeEventListener('abort', ref.release)
        ref.release()
      }
    }
  }
  return { subscribe, resolve, clear, signal: (id: string) => rooms.get(id)?.controller.signal }
}

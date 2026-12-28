import { subscribeRoom } from './bilibili.ts'
import { createRoomSessions } from './room-sessions.ts'
import type { LiveUpdate } from '../src/live-danmaku.ts'

type RoomSink = Parameters<typeof subscribeRoom>[1]
type Chat = Parameters<RoomSink['superChat']>[0]
type Subscription = {
  controller: AbortController
  viewers: Set<RoomSink>
  eventViewers: Set<RoomSink>
  allEventViewers: Set<RoomSink>
  chats: Map<string, { chat: Chat; start?: number }>
  state?: LiveUpdate
  audience?: { count: number; cappedDisplay?: string }
}

export function createRoomSubscriptions(connect = subscribeRoom) {
  const rooms = new Map<string, Subscription>()
  const sessions = createRoomSessions()
  return (id: string, sink: RoomSink, signal: AbortSignal) => {
    if (signal.aborted) return

    const existing = rooms.get(id)
    const room: Subscription = existing ?? {
      controller: new AbortController(), viewers: new Set(), eventViewers: new Set(),
      allEventViewers: new Set(), chats: new Map(),
    }
    room.viewers.add(sink)
    if (sink.event) {
      room.eventViewers.add(sink)
      if (sink.includeUnknown) room.allEventViewers.add(sink)
    }
    signal.addEventListener('abort', () => {
      room.viewers.delete(sink)
      room.eventViewers.delete(sink)
      room.allEventViewers.delete(sink)
      if (!room.viewers.size) {
        rooms.delete(id)
        room.controller.abort()
      }
    }, { once: true })

    if (existing) {
      if (room.state) sink.state(room.state)
      if (room.audience) sink.audience?.(room.audience.count, room.audience.cappedDisplay)
      const now = Date.now()
      for (const { chat } of room.chats.values()) {
        if (chat.expiresAt && chat.expiresAt > now) sink.superChat(chat)
      }
      return
    }

    rooms.set(id, room)
    connect(id, {
      wantsEvents: () => room.allEventViewers.size ? 'all' : room.eventViewers.size > 0,
      event: event => {
        const audience = event.kind === 'unknown' ? room.allEventViewers : room.eventViewers
        for (const viewer of audience) viewer.event!(event)
      },
      lifecycle: cmd => sessions.observe(id, cmd),
      gift: gift => {
        const sessionId = sessions.id(id)
        for (const viewer of room.viewers) viewer.gift?.(gift, sessionId)
      },
      audience: (count, cappedDisplay) => {
        if (count === (room.audience?.count ?? null) && cappedDisplay === room.audience?.cappedDisplay) return
        room.audience = count === null ? undefined : { count, cappedDisplay }
        for (const viewer of room.viewers) viewer.audience?.(count, cappedDisplay)
      },
      state: update => {
        if (update.phase !== 'joined') room.audience = undefined
        room.state = update
        for (const viewer of room.viewers) viewer.state(update)
      },
      message: comment => { for (const viewer of room.viewers) viewer.message(comment) },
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
        for (const viewer of room.viewers) viewer.superChat(current)
      },
    }, room.controller.signal)
  }
}

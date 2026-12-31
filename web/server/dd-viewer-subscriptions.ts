import type { DDEnergyBucket, DDEvent, DDTimelineMarker } from '../src/dd-events.ts'
import type { LiveUpdate } from '../src/live-danmaku.ts'
import type { subscribeRoom as connectRoom } from './bilibili.ts'
import type { readActiveSuperChats } from './bilibili-events.ts'

export type UpstreamSuperChat = ReturnType<typeof readActiveSuperChats>[number]

const RECONNECT_GRACE_MS = 12_000

type EngineSubscriber = {
  rooms: ReadonlySet<string>
  highlightUids: ReadonlySet<string>
  onEvents: (events: DDEvent[]) => void
  onEnergy: (bucket: DDEnergyBucket) => void
  onMarker: (action: 'upsert' | 'delete', marker: DDTimelineMarker | { id: string }) => void
  onRoomState: (update: LiveUpdate) => void
}

export function createViewerSubscriptions(
  ingestCommand: (room: string, payload: unknown, now: number, wireJSON?: string) => void,
  upsertSuperChat: (room: string, chat: UpstreamSuperChat) => void,
  addHighlightUids: (uids: Iterable<string>) => void,
) {
  const subscribers = new Set<EngineSubscriber>()

  const activeTaps = new Map<string, {
    refs: number
    controller: AbortController
    lastState?: LiveUpdate
    idleTimer?: ReturnType<typeof setTimeout>
  }>()

  function retainUpstreamRoom(
    roomId: string,
    subscribeUpstream: (id: string, sink: Parameters<typeof connectRoom>[1], signal: AbortSignal) => void,
  ): () => void {
    let tap = activeTaps.get(roomId)
    if (tap) {
      clearTimeout(tap.idleTimer)
      tap.idleTimer = undefined
      tap.refs += 1
    } else {
      const controller = new AbortController()
      const created = { refs: 1, controller, lastState: undefined as LiveUpdate | undefined }
      tap = created
      activeTaps.set(roomId, created)
      subscribeUpstream(roomId, {
        event: ({ payload, wireJSON }) => {
          ingestCommand(roomId, payload, Date.now(), wireJSON)
        },
        state: update => {
          created.lastState = update
          for (const sub of subscribers) {
            if (sub.rooms.has(roomId)) sub.onRoomState(update)
          }
        },
        message() {},
        superChat: chat => {
          upsertSuperChat(roomId, chat)
        },
      }, controller.signal)
    }

    let released = false
    return () => {
      if (released) return
      released = true
      const current = activeTaps.get(roomId)
      if (!current) return
      current.refs -= 1
      if (current.refs <= 0) {
        current.idleTimer = setTimeout(() => {
          activeTaps.delete(roomId)
          current.controller.abort()
        }, RECONNECT_GRACE_MS)
        current.idleTimer.unref()
      }
    }
  }

  function subscribeViewer(
    rooms: readonly string[],
    highlightUids: ReadonlySet<string>,
    subscribeUpstream: (id: string, sink: Parameters<typeof connectRoom>[1], signal: AbortSignal) => void,
    handlers: Omit<EngineSubscriber, 'rooms' | 'highlightUids'>,
    signal: AbortSignal,
  ) {
    if (signal.aborted) return
    addHighlightUids(highlightUids)
    const sub: EngineSubscriber = {
      rooms: new Set(rooms),
      highlightUids,
      ...handlers,
    }
    subscribers.add(sub)
    const releases: (() => void)[] = []
    const timers: ReturnType<typeof setTimeout>[] = []
    for (const [idx, roomId] of rooms.entries()) {
      const attach = () => {
        if (signal.aborted) return
        releases.push(retainUpstreamRoom(roomId, subscribeUpstream))
        const existingState = activeTaps.get(roomId)?.lastState
        if (existingState) sub.onRoomState(existingState)
      }
      if (idx < 4) attach()
      else timers.push(setTimeout(attach, (idx - 3) * 100))
    }

    signal.addEventListener('abort', () => {
      subscribers.delete(sub)
      for (const timer of timers) clearTimeout(timer)
      for (const release of releases) release()
    }, { once: true })
  }

  return { subscribers, subscribeViewer, hasTap: (id: string) => activeTaps.has(id), lastRoomState: (id: string) => activeTaps.get(id)?.lastState }
}

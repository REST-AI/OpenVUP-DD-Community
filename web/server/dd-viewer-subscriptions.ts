import type { DDEnergyBucket, DDEvent, DDTimelineMarker } from '../src/dd-events.ts'
import type { LiveUpdate } from '../src/live-danmaku.ts'
import type { subscribeRoom as connectRoom } from './bilibili.ts'
import { MAX_ROOMS_RETAINED } from './dd-event-stats.ts'
import type { readActiveSuperChats } from './bilibili-events.ts'

export type UpstreamSuperChat = ReturnType<typeof readActiveSuperChats>[number]

const RECONNECT_GRACE_MS = 12_000

type EngineSubscriber = {
  requested: ReadonlySet<string>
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
  lifetime?: AbortSignal,
) {
  // Keep only the routing key for retained history. An expired tap must not
  // lend joined status, a retry capability or a ticket to a new subscriber.
  const historyAliases = new Map<string, string>()
  const subscribers = new Set<EngineSubscriber>()
  const bindings = new WeakMap<object, { signal: AbortSignal; sub: EngineSubscriber; release: () => void }>()

  const activeTaps = new Map<string, {
    refs: number
    controller: AbortController
    lastState?: LiveUpdate
    idleTimer?: ReturnType<typeof setTimeout>
    dispose: () => void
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
      const dispose = () => {
        const current = activeTaps.get(roomId)
        if (current?.controller !== controller) return
        clearTimeout(current.idleTimer)
        activeTaps.delete(roomId)
        lifetime?.removeEventListener('abort', dispose)
        controller.abort()
      }
      const created = { refs: 1, controller, dispose, lastState: undefined as LiveUpdate | undefined }
      tap = created
      activeTaps.set(roomId, created)
      lifetime?.addEventListener('abort', dispose, { once: true })
      subscribeUpstream(roomId, {
        deliveryGroup: subscribers,
        event: ({ payload, wireJSON }) => {
          if (controller.signal.aborted) return
          ingestCommand(created.lastState?.canonicalId ?? roomId, payload, Date.now(), wireJSON)
        },
        state: update => {
          if (controller.signal.aborted) return
          if (update.canonicalId && update.canonicalId !== created.lastState?.canonicalId) {
            historyAliases.delete(roomId)
            if (update.canonicalId !== roomId) historyAliases.set(roomId, update.canonicalId)
            if (historyAliases.size > MAX_ROOMS_RETAINED) historyAliases.delete(historyAliases.keys().next().value!)
          }
          created.lastState = update
          for (const sub of subscribers) {
            if (sub.requested.has(roomId)) sub.onRoomState(update)
          }
        },
        message() {},
        superChat: chat => {
          if (controller.signal.aborted) return
          upsertSuperChat(created.lastState?.canonicalId ?? roomId, chat)
        },
      }, controller.signal)
    }

    let released = false
    return () => {
      if (released) return
      released = true
      const current = activeTaps.get(roomId)
      if (!current || current !== tap) return
      current.refs -= 1
      if (current.refs <= 0) {
        current.idleTimer = setTimeout(() => {
          if (current.refs || activeTaps.get(roomId) !== current) return
          current.dispose()
        }, RECONNECT_GRACE_MS)
        current.idleTimer.unref()
      }
    }
  }

  function subscribeViewer(
    rooms: readonly string[],
    highlightUids: ReadonlySet<string>,
    subscribeUpstream: (id: string, sink: Parameters<typeof connectRoom>[1], signal: AbortSignal) => void,
    handlers: Omit<EngineSubscriber, 'rooms' | 'requested' | 'highlightUids'>,
    signal: AbortSignal,
  ) {
    if (signal.aborted || lifetime?.aborted) return
    const requested = new Set(rooms)
    const previous = bindings.get(handlers)
    if (previous?.signal === signal && previous.sub.requested.size === requested.size
      && [...requested].every(id => previous.sub.requested.has(id))
      && previous.sub.highlightUids.size === highlightUids.size
      && [...highlightUids].every(uid => previous.sub.highlightUids.has(uid))) return
    previous?.release()
    addHighlightUids(highlightUids)
    const routes = new Map([...requested].map(id => [id, id]))
    const project = <T extends { roomId: string }>(item: T) => {
      const id = routes.get(item.roomId)
      return id && id !== item.roomId ? { ...item, roomId: id } : item
    }
    const targets = new Set(requested)
    const sub: EngineSubscriber = {
      requested, rooms: targets, highlightUids,
      onRoomState(update) {
        const real = update.canonicalId
        if (real && real !== update.roomId) {
          targets.delete(update.roomId)
          targets.add(real)
          if (!routes.has(real)) routes.set(real, update.roomId)
        }
        handlers.onRoomState(update)
      },
      onEvents: events => handlers.onEvents(events.map(project)),
      onEnergy: bucket => handlers.onEnergy(project(bucket)),
      onMarker: (action, item) => handlers.onMarker(action, 'roomId' in item ? project(item) : item),
    }
    subscribers.add(sub)
    const releases: (() => void)[] = []
    const timers: ReturnType<typeof setTimeout>[] = []
    function release() {
      if (!subscribers.delete(sub)) return
      bindings.delete(handlers)
      signal.removeEventListener('abort', release)
      lifetime?.removeEventListener('abort', release)
      for (const timer of timers) clearTimeout(timer)
      for (const stop of releases) stop()
    }
    bindings.set(handlers, { signal, sub, release })
    signal.addEventListener('abort', release, { once: true })
    lifetime?.addEventListener('abort', release, { once: true })
    for (const [idx, roomId] of [...requested].entries()) {
      if (!subscribers.has(sub)) break
      const attach = () => {
        if (!subscribers.has(sub)) return
        const existingState = activeTaps.get(roomId)?.lastState
        const stop = retainUpstreamRoom(roomId, subscribeUpstream)
        if (!subscribers.has(sub)) return stop()
        releases.push(stop)
        if (existingState) sub.onRoomState(existingState)
      }
      if (idx < 4) attach()
      else timers.push(setTimeout(attach, (idx - 3) * 100))
    }
  }

  return {
    subscribers, subscribeViewer,
    hasTap: (id: string) => activeTaps.has(id),
    lastRoomState: (id: string) => activeTaps.get(id)?.lastState,
    historyRoom: (id: string) => activeTaps.get(id)?.lastState?.canonicalId ?? historyAliases.get(id) ?? id,
  }
}

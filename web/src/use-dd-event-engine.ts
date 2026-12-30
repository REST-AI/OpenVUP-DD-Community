import { openUidStream, uidRequest, type UidStream } from './uid-transport.ts'
import { useUidBank } from './use-uid-bank.ts'
import { maxHighlightUids } from './danmaku-setup.ts'
import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from 'solid-js'
import {
  DDEventClientStore,
  emptyDDEventClientSnapshot,
  type DDEngineInitialPayload,
  type DDEngineReplayPayload,
  type DDEventClientSnapshot,
} from './dd-event-client-store.ts'
import type {
  DDEnergyBucket,
  DDEvent,
  DDEventKind,
  DDRoomStats,
  DDTimelineMarker,
  DDUidFootprint,
  DDValueTier,
} from './dd-events.ts'
import { liveApi, type LiveUpdate } from './live-danmaku.ts'
import { phaseLabel } from './live-feed-store.ts'

export type DDSearchResponse = {
  items: DDEvent[]
  totalMatched: number
  hasMore: boolean
  nextBeforeSeq?: number
}

export type DDContextResponse = {
  roomId: string
  anchorAt: number
  anchorSeq?: number
  windowStartAt: number
  windowEndAt: number
  items: DDEvent[]
}

export function useDDEventEngine(
  roomsKey: Accessor<string>,
  highlightUids: Accessor<readonly string[]>,
  enabled: Accessor<boolean>,
  identity: Accessor<string | undefined>,
) {
  const store = new DDEventClientStore()
  const [snapshot, setSnapshot] = createSignal<DDEventClientSnapshot>(emptyDDEventClientSnapshot())

  const unsubscribeStore = store.subscribe(() => {
    setSnapshot(store.getSnapshot())
  })
  onCleanup(unsubscribeStore)

  const uidBank = useUidBank(identity, highlightUids, (uid, signal) => loadUidFootprint(uid, signal, false))
  const highlightKey = createMemo(() => [...new Set(highlightUids())].slice(0, maxHighlightUids).sort().join(','))

  createEffect(
    () => ({
      key: roomsKey(),
      uids: highlightKey(),
      active: enabled(),
      owner: identity(),
    }),
    ({ key, uids, active, owner }) => {
      store.reset()
      if (!active || !key || !owner) return
      const ids = key.split(',').filter(Boolean)
      if (!ids.length) return

      let alive = true
      let source: UidStream | undefined
      let engineId: string | undefined
      let reconnectTimer: number | undefined
      let lastActivity = Date.now()

      const buildUrl = () => {
        const afterSeq = store.getSnapshot().latestSeq
        const params = new URLSearchParams({ rooms: key })
        if (afterSeq > 0) params.set('afterSeq', String(afterSeq))
        if (engineId) params.set('engineId', engineId)
        if (owner.startsWith('account:')) params.set('account', owner.slice('account:'.length))
        return `${liveApi}engine/stream?${params.toString()}`
      }

      const connect = () => {
        window.clearTimeout(reconnectTimer)
        reconnectTimer = undefined
        const current = openUidStream(buildUrl(), owner, uids)
        source = current
        lastActivity = Date.now()

        current.onopen = () => {
          if (!alive || source !== current) return
          lastActivity = Date.now()
          store.setConnectionState(true, false)
        }

        current.onerror = () => {
          if (!alive || source !== current) return
          current.close()
          store.setConnectionState(false, true)
          reconnectTimer = window.setTimeout(connect, 4000)
        }

        current.addEventListener('pulse', () => {
          if (alive && source === current) lastActivity = Date.now()
        })

        current.addEventListener('snapshot', event => {
          if (!alive || source !== current) return
          lastActivity = Date.now()
          try {
            const data = JSON.parse((event as MessageEvent).data) as DDEngineInitialPayload & { engineId?: string }
            if (engineId && data.engineId && engineId !== data.engineId) store.reset()
            engineId = data.engineId
            store.applySnapshot(data)
            uidBank.hydrate(store.getSnapshot().mergedEvents)
          } catch { /* Ignore malformed snapshot */ }
        })

        current.addEventListener('replay', event => {
          if (!alive || source !== current) return
          lastActivity = Date.now()
          try {
            const data = JSON.parse((event as MessageEvent).data) as DDEngineReplayPayload & { engineId?: string }
            engineId = data.engineId
            uidBank.hydrate(store.applyReplay(data))
          } catch { /* Ignore malformed replay */ }
        })

        current.addEventListener('events', event => {
          if (!alive || source !== current) return
          lastActivity = Date.now()
          try {
            const items = JSON.parse((event as MessageEvent).data) as DDEvent[]
            if (Array.isArray(items)) {
              uidBank.hydrate(store.applyLiveEvents(items))
            }
          } catch { /* Ignore malformed batch */ }
        })

        current.addEventListener('energy', event => {
          if (!alive || source !== current) return
          lastActivity = Date.now()
          try {
            const bucket = JSON.parse((event as MessageEvent).data) as DDEnergyBucket
            if (bucket && typeof bucket.roomId === 'string') store.applyEnergyBucket(bucket)
          } catch { /* Ignore malformed energy bucket */ }
        })

        current.addEventListener('marker', event => {
          if (!alive || source !== current) return
          lastActivity = Date.now()
          try {
            const payload = JSON.parse((event as MessageEvent).data) as {
              action: 'upsert' | 'delete'
              marker: DDTimelineMarker | { id: string }
            }
            if (payload && payload.marker) store.applyMarkerChange(payload.action, payload.marker)
          } catch { /* Ignore malformed marker event */ }
        })

        current.addEventListener('room', event => {
          if (!alive || source !== current) return
          try {
            const update = JSON.parse((event as MessageEvent).data) as LiveUpdate
            if (update && Object.hasOwn(phaseLabel, update.phase)) {
              lastActivity = Date.now()
              store.setRoomState(update)
            }
          } catch { /* Ignore malformed room status */ }
        })
      }

      const checkConnection = () => {
        store.pruneExpiredPulses()
        if (!alive || document.hidden || !navigator.onLine) return
        if (source && source.readyState !== EventSource.CLOSED && Date.now() - lastActivity < 45_000) return
        source?.close()
        store.setConnectionState(false, true)
        connect()
      }

      connect()
      const pulsePruner = window.setInterval(() => store.pruneExpiredPulses(), 2000)
      const heartbeat = window.setInterval(checkConnection, 15_000)
      document.addEventListener('visibilitychange', checkConnection)
      window.addEventListener('online', checkConnection)

      return () => {
        alive = false
        source?.close()
        window.clearTimeout(reconnectTimer)
        window.clearInterval(pulsePruner)
        window.clearInterval(heartbeat)
        document.removeEventListener('visibilitychange', checkConnection)
        window.removeEventListener('online', checkConnection)
      }
    },
  )

  async function readEngine<T>(path: string, error: string, signal?: AbortSignal, uids = ''): Promise<T> {
    const owner = identity()
    if (!owner) throw new Error(error)
    const request = uidRequest(liveApi + 'engine/' + path, owner, uids)
    const timeout = AbortSignal.timeout(12_000)
    const response = await fetch(request.url, {
      ...request.init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!response.ok) throw new Error(error)
    const result = await response.json() as T
    if (identity() !== owner) throw new Error('当前账号已切换')
    return result
  }

  async function searchEngine(params: {
    q?: string
    rooms?: readonly string[]
    tiers?: readonly DDValueTier[]
    kinds?: readonly DDEventKind[]
    minAmount?: number
    foldFreeGifts?: boolean
    uid?: string
    beforeSeq?: number
    limit?: number
    signal?: AbortSignal
  }): Promise<DDSearchResponse> {
    const query = new URLSearchParams()
    query.set('groupGifts', '1')
    if (params.foldFreeGifts) query.set('foldFreeGifts', '1')
    if (params.q?.trim()) query.set('q', params.q.trim())
    if (params.rooms?.length) query.set('rooms', params.rooms.join(','))
    if (params.tiers?.length) query.set('tiers', params.tiers.join(','))
    if (params.kinds?.length) query.set('kinds', params.kinds.join(','))
    if (params.minAmount !== undefined) query.set('minAmount', String(params.minAmount))
    if (params.uid) query.set('uid', params.uid)
    if (params.beforeSeq !== undefined) query.set('beforeSeq', String(params.beforeSeq))
    if (params.limit !== undefined) query.set('limit', String(params.limit))

    return readEngine<DDSearchResponse>(`search?${query}`, '检索直播间事件失败', params.signal, highlightKey())
  }

  async function loadContextWindow(params: {
    roomId: string
    at?: number
    seq?: number
    windowMs?: number
    signal?: AbortSignal
  }): Promise<DDContextResponse> {
    const query = new URLSearchParams({ roomId: params.roomId })
    if (params.at !== undefined) query.set('at', String(Math.trunc(params.at)))
    if (params.seq !== undefined) query.set('seq', String(params.seq))
    query.set('windowMs', String(params.windowMs ?? 30_000))

    return readEngine<DDContextResponse>(`context?${query}`, '读取时间轴上下文失败', params.signal, highlightKey())
  }

  async function loadRoomStats(roomId: string, signal?: AbortSignal): Promise<DDRoomStats | undefined> {
    const before = store.getSnapshot().roomStatsByRoom[roomId]
    const stats = await readEngine<DDRoomStats>(`room-stats?roomId=${encodeURIComponent(roomId)}`, '读取房间统计失败', signal)
    if (!signal?.aborted && stats?.roomId === roomId && store.getSnapshot().roomStatsByRoom[roomId] === before) {
      store.applyRoomStats(stats)
    }
    return stats
  }

  async function loadUidFootprint(uid: string, signal?: AbortSignal, includeHighlights = true): Promise<DDUidFootprint | undefined> {
    const data = await readEngine<{ found: boolean; footprint?: DDUidFootprint }>(
      `uid/${encodeURIComponent(uid)}`, '读取人员轨迹失败', signal, includeHighlights ? highlightKey() : '',
    )
    if (data.found === false) return undefined
    if (data.found !== true || data.footprint?.uid !== uid || !Array.isArray(data.footprint.names)
      || !Array.isArray(data.footprint.recentEvents)
      || data.footprint.recentEvents.some(e => !e || (e.senderUid !== undefined && e.senderUid !== uid))
      || (includeHighlights && !Array.isArray(data.footprint.rooms))) throw new Error('人员轨迹与查询不符')
    return data.footprint
  }

  async function createMarker(params: {
    roomId: string
    occurredAt?: number
    label?: string
    triggerSeq?: number
  }): Promise<DDTimelineMarker | undefined> {
    const owner = identity()
    if (!owner) return undefined
    const response = await fetch(`${liveApi}engine/markers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(owner.startsWith('account:') ? { 'X-DD-Account': owner.slice('account:'.length) } : {}),
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return undefined
    const body = await response.json() as { marker?: DDTimelineMarker }
    if (identity() !== owner) return undefined
    if (body.marker) store.applyMarkerChange('upsert', body.marker)
    return body.marker
  }

  async function deleteMarker(id: string): Promise<boolean> {
    const owner = identity()
    if (!owner) return false
    const response = await fetch(`${liveApi}engine/markers?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: owner.startsWith('account:') ? { 'X-DD-Account': owner.slice('account:'.length) } : undefined,
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok || !(await response.json() as { ok?: boolean }).ok || identity() !== owner) return false
    store.applyMarkerChange('delete', { id })
    return true
  }

  return {
    snapshot,
    uidBank,
    acknowledgePulse: (roomId: string) => store.acknowledgePulse(roomId),
    clearUnreadHighCount: () => store.clearUnreadHighCount(),
    searchEngine,
    loadContextWindow,
    loadRoomStats,
    loadUidFootprint,
    createMarker,
    deleteMarker,
  }
}

import {
  ddTierRank,
  pulseLifetimeMs,
  shouldTriggerRoomPulse,
  type DDEnergyBucket,
  type DDEvent,
  type DDRoomPulse,
  type DDRoomStats,
  type DDTimelineMarker,
} from './dd-events.ts'
import type { LiveUpdate } from './live-danmaku.ts'

type DDEngineRoomSnapshot = {
  energy: Record<string, DDEnergyBucket[]>
  markers: DDTimelineMarker[]
  states: Record<string, LiveUpdate>
  paidTotalsByRoom?: Record<string, number>
  countsByRoom?: Record<string, number>
  roomStats?: Record<string, DDRoomStats>
}

export type DDEngineInitialPayload = DDEngineRoomSnapshot & {
  latestSeq: number
  recentHighValue: DDEvent[]
  recentByRoom: Record<string, DDEvent[]>
}

export type DDEngineReplayPayload = Partial<DDEngineRoomSnapshot> & {
  latestSeq: number
  events: DDEvent[]
}

export type DDEventClientSnapshot = {
  latestSeq: number
  connected: boolean
  reconnecting: boolean
  recentHighValue: DDEvent[]
  eventsByRoom: Record<string, DDEvent[]>
  mergedEvents: DDEvent[]
  pulsesByRoom: Record<string, DDRoomPulse>
  energyByRoom: Record<string, DDEnergyBucket[]>
  paidTotalsByRoom: Record<string, number>
  countsByRoom: Record<string, number>
  roomStatsByRoom: Record<string, DDRoomStats>
  markers: DDTimelineMarker[]
  states: Record<string, LiveUpdate>
  unreadHighCount: number
}

const MAX_HIGH_VALUE = 150
const MAX_ROOM_EVENTS = 260
const MAX_MERGED_EVENTS = 400
const MAX_BUCKETS = 360

export function emptyDDEventClientSnapshot(): DDEventClientSnapshot {
  return {
    latestSeq: 0,
    connected: false,
    reconnecting: false,
    recentHighValue: [],
    eventsByRoom: {},
    mergedEvents: [],
    pulsesByRoom: {},
    energyByRoom: {},
    paidTotalsByRoom: {},
    countsByRoom: {},
    roomStatsByRoom: {},
    markers: [],
    states: {},
    unreadHighCount: 0,
  }
}

function upsertEventList(list: DDEvent[], event: DDEvent, limit: number): DDEvent[] {
  const index = list.findIndex(item => item.id === event.id)
  if (index >= 0) {
    const updated = list.slice()
    updated[index] = event
    return updated
  }
  if (list.length === limit && event.seq < list[limit - 1].seq) return list
  const next = list.slice()
  const position = next.findIndex(item => item.seq < event.seq)
  next.splice(position < 0 ? next.length : position, 0, event)
  if (next.length > limit) next.length = limit
  return next
}

export class DDEventClientStore {
  private snapshot: DDEventClientSnapshot = emptyDDEventClientSnapshot()
  private readonly listeners = new Set<() => void>()
  private readonly unreadGiftIds = new Set<string>()
  private readonly countedEventIds = new Set<string>()

  getSnapshot = (): DDEventClientSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(patch: Partial<DDEventClientSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  reset() {
    this.unreadGiftIds.clear()
    this.countedEventIds.clear()
    this.snapshot = emptyDDEventClientSnapshot()
    for (const listener of this.listeners) listener()
  }

  setConnectionState(connected: boolean, reconnecting: boolean) {
    if (this.snapshot.connected === connected && this.snapshot.reconnecting === reconnecting) return
    this.emit({ connected, reconnecting })
  }

  setRoomState(update: LiveUpdate) {
    this.emit({
      states: { ...this.snapshot.states, [update.roomId]: update },
    })
  }

  applySnapshot(payload: DDEngineInitialPayload) {
    this.countedEventIds.clear()
    const paidTotalsByRoom: Record<string, number> = {}
    const countsByRoom: Record<string, number> = {}
    const allById = new Map<string, DDEvent>()

    for (const list of Object.values(payload.recentByRoom ?? {})) {
      for (const ev of list) allById.set(ev.id, ev)
    }
    for (const ev of payload.recentHighValue ?? []) {
      allById.set(ev.id, ev)
    }

    const mergedEvents = [...allById.values()]
      .sort((a, b) => b.seq - a.seq)
      .slice(0, MAX_MERGED_EVENTS)

    for (const ev of allById.values()) {
      this.countedEventIds.add(ev.id)
      countsByRoom[ev.roomId] = (countsByRoom[ev.roomId] ?? 0) + 1
      if (ev.isPaid && ev.amountRmb > 0) {
        paidTotalsByRoom[ev.roomId] = Math.round(((paidTotalsByRoom[ev.roomId] ?? 0) + ev.amountRmb) * 100) / 100
      }
    }

    this.emit({
      latestSeq: Math.max(this.snapshot.latestSeq, payload.latestSeq ?? 0),
      recentHighValue: (payload.recentHighValue ?? []).slice(0, MAX_HIGH_VALUE),
      eventsByRoom: { ...(payload.recentByRoom ?? {}) },
      mergedEvents,
      energyByRoom: { ...(payload.energy ?? {}) },
      paidTotalsByRoom: payload.paidTotalsByRoom ?? paidTotalsByRoom,
      countsByRoom: payload.countsByRoom ?? countsByRoom,
      roomStatsByRoom: { ...this.snapshot.roomStatsByRoom, ...(payload.roomStats ?? {}) },
      markers: (payload.markers ?? []).slice(),
      states: { ...this.snapshot.states, ...(payload.states ?? {}) },
    })
  }

  applyReplay(payload: DDEngineReplayPayload, now = Date.now()) {
    this.applyLiveEvents(payload.events ?? [], now)
    this.emit({
      latestSeq: Math.max(this.snapshot.latestSeq, payload.latestSeq),
      energyByRoom: payload.energy ?? this.snapshot.energyByRoom,
      markers: payload.markers ?? this.snapshot.markers,
      states: payload.states ?? this.snapshot.states,
      paidTotalsByRoom: payload.paidTotalsByRoom ?? this.snapshot.paidTotalsByRoom,
      countsByRoom: payload.countsByRoom ?? this.snapshot.countsByRoom,
      roomStatsByRoom: payload.roomStats ? { ...this.snapshot.roomStatsByRoom, ...payload.roomStats } : this.snapshot.roomStatsByRoom,
    })
  }

  applyRoomStats(stats: DDRoomStats) {
    this.emit({
      roomStatsByRoom: { ...this.snapshot.roomStatsByRoom, [stats.roomId]: stats },
    })
  }

  applyLiveEvents(events: readonly DDEvent[], now = Date.now()) {
    if (!events.length) return
    let latestSeq = this.snapshot.latestSeq
    let recentHighValue = this.snapshot.recentHighValue
    const eventsByRoom = { ...this.snapshot.eventsByRoom }
    let mergedEvents = this.snapshot.mergedEvents
    const pulsesByRoom = { ...this.snapshot.pulsesByRoom }
    const paidTotalsByRoom = { ...this.snapshot.paidTotalsByRoom }
    const countsByRoom = { ...this.snapshot.countsByRoom }
    let unreadHighCount = this.snapshot.unreadHighCount

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue
      const cursor = ev.revision ?? ev.seq
      latestSeq = Math.max(latestSeq, cursor)

      const roomList = eventsByRoom[ev.roomId] ?? []
      const previous = ev.kind === 'gift'
        ? roomList.find(item => item.id === ev.id) ?? recentHighValue.find(item => item.id === ev.id)
        : undefined
      if (previous?.revision !== undefined && cursor <= previous.revision) continue
      eventsByRoom[ev.roomId] = upsertEventList(roomList, ev, MAX_ROOM_EVENTS)
      mergedEvents = upsertEventList(mergedEvents, ev, MAX_MERGED_EVENTS)

      const isNew = !this.countedEventIds.has(ev.id)
      if (isNew) {
        this.countedEventIds.add(ev.id)
        if (this.countedEventIds.size > 8000) {
          this.countedEventIds.delete(this.countedEventIds.values().next().value!)
        }
      }
      if (isNew && ev.seq > this.snapshot.latestSeq) {
        countsByRoom[ev.roomId] = (countsByRoom[ev.roomId] ?? 0) + 1
        if (ev.isPaid && ev.amountRmb > 0) {
          paidTotalsByRoom[ev.roomId] = Math.round(((paidTotalsByRoom[ev.roomId] ?? 0) + ev.amountRmb) * 100) / 100
        }
      }

      if (ev.tier !== 'C') {
        recentHighValue = upsertEventList(recentHighValue, ev, MAX_HIGH_VALUE)
      } else if (ev.revision !== undefined) {
        recentHighValue = recentHighValue.filter(item => item.id !== ev.id)
      }

      const notify = shouldTriggerRoomPulse(ev)
      const revised = ev.revision !== undefined && cursor > this.snapshot.latestSeq
      const high = ddTierRank[ev.tier] >= ddTierRank.A
      if (revised && !high && this.unreadGiftIds.delete(ev.id)) unreadHighCount -= 1
      const promoted = revised && (!previous || ddTierRank[ev.tier] > ddTierRank[previous.tier] || !shouldTriggerRoomPulse(previous))
      const samePulse = pulsesByRoom[ev.roomId]
      if (revised && samePulse?.event.id === ev.id) {
        if (notify) pulsesByRoom[ev.roomId] = { ...samePulse, event: ev }
        else delete pulsesByRoom[ev.roomId]
      }
      if (((isNew && ev.seq > this.snapshot.latestSeq) || promoted) && notify) {
        if (high && (!previous || ddTierRank[previous.tier] < ddTierRank.A)) {
          if (ev.kind === 'gift') {
            if (!this.unreadGiftIds.has(ev.id)) unreadHighCount += 1
            this.unreadGiftIds.add(ev.id)
            if (this.unreadGiftIds.size > 20_000) this.unreadGiftIds.delete(this.unreadGiftIds.values().next().value!)
          } else {
            unreadHighCount += 1
          }
        }
        const existingPulse = pulsesByRoom[ev.roomId]
        const existingActive = existingPulse && !existingPulse.acknowledged && existingPulse.expiresAt > now
        const canReplace = !existingActive || ddTierRank[ev.tier] >= ddTierRank[existingPulse.event.tier]
        if (canReplace) {
          pulsesByRoom[ev.roomId] = {
            roomId: ev.roomId,
            event: ev,
            expiresAt: now + pulseLifetimeMs(ev.tier),
          }
        }
      }
    }

    this.emit({
      latestSeq,
      recentHighValue,
      eventsByRoom,
      mergedEvents,
      pulsesByRoom,
      paidTotalsByRoom,
      countsByRoom,
      unreadHighCount,
    })
  }

  applyEnergyBucket(bucket: DDEnergyBucket) {
    const current = (this.snapshot.energyByRoom[bucket.roomId] ?? []).slice()
    const idx = current.findIndex(item => item.bucketStartAt === bucket.bucketStartAt)
    if (idx >= 0) current[idx] = bucket
    else {
      current.push(bucket)
      current.sort((a, b) => a.bucketStartAt - b.bucketStartAt)
      if (current.length > MAX_BUCKETS) current.splice(0, current.length - MAX_BUCKETS)
    }
    this.emit({
      energyByRoom: { ...this.snapshot.energyByRoom, [bucket.roomId]: current },
    })
  }

  applyMarkerChange(action: 'upsert' | 'delete', marker: DDTimelineMarker | { id: string }) {
    if (action === 'delete') {
      this.emit({
        markers: this.snapshot.markers.filter(item => item.id !== marker.id),
      })
      return
    }
    const full = marker as DDTimelineMarker
    const existingIdx = this.snapshot.markers.findIndex(item => item.id === full.id)
    const next = this.snapshot.markers.slice()
    if (existingIdx >= 0) next[existingIdx] = full
    else next.unshift(full)
    this.emit({ markers: next })
  }

  acknowledgePulse(roomId: string) {
    if (!this.snapshot.pulsesByRoom[roomId]) return
    const next = { ...this.snapshot.pulsesByRoom }
    delete next[roomId]
    this.emit({ pulsesByRoom: next })
  }

  pruneExpiredPulses(now = Date.now()) {
    let changed = false
    const next: Record<string, DDRoomPulse> = {}
    for (const [roomId, pulse] of Object.entries(this.snapshot.pulsesByRoom)) {
      if (pulse.expiresAt > now) next[roomId] = pulse
      else changed = true
    }
    if (changed) this.emit({ pulsesByRoom: next })
  }

  clearUnreadHighCount() {
    this.unreadGiftIds.clear()
    if (this.snapshot.unreadHighCount === 0) return
    this.emit({ unreadHighCount: 0 })
  }
}

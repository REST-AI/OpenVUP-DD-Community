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
import { aggregateGiftCombos, giftGroupEvent, GIFT_BACKFILL_CUTOFF_MS, reviseGiftEvent } from './gift-display.ts'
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
  recentGifts?: DDEvent[]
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
  /** Independent from chat traffic. Used for dock, combo pulses and hidden receipts. */
  giftEventsByRoom: Record<string, DDEvent[]>
  initialSeq: number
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
const MAX_ROOM_GIFTS = 1024
const MAX_MERGED_EVENTS = 400
const MAX_BUCKETS = 360

export function emptyDDEventClientSnapshot(): DDEventClientSnapshot {
  return {
    latestSeq: 0,
    connected: false,
    reconnecting: false,
    recentHighValue: [],
    eventsByRoom: {},
    giftEventsByRoom: {},
    initialSeq: 0,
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

function markGiftArrival(event: DDEvent, now: number) {
  return Math.abs(now - event.occurredAt) > GIFT_BACKFILL_CUTOFF_MS
    ? { ...event, giftBackfill: true as const }
    : event
}

function offerPulse(pulses: Record<string, DDRoomPulse>, event: DDEvent, now: number) {
  const current = pulses[event.roomId]
  if (current && !current.acknowledged && current.expiresAt > now && ddTierRank[event.tier] < ddTierRank[current.event.tier]) return
  pulses[event.roomId] = { roomId: event.roomId, event, expiresAt: now + pulseLifetimeMs(event.tier) }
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
    this.emit({ connected, reconnecting, ...(!connected ? { states: {} } : {}) })
  }

  setRoomState(update: LiveUpdate) {
    this.emit({
      states: { ...this.snapshot.states, [update.roomId]: update },
    })
  }

  applySnapshot(payload: DDEngineInitialPayload, now = Date.now()) {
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

    const giftEventsByRoom: Record<string, DDEvent[]> = {}
    const retained = new Map((payload.recentGifts ?? []).map(ev => [ev.id, ev]))
    for (const ev of allById.values()) {
      if (ev.kind === 'gift') retained.set(ev.id, ev)
    }
    for (const ev of retained.values()) {
      if (ev.kind !== 'gift' || ev.occurredAt > now + GIFT_BACKFILL_CUTOFF_MS) continue
      ;(giftEventsByRoom[ev.roomId] ??= []).push(markGiftArrival(ev, now))
    }
    for (const list of Object.values(giftEventsByRoom)) {
      list.sort((a, b) => b.seq - a.seq)
      if (list.length > MAX_ROOM_GIFTS) list.length = MAX_ROOM_GIFTS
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
      giftEventsByRoom,
      initialSeq: payload.latestSeq ?? 0,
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
    const accepted = this.applyLiveEvents(payload.events ?? [], now)
    this.emit({
      latestSeq: Math.max(this.snapshot.latestSeq, payload.latestSeq),
      energyByRoom: payload.energy ?? this.snapshot.energyByRoom,
      markers: payload.markers ?? this.snapshot.markers,
      states: payload.states ?? this.snapshot.states,
      paidTotalsByRoom: payload.paidTotalsByRoom ?? this.snapshot.paidTotalsByRoom,
      countsByRoom: payload.countsByRoom ?? this.snapshot.countsByRoom,
      roomStatsByRoom: payload.roomStats ? { ...this.snapshot.roomStatsByRoom, ...payload.roomStats } : this.snapshot.roomStatsByRoom,
    })
    return accepted
  }

  applyRoomStats(stats: DDRoomStats) {
    this.emit({
      roomStatsByRoom: { ...this.snapshot.roomStatsByRoom, [stats.roomId]: stats },
    })
  }

  /** Let identity consumers observe the same accepted events as the UI, never raw corrections. */
  applyLiveEvents(events: readonly DDEvent[], now = Date.now()): readonly DDEvent[] {
    const accepted: DDEvent[] = []
    if (!events.length) return accepted
    let latestSeq = this.snapshot.latestSeq
    let recentHighValue = this.snapshot.recentHighValue
    const eventsByRoom = { ...this.snapshot.eventsByRoom }
    let giftEventsByRoom = this.snapshot.giftEventsByRoom
    const giftUpdates = new Map<string, Map<string, { old?: DDEvent; latest: DDEvent }>>()
    let mergedEvents = this.snapshot.mergedEvents
    const pulsesByRoom = { ...this.snapshot.pulsesByRoom }
    const alerts: { cursor: number; event: DDEvent }[] = []
    const paidTotalsByRoom = { ...this.snapshot.paidTotalsByRoom }
    const countsByRoom = { ...this.snapshot.countsByRoom }
    let unreadHighCount = this.snapshot.unreadHighCount

    // A replay batch may place a correction ahead of its original. Use the
    // stream cursor to establish identity before accepting corrected values.
    const batch = events.length > 1 && events.some(ev => ev?.kind === 'gift' && ev.revision !== undefined)
      ? events.slice().sort((a, b) => (a?.revision ?? a?.seq) - (b?.revision ?? b?.seq))
      : events
    for (const incoming of batch) {
      if (!incoming || typeof incoming !== 'object') continue
      const cursor = incoming.revision ?? incoming.seq
      latestSeq = Math.max(latestSeq, cursor)

      const roomList = eventsByRoom[incoming.roomId] ?? []
      const previous = incoming.kind === 'gift'
        ? giftEventsByRoom[incoming.roomId]?.find(item => item.id === incoming.id)
          ?? roomList.find(item => item.id === incoming.id) ?? recentHighValue.find(item => item.id === incoming.id)
        : undefined
      if (previous && cursor <= (previous.revision ?? previous.seq)) continue
      const ev = previous ? reviseGiftEvent(previous, incoming) : incoming
      accepted.push(ev)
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
      } else if (ev.revision !== undefined && cursor > this.snapshot.latestSeq && previous) {
        const prevPaid = previous.isPaid && previous.amountRmb > 0 ? previous.amountRmb : 0
        const nextPaid = ev.isPaid && ev.amountRmb > 0 ? ev.amountRmb : 0
        const delta = nextPaid - prevPaid
        if (delta !== 0) {
          paidTotalsByRoom[ev.roomId] = Math.max(0, Math.round(((paidTotalsByRoom[ev.roomId] ?? 0) + delta) * 100) / 100)
        }
      }

      if (ev.tier !== 'C') {
        recentHighValue = upsertEventList(recentHighValue, ev, MAX_HIGH_VALUE)
      } else if (ev.revision !== undefined) {
        recentHighValue = recentHighValue.filter(item => item.id !== ev.id)
      }

      if (ev.kind === 'gift') {
        if (giftEventsByRoom === this.snapshot.giftEventsByRoom) giftEventsByRoom = { ...giftEventsByRoom }
        const arrival = previous && !previous.giftBackfill ? ev : markGiftArrival(ev, now)
        giftEventsByRoom[ev.roomId] = upsertEventList(giftEventsByRoom[ev.roomId] ?? [], arrival, MAX_ROOM_GIFTS)
        if (cursor > this.snapshot.latestSeq) {
          const changes = giftUpdates.get(ev.roomId) ?? new Map<string, { old?: DDEvent; latest: DDEvent }>()
          const changed = changes.get(ev.id)
          changes.set(ev.id, { old: changed ? changed.old : previous, latest: arrival })
          giftUpdates.set(ev.roomId, changes)
        }
        continue
      }
      if (isNew && ev.seq > this.snapshot.latestSeq && shouldTriggerRoomPulse(ev)) {
        if (ddTierRank[ev.tier] >= ddTierRank.A) unreadHighCount += 1
        alerts.push({ cursor, event: ev })
      }
    }

    // Aggregate once per changed room and batch, before applying the badge
    // threshold. The individual rows above remain the sole input to totals.
    for (const [roomId, changes] of giftUpdates) {
      const groups = aggregateGiftCombos(giftEventsByRoom[roomId].filter(ev => !ev.giftBackfill))
      const oldGroups = new Map<string, DDEvent>()
      // Enrichment can move a transaction to a different combo (for example,
      // when we discover it came from a box). Recheck both sides of a split.
      const affected = new Set(changes.keys())
      if ([...changes.values()].some(change => change.old)) {
        for (const old of aggregateGiftCombos((this.snapshot.giftEventsByRoom[roomId] ?? []).filter(ev => !ev.giftBackfill))) {
          if (old.memberIds.some(id => changes.has(id))) {
            const event = giftGroupEvent(old)
            for (const id of old.memberIds) {
              affected.add(id)
              oldGroups.set(id, event)
            }
          }
        }
      }
      for (const group of groups) {
        if (!group.memberIds.some(id => affected.has(id))) continue
        const event = giftGroupEvent(group)
        const high = ddTierRank[event.tier] >= ddTierRank.A
        const notify = shouldTriggerRoomPulse(event)
        const pulse = pulsesByRoom[roomId]
        const samePulse = pulse?.event.kind === 'gift' && group.memberIds.includes(pulse.event.id)
        let wasUnread = false
        for (const id of group.memberIds) {
          if (this.unreadGiftIds.delete(id)) {
            wasUnread = true
            unreadHighCount--
          }
        }
        let liveChange = 0
        for (const id of group.memberIds) {
          const change = changes.get(id)
          if (!change || change.latest.giftBackfill) continue
          const old = oldGroups.get(id) ?? change.old
          if (old && ddTierRank[old.tier] >= ddTierRank[event.tier] && shouldTriggerRoomPulse(old)) continue
          if (Math.abs(now - change.latest.occurredAt) <= GIFT_BACKFILL_CUTOFF_MS) {
            liveChange = Math.max(liveChange, change.latest.revision ?? change.latest.seq)
          }
        }
        if (high && (wasUnread || liveChange)) {
          this.unreadGiftIds.add(event.id)
          if (this.unreadGiftIds.size > 20_000) this.unreadGiftIds.delete(this.unreadGiftIds.values().next().value!)
          unreadHighCount++
        }
        if (samePulse) {
          if (notify) pulsesByRoom[roomId] = { ...pulse, event }
          else delete pulsesByRoom[roomId]
        }
        if (notify && liveChange) alerts.push({ cursor: liveChange, event })
      }
    }
    // A late correction can promote an older gift after a newer SC/gift.
    // The winner must be identical for live delivery and batched replay.
    alerts.sort((a, b) => a.cursor - b.cursor)
    for (const { event } of alerts) offerPulse(pulsesByRoom, event, now)

    this.emit({
      latestSeq,
      recentHighValue,
      eventsByRoom,
      giftEventsByRoom,
      mergedEvents,
      pulsesByRoom,
      paidTotalsByRoom,
      countsByRoom,
      unreadHighCount,
    })
    return accepted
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

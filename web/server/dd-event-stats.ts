import {
  classifyValueTier,
  type DDEnergyBucket,
  type DDEvent,
  type DDRoomRankItem,
  type DDRoomStats,
  type DDUidFootprint,
  type DDUidRoomStat,
  type DDValueTier,
} from '../src/dd-events.ts'
import { normalizeBiliUid } from '../src/live-danmaku.ts'

export const MAX_ROOMS_RETAINED = 32
const MAX_UID_INDEX = 20_000
const MAX_UID_RECENT_EVENTS = 120
const MAX_ENERGY_BUCKETS_PER_ROOM = 360 // 60 minutes @ 10s
const MAX_ROOM_PARTICIPANTS = 6000
const ENERGY_BUCKET_MS = 10_000

type MutableRoomParticipant = {
  firstSeq: number
  uid: string
  name: string
  avatar?: string
  paidRmb: number
  danmakuCount: number
}

type MutableRoomStats = {
  firstSeq: number
  roomId: string
  observedSinceAt: number
  title?: string
  areaName?: string
  titleChangeCount: number
  recentTitleChanges?: DDEvent[]
  onlineCount?: number
  watchedCount?: number
  watchedText?: string
  likeCount?: number
  initialFansCount?: number
  fansCount?: number
  totalEvents: number
  totalDanmaku: number
  paidCount: number
  paidTotalRmb: number
  scRmb: number
  scCount: number
  guardRmb: number
  guardCount: number
  giftRmb: number
  giftCount: number
  participants: Map<string, MutableRoomParticipant>
}

type MutableUidRecord = {
  firstSeq: number
  uid: string
  names: string[]
  firstSeenAt: number
  lastSeenAt: number
  totalAmountRmb: number
  totalDanmakuCount: number
  guardLevel?: 1 | 2 | 3
  rooms: Map<string, DDUidRoomStat>
  recentEvents: DDEvent[]
}

export function roundRmb(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 100) / 100
}

export function createEventStats(
  currentSeq: () => number,
  knownWatchedUids: ReadonlySet<string>,
  onEnergy: (roomId: string, bucket: DDEnergyBucket) => void,
) {
  const roomTotals = new Map<string, { firstSeq: number; count: number; paidRmb: number }>()
  const roomStatsByRoom = new Map<string, MutableRoomStats>()
  const uidIndex = new Map<string, MutableUidRecord>()
  const energyByRoom = new Map<string, Map<number, DDEnergyBucket>>()
  const energyTierCounts = new WeakMap<DDEnergyBucket, Record<DDValueTier, number>>()

  function ensureRoomStats(roomId: string, now = Date.now()): MutableRoomStats {
    let stats = roomStatsByRoom.get(roomId)
    if (!stats) {
      stats = {
        firstSeq: currentSeq(),
        roomId,
        observedSinceAt: now,
        titleChangeCount: 0,
        totalEvents: 0,
        totalDanmaku: 0,
        paidCount: 0,
        paidTotalRmb: 0,
        scRmb: 0,
        scCount: 0,
        guardRmb: 0,
        guardCount: 0,
        giftRmb: 0,
        giftCount: 0,
        participants: new Map(),
      }
      roomStatsByRoom.set(roomId, stats)
      if (roomStatsByRoom.size > MAX_ROOMS_RETAINED) {
        const oldest = roomStatsByRoom.keys().next().value
        if (oldest && oldest !== roomId) roomStatsByRoom.delete(oldest)
      }
    }
    return stats
  }

  function recordRoomStats(event: DDEvent) {
    const stats = ensureRoomStats(event.roomId, event.occurredAt)
    if (event.occurredAt < stats.observedSinceAt) stats.observedSinceAt = event.occurredAt
    stats.totalEvents += 1
    if (event.kind === 'danmaku') stats.totalDanmaku += 1
    if (event.isPaid && event.amountRmb > 0) {
      stats.paidCount += 1
      stats.paidTotalRmb = roundRmb(stats.paidTotalRmb + event.amountRmb)
      if (event.kind === 'superchat') {
        stats.scCount += 1
        stats.scRmb = roundRmb(stats.scRmb + event.amountRmb)
      } else if (event.kind === 'guard') {
        stats.guardCount += 1
        stats.guardRmb = roundRmb(stats.guardRmb + event.amountRmb)
      } else if (event.kind === 'gift') {
        stats.giftCount += 1
        stats.giftRmb = roundRmb(stats.giftRmb + event.amountRmb)
      }
    }
    recordParticipant(stats, event)
  }

  function recordParticipant(stats: MutableRoomStats, event: DDEvent) {
    if (event.senderUid) {
      let part = stats.participants.get(event.senderUid)
      if (!part) {
        if (stats.participants.size >= MAX_ROOM_PARTICIPANTS) {
          let victim: string | undefined
          for (const [uid, candidate] of stats.participants) {
            if (candidate.paidRmb === 0) {
              victim = uid
              break
            }
          }
          stats.participants.delete(victim ?? stats.participants.keys().next().value!)
        }
        part = {
          firstSeq: event.seq,
          uid: event.senderUid,
          name: event.sender ?? `UID ${event.senderUid}`,
          ...(event.senderAvatar ? { avatar: event.senderAvatar } : {}),
          paidRmb: 0,
          danmakuCount: 0,
        }
        stats.participants.set(event.senderUid, part)
      } else {
        if (event.sender) part.name = event.sender
        if (event.senderAvatar) part.avatar = event.senderAvatar
      }
      if (event.kind === 'danmaku') part.danmakuCount += 1
      if (event.isPaid && event.amountRmb > 0) part.paidRmb = roundRmb(part.paidRmb + event.amountRmb)
    }
  }

  function projectForViewer(event: DDEvent, viewerWatchedUids?: ReadonlySet<string>): DDEvent {
    if (!event.senderUid) return event
    return projectWatchState(event, (viewerWatchedUids ?? knownWatchedUids).has(event.senderUid))
  }

  function projectWatchState(event: DDEvent, watched: boolean): DDEvent {
    if (watched === Boolean(event.isWatchedUid)) return event
    const tier = classifyValueTier({ ...event, isWatchedUid: watched })
    return { ...event, isWatchedUid: watched ? true : undefined, tier }
  }

  function recordEnergy(event: DDEvent, previous?: Pick<DDEvent, 'amountRmb' | 'isPaid' | 'tier'>) {
    if (event.kind !== 'danmaku' && !event.isPaid && event.tier === 'C' && (!previous || previous.tier === 'C')) return
    const bucketStartAt = Math.floor(event.occurredAt / ENERGY_BUCKET_MS) * ENERGY_BUCKET_MS
    let roomMap = energyByRoom.get(event.roomId)
    if (!roomMap) {
      roomMap = new Map()
      energyByRoom.set(event.roomId, roomMap)
    }
    let bucket = roomMap.get(bucketStartAt)
    if (!bucket) {
      // A correction must not recreate a bucket that has aged out of history.
      if (previous && previous.tier !== 'C') return
      bucket = {
        roomId: event.roomId,
        bucketStartAt,
        danmakuCount: 0,
        paidAmountRmb: 0,
        paidCount: 0,
      }
      roomMap.set(bucketStartAt, bucket)
      energyTierCounts.set(bucket, { C: 0, B: 0, A: 0, S: 0 })
      if (roomMap.size > MAX_ENERGY_BUCKETS_PER_ROOM) {
        let minKey = Infinity
        for (const key of roomMap.keys()) if (key < minKey) minKey = key
        if (Number.isFinite(minKey)) roomMap.delete(minKey)
      }
      if (!roomMap.has(bucketStartAt)) return
    }
    if (event.kind === 'danmaku') bucket.danmakuCount += 1
    bucket.paidAmountRmb = roundRmb(bucket.paidAmountRmb + event.amountRmb - (previous?.amountRmb ?? 0))
    bucket.paidCount += Number(event.isPaid) - Number(previous?.isPaid ?? false)
    const counts = energyTierCounts.get(bucket)!
    if (previous && previous.tier !== 'C') counts[previous.tier]--
    if (event.tier !== 'C') counts[event.tier]++
    bucket.peakTier = counts.S ? 'S' : counts.A ? 'A' : counts.B ? 'B' : undefined
    const snapshot = { ...bucket }
    onEnergy(event.roomId, snapshot)
  }

  function recordUidFootprint(event: DDEvent) {
    const uid = event.senderUid
    if (!uid) return
    let rec = uidIndex.get(uid)
    if (rec) {
      uidIndex.delete(uid)
      uidIndex.set(uid, rec)
    } else {
      if (uidIndex.size >= MAX_UID_INDEX) {
        let victim: string | undefined
        for (const [candidateUid, candidate] of uidIndex) {
          if (candidate.totalAmountRmb === 0 && !knownWatchedUids.has(candidateUid)) {
            victim = candidateUid
            break
          }
        }
        uidIndex.delete(victim ?? uidIndex.keys().next().value!)
      }
      rec = {
        firstSeq: event.seq,
        uid,
        names: [],
        firstSeenAt: event.occurredAt,
        lastSeenAt: event.occurredAt,
        totalAmountRmb: 0,
        totalDanmakuCount: 0,
        rooms: new Map(),
        recentEvents: [],
      }
      uidIndex.set(uid, rec)
    }

    if (event.occurredAt < rec.firstSeenAt) rec.firstSeenAt = event.occurredAt
    if (event.occurredAt > rec.lastSeenAt) rec.lastSeenAt = event.occurredAt
    if (event.sender) {
      rec.names = [event.sender, ...rec.names.filter(n => n !== event.sender)].slice(0, 4)
    }
    if (event.guardLevel && (!rec.guardLevel || event.guardLevel < rec.guardLevel)) {
      rec.guardLevel = event.guardLevel
    }
    if (event.isPaid) {
      rec.totalAmountRmb = roundRmb(rec.totalAmountRmb + event.amountRmb)
    }
    if (event.kind === 'danmaku') {
      rec.totalDanmakuCount += 1
    }

    let roomStat = rec.rooms.get(event.roomId)
    if (!roomStat) {
      roomStat = {
        roomId: event.roomId,
        firstSeenAt: event.occurredAt,
        lastSeenAt: event.occurredAt,
        danmakuCount: 0,
        paidAmountRmb: 0,
        entryCount: 0,
      }
      rec.rooms.set(event.roomId, roomStat)
    }
    const source = event.roomSource
    if (event.occurredAt >= roomStat.lastSeenAt && (!roomStat.roomSource?.name || source?.name
      || (source?.ownerUid && source.ownerUid !== roomStat.roomSource.ownerUid))) roomStat.roomSource = source
    if (event.occurredAt < roomStat.firstSeenAt) roomStat.firstSeenAt = event.occurredAt
    if (event.occurredAt > roomStat.lastSeenAt) roomStat.lastSeenAt = event.occurredAt
    if (event.kind === 'danmaku') roomStat.danmakuCount += 1
    if (event.kind === 'entry') roomStat.entryCount += 1
    if (event.isPaid) roomStat.paidAmountRmb = roundRmb(roomStat.paidAmountRmb + event.amountRmb)

    rec.recentEvents.unshift(event)
    if (rec.recentEvents.length > MAX_UID_RECENT_EVENTS) {
      // Drop oldest non-paid event first so high-value actions stay in recentEvents
      let dropIdx = rec.recentEvents.length - 1
      for (let i = rec.recentEvents.length - 1; i >= 0; i--) {
        if (!rec.recentEvents[i].isPaid) {
          dropIdx = i
          break
        }
      }
      rec.recentEvents.splice(dropIdx, 1)
    }
  }

  function adjustGiftTotals(event: DDEvent, amountDelta: number, countDelta: number) {
    if (!amountDelta && !countDelta) return
    const total = roomTotals.get(event.roomId)
    if (total && total.firstSeq <= event.seq) total.paidRmb = roundRmb(total.paidRmb + amountDelta)
    const stats = roomStatsByRoom.get(event.roomId)
    if (stats && stats.firstSeq <= event.seq) {
      stats.paidTotalRmb = roundRmb(stats.paidTotalRmb + amountDelta)
      stats.giftRmb = roundRmb(stats.giftRmb + amountDelta)
      stats.paidCount += countDelta
      stats.giftCount += countDelta
      const participant = event.senderUid && stats.participants.get(event.senderUid)
      if (participant && participant.firstSeq <= event.seq) participant.paidRmb = roundRmb(participant.paidRmb + amountDelta)
    }
    const person = event.senderUid && uidIndex.get(event.senderUid)
    if (person && person.firstSeq <= event.seq) {
      person.totalAmountRmb = roundRmb(person.totalAmountRmb + amountDelta)
      const room = person.rooms.get(event.roomId)
      if (room) room.paidAmountRmb = roundRmb(room.paidAmountRmb + amountDelta)
    }
  }

  function getUidFootprint(rawUid: string, viewerWatchedUids?: ReadonlySet<string>): DDUidFootprint | undefined {
    const uid = normalizeBiliUid(rawUid)
    if (!uid) return undefined
    const rec = uidIndex.get(uid)
    if (!rec) return undefined
    // Every event in this record belongs to uid. Resolve the viewer's
    // current watch list once, without persisting it on the shared record.
    const watched = (viewerWatchedUids ?? knownWatchedUids).has(uid)
    const rooms = [...rec.rooms.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    return {
      uid: rec.uid,
      names: rec.names.slice(),
      firstSeenAt: rec.firstSeenAt,
      lastSeenAt: rec.lastSeenAt,
      totalAmountRmb: rec.totalAmountRmb,
      totalDanmakuCount: rec.totalDanmakuCount,
      ...(rec.guardLevel ? { guardLevel: rec.guardLevel } : {}),
      rooms: rooms.map(r => ({ ...r })),
      recentEvents: rec.recentEvents.map(ev => projectWatchState(ev, watched)),
    }
  }

  function getRoomEnergy(roomId: string): DDEnergyBucket[] {
    const map = energyByRoom.get(roomId)
    if (!map) return []
    return [...map.values()].sort((a, b) => a.bucketStartAt - b.bucketStartAt).map(b => ({ ...b }))
  }

  function getRoomStats(roomId: string): DDRoomStats {
    const stats = roomStatsByRoom.get(roomId)
    if (!stats) {
      return {
        roomId,
        observedSinceAt: Date.now(),
        titleChangeCount: 0,
        totalEvents: 0,
        totalDanmaku: 0,
        activeSpeakers: 0,
        paidCount: 0,
        paidTotalRmb: 0,
        scRmb: 0,
        scCount: 0,
        guardRmb: 0,
        guardCount: 0,
        giftRmb: 0,
        giftCount: 0,
        topPaid: [],
        topChatters: [],
      }
    }
    const participants = [...stats.participants.values()]
    const topPaid: DDRoomRankItem[] = participants
      .filter(p => p.paidRmb > 0)
      .sort((a, b) => b.paidRmb - a.paidRmb || b.danmakuCount - a.danmakuCount)
      .slice(0, 5)
      .map(p => ({ uid: p.uid, name: p.name, ...(p.avatar ? { avatar: p.avatar } : {}), value: p.paidRmb }))
    const topChatters: DDRoomRankItem[] = participants
      .filter(p => p.danmakuCount > 0)
      .sort((a, b) => b.danmakuCount - a.danmakuCount || b.paidRmb - a.paidRmb)
      .slice(0, 5)
      .map(p => ({ uid: p.uid, name: p.name, ...(p.avatar ? { avatar: p.avatar } : {}), value: p.danmakuCount }))
    const activeSpeakers = participants.reduce((acc, p) => acc + (p.danmakuCount > 0 ? 1 : 0), 0)
    const fansDelta = stats.fansCount !== undefined && stats.initialFansCount !== undefined
      ? stats.fansCount - stats.initialFansCount
      : undefined
    return {
      roomId: stats.roomId,
      observedSinceAt: stats.observedSinceAt,
      ...(stats.title ? { title: stats.title } : {}),
      ...(stats.areaName ? { areaName: stats.areaName } : {}),
      titleChangeCount: stats.titleChangeCount,
      ...(stats.recentTitleChanges ? { recentTitleChanges: stats.recentTitleChanges.slice() } : {}),
      ...(stats.onlineCount !== undefined ? { onlineCount: stats.onlineCount } : {}),
      ...(stats.watchedCount !== undefined ? { watchedCount: stats.watchedCount } : {}),
      ...(stats.watchedText ? { watchedText: stats.watchedText } : {}),
      ...(stats.likeCount !== undefined ? { likeCount: stats.likeCount } : {}),
      ...(stats.fansCount !== undefined ? { fansCount: stats.fansCount } : {}),
      ...(fansDelta !== undefined ? { fansDelta } : {}),
      totalEvents: stats.totalEvents,
      totalDanmaku: stats.totalDanmaku,
      activeSpeakers,
      paidCount: stats.paidCount,
      paidTotalRmb: stats.paidTotalRmb,
      scRmb: stats.scRmb,
      scCount: stats.scCount,
      guardRmb: stats.guardRmb,
      guardCount: stats.guardCount,
      giftRmb: stats.giftRmb,
      giftCount: stats.giftCount,
      topPaid,
      topChatters,
    }
  }

  function reviseIdentity(event: DDEvent, gainedUid: boolean, name?: string, avatar?: string) {
    if (gainedUid) {
      recordUidFootprint(event)
      const stats = roomStatsByRoom.get(event.roomId)
      if (stats) recordParticipant(stats, event)
    } else if (event.senderUid) {
      const participant = roomStatsByRoom.get(event.roomId)?.participants.get(event.senderUid)
      if (participant && name) participant.name = name
      if (participant && avatar) participant.avatar = avatar
      const person = uidIndex.get(event.senderUid)
      if (person && name) person.names = [name, ...person.names.filter(n => n !== name)].slice(0, 4)
    }
  }

  function dropRoom(id: string) {
    roomTotals.delete(id)
    roomStatsByRoom.delete(id)
  }

  function recordTotal(event: DDEvent) {
    const total = roomTotals.get(event.roomId) ?? { firstSeq: event.seq, count: 0, paidRmb: 0 }
    total.count++
    total.paidRmb = roundRmb(total.paidRmb + event.amountRmb)
    roomTotals.set(event.roomId, total)
  }

  return {
    dropRoom, recordTotal,
    getRoomTotal: (id: string) => roomTotals.get(id),
    hasRoomStats: (id: string) => roomStatsByRoom.has(id),
    ensureRoomStats, getRoomStats, recordRoomStats,
    recordEnergy, getRoomEnergy, adjustGiftTotals, projectForViewer, reviseIdentity,
    recordUidFootprint, getUidFootprint, recentForUid: (uid: string) => uidIndex.get(uid)?.recentEvents,
  }
}

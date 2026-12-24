import { createMemo, For } from 'solid-js'
import { ddTierRank, type DDEnergyBucket, type DDTimelineMarker, type DDValueTier } from '../dd-events.ts'
import type { DDEventMachineProps } from './event-machine-types.ts'

export const BUCKET_MS = 10_000
const MINI_HEATMAP_SLOTS = 18 // 3 minutes @ 10s per room tile
const CENTER_HEATMAP_SLOTS = 60 // 10 minutes @ 10s in center command strip

function bucketScore(danmaku: number, paidRmb: number): number {
  return danmaku + (paidRmb > 0 ? Math.log10(paidRmb + 1) * 14 : 0)
}

export function RoomMiniHeatmap(props: { buckets: readonly DDEnergyBucket[]; color: string }) {
  const bars = createMemo(() => {
    const map = new Map<number, DDEnergyBucket>()
    let latest = Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS
    for (const bucket of props.buckets) {
      map.set(bucket.bucketStartAt, bucket)
      if (bucket.bucketStartAt > latest) latest = bucket.bucketStartAt
    }
    const start = latest - (MINI_HEATMAP_SLOTS - 1) * BUCKET_MS
    let maxScore = 4
    const raw = Array.from({ length: MINI_HEATMAP_SLOTS }, (_, idx) => {
      const ts = start + idx * BUCKET_MS
      const bucket = map.get(ts)
      const danmaku = bucket?.danmakuCount ?? 0
      const paid = bucket?.paidAmountRmb ?? 0
      const score = bucketScore(danmaku, paid)
      if (score > maxScore) maxScore = score
      return { ts, score, peakTier: bucket?.peakTier }
    })
    return raw.map(item => ({
      ...item,
      heightPct: item.score > 0 ? Math.max(24, Math.min(100, Math.round((item.score / maxScore) * 100))) : 12,
    }))
  })

  return (
    <span
      class="dd-mini-heatmap"
      data-testid="dd-matrix-mini-heatmap"
      aria-hidden="true"
      style={{ '--room-heat-color': props.color }}
    >
      <For each={bars()}>
        {bar => (
          <i
            class={[
              'dd-mini-heat-bar',
              bar.peakTier ? `is-tier-${bar.peakTier}` : '',
              { 'is-active': bar.score > 0 },
            ]}
            style={{ height: `${bar.heightPct}%` }}
          />
        )}
      </For>
    </span>
  )
}

type CenterHeatmapSlot = {
  startAt: number
  danmaku: number
  paid: number
  peakTier?: Exclude<DDValueTier, 'C'>
  score: number
  heightPct: number
  topRoomId?: string
  marker?: DDTimelineMarker
}

export function useCenterHeatmap(
  props: DDEventMachineProps,
  visibleMarkers: () => readonly DDTimelineMarker[],
) {
  return createMemo(() => {
    const targetRoom = props.filter
    const roomIds = targetRoom ? [targetRoom] : props.rooms.map(room => room.id)
    const energyMap = props.engineSnapshot.energyByRoom
    const aggregated = new Map<number, {
      danmaku: number
      paid: number
      peakTier?: Exclude<DDValueTier, 'C'>
      topRoomId?: string
      topRoomScore: number
    }>()
    let latest = Math.floor(Date.now() / BUCKET_MS) * BUCKET_MS

    for (const roomId of roomIds) {
      const buckets = energyMap[roomId]
      if (!buckets) continue
      for (const bucket of buckets) {
        if (bucket.bucketStartAt > latest) latest = bucket.bucketStartAt
        const score = bucketScore(bucket.danmakuCount, bucket.paidAmountRmb)
        const existing = aggregated.get(bucket.bucketStartAt)
        if (!existing) {
          aggregated.set(bucket.bucketStartAt, {
            danmaku: bucket.danmakuCount,
            paid: bucket.paidAmountRmb,
            peakTier: bucket.peakTier,
            topRoomId: roomId,
            topRoomScore: score,
          })
        } else {
          existing.danmaku += bucket.danmakuCount
          existing.paid = Math.round((existing.paid + bucket.paidAmountRmb) * 100) / 100
          if (bucket.peakTier && (!existing.peakTier || ddTierRank[bucket.peakTier] > ddTierRank[existing.peakTier])) {
            existing.peakTier = bucket.peakTier
          }
          if (score > existing.topRoomScore) {
            existing.topRoomScore = score
            existing.topRoomId = roomId
          }
        }
      }
    }

    const firstStart = latest - (CENTER_HEATMAP_SLOTS - 1) * BUCKET_MS
    const markerBySlot = new Map<number, DDTimelineMarker>()
    for (const marker of visibleMarkers()) {
      const aligned = Math.floor(marker.occurredAt / BUCKET_MS) * BUCKET_MS
      if (aligned >= firstStart && aligned <= latest && !markerBySlot.has(aligned)) {
        markerBySlot.set(aligned, marker)
      }
    }

    let maxScore = 4
    let peakDanmaku = 0
    let totalWindowPaid = 0
    const raw = Array.from({ length: CENTER_HEATMAP_SLOTS }, (_, idx) => {
      const startAt = firstStart + idx * BUCKET_MS
      const agg = aggregated.get(startAt)
      const danmaku = agg?.danmaku ?? 0
      const paid = agg?.paid ?? 0
      const score = bucketScore(danmaku, paid)
      if (score > maxScore) maxScore = score
      if (danmaku > peakDanmaku) peakDanmaku = danmaku
      totalWindowPaid = Math.round((totalWindowPaid + paid) * 100) / 100
      return {
        startAt,
        danmaku,
        paid,
        peakTier: agg?.peakTier,
        score,
        topRoomId: agg?.topRoomId ?? targetRoom,
        marker: markerBySlot.get(startAt),
      }
    })

    const slots: CenterHeatmapSlot[] = raw.map(slot => ({
      ...slot,
      heightPct: slot.score > 0 ? Math.max(22, Math.min(100, Math.round((slot.score / maxScore) * 100))) : 10,
    }))

    return { slots, peakDanmaku, totalWindowPaid }
  })

}

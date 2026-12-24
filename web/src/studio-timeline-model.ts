import { ddTierRank, eventValueRmb, formatGiftAmounts, formatRmb, type DDEnergyBucket, type DDEvent, type DDTimelineMarker } from './dd-events.ts'
import { isFreeGift } from './studio-inspector-model.ts'

export type TimelineSpanMinutes = 15 | 30 | 60

export const TIMELINE_SPAN_OPTIONS: readonly TimelineSpanMinutes[] = [15, 30, 60]

export type TimelinePreviewSummary = {
  tagCls: 'ruby' | 'gold' | 'sapphire' | 'emerald' | 'neutral'
  tag: string
  text: string
}

export type TimelineSlot = {
  index: number
  startAt: number
  endAt: number
  centerAt: number
  danmaku: number
  danmakuPerMin: number
  paidRmb: number
  score: number
  heightPct: number
  peakTier?: 'S' | 'A' | 'B'
  marker?: DDTimelineMarker
  preview?: TimelinePreviewSummary
}

export type TimelineNeedle = {
  id: string
  kind: 'tier-s' | 'tier-a' | 'marker'
  leftPct: number
  occurredAt: number
  label?: string
}

export type TimelineModel = {
  firstStart: number
  latestEnd: number
  binMs: number
  peakPerMin: number
  slots: TimelineSlot[]
  needles: TimelineNeedle[]
}

function summarizeEventForPreview(ev: DDEvent): TimelinePreviewSummary {
  const senderPrefix = ev.sender ? `${ev.sender}：` : ''
  if (ev.kind === 'superchat') {
    return {
      tagCls: ev.amountRmb >= 500 ? 'ruby' : ev.amountRmb >= 100 ? 'gold' : 'sapphire',
      tag: `SC ${formatRmb(ev.amountRmb)}`,
      text: `${senderPrefix}${ev.text}`.slice(0, 48),
    }
  }
  if (ev.kind === 'guard') {
    return {
      tagCls: 'gold',
      tag: `${ev.giftName ?? '舰队'}${ev.amountRmb > 0 ? ` ${formatRmb(ev.amountRmb)}` : ''}`,
      text: `${senderPrefix}${ev.text}`.slice(0, 48),
    }
  }
  if (ev.kind === 'gift' && !isFreeGift(ev)) {
    return {
      tagCls: 'gold',
      tag: `礼物 ${formatGiftAmounts(ev)}`,
      text: `${senderPrefix}${ev.text}`.slice(0, 48),
    }
  }
  if (ev.isHost) {
    return { tagCls: 'sapphire', tag: '主播', text: `${senderPrefix}${ev.text}`.slice(0, 48) }
  }
  if (ev.isWatchedUid) {
    return { tagCls: 'sapphire', tag: '盯防', text: `${senderPrefix}${ev.text}`.slice(0, 48) }
  }
  return { tagCls: 'neutral', tag: '弹幕', text: `${senderPrefix}${ev.text}`.slice(0, 48) }
}

export function defaultSlotCountForSpan(spanMinutes: TimelineSpanMinutes): number {
  // Choose slot counts whose binMs is an exact integer multiple of 10s backend buckets:
  // 15m -> 45 slots (20s = 2x10s), 30m -> 60 slots (30s = 3x10s), 60m -> 60 slots (60s = 6x10s)
  return spanMinutes === 15 ? 45 : 60
}

export function buildTimelineModel(params: {
  buckets: readonly DDEnergyBucket[]
  markers: readonly DDTimelineMarker[]
  liveEvents?: readonly DDEvent[]
  spanMinutes: TimelineSpanMinutes
  slotCount?: number
  now?: number
}): TimelineModel {
  const slotCount = Math.max(12, params.slotCount ?? defaultSlotCountForSpan(params.spanMinutes))
  const totalMs = params.spanMinutes * 60_000
  const binMs = totalMs / slotCount

  let latestEnd = Math.ceil((params.now ?? Date.now()) / 10_000) * 10_000
  for (const b of params.buckets) {
    const end = b.bucketStartAt + 10_000
    if (end > latestEnd) latestEnd = end
  }
  const firstStart = latestEnd - totalMs

  const rawSlots = Array.from({ length: slotCount }, (_, index) => {
    const startAt = firstStart + index * binMs
    const endAt = startAt + binMs
    return {
      index,
      startAt,
      endAt,
      centerAt: startAt + binMs / 2,
      danmaku: 0,
      paidRmb: 0,
      peakTier: undefined as 'S' | 'A' | 'B' | undefined,
      marker: undefined as DDTimelineMarker | undefined,
      bestEvent: undefined as DDEvent | undefined,
    }
  })

  for (const b of params.buckets) {
    const center = b.bucketStartAt + 5000
    if (center < firstStart || center > latestEnd) continue
    const idx = Math.min(slotCount - 1, Math.max(0, Math.floor((center - firstStart) / binMs)))
    const slot = rawSlots[idx]!
    slot.danmaku += b.danmakuCount
    slot.paidRmb = Math.round((slot.paidRmb + b.paidAmountRmb) * 100) / 100
    if (b.peakTier) {
      if (!slot.peakTier || ddTierRank[b.peakTier] > ddTierRank[slot.peakTier]) {
        slot.peakTier = b.peakTier
      }
    }
  }

  for (const ev of params.liveEvents ?? []) {
    if (ev.occurredAt < firstStart || ev.occurredAt > latestEnd) continue
    const idx = Math.min(slotCount - 1, Math.max(0, Math.floor((ev.occurredAt - firstStart) / binMs)))
    const slot = rawSlots[idx]!
    const best = slot.bestEvent
    if (!best || ddTierRank[ev.tier] > ddTierRank[best.tier]
      || (ev.tier === best.tier && eventValueRmb(ev) > eventValueRmb(best))) {
      slot.bestEvent = ev
    }
  }

  const needles: TimelineNeedle[] = []
  for (const mk of params.markers) {
    if (mk.occurredAt < firstStart || mk.occurredAt > latestEnd) continue
    const idx = Math.min(slotCount - 1, Math.max(0, Math.floor((mk.occurredAt - firstStart) / binMs)))
    if (!rawSlots[idx]!.marker) rawSlots[idx]!.marker = mk
    const leftPct = Math.max(1, Math.min(99, ((mk.occurredAt - firstStart) / totalMs) * 100))
    needles.push({ id: `mk:${mk.id}`, kind: 'marker', leftPct, occurredAt: mk.occurredAt, label: mk.label })
  }

  let maxScore = 4
  let peakPerMin = 0
  const scored = rawSlots.map(slot => {
    const danmakuPerMin = Math.round((slot.danmaku * 60_000) / binMs)
    if (danmakuPerMin > peakPerMin) peakPerMin = danmakuPerMin
    const score = slot.danmaku + (slot.paidRmb > 0 ? Math.log10(slot.paidRmb + 1) * 14 : 0)
    if (score > maxScore) maxScore = score
    return { ...slot, danmakuPerMin, score }
  })

  const slots: TimelineSlot[] = scored.map(slot => {
    const heightPct = slot.score > 0 ? Math.max(16, Math.min(100, Math.round((slot.score / maxScore) * 100))) : 8
    if (slot.peakTier === 'S' || slot.peakTier === 'A') {
      const leftPct = Math.max(1, Math.min(99, ((slot.centerAt - firstStart) / totalMs) * 100))
      needles.push({
        id: `ev:${slot.index}`,
        kind: slot.peakTier === 'S' ? 'tier-s' : 'tier-a',
        leftPct,
        occurredAt: slot.centerAt,
      })
    }
    const preview: TimelinePreviewSummary | undefined = slot.marker
      ? { tagCls: 'emerald', tag: '锚点', text: slot.marker.label }
      : slot.bestEvent
        ? summarizeEventForPreview(slot.bestEvent)
        : slot.paidRmb > 0
          ? { tagCls: slot.peakTier === 'S' ? 'ruby' : 'gold', tag: `付费 ${formatRmb(slot.paidRmb)}`, text: `该时段产生 ${formatRmb(slot.paidRmb)} 付费互动` }
          : undefined

    return {
      index: slot.index,
      startAt: slot.startAt,
      endAt: slot.endAt,
      centerAt: slot.centerAt,
      danmaku: slot.danmaku,
      danmakuPerMin: slot.danmakuPerMin,
      paidRmb: slot.paidRmb,
      score: slot.score,
      heightPct,
      ...(slot.peakTier ? { peakTier: slot.peakTier } : {}),
      ...(slot.marker ? { marker: slot.marker } : {}),
      ...(preview ? { preview } : {}),
    }
  })

  return { firstStart, latestEnd, binMs, peakPerMin, slots, needles }
}

export function buildSmoothWavePaths(
  slots: readonly Pick<TimelineSlot, 'heightPct'>[],
  width = 600,
  height = 42,
): { strokePath: string; areaPath: string } {
  if (!slots.length) return { strokePath: '', areaPath: '' }
  const padTop = 6
  const padBot = 3
  const usableH = Math.max(1, height - padTop - padBot)
  const denom = Math.max(1, slots.length - 1)
  const pts = slots.map((slot, i) => [
    (i / denom) * width,
    padTop + (1 - Math.max(0, Math.min(100, slot.heightPct)) / 100) * usableH,
  ] as const)

  let d = `M ${pts[0]![0].toFixed(1)} ${pts[0]![1].toFixed(1)}`
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1]!
    const curr = pts[i]!
    const mx = ((prev[0] + curr[0]) / 2).toFixed(1)
    const my = ((prev[1] + curr[1]) / 2).toFixed(1)
    d += ` Q ${prev[0].toFixed(1)} ${prev[1].toFixed(1)} ${mx} ${my}`
  }
  const last = pts[pts.length - 1]!
  d += ` L ${last[0].toFixed(1)} ${last[1].toFixed(1)}`
  const areaPath = `${d} L ${width} ${height} L 0 ${height} Z`
  return { strokePath: d, areaPath }
}

export function computeAnchorWindowGeometry(params: {
  anchorAt: number | undefined
  firstStart: number
  latestEnd: number
  windowHalfMs?: number
}): { visible: boolean; leftPct: number; widthPct: number; playheadPct: number } {
  if (params.anchorAt === undefined) {
    return { visible: false, leftPct: 0, widthPct: 0, playheadPct: 100 }
  }
  const totalMs = Math.max(1, params.latestEnd - params.firstStart)
  const halfMs = params.windowHalfMs ?? 30_000
  if (params.anchorAt + halfMs < params.firstStart || params.anchorAt - halfMs > params.latestEnd) {
    return { visible: false, leftPct: 0, widthPct: 0, playheadPct: 0 }
  }
  const centerPct = Math.max(0, Math.min(100, ((params.anchorAt - params.firstStart) / totalMs) * 100))
  const halfPct = Math.max(3.5, (halfMs / totalMs) * 100)
  const rawLeft = Math.max(0, centerPct - halfPct)
  const rawRight = Math.min(100, centerPct + halfPct)
  const widthPct = Math.min(100, Math.max(4, rawRight - rawLeft))
  const leftPct = Math.max(0, Math.min(100 - widthPct, rawLeft))
  const playheadPct = widthPct > 0 ? Math.max(0, Math.min(100, ((centerPct - leftPct) / widthPct) * 100)) : 50
  return { visible: true, leftPct, widthPct, playheadPct }
}

export function formatRelativeAgo(targetAt: number, now: number): string {
  const secAgo = Math.max(0, Math.round((now - targetAt) / 1000))
  if (secAgo <= 5) return 'LIVE'
  const m = Math.floor(secAgo / 60)
  const s = secAgo % 60
  if (m === 0) return `-${s}s`
  return s > 0 ? `-${m}m ${String(s).padStart(2, '0')}s` : `-${m}m`
}

const markerClock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

export function formatMarkersForClipboard(markers: readonly DDTimelineMarker[]): string {
  return markers
    .slice()
    .sort((a, b) => a.occurredAt - b.occurredAt)
    .map(mk => `${markerClock.format(mk.occurredAt)} ${mk.label}`)
    .join('\n')
}

import {
  ddEventKindLabels,
  eventValueRmb,
  formatGiftAmounts,
  formatRmb,
  parseSpotlightQuery,
  type DDEnergyBucket,
  type DDEvent,
  type DDRoomRankItem,
  type DDRoomStats,
} from './dd-events.ts'

export type StudioInspectorTab = 'all' | 'focus' | 'stats' | 'clip'
export type StudioFocusCategory = 'all' | 'sc' | 'guard' | 'paidGift' | 'vip' | 'retracted'
export type StudioAmountThreshold = 0 | 30 | 100 | 500
export type StudioCardModel = 'L' | 'M' | 'S' | 'XS'

export const STUDIO_FOCUS_CATEGORIES: readonly {
  id: StudioFocusCategory
  label: string
  accent: 'neutral' | 'ruby' | 'gold' | 'sapphire'
}[] = [
  { id: 'all', label: '全部重点', accent: 'neutral' },
  { id: 'sc', label: 'SC', accent: 'ruby' },
  { id: 'guard', label: '大航海', accent: 'gold' },
  { id: 'paidGift', label: '付费礼物', accent: 'gold' },
  { id: 'vip', label: '主播/盯防', accent: 'sapphire' },
  { id: 'retracted', label: '撤回/房态', accent: 'neutral' },
]

export const STUDIO_AMOUNT_THRESHOLDS: readonly { min: StudioAmountThreshold; label: string }[] = [
  { min: 0, label: '不限' },
  { min: 30, label: '≥¥30' },
  { min: 100, label: '≥¥100' },
  { min: 500, label: '≥¥500' },
]

const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #4b5563 0%, #1f2937 100%)',
  'linear-gradient(135deg, #64748b 0%, #334155 100%)',
  'linear-gradient(135deg, #52525b 0%, #27272a 100%)',
  'linear-gradient(135deg, #475569 0%, #1e293b 100%)',
  'linear-gradient(135deg, #6b7280 0%, #374151 100%)',
  'linear-gradient(135deg, #57534e 0%, #292524 100%)',
] as const

const HOST_AVATAR_GRADIENT = 'linear-gradient(135deg, #3b82f6 0%, #1d4ed8 100%)'

type GiftValueFields = Pick<DDEvent, 'kind' | 'isPaid' | 'giftFaceValueRmb' | 'giftPaymentUnknown' | 'blindBoxName'>

export function isFocusGift(ev: GiftValueFields): boolean {
  return ev.kind === 'gift' && (ev.isPaid || ev.giftFaceValueRmb !== undefined)
}

export function isFreeGift(ev: GiftValueFields): boolean {
  return ev.kind === 'gift' && !isFocusGift(ev) && !ev.giftPaymentUnknown && !ev.blindBoxName
}

export function eventAmountLabel(ev: DDEvent): string | undefined {
  if (ev.kind === 'gift' && !isFreeGift(ev)) return formatGiftAmounts(ev)
  return ev.isPaid ? formatRmb(ev.amountRmb) : undefined
}

export function classifyStudioCardModel(ev: GiftValueFields & Pick<DDEvent, 'text' | 'titleChange'>): StudioCardModel {
  if (ev.titleChange) return 'S'
  if (ev.kind === 'superchat') return 'L'
  if (ev.kind === 'guard' || isFocusGift(ev)) return 'M'
  if (ev.kind === 'entry' || (ev.kind === 'room' && ev.text.length <= 42)) return 'XS'
  return 'S'
}

export function avatarMonogram(sender?: string, kind?: DDEvent['kind']): string {
  const trimmed = sender?.trim()
  if (trimmed) return [...trimmed][0]!.toUpperCase()
  if (kind === 'room') return '房'
  return 'DD'
}

export function avatarGradientFor(key: string, isHost?: boolean): string {
  if (isHost) return HOST_AVATAR_GRADIENT
  let hash = 0
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0
  }
  return AVATAR_GRADIENTS[Math.abs(hash) % AVATAR_GRADIENTS.length]!
}

export function isFocusWorthyEvent(ev: DDEvent): boolean {
  return ev.kind === 'superchat'
    || ev.kind === 'guard'
    || isFocusGift(ev)
    || Boolean(ev.isHost)
    || Boolean(ev.isWatchedUid)
    || Boolean(ev.retracted)
    || ev.kind === 'room'
}

export function matchesFocusCategory(ev: DDEvent, category: StudioFocusCategory): boolean {
  switch (category) {
    case 'all':
      return isFocusWorthyEvent(ev)
    case 'sc':
      return ev.kind === 'superchat'
    case 'guard':
      return ev.kind === 'guard'
    case 'paidGift':
      return ev.kind === 'gift' && ev.isPaid
    case 'vip':
      return Boolean(ev.isHost || ev.isWatchedUid)
    case 'retracted':
      return Boolean(ev.retracted) || ev.kind === 'room'
  }
}

export function countFocusCategories(events: readonly DDEvent[], minAmount: StudioAmountThreshold): Record<StudioFocusCategory, number> {
  const counts: Record<StudioFocusCategory, number> = {
    all: 0,
    sc: 0,
    guard: 0,
    paidGift: 0,
    vip: 0,
    retracted: 0,
  }
  for (const ev of events) {
    if (minAmount > 0 && eventValueRmb(ev) < minAmount) continue
    if (matchesFocusCategory(ev, 'all')) counts.all += 1
    if (matchesFocusCategory(ev, 'sc')) counts.sc += 1
    if (matchesFocusCategory(ev, 'guard')) counts.guard += 1
    if (matchesFocusCategory(ev, 'paidGift')) counts.paidGift += 1
    if (matchesFocusCategory(ev, 'vip')) counts.vip += 1
    if (matchesFocusCategory(ev, 'retracted')) counts.retracted += 1
  }
  return counts
}

export function matchesStudioSearch(ev: DDEvent, rawQuery: string): boolean {
  const trimmed = rawQuery.trim()
  if (!trimmed) return true
  const parsed = parseSpotlightQuery(trimmed)
  if (parsed.uid && ev.senderUid !== parsed.uid) {
    // A bare number in Studio can also be part of a title. Explicit uid: stays exact.
    return Boolean(ev.titleChange && trimmed === parsed.uid && ev.text.includes(trimmed))
  }
  if (parsed.minAmount !== undefined && eventValueRmb(ev) < parsed.minAmount) return false
  if (parsed.kinds?.length && !parsed.kinds.includes(ev.kind)) return false
  if (parsed.tiers?.length && !parsed.tiers.includes(ev.tier)) return false
  if (parsed.keywords.length) {
    const hay = `${ev.titleChange ? '改标题 更新标题 标题变更 ' : ''}${ev.text}\n${ev.sender ?? ''}\n${ev.senderUid ?? ''}\n${ev.giftName ?? ''}\n${ev.blindBoxName ?? ''}`.toLowerCase()
    if (!parsed.keywords.every(k => hay.includes(k.toLowerCase()))) return false
  }
  return true
}

export function eventBadgeInfo(ev: DDEvent, includeMedal = true): { cls: 'ruby' | 'gold' | 'sapphire' | 'neutral'; text: string } | undefined {
  if (ev.retracted) return { cls: 'neutral', text: '已撤回' }
  if (ev.kind === 'superchat') {
    const cls = ev.amountRmb >= 500 ? 'ruby' : ev.amountRmb >= 100 ? 'gold' : 'sapphire'
    return { cls, text: `SC ${formatRmb(ev.amountRmb)}` }
  }
  if (ev.kind === 'guard') {
    const role = ev.giftName ?? '舰队'
    return { cls: 'gold', text: ev.amountRmb > 0 ? `${role} ${formatRmb(ev.amountRmb)}` : role }
  }
  if (ev.kind === 'gift' && !isFreeGift(ev)) {
    return { cls: 'gold', text: `礼物 ${formatGiftAmounts(ev)}` }
  }
  if (ev.isHost) return { cls: 'sapphire', text: '主播' }
  if (ev.isWatchedUid) return { cls: 'sapphire', text: '盯防' }
  if (ev.kind === 'room') return { cls: 'neutral', text: ev.titleChange ? '改标题' : '房态' }
  if (includeMedal && ev.medal) return { cls: 'neutral', text: `Lv.${ev.medal.level}` }
  return undefined
}

const exportClock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

export function formatEventsForClipboard(events: readonly DDEvent[]): string {
  return events.map(ev => {
    const time = exportClock.format(ev.occurredAt)
    const badge = eventBadgeInfo(ev)?.text ?? ddEventKindLabels[ev.kind]
    const who = ev.sender ? `${ev.sender}${ev.senderUid ? ` (UID ${ev.senderUid})` : ''}` : (ev.senderUid ? `UID ${ev.senderUid}` : '系统')
    return `[${time}] [${badge}] ${who}: ${ev.text}`
  }).join('\n')
}

export type StudioHotWord = { phrase: string; count: number }

export type StudioRoomStatsView = DDRoomStats & {
  danmakuPerMin: number
  peakPerMin: number
  peakAt?: number
  hotWords: StudioHotWord[]
}

export function extractHotWords(events: readonly DDEvent[], now: number, windowMs = 300_000): StudioHotWord[] {
  const cutoff = now - windowMs
  const freq = new Map<string, number>()
  for (const ev of events) {
    if (ev.kind !== 'danmaku' || ev.occurredAt < cutoff) continue
    const normalized = ev.text.trim().replace(/\s+/g, ' ')
    if (normalized.length < 2 || normalized.length > 18) continue
    freq.set(normalized, (freq.get(normalized) ?? 0) + 1)
  }
  return [...freq.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([phrase, count]) => ({ phrase, count }))
}

export function buildStudioRoomStatsView(params: {
  roomId: string
  roomTitle?: string
  liveEvents: readonly DDEvent[]
  buckets: readonly DDEnergyBucket[]
  serverStats?: DDRoomStats
  now?: number
}): StudioRoomStatsView {
  const now = params.now ?? Date.now()
  const { roomId, liveEvents, buckets, serverStats } = params

  // Local aggregation from liveEvents as instant fallback / delta supplement
  let localDanmaku = 0
  let localPaidCount = 0
  let localPaidRmb = 0
  let localScRmb = 0
  let localScCount = 0
  let localGuardRmb = 0
  let localGuardCount = 0
  let localGiftRmb = 0
  let localGiftCount = 0
  let earliestAt = now
  const localParticipants = new Map<string, { uid: string; name: string; avatar?: string; paid: number; chat: number }>()

  for (const ev of liveEvents) {
    if (ev.occurredAt < earliestAt) earliestAt = ev.occurredAt
    if (ev.kind === 'danmaku') localDanmaku += 1
    if (ev.isPaid && ev.amountRmb > 0) {
      localPaidCount += 1
      localPaidRmb = Math.round((localPaidRmb + ev.amountRmb) * 100) / 100
      if (ev.kind === 'superchat') {
        localScCount += 1
        localScRmb = Math.round((localScRmb + ev.amountRmb) * 100) / 100
      } else if (ev.kind === 'guard') {
        localGuardCount += 1
        localGuardRmb = Math.round((localGuardRmb + ev.amountRmb) * 100) / 100
      } else if (ev.kind === 'gift') {
        localGiftCount += 1
        localGiftRmb = Math.round((localGiftRmb + ev.amountRmb) * 100) / 100
      }
    }
    if (ev.senderUid) {
      const existing = localParticipants.get(ev.senderUid) ?? {
        uid: ev.senderUid,
        name: ev.sender ?? `UID ${ev.senderUid}`,
        ...(ev.senderAvatar ? { avatar: ev.senderAvatar } : {}),
        paid: 0,
        chat: 0,
      }
      if (ev.sender) existing.name = ev.sender
      if (ev.senderAvatar) existing.avatar = ev.senderAvatar
      if (ev.kind === 'danmaku') existing.chat += 1
      if (ev.isPaid && ev.amountRmb > 0) existing.paid = Math.round((existing.paid + ev.amountRmb) * 100) / 100
      localParticipants.set(ev.senderUid, existing)
    }
  }

  const localTopPaid: DDRoomRankItem[] = [...localParticipants.values()]
    .filter(p => p.paid > 0)
    .sort((a, b) => b.paid - a.paid || b.chat - a.chat)
    .slice(0, 5)
    .map(p => ({ uid: p.uid, name: p.name, ...(p.avatar ? { avatar: p.avatar } : {}), value: p.paid }))

  const localTopChatters: DDRoomRankItem[] = [...localParticipants.values()]
    .filter(p => p.chat > 0)
    .sort((a, b) => b.chat - a.chat || b.paid - a.paid)
    .slice(0, 5)
    .map(p => ({ uid: p.uid, name: p.name, ...(p.avatar ? { avatar: p.avatar } : {}), value: p.chat }))

  const localActiveSpeakers = [...localParticipants.values()].reduce((acc, p) => acc + (p.chat > 0 ? 1 : 0), 0)

  // Danmaku velocity over the latest 60 seconds
  const oneMinAgo = now - 60_000
  let bucketDanmaku1m = 0
  let peakBucketDanmaku = 0
  let peakAt: number | undefined
  const fifteenMinAgo = now - 15 * 60_000
  for (const b of buckets) {
    if (b.bucketStartAt >= oneMinAgo - 10_000) bucketDanmaku1m += b.danmakuCount
    if (b.bucketStartAt >= fifteenMinAgo && b.danmakuCount > peakBucketDanmaku) {
      peakBucketDanmaku = b.danmakuCount
      peakAt = b.bucketStartAt
    }
  }
  const liveDanmaku1m = liveEvents.reduce((acc, ev) => acc + (ev.kind === 'danmaku' && ev.occurredAt >= oneMinAgo ? 1 : 0), 0)
  const danmakuPerMin = Math.max(bucketDanmaku1m, liveDanmaku1m)
  const peakPerMin = Math.max(danmakuPerMin, peakBucketDanmaku * 6)

  const useServerTotals = Boolean(serverStats && serverStats.totalEvents >= liveEvents.length)
  return {
    roomId,
    observedSinceAt: serverStats ? Math.min(serverStats.observedSinceAt, earliestAt) : earliestAt,
    title: serverStats?.title ?? params.roomTitle,
    areaName: serverStats?.areaName,
    titleChangeCount: serverStats?.titleChangeCount ?? 0,
    onlineCount: serverStats?.onlineCount,
    watchedCount: serverStats?.watchedCount,
    watchedText: serverStats?.watchedText,
    likeCount: serverStats?.likeCount,
    fansCount: serverStats?.fansCount,
    fansDelta: serverStats?.fansDelta,
    totalEvents: useServerTotals ? serverStats!.totalEvents : Math.max(liveEvents.length, serverStats?.totalEvents ?? 0),
    totalDanmaku: useServerTotals ? serverStats!.totalDanmaku : Math.max(localDanmaku, serverStats?.totalDanmaku ?? 0),
    activeSpeakers: useServerTotals ? serverStats!.activeSpeakers : Math.max(localActiveSpeakers, serverStats?.activeSpeakers ?? 0),
    paidCount: useServerTotals ? serverStats!.paidCount : Math.max(localPaidCount, serverStats?.paidCount ?? 0),
    paidTotalRmb: useServerTotals ? serverStats!.paidTotalRmb : Math.max(localPaidRmb, serverStats?.paidTotalRmb ?? 0),
    scRmb: useServerTotals ? serverStats!.scRmb : Math.max(localScRmb, serverStats?.scRmb ?? 0),
    scCount: useServerTotals ? serverStats!.scCount : Math.max(localScCount, serverStats?.scCount ?? 0),
    guardRmb: useServerTotals ? serverStats!.guardRmb : Math.max(localGuardRmb, serverStats?.guardRmb ?? 0),
    guardCount: useServerTotals ? serverStats!.guardCount : Math.max(localGuardCount, serverStats?.guardCount ?? 0),
    giftRmb: useServerTotals ? serverStats!.giftRmb : Math.max(localGiftRmb, serverStats?.giftRmb ?? 0),
    giftCount: useServerTotals ? serverStats!.giftCount : Math.max(localGiftCount, serverStats?.giftCount ?? 0),
    topPaid: serverStats?.topPaid.length ? serverStats.topPaid : localTopPaid,
    topChatters: serverStats?.topChatters.length ? serverStats.topChatters : localTopChatters,
    danmakuPerMin,
    peakPerMin,
    ...(peakAt ? { peakAt } : {}),
    hotWords: extractHotWords(liveEvents, now),
  }
}

export function formatCompactNumber(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(1)}亿`
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)}万`
  return Math.trunc(value).toLocaleString('zh-CN')
}

export function formatObservedDuration(sinceAt: number, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - sinceAt) / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)}`
}

/**
 * Clamps sampled video-edge RGB into a restrained, low-saturation optical tint
 * for Strategy A directional left-to-right ambient glass attenuation.
 */
export function clampAmbientRgb(r: number, g: number, b: number): string {
  const rn = Math.max(0, Math.min(255, r)) / 255
  const gn = Math.max(0, Math.min(255, g)) / 255
  const bn = Math.max(0, Math.min(255, b)) / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  let h = 0
  let s = 0
  const lRaw = (max + min) / 2
  if (max !== min) {
    const d = max - min
    s = lRaw > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6
    else if (max === gn) h = ((bn - rn) / d + 2) / 6
    else h = ((rn - gn) / d + 4) / 6
  }
  const clampedS = Math.min(s, 0.28)
  const clampedL = Math.max(0.56, Math.min(0.76, lRaw * 0.45 + 0.44))

  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t
    if (tt < 0) tt += 1
    if (tt > 1) tt -= 1
    if (tt < 1 / 6) return p + (q - p) * 6 * tt
    if (tt < 1 / 2) return q
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6
    return p
  }

  let ro: number
  let go: number
  let bo: number
  if (clampedS === 0) {
    ro = go = bo = clampedL
  } else {
    const q = clampedL < 0.5 ? clampedL * (1 + clampedS) : clampedL + clampedS - clampedL * clampedS
    const p = 2 * clampedL - q
    ro = hue2rgb(p, q, h + 1 / 3)
    go = hue2rgb(p, q, h)
    bo = hue2rgb(p, q, h - 1 / 3)
  }
  return `${Math.round(ro * 255)}, ${Math.round(go * 255)}, ${Math.round(bo * 255)}`
}

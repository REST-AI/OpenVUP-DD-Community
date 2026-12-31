import type { HistoryRoom } from './history-room.ts'
import { biliUidPattern, normalizeBiliUid, type FanMedal, type LiveEmote } from './live-danmaku.ts'

export type DDEventKind =
  | 'danmaku'
  | 'superchat'
  | 'gift'
  | 'guard'
  | 'entry'
  | 'room'

export type DDValueTier = 'S' | 'A' | 'B' | 'C'

export type DDEvent = HistoryRoom & {
  seq: number
  /** Stream cursor for a later enrichment of this same event. */
  revision?: number
  id: string
  roomSessionId: string
  occurredAt: number
  kind: DDEventKind
  titleChange?: { previous?: string; title: string; source: 'push' | 'poll' }
  tier: DDValueTier
  /** Amount counted in room totals and the sender’s contribution. */
  amountRmb: number
  /** Total face value of prizes in this gift event, including quantity. */
  giftFaceValueRmb?: number
  /** A prize can have neither a public box name nor a reliable face value. */
  fromBox?: true
  blindBoxName?: string
  giftPaymentUnknown?: true
  /** Identifies estimates so a reconnect cannot mistake a prize price for a payment. */
  giftAmountSource?: 'reported' | 'silver' | 'box' | 'item' | 'invalid'
  isPaid: boolean
  isHost?: true
  isWatchedUid?: true
  text: string
  textColor?: number
  sender?: string
  senderUid?: string
  senderAvatar?: string
  guardLevel?: 1 | 2 | 3
  medal?: FanMedal
  emotes?: LiveEmote[]
  iconUrl?: string
  giftId?: string
  tid?: string
  batchComboId?: string
  /** Only present on grouped display/search rows, never on ledger entries. */
  giftCombo?: { count: number; startedAt: number; endedAt: number }
  /** Local arrival flag. A delayed replay is history and cannot trigger a live alert. */
  giftBackfill?: true
  quantity?: number
  giftName?: string
  scExpiresAt?: number
  scDurationSec?: number
  scColor?: string
  retracted?: true
  repeatCount?: number
}

export type DDEnergyBucket = {
  roomId: string
  bucketStartAt: number
  danmakuCount: number
  paidAmountRmb: number
  paidCount: number
  peakTier?: 'S' | 'A' | 'B'
}

export type DDRoomRankItem = {
  uid: string
  name: string
  avatar?: string
  value: number
}

export type DDRoomStats = {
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
  fansCount?: number
  fansDelta?: number
  totalEvents: number
  totalDanmaku: number
  activeSpeakers: number
  paidCount: number
  paidTotalRmb: number
  scRmb: number
  scCount: number
  guardRmb: number
  guardCount: number
  giftRmb: number
  giftCount: number
  topPaid: DDRoomRankItem[]
  topChatters: DDRoomRankItem[]
}

export type DDUidRoomStat = HistoryRoom & {
  firstSeenAt: number
  lastSeenAt: number
  danmakuCount: number
  paidAmountRmb: number
  entryCount: number
}

export type DDUidFootprint = {
  uid: string
  names: string[]
  firstSeenAt: number
  lastSeenAt: number
  totalAmountRmb: number
  totalDanmakuCount: number
  guardLevel?: 1 | 2 | 3
  rooms: DDUidRoomStat[]
  recentEvents: DDEvent[]
}

export type DDTimelineMarker = HistoryRoom & {
  id: string
  roomSessionId: string
  occurredAt: number
  createdAt: number
  label: string
  triggerEvent?: Pick<DDEvent, 'seq' | 'kind' | 'tier' | 'amountRmb' | 'giftFaceValueRmb' | 'fromBox' | 'blindBoxName' | 'giftPaymentUnknown' | 'sender' | 'senderUid' | 'text'>
}

export type DDRoomPulse = {
  roomId: string
  event: DDEvent
  expiresAt: number
  acknowledged?: boolean
}

export type DDSearchQuery = {
  raw: string
  uid?: string
  minAmount?: number
  kinds?: DDEventKind[]
  tiers?: DDValueTier[]
  roomQuery?: string
  keywords: string[]
}

export const ddEventKindLabels: Record<DDEventKind, string> = {
  danmaku: '弹幕',
  superchat: '醒目留言',
  gift: '礼物',
  guard: '大航海',
  entry: '进场',
  room: '房间状态',
}

export const ddTierRank: Record<DDValueTier, number> = {
  S: 4,
  A: 3,
  B: 2,
  C: 1,
}

type EventValue = Pick<DDEvent, 'kind' | 'amountRmb' | 'giftFaceValueRmb' | 'giftPaymentUnknown' | 'fromBox' | 'blindBoxName'>

export function isBlindGift(event: Pick<DDEvent, 'fromBox' | 'blindBoxName' | 'giftFaceValueRmb'>) {
  return Boolean(event.fromBox || event.blindBoxName || event.giftFaceValueRmb !== undefined)
}

export type GiftValueFields = Pick<DDEvent, 'kind' | 'isPaid' | 'giftFaceValueRmb' | 'giftPaymentUnknown' | 'blindBoxName' | 'fromBox' | 'isHost' | 'isWatchedUid'>

export function isFocusGift(ev: GiftValueFields): boolean {
  return ev.kind === 'gift' && (ev.isPaid || ev.giftFaceValueRmb !== undefined)
}

export function isFreeGift(ev: GiftValueFields): boolean {
  return ev.kind === 'gift' && !ev.isPaid && !ev.giftPaymentUnknown && !isBlindGift(ev) && !ev.isHost && !ev.isWatchedUid
}

export function eventValueRmb(event: EventValue): number {
  const paid = Number.isFinite(event.amountRmb) && event.amountRmb > 0 ? event.amountRmb : 0
  if (event.kind !== 'gift') return paid
  const face = event.giftFaceValueRmb
  return Math.max(event.giftPaymentUnknown ? 0 : paid, face !== undefined && Number.isFinite(face) ? face : 0)
}

export function classifyValueTier(params: EventValue & {
  isHost?: boolean
  isWatchedUid?: boolean
}): DDValueTier {
  const amount = eventValueRmb(params)
  if (amount >= 500) return 'S'
  if (amount >= 100) return 'A'
  if (amount > 0 || params.isHost || params.isWatchedUid
    || (params.kind === 'gift' && (params.giftPaymentUnknown || isBlindGift(params)))) return 'B'
  return 'C'
}

export function shouldTriggerRoomPulse(
  event: EventValue & Pick<DDEvent, 'tier' | 'isHost' | 'isWatchedUid'>,
): boolean {
  if (event.tier === 'S' || event.tier === 'A') return true
  if (event.tier === 'B') {
    return Boolean(
      event.isHost
      || event.isWatchedUid
      || (event.kind !== 'gift' && eventValueRmb(event) >= 10)
      || event.kind === 'superchat'
      || event.kind === 'guard',
    )
  }
  return false
}

export function pulseLifetimeMs(tier: DDValueTier): number {
  return tier === 'S' ? 45_000 : 18_000
}

const intFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 })
const fracFormatter = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })

export function formatRmb(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '¥0'
  const rounded = Math.round(amount * 100) / 100
  return '¥' + (Number.isInteger(rounded) ? intFormatter.format(rounded) : fracFormatter.format(rounded))
}

export function formatGiftAmounts(event: Pick<DDEvent, 'amountRmb' | 'giftFaceValueRmb' | 'giftPaymentUnknown' | 'blindBoxName' | 'fromBox'>): string {
  const paid = event.giftPaymentUnknown ? '未知' : formatRmb(event.amountRmb)
  if (isBlindGift(event)) {
    const face = event.giftFaceValueRmb === undefined ? '未知' : formatRmb(event.giftFaceValueRmb)
    return `面值 ${face} · 计入 ${paid}`
  }
  return event.giftPaymentUnknown ? '计入未知' : paid
}

export function formatPulseSummary(event: DDEvent): { badge: string; detail: string } {
  if (event.kind === 'superchat') {
    return {
      badge: `${formatRmb(event.amountRmb)} SC`,
      detail: event.sender ? `${event.sender}：${event.text}` : event.text,
    }
  }
  if (event.kind === 'guard') {
    const role = event.guardLevel === 1 ? '总督' : event.guardLevel === 2 ? '提督' : '舰长'
    const qty = event.quantity && event.quantity > 1 ? ` ×${event.quantity}` : ''
    return {
      badge: `${role}${qty}`,
      detail: event.sender ? `${event.sender} 开通 ${role}` : event.text,
    }
  }
  if (event.kind === 'gift') {
    return {
      badge: isBlindGift(event) || event.giftPaymentUnknown ? formatGiftAmounts(event)
        : event.isPaid ? `${formatRmb(event.amountRmb)} 礼` : '礼物',
      detail: event.sender ? `${event.sender} ${event.text}` : event.text,
    }
  }
  if (event.isHost) {
    return {
      badge: '主播发言',
      detail: event.text,
    }
  }
  if (event.isWatchedUid) {
    return {
      badge: event.kind === 'entry' ? '★ 盯防进房' : '★ 盯防发言',
      detail: event.sender ? `${event.sender}：${event.text}` : event.text,
    }
  }
  return {
    badge: ddEventKindLabels[event.kind],
    detail: event.text,
  }
}

const kindAliases: Record<string, DDEventKind> = {
  sc: 'superchat',
  superchat: 'superchat',
  醒目留言: 'superchat',
  guard: 'guard',
  舰长: 'guard',
  提督: 'guard',
  总督: 'guard',
  大航海: 'guard',
  舰队: 'guard',
  gift: 'gift',
  礼物: 'gift',
  danmaku: 'danmaku',
  comment: 'danmaku',
  弹幕: 'danmaku',
  entry: 'entry',
  进房: 'entry',
  进场: 'entry',
  room: 'room',
}

const standaloneKindTokens: Record<string, DDEventKind> = {
  sc: 'superchat',
  醒目留言: 'superchat',
  大航海: 'guard',
}

export function parseSpotlightQuery(input: string): DDSearchQuery {
  const raw = input.trim()
  if (!raw) return { raw: '', keywords: [] }

  const tokens = raw.split(/\s+/).filter(Boolean)
  let uid: string | undefined
  let minAmount: number | undefined
  let roomQuery: string | undefined
  const kinds = new Set<DDEventKind>()
  const tiers = new Set<DDValueTier>()
  const keywords: string[] = []

  if (tokens.length === 1 && /^\d{4,20}$/.test(tokens[0]) && biliUidPattern.test(tokens[0])) {
    return { raw, uid: tokens[0], keywords: [] }
  }

  for (const token of tokens) {
    const lower = token.toLowerCase()
    const uidMatch = /^uid[:：](.+)$/i.exec(token)
    if (uidMatch) {
      const normalized = normalizeBiliUid(uidMatch[1])
      if (normalized) {
        uid = normalized
        continue
      }
    }

    const amountMatch = /^(?:[¥￥]\s*>=\s*|>=\s*|[¥￥]\s*|>\s*|min[:：])(\d+(?:\.\d{1,2})?)\+?$/i.exec(token)
    if (amountMatch) {
      const parsed = Number(amountMatch[1])
      if (Number.isFinite(parsed) && parsed >= 0) {
        minAmount = minAmount === undefined ? parsed : Math.max(minAmount, parsed)
        continue
      }
    }

    const roomMatch = /^(?:room|房|房间)[:：](.+)$/i.exec(token)
    if (roomMatch && roomMatch[1].trim()) {
      roomQuery = roomMatch[1].trim()
      continue
    }

    const tierMatch = /^tier[:：]([sabc,，]+)$/i.exec(token)
    if (tierMatch) {
      for (const part of tierMatch[1].toUpperCase().split(/[,，]/)) {
        if (part === 'S' || part === 'A' || part === 'B' || part === 'C') tiers.add(part)
      }
      continue
    }

    const explicitKindMatch = /^(?:(?:#)|(?:kind|type|类型)[:：])(.+)$/i.exec(token)
    if (explicitKindMatch) {
      const mapped = kindAliases[explicitKindMatch[1].trim().toLowerCase()]
      if (mapped) {
        kinds.add(mapped)
        continue
      }
    }

    if (lower === '付费礼物') {
      kinds.add('gift')
      minAmount = minAmount === undefined ? 0.01 : Math.max(minAmount, 0.01)
      continue
    }

    const standaloneKind = standaloneKindTokens[lower]
    if (standaloneKind) {
      kinds.add(standaloneKind)
      continue
    }

    keywords.push(token)
  }

  return {
    raw,
    ...(uid ? { uid } : {}),
    ...(minAmount !== undefined ? { minAmount } : {}),
    ...(kinds.size ? { kinds: [...kinds] } : {}),
    ...(tiers.size ? { tiers: [...tiers] } : {}),
    ...(roomQuery ? { roomQuery } : {}),
    keywords,
  }
}

export function isApplePlatform(platformOverride?: string): boolean {
  const source = platformOverride
    ?? (typeof navigator !== 'undefined'
      ? ((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
        || navigator.platform
        || navigator.userAgent)
      : '')
  return /Mac|iPhone|iPad|iPod/i.test(source)
}

export type ShortcutLabels = {
  spotlight: string
  marker: string
  markerAlt: string
  studioToggle: string
  studioPrev: string
  studioNext: string
  hotPrev: string
  hotNext: string
  audioToggle: string
  danmakuToggle: string
  composer: string
  sources: string
  sidebarToggle: string
  help: string
  layoutAuto: string
  clipToggle: string
  clipExport: string
}

export function shortcutLabels(apple = isApplePlatform()): ShortcutLabels {
  return {
    spotlight: apple ? '⌘K' : 'Ctrl+K',
    marker: 'M',
    markerAlt: apple ? '⌥M' : 'Alt+M',
    studioToggle: apple ? '⌥S' : 'Alt+S',
    studioPrev: '[',
    studioNext: ']',
    hotPrev: apple ? '⌥↑' : 'Alt+↑',
    hotNext: apple ? '⌥↓' : 'Alt+↓',
    audioToggle: 'A',
    danmakuToggle: 'D',
    composer: '/',
    sources: 'L',
    sidebarToggle: apple ? '⌘\\' : 'Ctrl+\\',
    help: '?',
    layoutAuto: '0',
    clipToggle: 'C',
    clipExport: apple ? '⌘↵' : 'Ctrl+Enter',
  }
}

export type GlobalShortcutAction =
  | 'spotlight'
  | 'marker'
  | 'studio-toggle'
  | 'studio-prev-room'
  | 'studio-next-room'
  | 'jump-prev-hot'
  | 'jump-next-hot'
  | 'audio-toggle'
  | 'danmaku-toggle'
  | 'sources-open'
  | 'sidebar-toggle'
  | 'help-open'
  | 'escape'

export type LayoutShortcutPreset = 'auto' | 1 | 4 | 8 | 16 | 32

const layoutDigitMap: Record<string, LayoutShortcutPreset> = {
  '0': 'auto',
  '1': 1,
  '2': 4,
  '3': 8,
  '4': 16,
  '5': 32,
}

export type ShortcutKeyEvent = {
  key: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  repeat?: boolean
  defaultPrevented?: boolean
}

export function matchLayoutShortcut(
  event: ShortcutKeyEvent,
  options: { inEditable: boolean; modalOpen: boolean; studioActive: boolean },
): LayoutShortcutPreset | null {
  if (event.defaultPrevented || event.repeat) return null
  if (options.inEditable || options.modalOpen || options.studioActive) return null
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null
  return layoutDigitMap[event.key] ?? null
}

export function matchGlobalShortcut(
  event: ShortcutKeyEvent,
  options: { apple: boolean; inEditable: boolean; modalOpen: boolean; studioActive: boolean },
): GlobalShortcutAction | null {
  if (event.defaultPrevented || event.repeat) return null
  const keyLower = (event.key || '').toLowerCase()
  const code = event.code || ''
  const meta = Boolean(event.metaKey)
  const ctrl = Boolean(event.ctrlKey)
  const alt = Boolean(event.altKey)
  const shift = Boolean(event.shiftKey)

  // Cmd+K on macOS, Ctrl+K on Windows/Linux
  const isSpotlightChord = !alt && !shift && (keyLower === 'k' || code === 'KeyK')
    && (options.apple ? (meta && !ctrl) : (ctrl && !meta))
  if (isSpotlightChord) return 'spotlight'

  // Cmd+\ on macOS, Ctrl+\ on Windows/Linux (toggle right control cabin; allowed even from inputs unless a modal is open)
  const isSidebarChord = !options.modalOpen && !alt && !shift
    && (event.key === '\\' || code === 'Backslash')
    && (options.apple ? (meta && !ctrl) : (ctrl && !meta))
  if (isSidebarChord) return 'sidebar-toggle'

  // Never hijack Cmd+M (macOS minimize) or Ctrl+M (browser tab mute)
  if ((meta || ctrl) && (keyLower === 'm' || code === 'KeyM')) return null

  if (event.key === 'Escape' && !meta && !ctrl && !alt) return 'escape'

  // Windows Alt+S must still exit after editing a clip title or a DVR setting.
  // Keep Option+S available for text input on macOS.
  if (options.studioActive && !options.apple && !options.modalOpen && alt && !meta && !ctrl && !shift
    && (keyLower === 's' || code === 'KeyS')) return 'studio-toggle'
  if (options.modalOpen || options.inEditable) return null

  // Alt/Option chords (use event.code fallback because macOS Option+M = 'µ' and Option+S = 'ß')
  if (alt && !meta && !ctrl && !shift) {
    if (keyLower === 'm' || code === 'KeyM') return 'marker'
    if (keyLower === 's' || code === 'KeyS') return 'studio-toggle'
    if (event.key === 'ArrowUp') return 'jump-prev-hot'
    if (event.key === 'ArrowDown') return 'jump-next-hot'
    return null
  }

  // '?' (Shift+/ on US keyboards) opens tutorial/shortcut FAQ
  if (!meta && !ctrl && !alt && event.key === '?') {
    return 'help-open'
  }

  // Plain single-key shortcuts when not inside editable controls or modals
  if (!meta && !ctrl && !alt && !shift) {
    if (keyLower === 'k') return 'spotlight'
    if (keyLower === 'm') return 'marker'
    if (keyLower === 'a') return 'audio-toggle'
    if (keyLower === 'd') return 'danmaku-toggle'
    if (keyLower === 'l') return 'sources-open'
    if (options.studioActive && event.key === '[') return 'studio-prev-room'
    if (options.studioActive && event.key === ']') return 'studio-next-room'
  }

  return null
}

import { classifyValueTier, ddTierRank, isFreeGift, eventValueRmb, formatGiftAmounts, formatRmb, isBlindGift, type DDEvent, type DDValueTier } from './dd-events.ts'
import { createGiftIndex } from './gift-identity.ts'
import { formatGiftText, type LiveGift } from './live-danmaku.ts'

export type GiftOverlayThreshold = 'off' | 'high' | 'standard' | 'paid' | 'all'

export type GiftOverlaySettings = {
  threshold: GiftOverlayThreshold
  opacity: number
}

export const DEFAULT_GIFT_OVERLAY: GiftOverlaySettings = {
  threshold: 'high',
  opacity: 84,
}

export const GIFT_THRESHOLD_OPTIONS: readonly {
  value: GiftOverlayThreshold
  label: string
  hint: string
}[] = [
  { value: 'off', label: '关闭', hint: '画面零遮挡，未读收礼汇总到顶栏' },
  { value: 'high', label: '仅高能 ≥¥100', hint: '默认 · 仅重磅礼物与盯防/主播/我上屏' },
  { value: 'standard', label: '常规 ≥¥10', hint: '中额付费礼与累计达标的连击上屏' },
  { value: 'paid', label: '全部付费', hint: '所有金瓜子付费礼与盲盒上屏' },
  { value: 'all', label: '全部含免费', hint: '包含银瓜子免费礼，按连击聚合' },
]

export const COMBO_SILENCE_MS = 8_000
export const COMBO_MAX_DURATION_MS = 60_000
export const GIFT_BACKFILL_CUTOFF_MS = 10_000

export type GiftDisplayGroup = {
  /** Stable key anchored on the group's first event so UI rows update in place without jumping. */
  key: string
  comboKey: string
  roomId: string
  giftId?: string
  giftName: string
  iconUrl?: string
  fromBox?: true
  blindBoxName?: string
  giftPaymentUnknown?: true
  sender?: string
  senderUid?: string
  senderAvatar?: string
  guardLevel?: 1 | 2 | 3
  isHost?: true
  isWatchedUid?: true
  isSelf?: true
  isPaid: boolean
  totalQuantity: number
  totalAmountRmb: number
  totalFaceValueRmb?: number
  effectiveValueRmb: number
  tier: DDValueTier
  comboCount: number
  startedAt: number
  endedAt: number
  firstEvent: DDEvent
  latestEvent: DDEvent
  memberIds: string[]
}

export type FoldedListItem =
  | { kind: 'event'; key: string; event: DDEvent }
  | { kind: 'gift-combo'; key: string; group: GiftDisplayGroup }

function roundRmb(value: number): number {
  return Math.round(value * 100) / 100
}

export function parseGiftOverlayThreshold(value: unknown): GiftOverlayThreshold {
  if (value === 'off' || value === 'high' || value === 'standard' || value === 'paid' || value === 'all') {
    return value
  }
  return DEFAULT_GIFT_OVERLAY.threshold
}

// Adapt the lightweight, newest-first /feed history without treating
// missing amounts from older servers as free gifts or a payment receipt.
export function wallGiftEvent(gift: LiveGift, seq: number, watched?: ReadonlySet<string>, ownerUid?: string): DDEvent {
  const amountRmb = gift.giftPaymentUnknown ? 0 : gift.amountRmb ?? 0
  const event: DDEvent = {
    ...gift, seq, roomSessionId: gift.roomSessionId ?? gift.roomId, kind: 'gift', text: formatGiftText(gift),
    amountRmb, isPaid: amountRmb > 0, tier: 'C',
    giftPaymentUnknown: gift.amountRmb === undefined || gift.giftPaymentUnknown ? true : undefined,
    isHost: gift.isHost || (gift.senderUid && gift.senderUid === ownerUid ? true : undefined),
    isWatchedUid: gift.senderUid && watched?.has(gift.senderUid) ? true : undefined,
  }
  event.tier = classifyValueTier(event)
  return event
}

/**
 * Safe combo grouping key:
 * - Never merges anonymous/masked senders (requires senderUid or batchComboId).
 * - Never merges unknown-payment gifts with known-payment gifts.
 * - Never merges blindbox prizes with direct purchases.
 */
export function giftComboKey(ev: Pick<
  DDEvent,
  'id' | 'roomId' | 'senderUid' | 'batchComboId' | 'giftId' | 'giftName' | 'text' | 'blindBoxName' | 'fromBox' | 'giftFaceValueRmb' | 'giftPaymentUnknown'
> & Partial<Pick<DDEvent, 'roomSessionId'>>): string {
  if (!ev.senderUid && !ev.batchComboId) return `anon:${ev.id}`
  return JSON.stringify([
    ev.roomId, ev.roomSessionId, ev.senderUid ? ['uid', ev.senderUid] : ['batch', ev.batchComboId],
    ev.giftId ? ['id', ev.giftId] : ['name', (ev.giftName || ev.text).trim()],
    isBlindGift(ev) ? ['blind', ev.blindBoxName] : 'direct',
    ev.giftPaymentUnknown ? 'unknown' : 'known',
  ])
}

export function giftDockLifetimeMs(group: Pick<GiftDisplayGroup, 'tier' | 'isWatchedUid' | 'isHost' | 'isSelf'>): number {
  if (group.tier === 'S') return 12_000
  if (group.tier === 'A') return 9_000
  if (group.isWatchedUid || group.isHost || group.isSelf) return 8_000
  return 6_500
}

export function giftDockPriority(group: Pick<GiftDisplayGroup, 'tier' | 'isWatchedUid' | 'isHost' | 'isSelf'>): number {
  if (group.tier === 'S') return 5
  if (group.tier === 'A') return 4
  if (group.isWatchedUid || group.isHost || group.isSelf) return 3
  if (group.tier === 'B') return 2
  return 1
}

export function matchesGiftThreshold(
  group: Pick<
    GiftDisplayGroup,
    'effectiveValueRmb' | 'isPaid' | 'isWatchedUid' | 'isHost' | 'isSelf' | 'giftPaymentUnknown' | 'blindBoxName' | 'fromBox'
  >,
  threshold: GiftOverlayThreshold,
): boolean {
  if (threshold === 'off') return false
  if (group.isWatchedUid || group.isHost || group.isSelf) return true
  switch (threshold) {
    case 'high':
      return group.effectiveValueRmb >= 100
    case 'standard':
      return group.effectiveValueRmb >= 10
    case 'paid':
      return group.isPaid || group.effectiveValueRmb > 0 || Boolean(group.giftPaymentUnknown) || Boolean(group.blindBoxName || group.fromBox)
    case 'all':
      return true
  }
}

/**
 * Mini non-focus tile badge threshold (locked to >= ¥100 Tier A/S or watched/host).
 */
export function shouldShowMiniTileGiftBadge(
  event: Pick<DDEvent, 'kind' | 'tier' | 'isWatchedUid' | 'isHost'>,
): boolean {
  if (event.kind !== 'gift') return true
  return ddTierRank[event.tier] >= ddTierRank.A || Boolean(event.isWatchedUid) || Boolean(event.isHost)
}

function giftNameOf(ev: DDEvent): string {
  if (ev.giftName?.trim()) return ev.giftName.trim()
  const match = /^送出\s+(.+?)\s+×\d+/.exec(ev.text)
  return match?.[1]?.trim() || ev.text
}

function createGiftGroup(ev: DDEvent, comboKey: string): GiftDisplayGroup {
  return {
    key: `combo:${ev.id}`, comboKey, roomId: ev.roomId,
    giftId: ev.giftId, giftName: giftNameOf(ev), blindBoxName: ev.blindBoxName,
    fromBox: isBlindGift(ev) ? true : undefined, giftPaymentUnknown: ev.giftPaymentUnknown,
    senderUid: ev.senderUid, isPaid: false, totalQuantity: 0, totalAmountRmb: 0,
    effectiveValueRmb: 0, tier: 'C', comboCount: 0, memberIds: [],
    startedAt: ev.giftCombo?.startedAt ?? ev.occurredAt, endedAt: ev.giftCombo?.endedAt ?? ev.occurredAt,
    firstEvent: ev, latestEvent: ev,
  }
}

function addEventToGroup(group: GiftDisplayGroup, ev: DDEvent, currentAccountUid?: string) {
  group.totalQuantity += ev.quantity ?? 1
  if (!ev.giftPaymentUnknown && Number.isFinite(ev.amountRmb) && ev.amountRmb > 0) {
    group.totalAmountRmb = roundRmb(group.totalAmountRmb + ev.amountRmb)
    group.isPaid = true
  }
  if (ev.giftFaceValueRmb !== undefined && Number.isFinite(ev.giftFaceValueRmb) && ev.giftFaceValueRmb >= 0) {
    group.totalFaceValueRmb = roundRmb((group.totalFaceValueRmb ?? 0) + ev.giftFaceValueRmb)
  }
  if (ev.isHost) group.isHost = true
  if (ev.isWatchedUid) group.isWatchedUid = true
  if (currentAccountUid && ev.senderUid === currentAccountUid) group.isSelf = true
  if (ev.iconUrl) group.iconUrl = ev.iconUrl
  if (ev.sender) group.sender = ev.sender
  if (ev.senderAvatar) group.senderAvatar = ev.senderAvatar
  if (ev.guardLevel) group.guardLevel = ev.guardLevel
  group.endedAt = ev.giftCombo?.endedAt ?? ev.occurredAt
  // Platform timestamps are sometimes rounded to seconds. They determine
  // the time window, but a later packet must not displace an existing row.
  if (ev.seq < group.firstEvent.seq) {
    group.firstEvent = ev
    group.key = `combo:${ev.id}`
  }
  if (ev.seq > group.latestEvent.seq) group.latestEvent = ev
  group.comboCount += ev.giftCombo?.count ?? 1
  group.memberIds.push(ev.id)
  const value = {
    kind: 'gift' as const, amountRmb: group.totalAmountRmb, giftFaceValueRmb: group.totalFaceValueRmb,
    fromBox: group.fromBox, giftPaymentUnknown: group.giftPaymentUnknown,
    isHost: group.isHost, isWatchedUid: group.isWatchedUid || group.isSelf,
  }
  group.effectiveValueRmb = eventValueRmb(value)
  group.tier = classifyValueTier(value)
}

/** A correction enriches the gift. The first broadcast owns the sender, session and row. */
export function reviseGiftEvent(first: DDEvent, update: DDEvent): DDEvent {
  const event: DDEvent = {
    ...first,
    revision: update.revision ?? update.seq,
    giftId: first.giftId ?? update.giftId,
    tid: first.tid ?? update.tid,
    batchComboId: first.batchComboId ?? update.batchComboId,
    iconUrl: first.iconUrl ?? update.iconUrl,
    amountRmb: update.amountRmb,
    isPaid: update.isPaid,
    tier: update.tier,
    giftPaymentUnknown: update.giftPaymentUnknown,
    giftAmountSource: update.giftAmountSource,
    giftFaceValueRmb: update.giftFaceValueRmb,
    fromBox: update.fromBox,
    blindBoxName: update.blindBoxName,
    text: update.text,
  }
  // A discarded role must not elevate a free gift. Otherwise the engine's
  // corrected tier is authoritative, including downgrades of a previous alert.
  if (first.isHost !== update.isHost || first.isWatchedUid !== update.isWatchedUid) {
    event.tier = classifyValueTier(event)
  }
  // Match the JSON replay shape and clear a previously unknown amount on correction.
  for (const key of Object.keys(event) as (keyof DDEvent)[]) {
    if (event[key] === undefined) delete event[key]
  }
  return event
}

/** Resolve identities in receipt order, then use platform time only for the combo windows. */
export function aggregateGiftCombos(
  events: readonly DDEvent[],
  options: { currentAccountUid?: string } = {},
): GiftDisplayGroup[] {
  const ordered = events.filter(ev => ev.kind === 'gift')
    .sort((a, b) => a.seq - b.seq || (a.revision ?? a.seq) - (b.revision ?? b.seq))
  const latest = new Map<string, DDEvent>()
  for (const ev of ordered) {
    const previous = latest.get(ev.id)
    if (!previous) latest.set(ev.id, ev)
    else if ((ev.revision ?? ev.seq) > (previous.revision ?? previous.seq)) latest.set(ev.id, reviseGiftEvent(previous, ev))
  }
  const deduped: DDEvent[] = []
  const reconcile = createGiftIndex<number>(latest.size)
  for (const ev of latest.values()) {
    reconcile(ev, () => deduped.push(ev) - 1, index => {
      const prev = deduped[index]!
      if ((ev.revision ?? ev.seq) < (prev.revision ?? prev.seq)) return false
      deduped[index] = reviseGiftEvent(prev, ev)
      return true
    })
  }

  deduped.sort((a, b) => a.occurredAt - b.occurredAt || a.seq - b.seq)
  return groupDistinctGifts(deduped, options.currentAccountUid)
}

function groupDistinctGifts(chronological: readonly DDEvent[], currentAccountUid?: string) {
  const groups: GiftDisplayGroup[] = []
  const activeByKey = new Map<string, GiftDisplayGroup>()
  for (const ev of chronological) {
    const key = giftComboKey(ev)
    // A grouped search row is already a complete (possibly capped) segment.
    const canMerge = !ev.giftCombo && !key.startsWith('anon:')
    let group = canMerge ? activeByKey.get(key) : undefined
    if (!group || ev.occurredAt - group.endedAt >= COMBO_SILENCE_MS
      || ev.occurredAt - group.startedAt >= COMBO_MAX_DURATION_MS
      || !Number.isSafeInteger(group.totalQuantity + (ev.quantity ?? 1))) {
      group = createGiftGroup(ev, key)
      groups.push(group)
      if (canMerge) activeByKey.set(key, group)
    }
    addEventToGroup(group, ev, currentAccountUid)
  }
  return groups
}

/** A projection for display and search only. Accounting always uses the individual events. */
export function giftGroupEvent(group: GiftDisplayGroup): DDEvent {
  const anchor = group.firstEvent
  if (group.comboCount === 1) return anchor
  return {
    ...anchor, tid: undefined, giftAmountSource: undefined, quantity: group.totalQuantity, amountRmb: group.totalAmountRmb,
    isPaid: group.isPaid, tier: group.tier, giftFaceValueRmb: group.totalFaceValueRmb,
    giftName: group.giftName, sender: group.sender, senderAvatar: group.senderAvatar, iconUrl: group.iconUrl,
    isWatchedUid: group.isWatchedUid, isHost: group.isHost,
    giftCombo: { count: group.comboCount, startedAt: group.startedAt, endedAt: group.endedAt },
    text: `送出 ${group.giftName} ×${group.totalQuantity}${group.blindBoxName ? `（来自${group.blindBoxName}）` : ''}`,
  }
}

// The mixed stream is intentionally small. Retain a bounded projection of
// recent gift rows independently so that fast chat cannot split a live combo.
export function projectGiftRows(events: readonly DDEvent[], currentAccountUid?: string) {
  const groups = aggregateGiftCombos(events, { currentAccountUid })
    .sort((a, b) => b.latestEvent.seq - a.latestEvent.seq)
  // Reserve paid/important history separately. Select by latest contribution,
  // then put the row back at its original anchor, even after a free-gift flood.
  const rows: DDEvent[] = []
  let free = 0
  let other = 0
  for (const group of groups) {
    const event = giftGroupEvent(group)
    if (isFreeGift(event) ? ++free <= 100 : ++other <= 200) rows.push(event)
    if (free >= 100 && other >= 200) break
  }
  return rows.sort((a, b) => b.seq - a.seq)
}

export function withGiftRows(events: readonly DDEvent[], gifts: readonly DDEvent[]): readonly DDEvent[] {
  if (!gifts.length) return events
  return [...events.filter(ev => ev.kind !== 'gift'), ...gifts].sort((a, b) => b.seq - a.seq)
}

export function displayEvent(item: FoldedListItem) {
  return item.kind === 'gift-combo' ? giftGroupEvent(item.group) : item.event
}

type DockOptions = {
  now: number
  threshold: GiftOverlayThreshold
  maxSlots: 0 | 1 | 2
  mountedAt?: number
  dismissedKeys?: ReadonlySet<string>
}

export function selectLiveGiftDockSlots(
  events: readonly DDEvent[],
  options: DockOptions & { currentAccountUid?: string },
): GiftDisplayGroup[] {
  return selectActiveGiftGroups(
    aggregateGiftCombos(events.filter(ev => !ev.giftBackfill), { currentAccountUid: options.currentAccountUid }),
    options,
  )
}

// Expiry and layout changes only re-evaluate visibility. A timer tick must
// not rebuild the transaction index or change the anchors of visible rows.
export function selectActiveGiftGroups(groups: readonly GiftDisplayGroup[], options: DockOptions): GiftDisplayGroup[] {
  if (options.threshold === 'off' || options.maxSlots <= 0) return []
  const minLiveAt = options.mountedAt !== undefined
    ? options.mountedAt - GIFT_BACKFILL_CUTOFF_MS
    : 0
  const active = groups.filter(group => {
    if (options.dismissedKeys?.has(group.key)) return false
    if (group.endedAt < minLiveAt) return false
    const age = options.now - group.endedAt
    if (age < -GIFT_BACKFILL_CUTOFF_MS || age > giftDockLifetimeMs(group)) return false
    return matchesGiftThreshold(group, options.threshold)
  })

  // High-tier eviction protection: rank by priority first, then recency.
  return active
    .sort((a, b) =>
      giftDockPriority(b) - giftDockPriority(a)
      || b.endedAt - a.endedAt
      || b.latestEvent.seq - a.latestEvent.seq,
    )
    .slice(0, options.maxSlots)
}

// Anchor every gift row at its first transaction, including singletons.
// An intervening message must stay above the combo when another gift arrives.
export function foldEventsWithGiftCombos(
  newestFirstEvents: readonly DDEvent[],
  options: { currentAccountUid?: string; reconciled?: boolean } = {},
): FoldedListItem[] {
  // Search already receives the latest version of every engine transaction.
  // Avoid re-indexing up to 32 × 4,000 retained events on every query.
  const groups = options.reconciled
    ? groupDistinctGifts(newestFirstEvents.filter(ev => ev.kind === 'gift')
      .sort((a, b) => a.occurredAt - b.occurredAt || a.seq - b.seq), options.currentAccountUid)
    : aggregateGiftCombos(newestFirstEvents, options)
  const anchors = new Map(groups.map(group => [group.firstEvent.id, group]))
  const out: FoldedListItem[] = []
  for (const event of newestFirstEvents) {
    if (event.kind !== 'gift') {
      out.push({ kind: 'event', key: event.id, event })
      continue
    }
    const group = anchors.get(event.id)
    if (!group) continue
    anchors.delete(event.id)
    out.push(group.comboCount === 1
      ? { kind: 'event', key: group.key, event: group.latestEvent }
      : { kind: 'gift-combo', key: group.key, group })
  }
  return out
}

export function formatGiftGroupAmount(group: Pick<GiftDisplayGroup, 'totalAmountRmb' | 'totalFaceValueRmb' | 'giftPaymentUnknown' | 'blindBoxName' | 'fromBox'>): string | undefined {
  if (group.giftPaymentUnknown || group.fromBox || group.blindBoxName || group.totalFaceValueRmb !== undefined) {
    return formatGiftAmounts({
      amountRmb: group.totalAmountRmb,
      giftFaceValueRmb: group.totalFaceValueRmb,
      giftPaymentUnknown: group.giftPaymentUnknown,
      blindBoxName: group.blindBoxName,
      fromBox: group.fromBox,
    })
  }
  return group.totalAmountRmb > 0 ? formatRmb(group.totalAmountRmb) : undefined
}

export function formatGiftGroupCompactAmount(group: Pick<GiftDisplayGroup, 'totalAmountRmb' | 'totalFaceValueRmb' | 'giftPaymentUnknown' | 'blindBoxName' | 'fromBox'>): string | undefined {
  if (group.totalFaceValueRmb !== undefined && group.totalFaceValueRmb >= group.totalAmountRmb) {
    return `面值 ${formatRmb(group.totalFaceValueRmb)}`
  }
  if (group.giftPaymentUnknown) return '金额未知'
  if (group.totalAmountRmb > 0) return formatRmb(group.totalAmountRmb)
  return undefined
}

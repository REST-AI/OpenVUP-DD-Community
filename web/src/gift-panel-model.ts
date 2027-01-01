import type { CommerceGiftItem } from './commerce-types.ts'

export const HIGH_VALUE_GUARD_BATTERIES = 1000 // ¥100
export const HIGH_VALUE_ARM_LOCK_MS = 260
export const HIGH_VALUE_ARM_EXPIRE_MS = 3000

export type GiftSortMode = 'rank' | 'asc' | 'desc'

export type GiftPanelTab = {
  id: string
  label: string
  kind: 'all' | 'label' | 'blindbox' | 'bag'
  count?: number
}

const GENERIC_LABELS = new Set(['礼物', '背包', '银瓜子', '盲盒'])

export function nextGiftSortMode(current: GiftSortMode): GiftSortMode {
  if (current === 'rank') return 'asc'
  if (current === 'asc') return 'desc'
  return 'rank'
}

export function giftTotalBatteries(gift: Pick<CommerceGiftItem, 'category' | 'unitPrice'>, qty: number): number {
  if (gift.category === 'bag') return 0
  return Number((gift.unitPrice * qty).toFixed(4))
}

export function giftCostCny(gift: Pick<CommerceGiftItem, 'category' | 'unitPrice' | 'cnyPerUnit'>, qty: number): number | null {
  if (gift.category === 'bag') return 0
  if (gift.cnyPerUnit == null) return null
  return Number((gift.unitPrice * qty * gift.cnyPerUnit).toFixed(3))
}

export function formatCnyAmount(amount: number): string {
  if (Number.isInteger(amount)) return `¥${amount.toLocaleString('zh-CN')}`
  return `¥${Number(amount.toFixed(3))}`
}

export function requiresHighValueGuard(gift: Pick<CommerceGiftItem, 'category' | 'unitPrice'>, qty: number): boolean {
  if (gift.category === 'bag') return false
  return giftTotalBatteries(gift, qty) >= HIGH_VALUE_GUARD_BATTERIES
}

/**
 * Derive tabs strictly from real platform catalog metadata:
 * - "全部" (always first)
 * - distinct non-generic platform `categoryLabel` groups (e.g. 限定 / 活动 / 特权)
 * - "盲盒" (when blindbox items exist)
 * - "背包" (always shown so users can check inventory/empty bag state, with live item count)
 */
export function buildGiftPanelTabs(items: readonly CommerceGiftItem[]): GiftPanelTab[] {
  const tabs: GiftPanelTab[] = [{ id: 'all', label: '全部', kind: 'all' }]
  const seenLabels = new Set<string>()
  let hasBlindbox = false
  let bagCount = 0

  for (const item of items) {
    if (item.category === 'bag') {
      if ((item.bagStock ?? 0) > 0 && !item.unavailableReason) bagCount += 1
      continue
    }
    if (item.category === 'blindbox') hasBlindbox = true
    const label = item.categoryLabel?.trim()
    if (label && !GENERIC_LABELS.has(label) && !seenLabels.has(label)) {
      seenLabels.add(label)
      tabs.push({ id: `label:${label}`, label, kind: 'label' })
    }
  }

  if (hasBlindbox) {
    tabs.push({ id: 'blindbox', label: '盲盒', kind: 'blindbox' })
  }

  tabs.push({ id: 'bag', label: '背包', kind: 'bag', count: bagCount })
  return tabs
}

export function filterAndSortGifts(
  items: readonly CommerceGiftItem[],
  params: { tab: string; search: string; sort: GiftSortMode },
): CommerceGiftItem[] {
  const query = params.search.trim().toLowerCase()
  const ranked = items.map((item, rank) => ({ item, rank }))

  const filtered = ranked.filter(({ item }) => {
    if (query) {
      const hitName = item.name.toLowerCase().includes(query)
      const hitLabel = item.categoryLabel?.toLowerCase().includes(query) ?? false
      const hitPrice = String(item.unitPrice).includes(query)
      const hitId = item.id.toLowerCase().includes(query)
        || (item.platformGiftId?.toLowerCase().includes(query) ?? false)
      if (!hitName && !hitLabel && !hitPrice && !hitId) return false
      if (params.tab === 'bag' && item.category !== 'bag') return false
      if (params.tab === 'blindbox' && item.category !== 'blindbox') return false
      if (params.tab.startsWith('label:') && item.categoryLabel !== params.tab.slice(6)) return false
      return true
    }

    if (params.tab === 'all') {
      return item.category !== 'bag'
    }
    if (params.tab === 'bag') {
      return item.category === 'bag'
    }
    if (params.tab === 'blindbox') {
      return item.category === 'blindbox'
    }
    if (params.tab.startsWith('label:')) {
      return item.category !== 'bag' && item.categoryLabel === params.tab.slice(6)
    }
    return item.category !== 'bag'
  })

  if (params.sort === 'asc') {
    filtered.sort((a, b) => a.item.unitPrice - b.item.unitPrice || a.rank - b.rank)
  } else if (params.sort === 'desc') {
    filtered.sort((a, b) => b.item.unitPrice - a.item.unitPrice || a.rank - b.rank)
  } else {
    filtered.sort((a, b) => a.rank - b.rank)
  }

  return filtered.map(entry => entry.item)
}

export function formatShortExpiry(expiresAt: number | undefined, fallbackLabel: string | undefined, now: number): { text?: string; urgent: boolean } {
  if (expiresAt === undefined) {
    if (!fallbackLabel || fallbackLabel === '长期有效') return { text: undefined, urgent: false }
    return { text: fallbackLabel, urgent: false }
  }
  const remainMs = expiresAt - now
  if (remainMs <= 0) return { text: '已过期', urgent: true }
  const totalMinutes = Math.ceil(remainMs / 60_000)
  if (totalMinutes < 60) return { text: `${totalMinutes}分到期`, urgent: true }
  const hours = Math.floor(totalMinutes / 60)
  if (hours < 24) return { text: `${hours}h到期`, urgent: true }
  const days = Math.floor(hours / 24)
  return { text: `${days}天`, urgent: days <= 1 }
}

export function formatGiftCardPrice(gift: CommerceGiftItem, expiry?: { text?: string; urgent: boolean }): string {
  if (gift.category === 'bag') {
    return expiry?.urgent && expiry.text ? expiry.text : '免费'
  }
  if (gift.unitLabel === '电池') return `${gift.unitPrice}电`
  return `${gift.unitPrice}${gift.unitLabel}`
}

export function formatGiftStageSubtitle(gift: CommerceGiftItem, expiry?: { text?: string; urgent: boolean }): string {
  if (gift.category === 'bag') {
    const parts = [`余 ${gift.bagStock ?? 0}`]
    if (expiry?.text) parts.push(expiry.text)
    return parts.join(' · ')
  }
  const unit = gift.unitLabel === '电池' ? `${gift.unitPrice}电` : `${gift.unitPrice}${gift.unitLabel}`
  if (gift.category === 'blindbox') {
    return `${unit} · 随机开出`
  }
  const cny = giftCostCny(gift, 1)
  return cny != null ? `${unit} · ${formatCnyAmount(cny)}` : unit
}

export function formatGiftSendCta(gift: CommerceGiftItem, qty: number): string {
  if (gift.category === 'bag') return `赠送 · 背包×${qty}`
  const cny = giftCostCny(gift, qty)
  if (cny != null) return `赠送 · ${formatCnyAmount(cny)}`
  const total = giftTotalBatteries(gift, qty)
  return `赠送 · ${total}${gift.unitLabel === '电池' ? '电' : gift.unitLabel}`
}

export function formatGiftArmedCta(gift: CommerceGiftItem, qty: number): string {
  const cny = giftCostCny(gift, qty)
  if (cny != null) return `再点确认 · ${formatCnyAmount(cny)}`
  return `再点确认 · ${giftTotalBatteries(gift, qty)}电`
}

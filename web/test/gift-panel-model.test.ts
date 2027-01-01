import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CommerceGiftItem } from '../src/commerce-types.ts'
import {
  buildGiftPanelTabs,
  filterAndSortGifts,
  formatGiftCardPrice,
  formatCnyAmount,
  formatGiftStageSubtitle,
  formatShortExpiry,
  nextGiftSortMode,
  requiresHighValueGuard,
} from '../src/gift-panel-model.ts'

const sampleItems: readonly CommerceGiftItem[] = [
  { id: 'lamp', platformGiftId: '1', name: '粉丝团灯牌', category: 'catalog', categoryLabel: '礼物', unitPrice: 1, unitLabel: '电池', cnyPerUnit: 0.1, glyph: 'badge', quoteVersion: 'v1' },
  { id: 'blind', platformGiftId: '2', name: '心动盲盒', category: 'blindbox', categoryLabel: '限定', unitPrice: 150, unitLabel: '电池', cnyPerUnit: 0.1, glyph: 'box', quoteVersion: 'v2' },
  { id: 'tea', platformGiftId: '3', name: '暖冬奶茶', category: 'catalog', categoryLabel: '礼物', unitPrice: 52, unitLabel: '电池', cnyPerUnit: 0.1, glyph: 'flower', quoteVersion: 'v3' },
  { id: 'crown', platformGiftId: '4', name: '星辰桂冠', category: 'catalog', categoryLabel: '限定', unitPrice: 1000, unitLabel: '电池', cnyPerUnit: 0.1, glyph: 'spark', quoteVersion: 'v4' },
  { id: 'bag-1', platformGiftId: '5', name: '小心心', category: 'bag', categoryLabel: '背包', unitPrice: 0, unitLabel: '背包', glyph: 'heart', bagBatchId: 'b1', bagStock: 5, quoteVersion: 'v5' },
  { id: 'bag-2', platformGiftId: '6', name: '过期礼', category: 'bag', categoryLabel: '背包', unitPrice: 0, unitLabel: '背包', glyph: 'box', bagBatchId: 'b2', bagStock: 2, unavailableReason: '已过期', quoteVersion: 'v6' },
]

test('buildGiftPanelTabs derives platform category labels without favorites tab', () => {
  const tabs = buildGiftPanelTabs(sampleItems)
  assert.deepEqual(
    tabs.map(t => ({ id: t.id, label: t.label, count: t.count })),
    [
      { id: 'all', label: '全部', count: undefined },
      { id: 'label:限定', label: '限定', count: undefined },
      { id: 'blindbox', label: '盲盒', count: undefined },
      { id: 'bag', label: '背包', count: 1 },
    ],
  )
})

test('filterAndSortGifts preserves original platform rank and supports 3-state price sorting', () => {
  assert.deepEqual(
    filterAndSortGifts(sampleItems, { tab: 'all', search: '', sort: 'rank' }).map(i => i.id),
    ['lamp', 'blind', 'tea', 'crown'],
  )
  assert.deepEqual(
    filterAndSortGifts(sampleItems, { tab: 'all', search: '', sort: 'asc' }).map(i => i.id),
    ['lamp', 'tea', 'blind', 'crown'],
  )
  assert.deepEqual(
    filterAndSortGifts(sampleItems, { tab: 'all', search: '', sort: 'desc' }).map(i => i.id),
    ['crown', 'blind', 'tea', 'lamp'],
  )
  assert.deepEqual(
    filterAndSortGifts(sampleItems, { tab: 'label:限定', search: '', sort: 'rank' }).map(i => i.id),
    ['blind', 'crown'],
  )
  assert.deepEqual(
    filterAndSortGifts(sampleItems, { tab: 'bag', search: '', sort: 'rank' }).map(i => i.id),
    ['bag-1', 'bag-2'],
  )
  // Searching in "all" also finds bag items by name
  assert.deepEqual(
    filterAndSortGifts(sampleItems, { tab: 'all', search: '小心心', sort: 'rank' }).map(i => i.id),
    ['bag-1'],
  )
})

test('nextGiftSortMode cycles rank -> asc -> desc -> rank', () => {
  assert.equal(nextGiftSortMode('rank'), 'asc')
  assert.equal(nextGiftSortMode('asc'), 'desc')
  assert.equal(nextGiftSortMode('desc'), 'rank')
})

test('requiresHighValueGuard triggers at >= 1000 batteries (¥100) including multiplied quantities, never for bag', () => {
  assert.equal(requiresHighValueGuard(sampleItems[0], 1), false) // 1
  assert.equal(requiresHighValueGuard(sampleItems[1], 6), false) // 900
  assert.equal(requiresHighValueGuard(sampleItems[1], 7), true)  // 1050
  assert.equal(requiresHighValueGuard(sampleItems[3], 1), true)  // 1000
  assert.equal(requiresHighValueGuard(sampleItems[4], 99), false) // bag
})

test('formatGiftStageSubtitle and card price stay concise and match real backend fields', () => {
  assert.equal(formatGiftStageSubtitle(sampleItems[1]), '150电 · 随机开出')
  assert.equal(formatGiftStageSubtitle(sampleItems[2]), '52电 · ¥5.2')
  const now = 1_000_000
  const urgent = formatShortExpiry(now + 2 * 3600_000, undefined, now)
  assert.deepEqual(urgent, { text: '2h到期', urgent: true })
  assert.equal(formatGiftCardPrice(sampleItems[4], urgent), '2h到期')
  assert.equal(formatGiftStageSubtitle(sampleItems[4], urgent), '余 5 · 2h到期')
})

test('displayed gift totals preserve single-gold precision', () => {
  assert.equal(formatCnyAmount(0.001), '¥0.001')
  assert.equal(formatCnyAmount(0.123), '¥0.123')
  assert.equal(formatCnyAmount(0.29 * 3 * 0.1), '¥0.087')
})

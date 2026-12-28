import { createGiftIndex } from '../src/gift-identity.ts'
import { mergeValuation, projectGiftAmounts, type GiftAmounts, type GiftValuation } from '../src/gift-valuation.ts'
import type { GiftEvent } from './live-gifts.ts'

export type GiftFields = GiftAmounts & { giftId?: string; batchComboId?: string; iconUrl?: string }

type Transaction<T> = {
  value: T
  fields: GiftFields
  valuation: GiftValuation
}

function project(valuation: GiftValuation, { gift }: GiftEvent, previous?: GiftFields): GiftFields {
  return {
    ...projectGiftAmounts(valuation),
    giftId: previous?.giftId ?? gift.giftId,
    batchComboId: previous?.batchComboId ?? gift.batchComboId,
    iconUrl: previous?.iconUrl ?? gift.iconUrl,
  }
}

/**
 * The event engine and the lightweight feed share the same reconciliation
 * rules. Each owns its own bounded index and its own cursor/identity space.
 * One transaction may cover several distinct items in a V2 envelope.
 */
export function createGiftTransactions<T>(limit: number, retention: { rooms: number; perRoom: number; includeValuation?: boolean }) {
  const reconcile = createGiftIndex<Transaction<T>>(limit, retention)

  return function receive(
    roomId: string,
    input: GiftEvent,
    create: (fields: GiftFields, valuation: GiftValuation) => T,
    revise: (current: T, fields: GiftFields, valuation: GiftValuation) => void,
  ): T | undefined {
    const { gift, payment: { transactionId: tid }, valuation } = input
    return reconcile({ ...gift, roomId, tid }, () => {
      const fields = project(valuation, input)
      return { fields, valuation, value: create(fields, valuation) }
    }, existing => {
      const old = existing.valuation
      if (old.currency && valuation.currency && old.currency !== valuation.currency) return false
      const previous = existing.fields
      existing.valuation = mergeValuation(old, valuation)
      const next = project(existing.valuation, input, previous)
      // The classic feed also reconciles across SSE connections. A fact
      // which is insufficient now may complete an earlier partial message.
      const newFacts = retention.includeValuation && existing.valuation !== old
      if (!newFacts && (Object.keys(next) as (keyof GiftFields)[]).every(field => next[field] === previous[field])) return false
      // Only enrich gift facts. Never restore a masked sender from another
      // broadcast or change the original occurrence time / timeline anchor.
      existing.fields = next
      revise(existing.value, next, existing.valuation)
      return true
    })?.value
  }
}

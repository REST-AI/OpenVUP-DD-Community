import type { DDEvent } from './dd-events.ts'

// Only public broadcast amounts (in RMB for the whole quantity). A missing
// currency or a later blind-box disclosure can change how they are used.
export type GiftPayment = { amountRmb?: number; giftFaceValueRmb?: number; transactionId?: string; blindGiftName?: string }
export type GiftValuation = {
  currency?: 'gold' | 'silver'
  reported?: number | null
  itemValue?: number
  boxCost?: number
  fromBox?: true
  boxName?: string
}

export function giftPayment(value: GiftValuation): GiftPayment {
  const payment: GiftPayment = {}
  if (value.boxName) payment.blindGiftName = value.boxName
  if (value.currency === 'silver') payment.amountRmb = 0
  if (value.currency === 'gold') {
    const amount = value.reported === undefined ? (value.fromBox ? value.boxCost : value.itemValue) : value.reported
    if (amount != null) payment.amountRmb = amount
    if (value.fromBox && value.itemValue !== undefined) payment.giftFaceValueRmb = value.itemValue
  }
  return payment
}

// A sparse projection must not turn an explicitly malformed total into an
// estimated payment. Allow a later, valid reported total to resolve it.
export function mergeValuation(old: GiftValuation, incoming: GiftValuation): GiftValuation {
  const merged: GiftValuation = {
    currency: old.currency ?? incoming.currency,
    reported: old.reported ?? incoming.reported ?? (old.reported === null || incoming.reported === null ? null : undefined),
    itemValue: incoming.fromBox && !old.fromBox ? incoming.itemValue ?? old.itemValue : old.itemValue ?? incoming.itemValue,
    boxCost: old.boxCost ?? incoming.boxCost,
    fromBox: old.fromBox ?? incoming.fromBox,
    boxName: old.boxName ?? incoming.boxName,
  }
  return (Object.keys(merged) as (keyof GiftValuation)[]).every(key => merged[key] === old[key]) ? old : merged
}

export type GiftAmounts = Pick<DDEvent, 'amountRmb' | 'giftAmountSource' | 'giftPaymentUnknown'
  | 'giftFaceValueRmb' | 'fromBox' | 'blindBoxName'>

export function projectGiftAmounts(valuation: GiftValuation): GiftAmounts {
  const payment = giftPayment(valuation)
  return {
    amountRmb: payment.amountRmb ?? 0,
    giftAmountSource: valuation.currency === 'silver' ? 'silver'
      : valuation.reported === null ? 'invalid'
        : payment.amountRmb === undefined ? undefined
          : valuation.reported !== undefined ? 'reported' : valuation.fromBox ? 'box' : 'item',
    giftPaymentUnknown: payment.amountRmb === undefined ? true : undefined,
    giftFaceValueRmb: payment.giftFaceValueRmb,
    fromBox: valuation.fromBox,
    blindBoxName: payment.blindGiftName,
  }
}

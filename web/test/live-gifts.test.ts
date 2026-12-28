import assert from 'node:assert/strict'
import test from 'node:test'
import { readGiftEvents, readGifts } from '../server/live-gifts.ts'

const castle = {
  giftName: '浪漫城堡', giftId: 32132, num: 1, coin_type: 'gold',
  price: 2_233_000, total_coin: 15_000, tid: 'castle-order',
  blind_gift: { original_gift_name: '心动盲盒', original_gift_price: 15_000 },
}

function payment(changes: Record<string, unknown>) {
  return readGiftEvents('SEND_GIFT', { ...castle, ...changes })[0].payment
}

test('legacy blind gift keeps the box transaction, prize face value and public gift projection separate', () => {
  assert.deepEqual(payment({}), {
    amountRmb: 15, giftFaceValueRmb: 2233, blindGiftName: '心动盲盒', transactionId: 'castle-order',
  })
  assert.deepEqual(readGifts('SEND_GIFT', castle), [{ giftName: '浪漫城堡', giftId: '32132', quantity: 1 }])
  assert.deepEqual(payment({ num: 2, total_coin: '25000', price: '2000' }), {
    amountRmb: 25, giftFaceValueRmb: 4, blindGiftName: '心动盲盒', transactionId: 'castle-order',
  })
})

test('missing amounts use only the documented unit for each value, and explicit zero is preserved', () => {
  assert.equal(payment({ total_coin: undefined, num: 2 }).amountRmb, 30)
  assert.equal(payment({ total_coin: 0 }).amountRmb, 0)
  assert.equal(payment({ price: undefined }).giftFaceValueRmb, undefined)
  const noBoxPrice = payment({ total_coin: undefined, blind_gift: { original_gift_id: 32251 } })
  assert.equal(noBoxPrice.amountRmb, undefined)
  assert.equal(noBoxPrice.giftFaceValueRmb, 2233)
  const plain = payment({ blind_gift: {}, total_coin: undefined, num: 2, price: 1000 })
  assert.equal(plain.amountRmb, 2)
  assert.equal(plain.giftFaceValueRmb, undefined)
  assert.equal(payment({ total_coin: undefined, price: Number.MAX_SAFE_INTEGER, num: 2 }).giftFaceValueRmb, undefined)
})

test('silver and unspecified currencies never give a blind prize a yuan face value', () => {
  const silver = payment({ coin_type: 'silver' })
  assert.equal(silver.amountRmb, 0)
  assert.equal(silver.giftFaceValueRmb, undefined)
  const unknown = payment({ coin_type: undefined })
  assert.equal(unknown.amountRmb, undefined)
  assert.equal(unknown.giftFaceValueRmb, undefined)
})

test('V2 attaches per-item payments to each valid gift in a mixed blind-box envelope', () => {
  // Envelope tag 9 is a 15-yuan box. Tag 10 lists two castles with a discounted
  // 25-yuan total, a zero-count item, a malformed item, then a 2-yuan flower
  // with no transaction total. The first item also has a cumulative combo total.
  const pb = 'ShcIBxD7+wEaDOW/g+WKqOebsuebkjCYdVIuCIT7ARIM5rWq5ryr5Z+O5aChGAIoqKWIATiowwFCBGdvbGRKBHR4LWFw/6ziBFIUEgbml6DmlYgYACioRkoFd3JvbmdSAYBSGAgHEgPoirEYASjQD0IEZ29sZEoEdHgtYg=='
  const parsed = readGiftEvents('SEND_GIFT_V2', { pb })
  assert.deepEqual(parsed.map(({ gift, payment }) => ({ gift, payment })), [
    {
      gift: { giftName: '浪漫城堡', giftId: '32132', quantity: 2 },
      payment: { amountRmb: 25, giftFaceValueRmb: 4466, transactionId: 'tx-a', blindGiftName: '心动盲盒' },
    },
    {
      gift: { giftName: '花', giftId: '7', quantity: 1 },
      payment: { amountRmb: 15, giftFaceValueRmb: 2, transactionId: 'tx-b', blindGiftName: '心动盲盒' },
    },
  ])
  assert.deepEqual(readGifts('SEND_GIFT_V2', { pb }), parsed.map(event => event.gift))
})

test('reads batch IDs per V2 item and preserves exact numeric IDs without truncating or inventing missing IDs', () => {
  const makeItem = (id: number, batch: string) => {
    const item = Buffer.from([8, id, 18, 1, 88, 24, 1, 98, batch.length, ...Buffer.from(batch), 112, 123])
    return Buffer.concat([Buffer.from([82, item.length]), item])
  }
  const pb = Buffer.concat([makeItem(2, 'alpha'), makeItem(3, 'beta')]).toString('base64')
  const parsed = readGiftEvents('SEND_GIFT_V2', { pb })
  assert.deepEqual(parsed.map(item => item.gift.batchComboId), ['alpha', 'beta'])
  assert.deepEqual(parsed.map(item => item.payment.amountRmb), [undefined, undefined])
  const [{ payment, gift }] = readGiftEvents('SEND_GIFT', { ...castle, tid: 1234, batch_combo_id: 5678 })
  assert.equal(payment.transactionId, '1234')
  assert.equal(gift.batchComboId, '5678')
  for (const invalid of [' ', '0', 0, 'a'.repeat(129), Number.MAX_SAFE_INTEGER + 1]) {
    const [item] = readGiftEvents('SEND_GIFT', { ...castle, tid: invalid, batch_combo_id: invalid })
    assert.equal(item.payment.transactionId, undefined)
    assert.equal(item.gift.batchComboId, undefined)
  }
})

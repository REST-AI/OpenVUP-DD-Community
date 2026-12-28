import { maskedAuthor } from './bilibili-events.ts'
import { emoteUrl, isGuardLevel, normalizeBiliUid, type FanMedal } from '../src/live-danmaku.ts'
import { giftPayment, type GiftPayment, type GiftValuation } from '../src/gift-valuation.ts'
import { fields, nestedFields, stringField, type Fields } from './bilibili-wire.ts'

// SEND_GIFT_V2 fields follow the SendGiftBroadcast model used by OpenVUP-Danmaku's gift-v2 adapter.
export type RoomGift = { giftName: string; quantity: number; sender?: string; senderUid?: string; avatar?: string; medal?: FanMedal; guardLevel?: 1 | 2 | 3; giftId?: string; batchComboId?: string; occurredAt?: number; iconUrl?: string }

type BlindGift = { name?: string; unitCoins?: number }
export type GiftEvent = { gift: RoomGift; payment: GiftPayment; valuation: GiftValuation }

function gift(name: unknown, qty: unknown, user: unknown, id: unknown, ts: unknown, uid: unknown, iconUrl?: string): RoomGift | undefined {
  const quantity = typeof qty === 'bigint' ? Number(qty) : qty
  if (typeof name !== 'string' || !name.trim() || typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1) return
  const giftId = (typeof id === 'string' || typeof id === 'bigint' || Number.isSafeInteger(id)) ? String(id) : ''
  const timestamp = typeof ts === 'bigint' ? Number(ts) : ts
  const ms = typeof timestamp === 'number' && timestamp > 0 ? (timestamp >= 1e12 ? timestamp : timestamp * 1000) : 0
  const senderUid = normalizeBiliUid(uid)
  return { giftName: name.trim().slice(0, 128), quantity,
    ...(typeof user === 'string' && user.trim() ? { sender: user.trim().slice(0, 64) } : {}),
    ...(senderUid ? { senderUid } : {}),
    ...(/^[1-9]\d{0,19}$/.test(giftId) ? { giftId } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    ...(ms && Number.isSafeInteger(ms) && ms <= 8_640_000_000_000_000 ? { occurredAt: ms } : {}) }
}

function originalIcon(value: unknown) {
  const url = emoteUrl(value)
  return url?.startsWith('https://') ? url : undefined
}

function legacyIcon(snapshot: unknown) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return
  const { webp, img_basic } = snapshot as Record<string, unknown>
  return originalIcon(webp) ?? originalIcon(img_basic)
}

function v2Icon(item: Fields) {
  // Read the original image from the per-gift snapshot, independently of gift validity.
  const snapshot = item.get(35)?.at(-1)
  if (!Buffer.isBuffer(snapshot)) return
  try { return originalIcon(stringField(fields(snapshot), 1)) } catch { return }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function nonEmptyName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

// A truncated ID could join two unrelated orders or anonymous senders.
function giftToken(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim()
    : typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : ''
  if (text && text.length <= 128 && !/^0+$/.test(text) && !/[\u0000-\u001f\ufffd]/.test(text)) return text
}

function coinUnits(value: unknown): number | undefined {
  if (typeof value === 'bigint' || (typeof value === 'string' && /^\d+$/.test(value.trim()))) value = Number(value)
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function blindGift(name: unknown, unit: unknown, originalId: unknown, configId: unknown): BlindGift | undefined {
  const source = nonEmptyName(name)?.trim().slice(0, 64)
  const unitCoins = coinUnits(unit)
  if (source || unitCoins || coinUnits(originalId) || coinUnits(configId)) return { name: source, unitCoins }
}

function coinsToRmb(unit: unknown, quantity = 1): number | undefined {
  const coins = coinUnits(unit)
  if (coins === undefined) return
  const total = coins * quantity
  if (Number.isSafeInteger(total)) return Math.round(total / 10) / 100
}

function giftEvent(gift: RoomGift, coin: unknown, total: unknown, unit: unknown, tid: unknown, blind?: BlindGift): GiftEvent {
  const valuation: GiftValuation = {
    currency: coin === 'gold' || coin === 'silver' ? coin : undefined,
    reported: total == null ? undefined : coinsToRmb(total) ?? null,
    itemValue: coinsToRmb(unit, gift.quantity),
    boxCost: coinsToRmb(blind?.unitCoins, gift.quantity),
    fromBox: blind ? true : undefined,
    boxName: blind?.name,
  }
  const payment = giftPayment(valuation)
  const transactionId = giftToken(tid)
  if (transactionId) payment.transactionId = transactionId
  return { gift, payment, valuation }
}

export function readGiftEvents(cmd: string, data: Record<string, unknown> | null | undefined): GiftEvent[] {
  if (!data) return []
  const senderUinfo = record(data.sender_uinfo)
  const uinfo = record(data.uinfo)
  const jsonMasked = maskedAuthor(data, senderUinfo, uinfo)
  const fallbackSender = nonEmptyName(data.uname)
    ?? nonEmptyName(record(senderUinfo.base).name)
    ?? nonEmptyName(record(uinfo.base).name)
  const fallbackUid = normalizeBiliUid(data.uid)
    ?? normalizeBiliUid(senderUinfo.uid)
    ?? normalizeBiliUid(uinfo.uid)
  if (cmd === 'SEND_GIFT') {
    const item = gift(data.giftName, data.num, jsonMasked ? undefined : fallbackSender, data.giftId, data.timestamp, jsonMasked ? undefined : fallbackUid, legacyIcon(data.gift_info))
    const avatar = emoteUrl(data.face ?? record(senderUinfo.base).face ?? record(uinfo.base).face)
    if (!item) return []
    if (!jsonMasked && avatar) item.avatar = avatar
    const batchComboId = giftToken(data.batch_combo_id)
    if (batchComboId) item.batchComboId = batchComboId
    const rawBlind = record(data.blind_gift)
    const blind = blindGift(rawBlind.original_gift_name, rawBlind.original_gift_price, rawBlind.original_gift_id, rawBlind.blind_gift_config_id)
    return [giftEvent(item, data.coin_type, data.total_coin, data.price, data.tid, blind)]
  }
  const pb = data.pb
  if (cmd !== 'SEND_GIFT_V2' || typeof pb !== 'string' || !pb.length || pb.length > 256 * 1024 ||
    pb.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(pb)) return []
  try {
    const envelope = fields(Buffer.from(pb, 'base64')), items = envelope.get(10)
    if (!items || items.length > 128) return []
    const user = nestedFields(envelope, 15), base = nestedFields(user, 2)
    const anonymous = nestedFields(user, 9)
    const masked = jsonMasked || !user || !anonymous || !base || anonymous.get(5)?.at(-1) === 1n || base.get(4)?.at(-1) === 1n
    const senderUid = masked ? undefined : normalizeBiliUid(user.get(1)?.at(-1))
      ?? normalizeBiliUid(envelope.get(1)?.at(-1)) ?? fallbackUid
    const sender = masked ? undefined : nonEmptyName(stringField(base, 1)) ?? nonEmptyName(stringField(envelope, 2)) ?? fallbackSender
    const avatar = masked ? undefined : emoteUrl(stringField(base, 2)) ?? emoteUrl(stringField(envelope, 3))
      ?? emoteUrl(data.face ?? record(senderUinfo.base).face ?? record(uinfo.base).face)
    const medalInfo = nestedFields(user, 3), batchMedal = nestedFields(envelope, 8)
    const medalName = (medalInfo && stringField(medalInfo, 1)) || (batchMedal && stringField(batchMedal, 6))
    const level = Number(medalInfo?.get(2)?.at(-1) ?? batchMedal?.get(5)?.at(-1))
    const medal = !masked && medalName?.trim() && Number.isInteger(level) && level > 0 && level <= 999
      ? { name:medalName.trim().slice(0,32), level } : undefined
    const guardLevel = Number(envelope.get(5)?.at(-1))
    const rawBlind = nestedFields(envelope, 9)
    const blind = rawBlind ? blindGift(stringField(rawBlind, 3), rawBlind.get(6)?.at(-1), rawBlind.get(2)?.at(-1), rawBlind.get(1)?.at(-1)) : undefined
    const gifts: GiftEvent[] = []
    for (const item of items) {
      if (!Buffer.isBuffer(item)) continue
      // The envelope already bounded each item. A bad item cannot invalidate its neighbors.
      let f: Fields
      try { f = fields(item) } catch { continue }
      const g = gift(stringField(f, 2), f.get(3)?.at(-1), sender, f.get(1)?.at(-1), f.get(10)?.at(-1), senderUid, v2Icon(f))
      if (g) {
        if (avatar) g.avatar = avatar
        if (medal) g.medal = medal
        if (!masked && isGuardLevel(guardLevel)) g.guardLevel = guardLevel
        // SendGiftV2GiftItem.batch_combo_id is per item. Tag 14 is a cumulative
        // visual counter and must never be added to this transaction's payment.
        const batchComboId = giftToken(stringField(f, 12))
        if (batchComboId) g.batchComboId = batchComboId
        const coin = stringField(f, 8) ?? nonEmptyName(data.coin_type)?.trim()
        gifts.push(giftEvent(g, coin, f.get(7)?.at(-1), f.get(5)?.at(-1), stringField(f, 9), blind))
      }
    }
    return gifts
  } catch { return [] }
}

export function readGifts(cmd: string, data: Record<string, unknown> | null | undefined): RoomGift[] {
  return readGiftEvents(cmd, data).map(event => event.gift)
}

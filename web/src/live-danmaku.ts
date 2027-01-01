import type { DDEvent } from './dd-events.ts'
import type { GiftValuation } from './gift-valuation.ts'

export const maxLiveRooms = 16
export const liveApi = '/api/dd/live/'
export const roomIdPattern = /^[1-9]\d{0,11}$/
export const biliUidPattern = /^[1-9]\d{0,19}$/

export function normalizeBiliUid(value: unknown): string | undefined {
  if (typeof value === 'bigint') {
    if (value <= 0n) return
    const text = value.toString()
    return biliUidPattern.test(text) ? text : undefined
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return
    const text = String(value)
    return biliUidPattern.test(text) ? text : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return biliUidPattern.test(trimmed) ? trimmed : undefined
  }
}

export type PlaybackRenewal = { avoidHost?: string; qn?: number }

// Only a hostname may cross the renewal boundary, never signed query parameters.
export function playbackHost(url?: string): string | undefined {
  if (!url) return
  try {
    const host = new URL(url).hostname
    if (isPlaybackHost(host)) return host
  } catch { /* Invalid playlist. Ask for a fresh one without a preference. */ }
}

export function isPlaybackHost(host: string): boolean {
  return host.length <= 253 && /^(?:[a-z0-9-]+\.)*(?:bilivideo\.(?:cn|com)|hdslb\.com)$/.test(host)
}

export type LiveRoom = {
  id: string; name: string; title: string; ownerUid?: string; avatar?: string
  /** Preserve the public name separately when the wall uses an alias. */
  ownerName?: string
}
export type BiliQuality = { qn: number; label: string; url: string }
export type LiveChannel = LiveRoom & {
  live: boolean | null; playback?: string; currentQn?: number; qualityOptions?: BiliQuality[]; hasQualityChoices?: boolean
}
export type RoomPhase = 'connecting' | 'joined' | 'retrying' | 'unavailable'
export type LiveUpdate = { roomId: string; canonicalId?: string; phase: RoomPhase; limited?: boolean; blocked?: boolean; retryId?: string; authMode?: 'guest' | 'verifying' | 'authenticated' | 'expired'; heartbeat?: true; reason?: string }
export type FanMedal = { name: string; level: number }
export type LiveEmote = { token: string; url: string }
export type LiveComment = { text: string; sender?: string; senderUid?: string; avatar?: string; medal?: FanMedal; emotes?: LiveEmote[]; messageId?: string
  /** Source RGB body color (0..0xffffff); validated again at the browser boundary. */
  textColor?: number
  /** Guard identity in the message's own room only. */
  guardLevel?: 1 | 2 | 3
}
export const isRgbInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff
export const isGuardLevel = (value: unknown): value is 1 | 2 | 3 => value === 1 || value === 2 || value === 3

/** Drops malformed legacy/wire textColor and guardLevel; returns the same object when nothing needs changing. */
export function sanitizeBodyColorFields<T extends LiveComment>(item: T): T {
  const bad = (item.textColor !== undefined && !isRgbInt(item.textColor))
    || (item.guardLevel !== undefined && !isGuardLevel(item.guardLevel))
  if (!bad) return item
  const { textColor, guardLevel, ...rest } = item
  return {
    ...rest,
    ...(isRgbInt(textColor) ? { textColor } : {}),
    ...(isGuardLevel(guardLevel) ? { guardLevel } : {}),
  } as T
}

export type LiveMessage = LiveComment & { id: string; roomId: string; occurredAt: number; amount?: number }
export function isRoomHostDanmaku(message: Pick<LiveMessage, 'senderUid' | 'amount'>, ownerUid?: string): boolean {
  return message.amount === undefined
    && ownerUid !== undefined && message.senderUid === ownerUid && biliUidPattern.test(ownerUid)
}

export type SuperChat = LiveMessage & {
  amount: number
  durationSec?: number
  expiresAt?: number
  /** expiresAt is a trusted absolute deadline, but the total duration (progress denominator) is unknown. */
  durationUnknown?: true
  /** No deadline can be recovered: history only, never pinned. */
  timingUnavailable?: true
  avatar?: string
  color?: string
}
export type LiveGift = Partial<Pick<DDEvent, 'revision' | 'giftAmountSource' | 'tid' | 'batchComboId' | 'fromBox' | 'blindBoxName'
  | 'giftFaceValueRmb' | 'giftPaymentUnknown' | 'amountRmb' | 'isPaid' | 'tier' | 'isHost'>> & {
  id: string
  roomId: string
  occurredAt: number
  giftName: string
  quantity: number
  giftId?: string
  giftValuation?: GiftValuation
  roomSessionId?: string
  iconUrl?: string
  sender?: string
  senderUid?: string
}

const maxGiftIdLength = 64
const maxGiftEventIdLength = 128
const maxGiftNameLength = 128
const maxGiftSenderLength = 64
const maxValidDateTimestamp = 8_640_000_000_000_000

export function parseLiveGift(input: unknown, allowedRooms?: ReadonlySet<string>): LiveGift | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const record = input as Record<string, unknown>
  if (typeof record.id !== 'string') return
  const id = record.id.trim()
  if (!id || id.length > maxGiftEventIdLength) return
  if (typeof record.roomId !== 'string' || !record.roomId || (allowedRooms && !allowedRooms.has(record.roomId))) return
  if (
    typeof record.occurredAt !== 'number'
    || !Number.isFinite(record.occurredAt)
    || record.occurredAt < 0
    || record.occurredAt > maxValidDateTimestamp
  ) return
  if (typeof record.giftName !== 'string') return
  const giftName = record.giftName.trim().slice(0, maxGiftNameLength)
  if (!giftName) return
  if (typeof record.quantity !== 'number' || !Number.isSafeInteger(record.quantity) || record.quantity < 1) return
  const rawGiftId = typeof record.giftId === 'string' ? record.giftId.trim() : ''
  const giftId = rawGiftId && rawGiftId.length <= maxGiftIdLength ? rawGiftId : undefined
  const iconUrl = emoteUrl(record.iconUrl)
  const sender = typeof record.sender === 'string' && record.sender.trim()
    ? record.sender.trim().slice(0, maxGiftSenderLength)
    : undefined
  const senderUid = normalizeBiliUid(record.senderUid)
  const identifier = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 128
    && !/^0+$/.test(value.trim()) ? value.trim() : undefined
  const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
    && value >= 0 && value <= Number.MAX_SAFE_INTEGER / 100 ? value : undefined
  const tid = identifier(record.tid)
  const roomSessionId = identifier(record.roomSessionId)
  const batchComboId = identifier(record.batchComboId)
  const blindBoxName = typeof record.blindBoxName === 'string' ? record.blindBoxName.trim().slice(0, 64) : ''
  const giftFaceValueRmb = amount(record.giftFaceValueRmb)
  const amountRmb = record.giftPaymentUnknown === true ? undefined : amount(record.amountRmb)
  const { tier, revision, giftAmountSource } = record
  // Copy only typed, bounded pricing facts. Never spread upstream metadata.
  let giftValuation: GiftValuation | undefined
  const raw = record.giftValuation
  if (tid && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const { currency, reported, itemValue, boxCost } = raw as Record<string, unknown>
    giftValuation = {
      currency: currency === 'gold' || currency === 'silver' ? currency : undefined,
      reported: reported === undefined ? undefined : amount(reported) ?? null,
      itemValue: amount(itemValue),
      boxCost: amount(boxCost),
      fromBox: record.fromBox === true ? true : undefined,
      boxName: blindBoxName || undefined,
    }
  }
  return {
    id,
    roomId: record.roomId,
    occurredAt: record.occurredAt,
    giftName,
    quantity: record.quantity,
    ...(typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? { revision } : {}),
    ...(tid ? { tid } : {}),
    ...(roomSessionId ? { roomSessionId } : {}),
    ...(giftValuation ? { giftValuation } : {}),
    ...(giftAmountSource === 'reported' || giftAmountSource === 'box' || giftAmountSource === 'silver'
      || giftAmountSource === 'item' || giftAmountSource === 'invalid' ? { giftAmountSource } : {}),
    ...(batchComboId ? { batchComboId } : {}),
    ...(record.fromBox === true ? { fromBox: true } : {}),
    ...(blindBoxName ? { blindBoxName } : {}),
    ...(giftFaceValueRmb !== undefined ? { giftFaceValueRmb } : {}),
    ...(amountRmb === undefined ? { giftPaymentUnknown: true } : { amountRmb, isPaid: amountRmb > 0 }),
    ...(tier === 'A' || tier === 'B' || tier === 'C' || tier === 'S' ? { tier } : {}),
    ...(senderUid && record.isHost === true ? { isHost: true } : {}),
    ...(giftId ? { giftId } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    ...(sender ? { sender } : {}),
    ...(senderUid ? { senderUid } : {}),
  }
}

export const formatGiftText = (gift: Pick<LiveGift, 'giftName' | 'quantity'>) =>
  `送出 ${gift.giftName} ×${gift.quantity}`

export type RoomEmoteItem = {
  token: string
  unique: string
  url: string
  dmType: 0 | 1
  unlocked?: boolean
}

export type RoomEmotePack = {
  id: string
  name: string
  scope: 'room' | 'general' | 'upower' | 'replay'
  emotes: RoomEmoteItem[]
}

export type RoomEmoteCatalog = {
  roomId: string
  maxLength: number
  packs: RoomEmotePack[]
  source: 'desktop' | 'extension' | 'api' | 'fallback'
  notice?: string
}

export type SendDanmakuPayload = {
  roomId: string
  text: string
  dmType?: 0 | 1
  emoticonUnique?: string
  color?: number
  fontSize?: number
  mode?: number
  bubble?: number
  accountUid?: string
}

export type SendDanmakuErrorCode =
  | 'unauthorized'
  | 'bili-signed-out'
  | 'permission'
  | 'rate-limited'
  | 'muted'
  | 'too-long'
  | 'invalid'
  | 'unavailable'

export type SendDanmakuResult =
  | { ok: true; messageId?: string; cooldownMs?: number; transport: 'extension' | 'desktop' }
  | { ok: false; code: SendDanmakuErrorCode; error: string; retryAfterMs?: number; delivery?: 'unknown' }

const localEmoteAssetPattern = /^\/api\/dd\/live\/emote-assets\/[a-f0-9]{16,64}\.(?:png|jpe?g|webp|gif)$/i

export function emoteUrl(input: unknown) {
  if (typeof input !== 'string' || input.length > 512) return
  if (localEmoteAssetPattern.test(input)) return input
  try {
    const url = new URL(input.startsWith('//') ? 'https:' + input : input)
    if (!['http:', 'https:'].includes(url.protocol) || !/^(?:[a-z0-9-]+\.)+hdslb\.com$/.test(url.hostname)
      || url.username || url.password || url.port || !url.pathname.startsWith('/bfs/')) return
    url.protocol = 'https:'
    return url.href
  } catch { return }
}

export function isStandaloneEmote(message: LiveComment): boolean {
  const trimmed = message.text.trim()
  if (!trimmed || !message.emotes?.length) return false
  return message.emotes.some(item => item.token === trimmed && Boolean(emoteUrl(item.url)))
}

export function commentParts(message: LiveComment, showEmotes: boolean): { token: string; url?: string }[] {
  if (!showEmotes || !message.emotes?.length) return [{ token: message.text }]
  const assets = new Map(message.emotes.map(item => [item.token, emoteUrl(item.url)]))
  const tokens = [...assets.keys()].filter(Boolean).sort((a, b) => b.length - a.length)
  if (!tokens.length) return [{ token: message.text }]
  const pattern = new RegExp('(' + tokens.map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'g')
  return message.text.split(pattern).filter(Boolean).map(token => ({ token, url: assets.get(token) }))
}

export const superChatPrice = (amount: number) => '¥' + amount.toLocaleString('zh-CN')

export function parseRoomId(input: string): string | null {
  const value = input.trim()
  if (roomIdPattern.test(value)) return value
  const extract = (candidate: string): string | null => {
    try {
      const url = new URL(/^live\.bilibili\.com\//i.test(candidate) ? 'https://' + candidate : candidate)
      if (!['http:', 'https:'].includes(url.protocol) || url.host !== 'live.bilibili.com' || url.username || url.password) return null
      const id = url.pathname.match(/^\/(?:(?:blanc|h5)\/)?(\d+)\/?$/i)?.[1]
      return id && roomIdPattern.test(id) ? id : null
    } catch { return null }
  }
  const direct = extract(value)
  if (direct) return direct
  // Clean share snippets like "【主播-哔哩哔哩直播】 https://live.bilibili.com/1727076670?spm_id_from=..."
  const embedded = value.match(/https?:\/\/live\.bilibili\.com\/[^\s"'<>]+/i)?.[0]
  return embedded ? extract(embedded) : null
}

export function parseRoomIds(input: string) {
  const values = input.split(/[\s,，]+/).filter(Boolean)
  const ids = new Set<string>()
  for (const value of values) {
    const id = parseRoomId(value)
    if (!id) return null
    ids.add(id)
  }
  return ids.size && ids.size <= maxLiveRooms ? [...ids] : null
}

import { emoteUrl, isGuardLevel, isRgbInt, normalizeBiliUid, type FanMedal, type LiveComment, type LiveEmote, type SuperChat } from '../src/live-danmaku.ts'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// An explicit privacy flag applies to all legacy and modern identity fallbacks.
export function maskedAuthor(...sources: unknown[]) {
  const enabled = (value: unknown) => value === true || value === 1 || value === '1'
  return sources.some(value => {
    const data = record(value)
    return enabled(record(data.anon).masked) || enabled(record(data.base).is_mystery) || enabled(data.is_mystery)
  })
}

function cleanText(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) || undefined : undefined
}

function medal(name: unknown, level: unknown): FanMedal | undefined {
  const label = cleanText(name, 32)
  if (label && typeof level === 'number' && Number.isInteger(level) && level > 0 && level <= 999) return { name: label, level }
}

// Keep in sync with OpenVUP-Danmaku's extension/dd-danmaku-send.js.
function normalizeMessageId(value: unknown) {
  const id = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : value
  if (typeof id === 'string' && /^(?:[0-9]{1,64}|[a-f0-9]{32,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(id)) return id
}

export function readComment(value: unknown, roomId: string): LiveComment | undefined {
  const { cmd, info } = record(value)
  if (typeof cmd !== 'string' || cmd.split(':', 1)[0] !== 'DANMU_MSG' || !Array.isArray(info)) return
  const text = cleanText(info[1], 300)
  if (!text) return

  const meta = Array.isArray(info[0]) ? info[0] : []
  const modern = record(meta[15])
  let extra = record(modern.extra)
  if (typeof modern.extra === 'string' && modern.extra.length <= 16_384) {
    try { extra = record(JSON.parse(modern.extra)) } catch { /* Optional metadata. */ }
  }
  if (extra.is_mirror) return

  const legacy = Array.isArray(info[3]) ? info[3] : []
  const user = record(modern.user)
  const userBase = record(user.base)
  const masked = maskedAuthor(user)
  const current = record(user.medal)
  const fallback = record(user.medal_info)
  const badge = medal(current.name ?? current.medal_name, current.level ?? current.medal_level)
    ?? medal(fallback.medal_name ?? fallback.name, fallback.medal_level ?? fallback.level)
    ?? medal(legacy[1], legacy[0])

  const emotes = new Map<string, LiveEmote>()
  function add(token: string, asset: unknown, unique?: unknown) {
    if (!token || token.length > 300 || !text!.includes(token)) return
    const item = record(asset)
    const key = item.emoticon_unique ?? item.emotion_unique ?? unique
    const owner = typeof key === 'string' ? /^room_(\d+)_/.exec(key)?.[1] : undefined
    if (owner && owner !== roomId) return
    const url = emoteUrl(item.url)
    if (url) emotes.set(token, { token, url })
  }

  for (const [token, asset] of Object.entries(record(extra.emots)).slice(0, 12)) add(token, asset)
  add(text, meta[13], extra.emoticon_unique)
  const sender = (Array.isArray(info[2]) ? cleanText(info[2][1], 40) : undefined)
    ?? cleanText(userBase.name, 40)
    ?? cleanText(user.name, 40)
    ?? cleanText(user.uname, 40)
  const senderUid = normalizeBiliUid(Array.isArray(info[2]) ? info[2][0] : undefined) ?? normalizeBiliUid(user.uid)
  const avatar = emoteUrl(userBase.face ?? user.face)
  const messageId = normalizeMessageId(extra.id_str)
  const textColor = isRgbInt(meta[3]) ? meta[3] : isRgbInt(extra.color) ? extra.color : undefined
  const guardLevel = info[7]
  return {
    text,
    sender: masked ? undefined : sender,
    ...(!masked && senderUid ? { senderUid } : {}),
    ...(!masked && avatar ? { avatar } : {}),
    medal: masked ? undefined : badge,
    emotes: emotes.size ? [...emotes.values()] : undefined,
    ...(messageId ? { messageId } : {}),
    ...(textColor === undefined ? {} : { textColor }),
    ...(!masked && isGuardLevel(guardLevel) ? { guardLevel } : {}),
  }
}

export function readSuperChat(value: unknown) {
  const { cmd, data } = record(value)
  if (typeof cmd !== 'string' || !['SUPER_CHAT_MESSAGE', 'SUPER_CHAT_MESSAGE_JPN'].includes(cmd.split(':', 1)[0])) return
  return readSuperChatData(data)
}

function positiveNumber(value: unknown) {
  const number = typeof value === 'string' && /^\d{1,15}(?:\.\d{1,2})?$/.test(value) ? Number(value) : value
  if (typeof number === 'number' && Number.isFinite(number) && number > 0) return number
}

function timestamp(value: unknown) {
  const number = positiveNumber(value)
  if (number !== undefined && Number.isSafeInteger(number)) return number >= 1e12 ? number : number * 1000
}

type UpstreamSuperChat = Omit<SuperChat, 'id' | 'roomId' | 'occurredAt'> & { upstreamId: string; occurredAt?: number }

export function readSuperChatData(data: unknown): UpstreamSuperChat | undefined {
  const wire = record(data)
  const { id, message, message_jpn, price, user_info, medal_info } = wire
  const upstreamId = typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : id
  const text = cleanText(message, 500) ?? cleanText(message_jpn, 500)
  const amount = positiveNumber(price)
  if (!text || amount === undefined
    || typeof upstreamId !== 'string' || !/^[1-9]\d{0,19}$/.test(upstreamId)) return
  const user = record(user_info)
  const uinfo = record(wire.uinfo)
  const masked = maskedAuthor(user, uinfo, wire)
  const badge = record(medal_info)
  const occurredAt = timestamp(wire.start_time)
  const seconds = wire.time === 0 || wire.time === '0' ? 0 : positiveNumber(wire.time)
  // The initial list and live replays can report seconds remaining at ts. Only start_time is the original start.
  const asOf = timestamp(wire.ts)
  const expiresAt = timestamp(wire.end_time) ?? (asOf && seconds !== undefined ? asOf + seconds * 1000 : undefined)
  const durationSec = occurredAt && expiresAt && expiresAt > occurredAt ? (expiresAt - occurredAt) / 1000 : undefined
  const avatar = emoteUrl(user.face ?? record(user.base).face ?? record(uinfo.base).face)
  const color = [wire.background_price_color, wire.background_bottom_color]
    .find((value): value is string => typeof value === 'string' && /^#[a-f0-9]{6}$/i.test(value))
  const senderUid = normalizeBiliUid(wire.uid) ?? normalizeBiliUid(user.uid) ?? normalizeBiliUid(uinfo.uid)
  const sender = cleanText(user.uname, 40)
    ?? cleanText(record(user.base).name, 40)
    ?? cleanText(record(uinfo.base).name, 40)
    ?? cleanText(user.name, 40)
  return { upstreamId, amount, text, sender: masked ? undefined : sender,
    ...(!masked && senderUid ? { senderUid } : {}),
    medal: masked ? undefined : medal(badge.medal_name ?? badge.name, badge.medal_level ?? badge.level),
    ...(occurredAt ? { occurredAt } : {}), ...(durationSec ? { durationSec } : {}), ...(expiresAt ? { expiresAt } : {}),
    ...(!expiresAt ? { timingUnavailable: true as const } : !durationSec ? { durationUnknown: true as const } : {}),
    ...(!masked && avatar ? { avatar } : {}), ...(color ? { color } : {}) }
}

export function readActiveSuperChats(value: unknown, now = Date.now(), isKnown?: (id: string) => boolean) {
  const { list } = record(value)
  if (!Array.isArray(list)) return []
  return list.slice(0, 100).flatMap(entry => {
    const chat = readSuperChatData(entry)
    return chat && (chat.expiresAt === undefined || chat.expiresAt > now || isKnown?.(chat.upstreamId)) ? [chat] : []
  })
}

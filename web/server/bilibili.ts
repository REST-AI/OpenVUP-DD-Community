import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { brotliDecompressSync, inflateSync } from 'node:zlib'
import { emoteUrl, normalizeBiliUid, roomIdPattern, type PlaybackRenewal, type LiveChannel, type LiveComment, type LiveRoom, type LiveUpdate } from '../src/live-danmaku.ts'
import { readActiveSuperChats, readComment, readSuperChat } from './bilibili-events.ts'
import { parseBiliJson } from './bilibili-json.ts'

import catalog from './room-event-catalog.json' with { type: 'json' }
import { readGiftEvents, type GiftEvent } from './live-gifts.ts'
import { createFrameReader, type ArchiveMode, type NativeDecode, type DecodedEvent } from './room-frame-reader.ts'

export type RoomEvent = { cmd: string; kind: string; payload: Record<string, unknown>; wireJSON?: string }

function commandName(value: unknown) {
  const cmd = (value as { cmd?: unknown } | null)?.cmd
  if (typeof cmd !== 'string') return
  const colon = cmd.indexOf(':')
  const base = colon === -1 ? cmd : cmd.slice(0, colon)
  return base || undefined
}

function commandKind(cmd: string) {
  return Object.hasOwn(catalog, cmd) ? catalog[cmd as keyof typeof catalog] : 'unknown'
}

const api = 'https://api.live.bilibili.com'
const origin = 'https://live.bilibili.com'
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36'
const retryableCodes = new Set([-352, -412, -500, -504, -509, 429])
const packetLimit = 2 * 1024 * 1024
const wbiOrder = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13]

type Packet = { op: number; payload: Buffer }
type Guest = { mixin: string; buvid3: string; buvid4?: string; expiresAt: number }
type RoomSink = {
  deliveryGroup?: object
  gift?: (item: GiftEvent, roomSessionId?: string) => void
  lifecycle?: (cmd: 'PREPARING' | 'LIVE') => void
  audience?: (count: number | null, cappedDisplay?: string) => void
  event?: (event: RoomEvent) => void
  hasSuperChat?: (id: string) => boolean
  includeUnknown?: boolean
  wantsEvents?: () => ArchiveMode
  state: (update: LiveUpdate) => void
  message: (comment: LiveComment) => void
  superChat: (message: NonNullable<ReturnType<typeof readSuperChat>>, source?: 'snapshot') => void
}

export class UpstreamError extends Error {
  readonly retryable: boolean
  readonly limited: boolean
  retryAfterMs?: number
  manual?: boolean
  constructor(message: string, retryable: boolean, limited = false) {
    super(message)
    this.retryable = retryable
    this.limited = limited
  }
}

export function frame(op: number, content: string | Buffer, version = 1) {
  const payload = Buffer.from(content)
  const header = Buffer.alloc(16)
  header.writeUInt32BE(payload.length + 16, 0)
  header.writeUInt16BE(16, 4)
  header.writeUInt16BE(version, 6)
  header.writeUInt32BE(op, 8)
  header.writeUInt32BE(1, 12)
  return Buffer.concat([header, payload])
}

export function decodePackets(bytes: Buffer) {
  const packets: Packet[] = []
  let decodedBytes = 0
  function scan(buffer: Buffer, depth: number) {
    decodedBytes += buffer.length
    if (decodedBytes > packetLimit || depth > 2) throw new Error('Invalid packet size')
    for (let offset = 0; offset < buffer.length;) {
      if (buffer.length - offset < 16) throw new Error('Incomplete packet')
      const size = buffer.readUInt32BE(offset)
      const header = buffer.readUInt16BE(offset + 4)
      const version = buffer.readUInt16BE(offset + 6)
      const op = buffer.readUInt32BE(offset + 8)
      if (header < 16 || size < header || offset + size > buffer.length) throw new Error('Invalid frame')
      const payload = buffer.subarray(offset + header, offset + size)
      offset += size
      if (version === 2 || version === 3) {
        const decompress = version === 2 ? inflateSync : brotliDecompressSync
        scan(decompress(payload, { maxOutputLength: packetLimit - decodedBytes || 1 }), depth + 1)
      } else if (version === 0 || version === 1) packets.push({ op, payload })
    }
  }
  scan(bytes, 0)
  return packets
}

export function decodeRoomFrame(frame: Buffer, archive: ArchiveMode): DecodedEvent[] {
  const events: DecodedEvent[] = []
  for (const { op, payload } of decodePackets(frame)) {
    if (op === 3) { events.push([3, null]); continue }
    if (op !== 5 && op !== 8) continue
    const text = payload.toString('utf8')
    let value: unknown
    try { value = parseBiliJson(text) } catch {
      if (op === 8) events.push([8, undefined, 'invalid-json'])
      continue
    }
    if (op === 8) { events.push([8, (value as { code?: unknown } | null)?.code]); continue }
    const cmd = commandName(value)
    if (!cmd) continue
    const kind = commandKind(cmd)
    if (archive && (kind !== 'unknown' || archive === 'all')) events.push([5, value, text])
    else if (kind === 'comment' || kind === 'gift' || kind === 'superchat'
      || cmd === 'LOG_IN_NOTICE' || cmd === 'ONLINE_RANK_COUNT' || cmd === 'PREPARING' || cmd === 'LIVE') events.push([5, value])
  }
  return events
}

export function deliverCommand(value: unknown, roomId: string, sink: RoomSink, wireJSON?: string) {
  const cmd = commandName(value)
  if (!cmd) return
  const kind = commandKind(cmd), payload = value as Record<string, unknown>
  if (sink.event && (sink.wantsEvents?.() ?? true)) sink.event({ cmd, kind, payload, wireJSON })
  if (cmd === 'PREPARING' || cmd === 'LIVE') sink.lifecycle?.(cmd)
  if (cmd === 'ONLINE_RANK_COUNT') {
    const data = payload.data as { online_count?: unknown; online_count_text?: unknown } | undefined
    const count = data?.online_count
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
      const label = typeof data?.online_count_text === 'string' ? data.online_count_text.trim() : ''
      const capped = label.length <= 24 && /^\d+(?:\.\d+)?(?:万|亿)?\+$/.test(label)
      sink.audience?.(count, capped ? label : undefined)
    }
  } else if (cmd === 'PREPARING') {
    sink.audience?.(null)
  } else if (kind === 'gift' && sink.gift) {
    for (const item of readGiftEvents(cmd, payload.data as Record<string, unknown>)) sink.gift(item)
  } else if (kind === 'comment') {
    const item = readComment(value, roomId)
    if (item) sink.message(item)
  } else if (kind === 'superchat') {
    const item = readSuperChat(value)
    if (item) sink.superChat(item)
  }
}

export type RoomApiRead = (url: string, signal?: AbortSignal) => Promise<any>

async function apiData(url: string, signal?: AbortSignal, identity?: Guest, allowsGuest = false) {
  const timeout = AbortSignal.timeout(8000)
  const cookie = identity && `buvid3=${identity.buvid3}${identity.buvid4 ? `; buvid4=${identity.buvid4}` : ''}`
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error',
    headers: { 'User-Agent': userAgent, Origin: origin, Referer: `${origin}/`, ...(cookie ? { Cookie: cookie } : {}) },
  })
  const rawText = await response.text().catch(() => null)
  let body: any = null
  if (rawText !== null) {
    try { body = parseBiliJson(rawText) } catch { body = null }
  }
  if (response.ok && body === null) throw new Error('Invalid JSON response')
  if (response.ok && (body.code === 0 || (allowsGuest && body.code === -101))) return body.data

  const rawCode = body?.code
  const code = response.ok || typeof rawCode === 'number' || typeof rawCode === 'string' ? Number(rawCode) : NaN
  const retryable = Number.isFinite(code) && retryableCodes.has(code)
  const limited = [412, 429].includes(response.status) || [-352, -412, -509, 429].includes(code)
  if (!response.ok && !retryable) {
    throw new UpstreamError(`B 站 HTTP ${response.status}`, response.status === 429 || response.status >= 500, limited)
  }
  // A late response may have used credentials that another request already refreshed.
  if (identity && identity === guest && (code === -352 || code === -412)) guest = undefined
  throw new UpstreamError(`B 站返回 ${code || '未知错误'}`, retryable, limited)
}

let guest: Guest | undefined
let pendingGuest: Promise<Guest> | undefined
function getGuest(): Promise<Guest> {
  if (guest && guest.expiresAt > Date.now()) return Promise.resolve(guest)
  return pendingGuest ??= Promise.all([
    apiData('https://api.bilibili.com/x/web-interface/nav', undefined, undefined, true),
    apiData('https://api.bilibili.com/x/frontend/finger/spi'),
  ]).then(([nav, device]) => {
    const image = (value: unknown) => typeof value === 'string' ? value.match(/\/([a-f0-9]{32})\.png(?:\?.*)?$/)?.[1] : undefined
    const img = image(nav?.wbi_img?.img_url), sub = image(nav?.wbi_img?.sub_url)
    if (!img || !sub || typeof device?.b_3 !== 'string' || !/^[\w-]{1,256}$/.test(device.b_3)) {
      throw new UpstreamError('B 站未返回游客连接参数', false)
    }
    const keys = img + sub
    const buvid4 = typeof device.b_4 === 'string' && /^[\w+/%=-]{1,512}$/.test(device.b_4) ? device.b_4 : undefined
    guest = { mixin: wbiOrder.map(index => keys[index]).join(''), buvid3: device.b_3, buvid4, expiresAt: Date.now() + 30 * 60_000 }
    return guest
  }).finally(() => { pendingGuest = undefined })
}

export async function searchLivePage(query: string, type: 'live_room' | 'live_user', page: number, signal: AbortSignal, byPopularity = false, accountRead?: RoomApiRead) {
  signal.throwIfAborted()
  const params = new URLSearchParams({ keyword: query, ...(byPopularity ? { order: 'online' } : {}), page: String(page), search_type: type })
  const path = 'https://api.bilibili.com/x/web-interface/wbi/search/type'
  function pageResult(data: any) {
    return { results: Array.isArray(data?.result) ? data.result : [], hasMore: Number(data?.numPages) > page }
  }
  if (accountRead) return pageResult(await accountRead(path + '?' + params, signal))
  const identity = await new Promise<Guest>((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    void getGuest().then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
  params.set('wts', String(Math.floor(Date.now() / 1000)))
  const encoded = params.toString().replace(/\+/g, '%20')
  const signature = createHash('md5').update(encoded + identity.mixin).digest('hex')
  const data = await apiData(`https://api.bilibili.com/x/web-interface/wbi/search/type?${encoded}&w_rid=${signature}`,
    signal, identity)
  return pageResult(data)
}

export async function readRoomTitle(id: string, signal: AbortSignal, read: RoomApiRead = apiData) {
  const data = await read(`${api}/xlive/web-room/v1/index/getRoomBaseInfo?req_biz=web_room_componet&room_ids=${id}`, signal)
  const room = data?.by_room_ids?.[id]
  return room?.live_status === 1 ? room.title : undefined
}

export async function anchorActivity(uids: string[], signal: AbortSignal, read: RoomApiRead = apiData) {
  const params = new URLSearchParams(uids.map(id => ['uids[]', id]))
  return read(`${api}/room/v1/Room/get_status_info_by_uids?${params}`, signal)
}

async function binding(roomId: string, signal: AbortSignal) {
  const identity = await getGuest()
  const query = `id=${roomId}&type=0&wts=${Math.floor(Date.now() / 1000)}`
  const signature = createHash('md5').update(query + identity.mixin).digest('hex')
  const body = await apiData(`${api}/xlive/web-room/v1/index/getDanmuInfo?${query}&w_rid=${signature}`, signal, identity)
  const host = Array.isArray(body?.host_list) && body.host_list.find((candidate: { host?: unknown; wss_port?: unknown }) =>
    typeof candidate?.host === 'string' && /^(?:[a-z0-9-]+\.)+chat\.bilibili\.com$/.test(candidate.host)
    && (candidate.wss_port === 443 || candidate.wss_port === 2245))
  if (!host || typeof body.token !== 'string' || !body.token || body.token.length > 8192) {
    throw new UpstreamError('B 站未返回此房间的长连地址', false)
  }
  return { url: `wss://${host.host}:${host.wss_port}/sub`, auth: { uid: 0, roomid: Number(roomId), protover: 3, platform: 'web', type: 2, buvid: identity.buvid3, key: body.token } }
}

type Listing = { roomid?: number; uid?: number | string; uname?: string; title?: string; online?: number; status?: boolean; is_ad?: boolean; face?: string }

async function liveListings(area: number, page: number, signal?: AbortSignal, read: RoomApiRead = apiData): Promise<Listing[]> {
  const data = await read(`${api}/xlive/web-interface/v1/index/getList?platform=web&parent_area_id=${area}&area_id=0&page=${page}`, signal)
  return (Array.isArray(data?.room_list) ? data.room_list : []).flatMap(
    (module: { list?: Listing[] }) => Array.isArray(module?.list) ? module.list : [],
  )
}

export async function openRooms(limit: number, expanded = false, read: RoomApiRead = apiData): Promise<LiveRoom[]> {
  const [firstPage, secondPage] = await Promise.all([
    liveListings(9, 1, undefined, read),
    expanded ? liveListings(9, 2, undefined, read).catch(() => []) : [],
  ])
  const entries = [...firstPage, ...secondPage]
  const candidates = new Map<string, LiveRoom>()
  for (const room of entries.sort((a, b) => (Number(b.online) || 0) - (Number(a.online) || 0))) {
    const id = String(room.roomid)
    if (!roomIdPattern.test(id) || !room.uname || room.status !== true || room.is_ad || candidates.has(id)) continue
    const ownerUid = normalizeBiliUid(room.uid)
    const avatar = emoteUrl(room.face)
    candidates.set(id, { id, ...(avatar ? { avatar } : {}), name: String(room.uname).slice(0, 48), title: String(room.title ?? '').slice(0, 120),
      ...(ownerUid ? { ownerUid } : {}) })
    if (candidates.size === limit) break
  }
  return [...candidates.values()]
}

export async function publicAnchorListings(read: RoomApiRead = apiData) {
  const signal = AbortSignal.timeout(read === apiData ? 1700 : 15000)
  const areas = await Promise.allSettled([liveListings(0, 1, signal, read), liveListings(2, 1, signal, read),
    liveListings(6, 1, signal, read), liveListings(9, 1, signal, read), liveListings(9, 2, signal, read)])
  return areas.flatMap(part => part.status === 'fulfilled' ? part.value : [])
    .filter(room => room.status === true && !room.is_ad)
}

const originalQn = 10000
const fallbackQn = 150
const playInfo = (id: string, qn: number, read: RoomApiRead, signal?: AbortSignal) => read(`${api}/xlive/web-room/v2/index/getRoomPlayInfo?room_id=${id}&protocol=1&format=1,2&codec=0&qn=${qn}&platform=web`, signal)
function liveStatus(status: unknown) {
  return status === 1 ? true : status === 0 || status === 2 ? false : null
}

export async function roomStatus(id: string, read: RoomApiRead = apiData): Promise<boolean | null> {
  try { return liveStatus((await read(`${api}/room/v1/Room/room_init?id=${id}`))?.live_status) }
  catch { /* Failed reads leave the previous known state intact. */ }
  return null
}

export async function roomAvatar(id: string, read: RoomApiRead = apiData) {
  const anchor = await read(`${api}/live_user/v1/UserInfo/get_anchor_in_room?roomid=${id}`)
  const avatar = emoteUrl(anchor?.info?.face)
  return avatar ? { avatar, uid: normalizeBiliUid(anchor?.info?.uid) } : null
}

function biliHlsVariant(roomInfo: Awaited<ReturnType<typeof playInfo>>, requestedQn: number, avoidHost?: string) {
  const playurl = roomInfo?.playurl_info?.playurl
  const streams = playurl?.stream
  if (!Array.isArray(streams)) return
  let selected: { url: string; qn?: number; label: string; accepted: number[] } | undefined
  let selectedRank = -1
  for (const stream of streams) {
    if (stream.protocol_name !== 'http_hls') continue
    for (const format of stream.format ?? []) {
      if (!['ts', 'fmp4'].includes(format.format_name)) continue
      const isFmp4 = format.format_name === 'fmp4'
      for (const codec of format.codec ?? []) {
        if (codec.codec_name !== 'avc' || !codec.base_url?.startsWith('/') || !codec.base_url.includes('.m3u8')) continue
        const actualQn = Number(codec.current_qn)
        const qn = Number.isInteger(actualQn) && actualQn > 0 ? actualQn : undefined
        // Keep the first fallback quality unless a requested QN is available.
        if (selected && qn !== selected.qn && qn !== requestedQn) continue
        for (const server of codec.url_info ?? []) {
          try {
            const host = new URL(server.host)
            if (host.protocol !== 'https:' || host.username || host.password
              || !/(^|\.)(bilivideo\.(cn|com)|hdslb\.com)$/.test(host.hostname)) continue
            const playback = new URL(codec.base_url + (server.extra ?? ''), host)
            if (playback.origin !== host.origin) continue
            // At equal QN, an alternate CDN beats the stalled host across
            // all formats/codecs. Otherwise keep the usual fMP4 preference.
            const rank = (qn === requestedQn ? 4 : 0) + (host.hostname === avoidHost ? 0 : 2) + Number(isFmp4)
            if (rank <= selectedRank) continue
            const accepted: number[] = Array.isArray(codec.accept_qn) ? codec.accept_qn.filter((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 100000).slice(0, 8) : []
            const names = Array.isArray(playurl.g_qn_desc) ? playurl.g_qn_desc : Array.isArray(playurl.qn_desc) ? playurl.qn_desc : []
            const label = names.find((d: { qn?: number }) => d?.qn === actualQn)?.desc
            selected = { url: playback.href, qn,
              label: typeof label === 'string' ? label.slice(0, 24) : 'QN ' + actualQn, accepted }
            selectedRank = rank
            if (rank === 7) return selected
          } catch { /* Try another advertised CDN. */ }
        }
      }
    }
  }
  return selected
}

export async function renewPlayback(id: string, avoidHost: string, read: RoomApiRead = apiData) {
  const info = await playInfo(id, originalQn, read, AbortSignal.timeout(10_000))
  if (String(info?.room_id) !== id || !liveStatus(info.live_status) || info.is_hidden || info.is_locked || info.encrypted) return
  return biliHlsVariant(info, originalQn, avoidHost)?.url
}

export async function readChannel(room: LiveRoom, verifyQualities = false, read: RoomApiRead = apiData, renewal?: PlaybackRenewal): Promise<LiveChannel> {
  const metadata = !room.name || !room.title
    ? read(
        `${api}/xlive/web-room/v1/index/getRoomBaseInfo?req_biz=web_room_componet&room_ids=${room.id}`,
        AbortSignal.timeout(read === apiData ? 1500 : 15000),
      ).catch(() => undefined)
    : undefined
  try {
    let requested = renewal?.qn ?? originalQn
    const initialRoomInfo = await playInfo(room.id, requested, read).catch(() => null)
    let roomInfo = initialRoomInfo
    if (!roomInfo || (liveStatus(roomInfo.live_status) && !roomInfo.is_hidden && !roomInfo.is_locked
      && !roomInfo.encrypted && !biliHlsVariant(roomInfo, requested))) {
      requested = fallbackQn
      roomInfo = await playInfo(room.id, requested, read)
    }
    const id = String(roomInfo?.room_id)
    if (!roomIdPattern.test(id)) return { ...room, live: null }
    const basic = (await metadata)?.by_room_ids?.[id]
    // Select one owner before joining data from different reads. A room can
    // have a label even when we cannot verify the person behind that label.
    const originalUid = normalizeBiliUid(room.ownerUid)
    const baseUid = normalizeBiliUid(basic?.uid)
    let uid = normalizeBiliUid(roomInfo.uid)
      ?? (String(initialRoomInfo?.room_id) === id ? normalizeBiliUid(initialRoomInfo?.uid) : undefined)
      ?? originalUid ?? baseUid
    const original = room.ownerUid == null || (originalUid && originalUid === uid) ? room : undefined
    const base = basic?.uid == null || (baseUid && baseUid === uid) ? basic : undefined
    const baseName = typeof base?.uname === 'string' ? base.uname.trim().slice(0, 48) : ''
    const channel: LiveChannel = {
      id, name: original?.name || baseName,
      title: room.title || (typeof basic?.title === 'string' ? basic.title.trim().slice(0, 120) : ''),
      live: liveStatus(roomInfo.live_status),
    }
    let ownerName = (originalUid && originalUid === uid ? original?.ownerName ?? original?.name : '')
      || (baseUid && baseUid === uid ? baseName : '')
    let avatar = (originalUid && originalUid === uid ? emoteUrl(original?.avatar) : undefined)
      ?? (baseUid && baseUid === uid ? emoteUrl(base?.face) ?? emoteUrl(base?.uface) : undefined)
    if (!channel.name) {
      try {
        const anchor = await read(`${api}/live_user/v1/UserInfo/get_anchor_in_room?roomid=${id}`)
        const info = anchor?.info
        const anchorUid = normalizeBiliUid(info?.uid)
        uid ??= anchorUid
        if (info && (info.uid == null || (anchorUid && anchorUid === uid))) {
          if (typeof info.uname === 'string') channel.name = info.uname.trim().slice(0, 48)
          if (anchorUid) {
            ownerName = channel.name
            avatar ??= emoteUrl(info.face)
          }
        }
      } catch { /* The room is still addressable by its canonical ID. */ }
    }
    if (uid) channel.ownerUid = uid
    if (uid && channel.name !== ownerName) channel.ownerName = ownerName
    if (avatar) channel.avatar = avatar
    if (!channel.live || roomInfo.is_hidden || roomInfo.is_locked || roomInfo.encrypted) return channel

    const first = biliHlsVariant(roomInfo, requested, renewal?.avoidHost)
    if (!first) return channel
    const options = new Map<number, { qn: number; label: string; url: string }>()
    if (first.qn) options.set(first.qn, { qn: first.qn, label: first.label, url: first.url })
    if (verifyQualities && first.qn && first.accepted.length > 1) {
      // Anonymous playInfo can advertise 原画 but return the same 超清 stream for every request.
      // Verify actual current_qn, and retain the playable base if any individual upstream read fails.
      const candidates = [...new Set(first.accepted)].filter(qn => qn !== first.qn && qn !== requested)
      const discoveryDeadline = AbortSignal.timeout(22000)
      for (let i = 0; i < candidates.length; i += 2) {
        if (discoveryDeadline.aborted) break
        const variants = await Promise.allSettled(candidates.slice(i, i + 2).map(async qn => {
          const variant = await playInfo(id, qn, read, discoveryDeadline)
          if (String(variant?.room_id) === id && liveStatus(variant.live_status)
            && !variant.is_hidden && !variant.is_locked && !variant.encrypted) return biliHlsVariant(variant, qn)
        }))
        for (const result of variants) {
          const v = result.status === 'fulfilled' ? result.value : undefined
          if (v?.qn && !options.has(v.qn)) options.set(v.qn, { qn: v.qn, label: v.label, url: v.url })
        }
      }
    }
    return { ...channel, playback: first.url, currentQn: first.qn, qualityOptions: [...options.values()].sort((a,b) => a.qn-b.qn),
      hasQualityChoices: !verifyQualities && first.accepted.length > 1 }
  } catch { return { ...room, live: null } }
}

const heartbeat = frame(2, '[object Object]')
const initialRetryDelay = 2000

export type RoomBinding = Awaited<ReturnType<typeof binding>> & { ua?: string }
export type RoomTransport = {
  read: RoomApiRead
  binding: (room: string, signal: AbortSignal) => Promise<RoomBinding>
  observe?: (event: string, code?: number, detail?: string, delayMs?: number, scalar?: string | boolean | number) => void
  captureClose?: () => (code?: number) => void
  limited?: () => number
  offerRetry?: (retry?: () => void) => string | undefined
  open: (options: RoomBinding) => WebSocket
}

async function readJoinedSuperChats(room: number, signal: AbortSignal, account?: RoomTransport) {
  const url = `${api}/av/v1/SuperChat/getMessageList?room_id=${room}`
  if (!account) return apiData(url, signal)
  try {
    return await account.read(url, signal)
  } catch (error) {
    // Native playback and profile operations can briefly occupy both read slots.
    if (!(error instanceof UpstreamError && error.retryable) || signal.aborted) throw error
    await delay(1000, undefined, { signal })
    return account.read(url, signal)
  }
}

export function subscribeRoom(roomId: string, sink: RoomSink, signal: AbortSignal, nativeDecode?: NativeDecode, account?: RoomTransport) {
  let socket: WebSocket | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let watchdog: ReturnType<typeof setInterval> | undefined
  let retryDelay = initialRetryDelay
  let authFailures = 0
  let failures = 0
  let snapshot: AbortController | undefined
  const state = (update: LiveUpdate) => sink.state({
    ...update,
    authMode: account ? (update.phase === 'joined' ? 'authenticated' : 'verifying') : 'guest',
  })

  function release() {
    snapshot?.abort()
    clearInterval(watchdog)
    const active = socket
    socket = undefined
    active?.close()
  }
  signal.addEventListener('abort', () => { clearTimeout(retry); release() }, { once: true })

  function failed(reason: string, retryable = true, error?: Partial<Pick<UpstreamError, 'limited' | 'manual' | 'retryAfterMs'>>) {
    release()
    if (signal.aborted) return
    const limited = error?.limited
    const floor = error?.retryAfterMs ?? 0
    const automatic = retryable && (!account || failures < 5)
    const delay = account
      ? Math.max(floor, Math.round(Math.min(60_000, limited ? 15_000 * 2 ** failures : retryDelay) * (0.8 + 0.2 * Math.random())))
      : retryDelay
    const resume = () => {
      if (signal.aborted) return
      clearTimeout(retry)
      failures = authFailures = 0
      retryDelay = initialRetryDelay
      void connect()
    }
    const retryId = (retryable || error?.manual) ? account?.offerRetry?.(resume) : undefined
    account?.observe?.('decision', undefined, automatic ? 'backoff' : retryId ? 'manual' : 'stop', automatic ? delay : undefined)
    if (!automatic) {
      state({ roomId, phase: 'unavailable', reason, limited, retryId, blocked: !retryable })
      return
    }
    failures++
    const deadline = Date.now() + delay
    // Long Retry-After values must not wrap Node timers back to 1 ms.
    function wake() {
      if (signal.aborted) return
      const remaining = deadline - Date.now()
      if (remaining > 0 && delay > 2_147_483_647) retry = setTimeout(wake, Math.min(remaining, 2_147_483_647))
      else void connect()
    }
    retry = setTimeout(wake, Math.min(delay, 2_147_483_647))
    retryDelay = Math.min(retryDelay * 2, 60_000)
    state({ roomId, phase: 'retrying', reason, limited, retryId })
  }

  async function connect() {
    if (signal.aborted) return
    account?.offerRetry?.()
    state({ roomId, phase: 'connecting' })
    try {
      const options = await (account?.binding ?? binding)(roomId, signal)
      if (signal.aborted) return
      const connection = account ? account.open(options) : new WebSocket(options.url)
      socket = connection
      const recordClose = account?.captureClose?.()
      connection.binaryType = 'arraybuffer'
      let joined = false
      let joinedAt = 0
      let lastHeartbeat = Date.now()
      let lastSent = 0
      connection.addEventListener('open', () => {
        if (socket !== connection) return
        account?.observe?.('auth')
        connection.send(frame(7, JSON.stringify(options.auth)))
      })
      function rejected(reason: string) {
        authFailures++
        if (account && authFailures > 1) {
          failed('进房未获确认，请核对 B 站登录和房间权限后重试', false, { manual: true })
        } else failed(reason, Boolean(account))
      }
      function consume(events: DecodedEvent[]) {
        for (const [op, value, wireJSON] of events) {
          if (socket !== connection || signal.aborted) return
          if (op === 3 && joined) {
            lastHeartbeat = Date.now()
            if (lastHeartbeat - joinedAt >= 30_000) { retryDelay = initialRetryDelay; failures = authFailures = 0 }
            state({ roomId, phase: 'joined', heartbeat: true })
          } else if (op === 8) {
            if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
              const detail = wireJSON === 'invalid-json' ? wireJSON : value === undefined ? 'missing' : value === null ? 'null' : 'invalid-type'
              const scalar = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
                || (typeof value === 'string' && /^-?\d{1,16}$/.test(value)) ? value : undefined
              account?.observe?.('unknown', undefined, detail, undefined, scalar)
              failed('进房回执格式异常，原因未知')
              return
            }
            account?.observe?.('join', value)
            if (account && [-412, -509, -799, 429].includes(value)) {
              failed('进房请求受限，稍后重试', true, { limited: true, retryAfterMs: account.limited?.() })
              return
            }
            if (value === -352 || value === -403 || value === 403) {
              const reason = value === -352 ? 'B 站可能需要验证，请前往确认后重试' : '进房被拒绝，请确认房间权限后重试'
              failed(reason, false, { manual: true })
              return
            }
            if (value !== 0) { rejected('B 站没有确认进房'); return }
            if (joined) continue
            joined = true
            joinedAt = lastSent = lastHeartbeat = Date.now()
            state({ roomId, phase: 'joined' })
            if (connection.readyState === WebSocket.OPEN) connection.send(heartbeat)
            snapshot = new AbortController()
            void readJoinedSuperChats(options.auth.roomid, snapshot.signal, account).then(data => {
              if (signal.aborted || socket !== connection) return
              for (const chat of readActiveSuperChats(data, Date.now(), sink.hasSuperChat)) sink.superChat(chat, 'snapshot')
            }).catch(() => {})
          } else if (op === 5 && joined) {
            if (account && commandName(value) === 'LOG_IN_NOTICE') {
              account.observe?.('login-notice')
              rejected('B 站提示此房间未登录，正在核对接收身份')
              return
            }
            deliverCommand(value, String(options.auth.roomid), sink, wireJSON)
          }
        }
      }
      const reader = createFrameReader({ native: nativeDecode, decodeLocal: decodeRoomFrame, consume,
        active: () => socket === connection && !signal.aborted,
        archive: () => sink.wantsEvents?.() ?? (sink.includeUnknown && sink.event ? 'all' : Boolean(sink.event)),
        overflow: () => failed('本机弹幕接收队列已满'),
      })
      connection.addEventListener('message', event => {
        if (event.data instanceof ArrayBuffer) reader.push(Buffer.from(event.data))
      })
      connection.addEventListener('close', event => {
        if (recordClose) recordClose(event.code)
        else if (socket === connection && !signal.aborted) account?.observe?.('close', event.code)
        reader.end(() => failed('直播弹幕长连已断开'))
      })
      connection.addEventListener('error', () => reader.end(() => {
        account?.observe?.('unknown', undefined, 'socket-error')
        failed('无法连接直播弹幕')
      }))
      watchdog = setInterval(() => {
        if (socket !== connection || signal.aborted) return
        if (!joined && Date.now() - lastHeartbeat > 9000) {
          account?.observe?.('unknown', undefined, 'no-ack')
          failed('等待进房回执超时')
        }
        else if (joined && Date.now() - lastHeartbeat > 70_000) failed('等待心跳超时')
        else if (joined && Date.now() - lastSent >= 30_000 && connection.readyState === WebSocket.OPEN) {
          lastSent = Date.now()
          connection.send(heartbeat)
        }
      }, 1000)
    } catch (error) {
      if (error instanceof UpstreamError) failed(error.message, error.retryable, error)
      else failed('无法读取房间连接信息')
    }
  }
  void connect()
}

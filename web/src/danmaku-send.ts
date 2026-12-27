import {
  emoteUrl,
  liveApi,
  roomIdPattern,
  type RoomEmoteCatalog,
  type RoomEmoteItem,
  type RoomEmotePack,
  type SendDanmakuErrorCode,
  type SendDanmakuPayload,
  type SendDanmakuResult,
} from './live-danmaku.ts'
import {
  getDesktopAccountBridge,
  notifyDesktopStatusCheck,
  raceWithSignalAndTimeout,
  sanitizeDesktopMessage,
  type DesktopDanmakuResult,
} from './desktop-account.ts'

export const danmakuBridgeChannel = 'openvup-dd:danmaku'
export const DANMAKU_TEXT_TRANSPORT_MAX_LENGTH = 100
export const desktopReadOnlySendError = '桌面端本机 B 站授权当前为只读权限，不支持发送弹幕。'
export const desktopWheelDisabledMessage = '桌面端暂不支持独轮车自动连发，当前支持手动发送弹幕或使用词库本地排练。'

export const generalFallbackPack: RoomEmotePack = {
  id: 'general-text',
  name: '常用应援',
  scope: 'general',
  emotes: [
    { token: '[赞]', unique: 'general_zan', url: '', dmType: 0, unlocked: true },
    { token: '[妙啊]', unique: 'general_miao', url: '', dmType: 0, unlocked: true },
    { token: '[打call]', unique: 'general_call', url: '', dmType: 0, unlocked: true },
    { token: '[花]', unique: 'general_flower', url: '', dmType: 0, unlocked: true },
    { token: '[笑哭]', unique: 'general_laugh', url: '', dmType: 0, unlocked: true },
    { token: '[比心]', unique: 'general_heart', url: '', dmType: 0, unlocked: true },
    { token: '[星星眼]', unique: 'general_star', url: '', dmType: 0, unlocked: true },
    { token: '[给心心]', unique: 'general_love', url: '', dmType: 0, unlocked: true },
  ],
}

function normalizeToken(token: string): string {
  return token.trim().replace(/^\[|\]$/g, '').toLowerCase()
}

export type ResolvedEmote = {
  payload: SendDanmakuPayload
  switchedToRoomEmote?: RoomEmoteItem
  fallbackToText?: boolean
}

export type ReplayEmoteDraft = {
  roomId: string
  emote: RoomEmoteItem
  start: number
  end: number
}

export type ComposerDraft = {
  text: string
  replayDraft: ReplayEmoteDraft | null
}

export function hasTrackedReplaySpan(text: string, draft: ReplayEmoteDraft | null): draft is ReplayEmoteDraft {
  return draft !== null
    && draft.start >= 0
    && draft.end >= draft.start
    && draft.end <= text.length
    && text.slice(draft.start, draft.end) === draft.emote.token
}

export function applyReplayEmotePick(
  current: ComposerDraft,
  roomId: string,
  emote: RoomEmoteItem,
): ComposerDraft {
  if (hasTrackedReplaySpan(current.text, current.replayDraft)) {
    const start = current.replayDraft.start
    const nextText = current.text.slice(0, start) + emote.token + current.text.slice(current.replayDraft.end)
    return {
      text: nextText,
      replayDraft: { roomId, emote, start, end: start + emote.token.length },
    }
  }
  const start = current.text.length
  return {
    text: current.text + emote.token,
    replayDraft: { roomId, emote, start, end: start + emote.token.length },
  }
}

export function updateDraftText(current: ComposerDraft, nextText: string): ComposerDraft {
  const tracked = current.replayDraft
  if (!hasTrackedReplaySpan(current.text, tracked)) {
    return { text: nextText, replayDraft: null }
  }
  if (nextText === current.text) return current

  const prevText = current.text
  const minLen = Math.min(prevText.length, nextText.length)
  let prefix = 0
  while (prefix < minLen && prevText[prefix] === nextText[prefix]) prefix++

  let suffix = 0
  while (
    suffix < minLen - prefix
    && prevText[prevText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix++
  }

  const prevEditEnd = prevText.length - suffix
  const delta = nextText.length - prevText.length

  if (prefix >= tracked.end) {
    return { text: nextText, replayDraft: tracked }
  }
  if (prevEditEnd <= tracked.start) {
    const shifted: ReplayEmoteDraft = {
      ...tracked,
      start: tracked.start + delta,
      end: tracked.end + delta,
    }
    return {
      text: nextText,
      replayDraft: hasTrackedReplaySpan(nextText, shifted) ? shifted : null,
    }
  }
  return { text: nextText, replayDraft: null }
}

export function stripReplayDraftForRoomChange(
  current: ComposerDraft,
  nextRoomId: string | undefined,
): ComposerDraft {
  const tracked = current.replayDraft
  if (!tracked || tracked.roomId === nextRoomId) return current
  if (!hasTrackedReplaySpan(current.text, tracked)) {
    return { text: current.text, replayDraft: null }
  }
  return {
    text: current.text.slice(0, tracked.start) + current.text.slice(tracked.end),
    replayDraft: null,
  }
}

/**
 * Automatically maps an emote or text token to the target live room's own
 * exclusive emote pack when switching rooms, preventing cross-room invalid
 * emoticonUnique submissions.
 */
export function resolveEmoteForRoom(
  input: { text: string; emote?: RoomEmoteItem; originRoomId?: string },
  targetRoomId: string,
  catalog: RoomEmoteCatalog | undefined,
): ResolvedEmote {
  const allRoomEmotes = catalog?.packs.filter(p => p.scope === 'room' || p.scope === 'upower').flatMap(p => p.emotes) ?? []
  const allGeneralEmotes = catalog?.packs.filter(p => p.scope === 'general').flatMap(p => p.emotes) ?? []

  if (input.emote) {
    // Already belongs to target room or general pack -> use directly
    if (input.originRoomId === targetRoomId && input.emote.dmType === 1) {
      return {
        payload: { roomId: targetRoomId, text: input.emote.token, dmType: 1, emoticonUnique: input.emote.unique },
      }
    }
    const want = normalizeToken(input.emote.token)
    const matchedRoom = allRoomEmotes.find(item => item.unlocked !== false && normalizeToken(item.token) === want)
    if (matchedRoom) {
      return {
        payload: {
          roomId: targetRoomId,
          text: matchedRoom.token,
          dmType: matchedRoom.dmType,
          emoticonUnique: matchedRoom.dmType === 1 ? matchedRoom.unique : undefined,
        },
        switchedToRoomEmote: matchedRoom,
      }
    }
    const matchedGeneral = allGeneralEmotes.find(item => item.unlocked !== false && normalizeToken(item.token) === want)
    if (matchedGeneral) {
      return {
        payload: {
          roomId: targetRoomId,
          text: matchedGeneral.token,
          dmType: matchedGeneral.dmType,
          emoticonUnique: matchedGeneral.dmType === 1 ? matchedGeneral.unique : undefined,
        },
      }
    }
    // Cross-room sticker unavailable in target room -> safe text fallback
    return {
      payload: { roomId: targetRoomId, text: input.emote.token, dmType: 0 },
      fallbackToText: input.emote.dmType === 1,
    }
  }

  // Plain text input: check if the entire trimmed text matches a target room exclusive sticker token!
  const trimmed = input.text.trim()
  if (trimmed) {
    const want = normalizeToken(trimmed)
    const exactRoom = allRoomEmotes.find(
      item => item.unlocked !== false && item.dmType === 1 && (item.token === trimmed || normalizeToken(item.token) === want),
    )
    if (exactRoom) {
      return {
        payload: { roomId: targetRoomId, text: exactRoom.token, dmType: 1, emoticonUnique: exactRoom.unique },
        switchedToRoomEmote: exactRoom,
      }
    }
  }
  return { payload: { roomId: targetRoomId, text: trimmed, dmType: 0 } }
}

function sanitizeCatalog(roomId: string, raw: unknown, source: RoomEmoteCatalog['source']): RoomEmoteCatalog {
  const obj = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const maxLength = typeof obj.maxLength === 'number' && Number.isFinite(obj.maxLength) && obj.maxLength >= 10 && obj.maxLength <= 100
    ? Math.round(obj.maxLength)
    : 20
  const rawPacks = Array.isArray(obj.packs) ? obj.packs : []
  const packs: RoomEmotePack[] = []
  for (const entry of rawPacks) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const scope = rec.scope === 'room' || rec.scope === 'upower' || rec.scope === 'replay' ? rec.scope : 'general'
    const emotes: RoomEmoteItem[] = []
    if (Array.isArray(rec.emotes)) {
      for (const item of rec.emotes) {
        if (!item || typeof item !== 'object') continue
        const e = item as Record<string, unknown>
        if (typeof e.token !== 'string' || !e.token.trim() || typeof e.unique !== 'string' || !e.unique.trim()) continue
        const safeUrl = e.url ? emoteUrl(e.url) : ''
        if (scope === 'replay' && !safeUrl) continue
        emotes.push({
          token: e.token.trim().slice(0, 64),
          unique: e.unique.trim().slice(0, 128),
          url: safeUrl ?? '',
          dmType: scope === 'replay' ? 0 : (e.dmType === 1 ? 1 : 0),
          unlocked: e.unlocked !== false,
        })
      }
    }
    if (emotes.length) {
      packs.push({
        id: typeof rec.id === 'string' && rec.id ? rec.id : `${scope}-${packs.length}`,
        name: typeof rec.name === 'string' && rec.name ? rec.name.slice(0, 32) : scope === 'room' ? '房间专属' : scope === 'replay' ? '本地回放历史图' : '通用表情',
        scope,
        emotes,
      })
    }
  }
  if (!packs.some(p => p.scope === 'general')) packs.push(generalFallbackPack)
  const notice = typeof obj.notice === 'string' && obj.notice.trim() ? obj.notice.trim().slice(0, 180) : undefined
  return { roomId, maxLength, packs, source, ...(notice ? { notice } : {}) }
}

function queryBridge<T>(
  message: Record<string, unknown>,
  signal?: AbortSignal,
  handshakeMs = 220,
): Promise<{ responded: boolean; data?: T }> {
  if (typeof window === 'undefined' || signal?.aborted) return Promise.resolve({ responded: false })
  return new Promise(resolve => {
    const requestId = crypto.randomUUID()
    let settled = false
    let sawReady = false
    let timer = window.setTimeout(() => done({ responded: false }), handshakeMs)
    function done(result: { responded: boolean; data?: T }) {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    function onAbort() { done({ responded: sawReady }) }
    function onMessage(event: MessageEvent) {
      const data = event.data
      if (event.source !== window || event.origin !== location.origin || data?.channel !== danmakuBridgeChannel || data.requestId !== requestId) return
      if (data.type === 'ready' && !sawReady) {
        sawReady = true
        window.clearTimeout(timer)
        timer = window.setTimeout(() => done({ responded: true }), 12_000)
      } else if (data.type === 'result') {
        done({ responded: true, data: data as T })
      }
    }
    window.addEventListener('message', onMessage)
    signal?.addEventListener('abort', onAbort, { once: true })
    window.postMessage({ channel: danmakuBridgeChannel, requestId, ...message }, location.origin)
  })
}

const emoteCache = new Map<string, { value: RoomEmoteCatalog; expiresAt: number }>()
let emoteCacheGeneration = 0

export function clearEmoteCache() {
  emoteCacheGeneration += 1
  emoteCache.clear()
}

function desktopEmoteNotice(code?: unknown, error?: unknown): string {
  if (typeof error === 'string' && error.trim()) {
    return error.replace(/https?:\/\/\S+/gi, '').trim().slice(0, 180)
  }
  if (code === 'bili-signed-out') return '本机 B 站登录已过期，请重新登录后刷新表情。'
  if (code === 'permission') return '请先在顶部工具栏完成本机 B 站登录，以读取房间专属表情。'
  return '本机 B 站直播间表情暂不可用，当前先展示通用应援表情。'
}

export type DesktopDanmakuTextLimit = {
  roomId: string
  uid: string
  maxLength: number
}

export async function fetchDesktopDanmakuTextLimit(
  roomId: string,
  expectedUid: string,
  signal?: AbortSignal,
  timeoutMs = 8_000,
): Promise<DesktopDanmakuTextLimit | null> {
  if (!roomIdPattern.test(roomId) || !expectedUid || signal?.aborted) return null
  const desktopBridge = getDesktopAccountBridge()
  if (!desktopBridge || typeof desktopBridge.danmakuTextLimit !== 'function') return null
  try {
    const outcome = await raceWithSignalAndTimeout(desktopBridge.danmakuTextLimit(roomId), timeoutMs, signal)
    if (signal?.aborted || !outcome.ok) return null
    const raw = outcome.value as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const reply = raw as Record<string, unknown>
    if (reply.ok !== true) return null
    if (reply.roomId !== roomId || reply.uid !== expectedUid) return null
    if (
      typeof reply.maxLength !== 'number'
      || !Number.isSafeInteger(reply.maxLength)
      || reply.maxLength < 1
      || reply.maxLength > DANMAKU_TEXT_TRANSPORT_MAX_LENGTH
    ) {
      return null
    }
    return { roomId, uid: expectedUid, maxLength: reply.maxLength }
  } catch {
    return null
  }
}

export async function fetchRoomEmotes(roomId: string, signal?: AbortSignal, forceRefresh = false): Promise<RoomEmoteCatalog> {
  const cached = emoteCache.get(roomId)
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.value

  const generation = emoteCacheGeneration
  let notice: string | undefined
  const desktopBridge = getDesktopAccountBridge()

  if (desktopBridge) {
    if (roomIdPattern.test(roomId)) {
      try {
        const outcome = await raceWithSignalAndTimeout(desktopBridge.emotes(roomId), 12_000, signal)
        if (signal?.aborted) {
          return { roomId, maxLength: 20, packs: [generalFallbackPack], source: 'fallback' }
        }
        if (outcome.ok && outcome.value && typeof outcome.value === 'object') {
          const reply = outcome.value
          if (reply.ok === true && reply.catalog && typeof reply.catalog === 'object' && Array.isArray(reply.catalog.packs)) {
            const replyRoom = reply.catalog.roomId
            if (!replyRoom || replyRoom === roomId) {
              const catalog = sanitizeCatalog(roomId, reply.catalog, 'desktop')
              if (generation === emoteCacheGeneration) {
                emoteCache.set(roomId, { value: catalog, expiresAt: Date.now() + 5 * 60_000 })
              }
              return catalog
            }
          } else if (reply.ok === false) {
            if (reply.code === 'bili-signed-out' || reply.code === 'permission') {
              notifyDesktopStatusCheck()
            }
            notice = desktopEmoteNotice(reply.code, reply.error)
          }
        } else if (outcome.ok === false && outcome.reason === 'timeout') {
          notice = '读取本机 B 站直播间表情超时，当前先展示通用应援表情。'
        }
      } catch {
        notice = '本机 B 站直播间表情暂不可用，当前先展示通用应援表情。'
      }
    } else {
      notice = '直播间号无效。'
    }
  } else {
    // 1. Try browser bridge extension if installed & responsive (openvup-dd:danmaku)
    const bridge = await queryBridge<Record<string, unknown>>({ type: 'emotes', roomId }, signal)
    if (bridge.responded && bridge.data) {
      if (bridge.data.ok !== false && Array.isArray(bridge.data.packs)) {
        const catalog = sanitizeCatalog(roomId, bridge.data, 'extension')
        if (generation === emoteCacheGeneration) {
          emoteCache.set(roomId, { value: catalog, expiresAt: Date.now() + 5 * 60_000 })
        }
        return catalog
      }
      if (typeof bridge.data.error === 'string' && bridge.data.error) {
        notice = bridge.data.error
      } else if (bridge.data.code === 'permission') {
        notice = '请在直播桥接扩展中点击「授权读取直播间表情」后重试。'
      } else if (bridge.data.code === 'bili-signed-out') {
        notice = '请先在浏览器登录 B 站后再读取房间专属表情。'
      }
    }
  }

  // 2. Fallback to same-origin backend API GET /api/dd/live/emotes?room=<id>
  try {
    const timeout = AbortSignal.timeout(6000)
    const response = await fetch(`${liveApi}emotes?room=${encodeURIComponent(roomId)}`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    let body: Record<string, unknown> = {}
    try { body = await response.json() } catch { /* ignore */ }
    if (response.ok && Array.isArray(body.packs)) {
      const sanitized = sanitizeCatalog(roomId, body, 'api')
      const hasRoomPack = sanitized.packs.some(pack => pack.scope === 'room' || pack.scope === 'upower')
      const catalog = desktopBridge && !hasRoomPack && !sanitized.notice
        ? { ...sanitized, notice: notice ?? '请先在顶部工具栏完成本机 B 站登录，以读取房间专属表情；当前先展示通用应援表情。' }
        : sanitized
      if (generation === emoteCacheGeneration) {
        emoteCache.set(roomId, { value: catalog, expiresAt: Date.now() + 5 * 60_000 })
      }
      return catalog
    }
    if (!notice && typeof body.error === 'string' && body.error) notice = body.error
  } catch { /* Fallback to built-in general text emotes below. */ }

  return {
    roomId,
    maxLength: 20,
    packs: [generalFallbackPack],
    source: 'fallback',
    notice: notice ?? (
      desktopBridge
        ? '请先在顶部工具栏完成本机 B 站登录，以读取房间专属表情；当前先展示通用应援表情。'
        : '请在直播桥接扩展中授权读取直播间表情，当前先展示通用应援表情。'
    ),
  }
}

function normalizeMessageId(value: unknown): string | undefined {
  const id = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : value
  if (typeof id === 'string' && /^(?:[0-9]{1,64}|[a-f0-9]{32,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(id)) return id
}

function durationMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
}

const defaultBridgeError: Record<SendDanmakuErrorCode, string> = {
  'unauthorized': '请先登录 OpenVUP 账号。',
  'bili-signed-out': '请先在浏览器登录 B 站账号。',
  'permission': '尚未授权发送弹幕（请在浏览器扩展中开启发送授权或确认房间发言权限）。',
  'rate-limited': '发送过快，触发频率限制，请稍候再试。',
  'muted': '当前账号在该直播间处于禁言状态。',
  'too-long': '弹幕超过该直播间字数上限。',
  'invalid': '弹幕内容格式无效。',
  'unavailable': '扩展未确认弹幕发送结果。',
}

const defaultDesktopSendError: Record<SendDanmakuErrorCode, string> = {
  'unauthorized': '请先登录 OpenVUP 账号。',
  'bili-signed-out': '请在顶部工具栏登录或重新授权本机 B 站账号。',
  'permission': '请在本机 B 站账号菜单中开启弹幕发送授权，或确认该直播间发言权限。',
  'rate-limited': '发送过快或内容重复，请稍候再试。',
  'muted': '当前账号在该直播间处于禁言状态。',
  'too-long': '弹幕超过该直播间字数上限。',
  'invalid': '弹幕内容格式无效。',
  'unavailable': 'B 站未确认发送结果，请到直播间核对。',
}

const knownSendErrorCodes = new Set<SendDanmakuErrorCode>([
  'unauthorized', 'bili-signed-out', 'permission', 'rate-limited', 'muted', 'too-long', 'invalid', 'unavailable',
])

function isKnownErrorCode(bodyCode?: unknown): bodyCode is SendDanmakuErrorCode {
  return typeof bodyCode === 'string' && knownSendErrorCodes.has(bodyCode as SendDanmakuErrorCode)
}

function mapErrorCode(bodyCode?: unknown): SendDanmakuErrorCode {
  return isKnownErrorCode(bodyCode) ? bodyCode : 'unavailable'
}

function unknownDelivery(detail: string): SendDanmakuResult {
  return { ok: false, code: 'unavailable', delivery: 'unknown', error: detail }
}

export async function sendDanmaku(
  payload: SendDanmakuPayload,
  options: { signal?: AbortSignal; handshakeMs?: number; timeoutMs?: number } = {},
): Promise<SendDanmakuResult> {
  const text = payload.text.trim()
  if (!text) return { ok: false, code: 'invalid', error: '请输入弹幕内容。' }
  if (options.signal?.aborted) return { ok: false, code: 'unavailable', error: '发送已取消。' }

  const desktopBridge = getDesktopAccountBridge()
  if (desktopBridge) {
    if (typeof desktopBridge.sendDanmaku !== 'function') {
      return { ok: false, code: 'permission', error: desktopReadOnlySendError }
    }
    const nextPayload: SendDanmakuPayload = { ...payload, text }
    if (nextPayload.emoticonUnique === undefined) delete nextPayload.emoticonUnique
    if (nextPayload.accountUid === undefined) delete nextPayload.accountUid
    let pending: Promise<DesktopDanmakuResult>
    try {
      pending = desktopBridge.sendDanmaku(nextPayload)
    } catch {
      return unknownDelivery('本机发送通道异常，B 站未确认发送结果，请到直播间核对。')
    }
    const outcome = await raceWithSignalAndTimeout(pending, options.timeoutMs ?? 25_000, options.signal)
    if (!outcome.ok) {
      if (outcome.reason === 'timeout') {
        return unknownDelivery('等待本机发送回执超时，B 站未确认发送结果，请到直播间核对。')
      }
      if (outcome.reason === 'aborted') {
        return unknownDelivery('发送请求已提交，但等待回执已中断，请到直播间核对。')
      }
      return unknownDelivery('本机发送通道已断开，B 站未确认发送结果，请到直播间核对。')
    }
    const raw = outcome.value as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return unknownDelivery('本机未返回有效发送回执，请到直播间核对。')
    }
    const reply = raw as Record<string, unknown>
    if (reply.ok === true && reply.delivery === 'unknown') {
      return unknownDelivery(defaultDesktopSendError.unavailable)
    }
    if (reply.ok === true) {
      return {
        ok: true,
        messageId: normalizeMessageId(reply.messageId),
        cooldownMs: durationMs(reply.cooldownMs),
        transport: 'desktop',
      }
    }
    if (reply.ok !== false) {
      return unknownDelivery('本机未确认弹幕发送结果，请到直播间核对。')
    }
    const knownCode = isKnownErrorCode(reply.code)
    const code = mapErrorCode(reply.code)
    const error = sanitizeDesktopMessage(reply.error) ?? defaultDesktopSendError[code]
    if (code === 'bili-signed-out' || code === 'permission') {
      notifyDesktopStatusCheck()
    }
    const retryAfterMs = durationMs(reply.retryAfterMs)
    if (reply.delivery === 'unknown' || !knownCode) {
      return {
        ok: false,
        code,
        error,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        delivery: 'unknown',
      }
    }
    return {
      ok: false,
      code,
      error,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    }
  }

  // Browser bridge extension is the sole send path (keeps Bilibili cookies and send payloads off the DD server).
  const { accountUid: _ignoredAccountUid, ...extensionPayload } = payload
  const bridge = await queryBridge<Record<string, unknown>>({ type: 'send', payload: { ...extensionPayload, text } }, options.signal, options.handshakeMs)
  if (!bridge.responded) {
    if (options.signal?.aborted) return { ok: false, code: 'unavailable', error: '发送已取消。' }
    return {
      ok: false,
      code: 'unavailable',
      error: '未检测到浏览器扩展桥接或尚未开启发送授权，仅支持通过已授权的浏览器扩展发送弹幕。',
    }
  }
  if (!bridge.data) {
    // Extension accepted the request (`ready`) but never returned a final `result`.
    return unknownDelivery('扩展已接收发送请求，但未返回回执。')
  }
  if (bridge.data.delivery === 'unknown') {
    return unknownDelivery(typeof bridge.data.error === 'string' && bridge.data.error
      ? bridge.data.error : defaultBridgeError.unavailable)
  }
  if (bridge.data.ok === true) {
    return {
      ok: true,
      messageId: normalizeMessageId(bridge.data.messageId),
      cooldownMs: durationMs(bridge.data.cooldownMs),
      transport: 'extension',
    }
  }
  const code = mapErrorCode(bridge.data.code)
  const error = typeof bridge.data.error === 'string' && bridge.data.error
    ? bridge.data.error
    : defaultBridgeError[code]
  if (bridge.data.ok !== false || code === 'unavailable') return unknownDelivery(error)
  return {
    ok: false,
    code,
    error,
    retryAfterMs: durationMs(bridge.data.retryAfterMs),
  }
}

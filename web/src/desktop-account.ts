import { readAnchor, type Anchor } from './anchor-search.ts'
import {
  roomIdPattern,
  type BiliQuality,
  type LiveChannel,
  type SendDanmakuErrorCode,
  type SendDanmakuPayload,
} from './live-danmaku.ts'
import { parseSource, SwitchQueue } from './quality.ts'

export type DesktopAccountPhase =
  | 'idle'
  | 'checking'
  | 'authorizing'
  | 'ready'
  | 'expired'
  | 'revoking'
  | 'error'

export type DesktopAccountIdentity = {
  uid: string
  name: string
  avatar?: string
}

export type DesktopAccountStatus = {
  phase: DesktopAccountPhase
  authorized: boolean
  sendAuthorized: boolean
  account: DesktopAccountIdentity | null
  updatedAt: number | null
  followingsRevision?: number
  followingsUpdatedAt?: number | null
  followingsStatus?: DesktopFollowingsStatus
  error: string | null
  purgePending: boolean
}

export type DesktopFollowingsStatus = 'loading' | 'ready' | 'permission' | 'signed-out' | 'error'

export type DesktopFollowingsResult = {
  status: DesktopFollowingsStatus
  anchors: Anchor[]
  revision?: number
  uid?: string | null
}

export type DesktopEmotesResult =
  | {
      ok: true
      catalog: {
        roomId: string
        maxLength: number
        packs: unknown[]
        source: 'desktop'
      }
    }
  | {
      ok: false
      code: string
      error: string
    }

export type DesktopPlaybackResult = {
  id: string
  live: boolean | null
  playback?: string
  currentQn?: number
  qualityOptions?: BiliQuality[]
  hasQualityChoices?: boolean
}

export type DesktopDanmakuResult =
  | { ok: true; messageId?: string; cooldownMs?: number }
  | { ok: false; code: SendDanmakuErrorCode; error: string; retryAfterMs?: number; delivery?: 'unknown' }

export type DesktopDanmakuTextLimitResult =
  | {
      ok: true
      roomId: string
      uid: string
      maxLength: number
    }
  | {
      ok: false
      code: string
      error: string
    }

export type DesktopAccountBridge = {
  readonly commerce?: import('./commerce-types.ts').DesktopCommerceBridge
  openDanmaku?: (ticket: string) => Promise<void>
  status: () => Promise<DesktopAccountStatus>
  followings: () => Promise<DesktopFollowingsResult>
  authorize: () => Promise<void>
  refresh: () => Promise<void>
  refreshIfStale?: () => Promise<void>
  forget: () => Promise<void>
  setSendAuthorization?: (enabled: boolean) => Promise<void>
  sendDanmaku?: (payload: SendDanmakuPayload) => Promise<DesktopDanmakuResult>
  danmakuTextLimit?: (roomId: string) => Promise<DesktopDanmakuTextLimitResult>
  emotes: (roomId: string) => Promise<DesktopEmotesResult>
  playback: (roomId: string, allQualities: boolean) => Promise<DesktopPlaybackResult | null>
  listAccounts?: () => Promise<DesktopAccountIdentity[]>
  selectAccount?: (uid: string) => Promise<void>
  addAccount?: () => Promise<void>
}

declare global {
  interface Window {
    openvupDDDesktopAccount?: DesktopAccountBridge
    openvupDDOpenDanmaku?: (ticket: string) => Promise<void>
  }
}

const validPhases = new Set<DesktopAccountPhase>([
  'idle',
  'checking',
  'authorizing',
  'ready',
  'expired',
  'revoking',
  'error',
])

const validFollowingsStatuses = new Set<DesktopFollowingsStatus>([
  'loading',
  'ready',
  'permission',
  'signed-out',
  'error',
])

const uidPattern = /^[1-9]\d{0,19}$/
const maxPlaybackUrlLength = 2048
const statusCheckListeners = new Set<() => void>()

export function onDesktopStatusCheckRequest(listener: () => void): () => void {
  statusCheckListeners.add(listener)
  return () => {
    statusCheckListeners.delete(listener)
  }
}

export function notifyDesktopStatusCheck(): void {
  for (const listener of [...statusCheckListeners]) {
    try {
      listener()
    } catch {
      /* Ignore listener failure so room reads remain resilient. */
    }
  }
}

export function isDesktopMainWindow(): boolean {
  if (typeof window === 'undefined') return false
  if (window.top !== undefined && window !== window.top) return false
  if (typeof location !== 'undefined' && typeof location.search === 'string') {
    if (new URLSearchParams(location.search).get('view') === 'danmaku') return false
  }
  return true
}

export function getDesktopAccountBridge(): DesktopAccountBridge | null {
  if (!isDesktopMainWindow()) return null
  const candidate = window.openvupDDDesktopAccount as unknown
  if (!candidate || typeof candidate !== 'object') return null
  const bridge = candidate as Record<string, unknown>
  if (
    typeof bridge.status !== 'function'
    || typeof bridge.followings !== 'function'
    || typeof bridge.authorize !== 'function'
    || typeof bridge.refresh !== 'function'
    || typeof bridge.forget !== 'function'
    || typeof bridge.emotes !== 'function'
    || typeof bridge.playback !== 'function'
  ) {
    return null
  }
  return candidate as DesktopAccountBridge
}

export function supportsDesktopDanmakuSend(bridge: DesktopAccountBridge | null): boolean {
  return Boolean(
    bridge
    && typeof bridge.sendDanmaku === 'function'
    && typeof bridge.setSendAuthorization === 'function',
  )
}

export function supportsDesktopAccountPicker(bridge: DesktopAccountBridge | null): boolean {
  return Boolean(
    bridge
    && typeof bridge.listAccounts === 'function'
    && typeof bridge.selectAccount === 'function'
    && typeof bridge.addAccount === 'function',
  )
}

export const desktopAccountPickerStorageKey = 'openvup-dd:desktop-account-picker:v1'

export function hasDesktopAccountPickerSeen(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    return target?.getItem(desktopAccountPickerStorageKey) === '1'
  } catch {
    return false
  }
}

export function markDesktopAccountPickerSeen(storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    target?.setItem(desktopAccountPickerStorageKey, '1')
  } catch {
    /* Ignore storage failures in restricted webviews. */
  }
}

export function sanitizeDesktopAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 512) return undefined
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value)
    if (
      !['http:', 'https:'].includes(url.protocol)
      || !/^(?:[a-z0-9-]+\.)+hdslb\.com$/i.test(url.hostname)
      || url.username
      || url.password
      || url.port
      || !url.pathname.startsWith('/bfs/')
    ) {
      return undefined
    }
    url.protocol = 'https:'
    return url.href
  } catch {
    return undefined
  }
}

export function parseDesktopAccountIdentity(raw: unknown): DesktopAccountIdentity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const acc = raw as Record<string, unknown>
  if (
    typeof acc.uid !== 'string'
    || !uidPattern.test(acc.uid)
    || typeof acc.name !== 'string'
    || !acc.name.trim()
  ) {
    return null
  }
  const avatar = sanitizeDesktopAvatarUrl(acc.avatar)
  return {
    uid: acc.uid,
    name: acc.name.trim().slice(0, 64),
    ...(avatar ? { avatar } : {}),
  }
}

export function parseDesktopAccountList(raw: unknown): DesktopAccountIdentity[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: DesktopAccountIdentity[] = []
  for (const item of raw.slice(0, 100)) {
    const parsed = parseDesktopAccountIdentity(item)
    if (!parsed || seen.has(parsed.uid)) continue
    seen.add(parsed.uid)
    result.push(parsed)
  }
  return result
}

export function isPendingDesktopPhase(status: DesktopAccountStatus | null): boolean {
  return status !== null && (
    status.phase === 'checking'
    || status.phase === 'authorizing'
    || status.phase === 'revoking'
  )
}

export function desktopSessionKey(status: DesktopAccountStatus | null): string {
  if (!status || status.phase !== 'ready' || !status.account) return ''
  return `${status.account.uid}:${status.updatedAt ?? 'ready'}`
}

export function desktopFollowingsKey(status: DesktopAccountStatus | null): string {
  if (!status || status.phase !== 'ready' || !status.account) return ''
  if (status.followingsRevision !== undefined) {
    return `${status.account.uid}:rev:${status.followingsRevision}`
  }
  return desktopSessionKey(status)
}

export function sanitizeDesktopMessage(value: unknown, maxLength = 200): string | null {
  if (typeof value !== 'string') return null
  // Never surface raw URLs (such as signed CDN URLs) in user-visible status or error strings.
  const cleaned = value.replace(/https?:\/\/\S+/gi, '').trim().slice(0, maxLength)
  return cleaned || null
}

export function parseDesktopAccountStatus(raw: unknown): DesktopAccountStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.phase !== 'string' || !validPhases.has(rec.phase as DesktopAccountPhase)) return null
  const account = parseDesktopAccountIdentity(rec.account)
  const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt >= 0
    ? Math.trunc(rec.updatedAt)
    : null
  const followingsRevision = typeof rec.followingsRevision === 'number'
    && Number.isSafeInteger(rec.followingsRevision)
    && rec.followingsRevision >= 0
    ? rec.followingsRevision
    : undefined
  const followingsUpdatedAt = 'followingsUpdatedAt' in rec
    ? (typeof rec.followingsUpdatedAt === 'number' && Number.isFinite(rec.followingsUpdatedAt) && rec.followingsUpdatedAt >= 0
      ? Math.trunc(rec.followingsUpdatedAt)
      : null)
    : undefined
  const followingsStatus = typeof rec.followingsStatus === 'string'
    && validFollowingsStatuses.has(rec.followingsStatus as DesktopFollowingsStatus)
    ? rec.followingsStatus as DesktopFollowingsStatus
    : undefined
  return {
    phase: rec.phase as DesktopAccountPhase,
    authorized: rec.authorized === true,
    sendAuthorized: rec.sendAuthorized === true,
    account,
    updatedAt,
    ...(followingsRevision !== undefined ? { followingsRevision } : {}),
    ...(followingsUpdatedAt !== undefined ? { followingsUpdatedAt } : {}),
    ...(followingsStatus !== undefined ? { followingsStatus } : {}),
    error: sanitizeDesktopMessage(rec.error),
    purgePending: rec.purgePending === true,
  }
}

export function parseDesktopFollowings(raw: unknown): DesktopFollowingsResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'error', anchors: [] }
  }
  const rec = raw as Record<string, unknown>
  const status: DesktopFollowingsStatus = typeof rec.status === 'string'
    && validFollowingsStatuses.has(rec.status as DesktopFollowingsStatus)
    ? rec.status as DesktopFollowingsStatus
    : 'error'
  const revision = typeof rec.revision === 'number' && Number.isSafeInteger(rec.revision) && rec.revision >= 0
    ? rec.revision
    : undefined
  const uid = 'uid' in rec
    ? (typeof rec.uid === 'string' && uidPattern.test(rec.uid) ? rec.uid : null)
    : undefined
  const meta = {
    ...(revision !== undefined ? { revision } : {}),
    ...(uid !== undefined ? { uid } : {}),
  }
  if (status === 'signed-out' || status === 'permission') {
    return { status, anchors: [], ...meta }
  }
  if (status === 'ready' && !Array.isArray(rec.anchors)) {
    return { status: 'error', anchors: [], ...meta }
  }
  const anchors = Array.isArray(rec.anchors)
    ? rec.anchors
      .slice(0, 5000)
      .map(readAnchor)
      .filter((anchor): anchor is Anchor => Boolean(anchor))
    : []
  return { status, anchors, ...meta }
}

function validatePlaybackUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > maxPlaybackUrlLength) return undefined
  const parsed = parseSource(value)
  return parsed ? parsed.href : undefined
}

function validQn(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function parseDesktopPlayback(expectedRoomId: string, raw: unknown): DesktopPlaybackResult | null {
  if (!roomIdPattern.test(expectedRoomId) || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.id !== 'string' || !roomIdPattern.test(rec.id) || rec.id !== expectedRoomId) {
    return null
  }
  const live = typeof rec.live === 'boolean' ? rec.live : null
  const playback = validatePlaybackUrl(rec.playback)
  const currentQn = validQn(rec.currentQn)
  const seenQn = new Set<number>()
  const qualityOptions: BiliQuality[] = []
  if (Array.isArray(rec.qualityOptions)) {
    for (const entry of rec.qualityOptions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const opt = entry as Record<string, unknown>
      const qn = validQn(opt.qn)
      const url = validatePlaybackUrl(opt.url)
      const label = typeof opt.label === 'string' ? opt.label.trim().slice(0, 32) : ''
      if (qn !== undefined && url && label && !seenQn.has(qn)) {
        seenQn.add(qn)
        qualityOptions.push({ qn, label, url })
      }
    }
  }
  const hasQualityChoices = typeof rec.hasQualityChoices === 'boolean' ? rec.hasQualityChoices : undefined
  return {
    id: rec.id,
    live,
    ...(playback ? { playback } : {}),
    ...(currentQn !== undefined ? { currentQn } : {}),
    ...(qualityOptions.length ? { qualityOptions } : {}),
    ...(hasQualityChoices !== undefined ? { hasQualityChoices } : {}),
  }
}

export function mergeDesktopPlayback(
  publicChannel: LiveChannel,
  overlay: DesktopPlaybackResult | null,
): LiveChannel {
  if (!overlay || overlay.id !== publicChannel.id) return publicChannel
  // Preserve public room metadata (name, title, id) and fall back to public playback when overlay has no playable URL.
  if (!overlay.playback) {
    if (!publicChannel.playback && overlay.live !== null) {
      return { ...publicChannel, live: overlay.live }
    }
    return publicChannel
  }
  const currentQn = overlay.currentQn ?? overlay.qualityOptions?.find(option => option.url === overlay.playback)?.qn
  let qualityOptions = overlay.qualityOptions?.length ? overlay.qualityOptions : undefined
  // Keep public lower-QN choices (e.g. a user-set QN) available until full discovery runs.
  if (qualityOptions && publicChannel.qualityOptions?.length) {
    const have = new Set(qualityOptions.map(option => option.qn))
    const extra = publicChannel.qualityOptions.filter(option => !have.has(option.qn))
    if (extra.length) qualityOptions = [...qualityOptions, ...extra]
  }
  const hasQualityChoices = overlay.hasQualityChoices ?? false
  return {
    ...publicChannel,
    live: overlay.live ?? publicChannel.live,
    playback: overlay.playback,
    currentQn,
    qualityOptions,
    hasQualityChoices,
  }
}

export function raceWithSignalAndTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; value: T } | { ok: false; reason: 'aborted' | 'timeout' | 'error' }> {
  if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'aborted' })
  return new Promise(resolve => {
    let settled = false
    const finish = (outcome: { ok: true; value: T } | { ok: false; reason: 'aborted' | 'timeout' | 'error' }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }
    const onAbort = () => finish({ ok: false, reason: 'aborted' })
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => finish({ ok: true, value }),
      () => finish({ ok: false, reason: 'error' }),
    )
  })
}

// Native room_read allows 2 concurrent reads shared with other features: one fast lane + one full-catalog lane.
const fastLane = new SwitchQueue(1)
const fullLane = new SwitchQueue(1)
let laneSeq = 0

export async function readDesktopPlayback(
  roomId: string,
  allQualities: boolean,
  options: {
    signal?: AbortSignal
    timeoutMs?: number
    ready?: boolean
    isActive?: () => boolean
    onExpiredHint?: () => void
  } = {},
): Promise<DesktopPlaybackResult | null> {
  if (!roomIdPattern.test(roomId) || options.ready === false || options.signal?.aborted) {
    return null
  }
  const bridge = getDesktopAccountBridge()
  if (!bridge) return null
  const timeoutMs = options.timeoutMs ?? (allQualities ? 24_000 : 10_000)
  const lane = allQualities ? fullLane : fastLane
  const key = String(++laneSeq)
  const { signal } = options
  return new Promise(resolve => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: DesktopPlaybackResult | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      lane.clearWaiting(key)
      resolve(value)
    }
    const onAbort = () => finish(null)
    signal?.addEventListener('abort', onAbort, { once: true })
    lane.request(key, done => {
      if (settled || signal?.aborted || options.isActive?.() === false) {
        finish(null)
        done()
        return
      }
      let pending: Promise<DesktopPlaybackResult | null>
      try {
        pending = Promise.resolve(bridge.playback(roomId, allQualities))
      } catch {
        finish(null)
        done()
        return
      }
      // The timeout covers native work only; queue waits end by abort. The slot frees when the raw IPC settles.
      timer = setTimeout(() => finish(null), timeoutMs)
      pending.then(
        value => {
          if (settled) return
          const parsed = parseDesktopPlayback(roomId, value)
          // Null may indicate expiry, account change, overload, or offline; ask status poller to verify.
          if (!parsed) options.onExpiredHint?.()
          finish(parsed)
        },
        () => finish(null),
      ).finally(done)
    })
  })
}

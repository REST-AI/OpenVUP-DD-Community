export type WheelMode = 'sequential' | 'random' | 'single'
export type WheelSourceKind = 'manual' | 'ai'

export type WheelProviderContext = {
  roomId: string
  maxLength: number
  sentCount: number
  lastText?: string
  signal: AbortSignal
}

/**
 * Pluggable line provider contract for the timed danmaku wheel.
 * Traditional manual/preset scripts implement this synchronously today;
 * future AI-driven responders can plug in as an async `kind: 'ai'` provider
 * without altering the scheduling, cooldown, or anti-duplicate pipeline.
 */
export type WheelLineProvider = {
  readonly kind: WheelSourceKind
  next: (context: WheelProviderContext) => Promise<string | null> | string | null
  commit?: (sentText: string) => void
  reset?: () => void
}

export type WheelPreset = {
  id: string
  name: string
  lines: string[]
}

export const defaultWheelPresets: readonly WheelPreset[] = [
  {
    id: 'song-call',
    name: '歌回打call',
    lines: ['好听！！', '88888888', '打call打call♪', '太温柔了吧', '这首好绝！！'],
  },
  {
    id: 'encore',
    name: '安可应援',
    lines: ['安可！！', '再来一首！！', '辛苦啦88888', '今天舞台太棒了'],
  },
  {
    id: 'birthday',
    name: '生日祝福',
    lines: ['生日快乐！！', '祝永远开心健康♪', '888888 生日快乐！'],
  },
]

export const minWheelIntervalSec = 3
export const maxWheelIntervalSec = 60

export function parseWheelLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
}

export function pickNextWheelLine(
  lines: readonly string[],
  mode: WheelMode,
  cursor: number,
  lastIndex: number,
  rng = Math.random,
): { text: string; nextCursor: number; pickedIndex: number } | null {
  if (!lines.length) return null
  if (mode === 'single' || lines.length === 1) {
    const idx = Math.max(0, Math.min(lines.length - 1, cursor))
    return { text: lines[idx], nextCursor: idx, pickedIndex: idx }
  }
  if (mode === 'random') {
    let idx = Math.floor(rng() * lines.length)
    if (idx === lastIndex) idx = (idx + 1 + Math.floor(rng() * (lines.length - 1))) % lines.length
    return { text: lines[idx], nextCursor: cursor + 1, pickedIndex: idx }
  }
  const idx = ((cursor % lines.length) + lines.length) % lines.length
  return { text: lines[idx], nextCursor: (idx + 1) % lines.length, pickedIndex: idx }
}

export function computeWheelDelayMs(baseIntervalSec: number, jitterSec: number, rng = Math.random): number {
  const safeBase = Math.max(minWheelIntervalSec, Math.min(maxWheelIntervalSec, baseIntervalSec))
  const safeJitter = Math.max(0, Math.min(5, jitterSec))
  const offset = safeJitter > 0 ? (rng() * 2 - 1) * safeJitter : 0
  return Math.round(Math.max(minWheelIntervalSec, safeBase + offset) * 1000)
}

const antiDupSuffixes = ['', '♪', '！', '～']

export function codePointLength(value: string): number {
  return [...value].length
}

function sliceCodePoints(value: string, limit: number): string {
  return [...value].slice(0, Math.max(0, limit)).join('')
}

export function applyAntiDuplicate(text: string, sendCount: number, maxLength: number, enabled: boolean): string {
  const chars = [...text]
  if (!enabled) return chars.slice(0, maxLength).join('')
  const suffix = antiDupSuffixes[sendCount % antiDupSuffixes.length]
  const suffixLen = [...suffix].length
  if (!suffix || suffixLen >= maxLength || text.endsWith(suffix)) return chars.slice(0, maxLength).join('')
  if (chars.length + suffixLen <= maxLength) return text + suffix
  return sliceCodePoints(text, maxLength - suffixLen) + suffix
}

export type ComposerFollowMode = 'clicked' | 'main'

export function parseComposerFollowMode(raw: string | null | undefined): ComposerFollowMode {
  return raw === 'main' ? 'main' : 'clicked'
}

export function resolveComposerTargetRoomId(params: {
  roomIds: readonly string[]
  manualTargetId?: string
  followMode: ComposerFollowMode
  clickedBiliId?: string
  mainBiliId?: string
}): { autoTargetId?: string; targetId?: string } {
  const has = (id: string | undefined): id is string => Boolean(id && params.roomIds.includes(id))
  const autoTargetId = params.followMode === 'clicked'
    ? (has(params.clickedBiliId) ? params.clickedBiliId : has(params.mainBiliId) ? params.mainBiliId : params.roomIds[0])
    : (has(params.mainBiliId) ? params.mainBiliId : has(params.clickedBiliId) ? params.clickedBiliId : params.roomIds[0])
  const targetId = has(params.manualTargetId) ? params.manualTargetId : autoTargetId
  return { autoTargetId, targetId }
}

export function hasDuplicateRoomName(
  rooms: readonly { biliId: string; name: string }[],
  biliId: string | undefined,
): boolean {
  if (!biliId) return false
  const current = rooms.find(room => room.biliId === biliId)
  if (!current) return false
  return rooms.some(room => room.biliId !== biliId && room.name === current.name)
}

export type WheelRoomConfig = {
  raw: string
  mode: WheelMode
  interval: number
  jitter: number
  maxCount: number
  antiDup: boolean
  followFocus: boolean
}

export function defaultWheelRoomConfig(fallbackRaw: string): WheelRoomConfig {
  return {
    raw: fallbackRaw,
    mode: 'sequential',
    interval: 8,
    jitter: 1,
    maxCount: 0,
    antiDup: true,
    followFocus: false,
  }
}

export function normalizeWheelRoomConfig(
  rawConfig: Partial<WheelRoomConfig> | undefined,
  fallbackRaw: string,
): WheelRoomConfig {
  const base = defaultWheelRoomConfig(fallbackRaw)
  if (!rawConfig) return base
  const mode: WheelMode = rawConfig.mode === 'random' || rawConfig.mode === 'single' ? rawConfig.mode : 'sequential'
  const interval = typeof rawConfig.interval === 'number' && Number.isFinite(rawConfig.interval)
    ? Math.max(minWheelIntervalSec, Math.min(maxWheelIntervalSec, Math.round(rawConfig.interval)))
    : base.interval
  const jitter = typeof rawConfig.jitter === 'number' && Number.isFinite(rawConfig.jitter)
    ? Math.max(0, Math.min(5, Math.round(rawConfig.jitter)))
    : base.jitter
  const maxCount = typeof rawConfig.maxCount === 'number' && Number.isFinite(rawConfig.maxCount)
    ? Math.max(0, Math.min(200, Math.floor(rawConfig.maxCount)))
    : base.maxCount
  return {
    raw: typeof rawConfig.raw === 'string' ? rawConfig.raw : base.raw,
    mode,
    interval,
    jitter,
    maxCount,
    antiDup: typeof rawConfig.antiDup === 'boolean' ? rawConfig.antiDup : base.antiDup,
    followFocus: typeof rawConfig.followFocus === 'boolean' ? rawConfig.followFocus : base.followFocus,
  }
}

export function hasWheelTargetConflict(
  runningJobs: readonly { jobRoomId: string; followFocus: boolean }[],
  selfJobRoomId: string,
  effectiveRoomId: string,
  focusRoomId: string | undefined,
): boolean {
  return runningJobs.some(other => {
    if (other.jobRoomId === selfJobRoomId) return false
    const otherTarget = other.followFocus ? focusRoomId : other.jobRoomId
    return otherTarget === effectiveRoomId
  })
}

export type SingleFlightPriority = 'manual' | 'wheel'

export type SingleFlightDispatchCheck =
  | { ok: true }
  | { ok: false; reason: string }

export type SingleFlightTask<T> = {
  priority: SingleFlightPriority
  signal?: AbortSignal
  beforeDispatch?: () => SingleFlightDispatchCheck
  run: () => Promise<T>
  onCancelled: (reason: string) => T
}

export type SingleFlightSendQueue = {
  enqueue: <T>(task: SingleFlightTask<T>) => Promise<T>
}

/**
 * Serializes all danmaku send requests (manual + multi-room wheels) so native IPC
 * never sees overlapping sends while allowing manual sends to jump ahead of queued
 * automatic wheel turns and validating captured account/room right before dispatch.
 */
export function createSingleFlightSendQueue(): SingleFlightSendQueue {
  type QueueEntry = {
    priority: SingleFlightPriority
    execute: () => Promise<void>
    cancel: (reason: string) => void
  }

  const queue: QueueEntry[] = []
  let active = false

  const drain = () => {
    if (active) return
    const next = queue.shift()
    if (!next) return
    active = true
    void next.execute().finally(() => {
      active = false
      drain()
    })
  }

  return {
    enqueue<T>(task: SingleFlightTask<T>): Promise<T> {
      if (task.signal?.aborted) {
        return Promise.resolve(task.onCancelled('发送已取消。'))
      }
      return new Promise<T>((resolve, reject) => {
        let settled = false
        let started = false

        const cleanupAbort = () => {
          task.signal?.removeEventListener('abort', onAbort)
        }

        const finish = (value: T) => {
          if (settled) return
          settled = true
          cleanupAbort()
          resolve(value)
        }

        const entry: QueueEntry = {
          priority: task.priority,
          cancel: (reason: string) => {
            if (started || settled) return
            const idx = queue.indexOf(entry)
            if (idx >= 0) queue.splice(idx, 1)
            finish(task.onCancelled(reason))
          },
          execute: async () => {
            if (settled) return
            started = true
            cleanupAbort()
            try {
              if (task.signal?.aborted) {
                finish(task.onCancelled('发送已取消。'))
                return
              }
              const check = task.beforeDispatch?.()
              if (check?.ok === false) {
                finish(task.onCancelled(check.reason))
                return
              }
              finish(await task.run())
            } catch (error) {
              reject(error)
            }
          },
        }

        const onAbort = () => entry.cancel('发送已取消。')
        task.signal?.addEventListener('abort', onAbort, { once: true })

        if (task.priority === 'manual') {
          const firstWheelIndex = queue.findIndex(item => item.priority === 'wheel')
          if (firstWheelIndex >= 0) queue.splice(firstWheelIndex, 0, entry)
          else queue.push(entry)
        } else {
          queue.push(entry)
        }
        drain()
      })
    },
  }
}

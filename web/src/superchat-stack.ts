import type { SuperChat } from './live-danmaku.ts'

export type SuperChatTierId = 'ice' | 'cyan' | 'gold' | 'amber' | 'coral' | 'crimson'

export type SuperChatTier = {
  id: SuperChatTierId
  minAmount: number
  defaultDurationSec: number
  accent: string
  surface: string
}

const tiers: readonly SuperChatTier[] = [
  { id: 'crimson', minAmount: 2000, defaultDurationSec: 7200, accent: '#ff375f', surface: 'rgba(171, 26, 50, 0.42)' },
  { id: 'coral', minAmount: 1000, defaultDurationSec: 3600, accent: '#ff453a', surface: 'rgba(196, 52, 52, 0.38)' },
  { id: 'amber', minAmount: 500, defaultDurationSec: 1800, accent: '#ff9f0a', surface: 'rgba(194, 114, 34, 0.38)' },
  { id: 'gold', minAmount: 100, defaultDurationSec: 300, accent: '#ffd60a', surface: 'rgba(179, 138, 22, 0.34)' },
  { id: 'cyan', minAmount: 50, defaultDurationSec: 120, accent: '#64d2ff', surface: 'rgba(42, 116, 152, 0.36)' },
  { id: 'ice', minAmount: 0, defaultDurationSec: 60, accent: '#5ac8fa', surface: 'rgba(42, 96, 178, 0.34)' },
]

export function superChatTier(amount: number): SuperChatTier {
  for (const tier of tiers) {
    if (amount >= tier.minAmount) return tier
  }
  return tiers[tiers.length - 1]
}

export type ActiveSuperChat = {
  message: SuperChat
  tier: SuperChatTier
  expiresAt: number
  /** Present only when a real denominator is known; deadline-only cards have no progress bar. */
  durationMs?: number
  remainingMs: number
  progress?: number
}

const validNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

type SuperChatTimingKind = 'unavailable' | 'relative' | 'deadline' | 'complete'
const timingRank: Record<SuperChatTimingKind, number> = { unavailable: 0, relative: 1, deadline: 2, complete: 3 }

/** Strict-normalizes the timing fields of a (possibly untrusted) Super Chat. Call once on receipt. */
export function normalizeSuperChatTiming(message: SuperChat): SuperChat {
  const { durationSec, expiresAt, durationUnknown, timingUnavailable, ...rest } = message
  const next: SuperChat = { ...rest }
  if (timingUnavailable === true) {
    next.timingUnavailable = true
  } else if (validNumber(expiresAt)) {
    next.expiresAt = expiresAt
    if (durationUnknown === true) next.durationUnknown = true
    else if (validNumber(durationSec) && durationSec > 0) next.durationSec = durationSec
  } else if (durationUnknown === true) {
    next.timingUnavailable = true
  } else if (validNumber(durationSec) && durationSec > 0) {
    next.durationSec = durationSec
  }
  return next
}

function superChatTimingKind(message: SuperChat): SuperChatTimingKind {
  if (message.timingUnavailable === true) return 'unavailable'
  if (validNumber(message.expiresAt)) return message.durationUnknown === true ? 'deadline' : 'complete'
  return message.durationUnknown === true ? 'unavailable' : 'relative'
}

const sameTiming = (a: SuperChat, b: SuperChat) =>
  a.occurredAt === b.occurredAt && a.durationSec === b.durationSec && a.expiresAt === b.expiresAt
  && a.durationUnknown === b.durationUnknown && a.timingUnavailable === b.timingUnavailable

/**
 * Merges the timing of a replayed Super Chat into the first-seen one. Only time fields change.
 * Rank: explicit absolute deadline (complete > deadline-only) > relative fallback > unrecoverable.
 * A known absolute is never overwritten by a lower rank; an equal-rank absolute with different
 * values is a trusted correction (including an already-expired one). An authoritative absolute
 * deadline that is already past `now` always replaces (retires the card), whatever the rank or
 * the old occurredAt. `incoming` must already be normalized. Returns `current` if unchanged.
 */
export function mergeSuperChatTiming(current: SuperChat, incoming: SuperChat, now = Date.now()): SuperChat {
  const a = timingRank[superChatTimingKind(current)]
  const b = timingRank[superChatTimingKind(incoming)]
  if (sameTiming(current, incoming)) return current
  const expiredAbsolute = b >= 2 && incoming.expiresAt! <= now
  if (!expiredAbsolute && (b < a || (b === a && a < 2))) return current
  // An established expired deadline is not revived by a later future deadline lacking the original start.
  if (!expiredAbsolute && a === 2 && b === 2 && current.expiresAt! <= now) return current
  const { durationSec, expiresAt, durationUnknown, timingUnavailable, ...rest } = current
  const next: SuperChat = { ...rest, occurredAt: incoming.occurredAt }
  if (incoming.durationSec !== undefined) next.durationSec = incoming.durationSec
  if (incoming.expiresAt !== undefined) next.expiresAt = incoming.expiresAt
  if (incoming.durationUnknown) next.durationUnknown = true
  if (incoming.timingUnavailable) next.timingUnavailable = true
  return next
}

/**
 * Undefined: no deadline (history only). `{ expiresAt }`: deadline without a denominator.
 * `{ expiresAt, durationMs }`: explicit denominator.
 */
export function resolveSuperChatExpiry(message: SuperChat): { expiresAt: number; durationMs?: number } | undefined {
  const kind = superChatTimingKind(message)
  if (kind === 'unavailable') return
  const tierSec = superChatTier(message.amount).defaultDurationSec
  const durationSec = validNumber(message.durationSec) && message.durationSec > 0 ? message.durationSec : tierSec
  if (kind === 'deadline') return { expiresAt: message.expiresAt! }
  if (kind === 'complete') {
    const span = message.expiresAt! - message.occurredAt
    return { expiresAt: message.expiresAt!, durationMs: span > 0 ? span : durationSec * 1000 }
  }
  return { expiresAt: message.occurredAt + durationSec * 1000, durationMs: durationSec * 1000 }
}

/**
 * Computes the currently active live Super Chat Stack: deduplicated, filtered by
 * active room (when focused on a single room) and dismissed set, with real-time
 * remaining countdown progress.
 */
export function buildActiveSuperChatStack(
  messages: readonly SuperChat[],
  dismissedIds: ReadonlySet<string>,
  filterRoomId: string | undefined,
  now = Date.now(),
): ActiveSuperChat[] {
  const seen = new Set<string>()
  const active: ActiveSuperChat[] = []
  for (const message of messages) {
    if (seen.has(message.id) || dismissedIds.has(message.id)) continue
    if (filterRoomId && message.roomId !== filterRoomId) continue
    seen.add(message.id)
    const expiry = resolveSuperChatExpiry(message)
    if (!expiry) continue
    const remainingMs = expiry.expiresAt - now
    if (remainingMs <= 0) continue
    const card: ActiveSuperChat = { message, tier: superChatTier(message.amount), expiresAt: expiry.expiresAt, remainingMs }
    if (expiry.durationMs !== undefined) {
      card.durationMs = expiry.durationMs
      card.progress = Math.max(0, Math.min(1, remainingMs / Math.max(1000, expiry.durationMs)))
    }
    active.push(card)
  }
  return active.sort((a, b) => b.message.occurredAt - a.message.occurredAt || b.message.amount - a.message.amount)
}

export function formatRemaining(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000))
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return min > 0 ? `${min}:${String(sec).padStart(2, '0')}` : `${sec}s`
}

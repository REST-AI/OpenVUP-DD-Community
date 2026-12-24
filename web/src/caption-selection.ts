import type { CaptionSelectionMode } from './caption-settings.ts'

export type CaptionRoomSelectionInput = {
  mode: CaptionSelectionMode
  visibleRoomIds: readonly string[]
  focusedRoomId?: string
  pinnedRoomIds?: readonly string[]
  smartRoomId?: string
  maxStreams: number
}

export type CaptionRoomSelectionResult = {
  activeIds: string[]
  limitedCount: number
}

export function selectCaptionRooms(input: CaptionRoomSelectionInput): CaptionRoomSelectionResult {
  const cap = Math.max(0, Math.floor(input.maxStreams))
  if (cap === 0 || input.visibleRoomIds.length === 0) {
    return { activeIds: [], limitedCount: input.mode === 'all' ? input.visibleRoomIds.length : 0 }
  }

  const visibleSet = new Set(input.visibleRoomIds)
  const pinned = (input.pinnedRoomIds ?? []).filter(id => visibleSet.has(id))
  const focused = input.focusedRoomId && visibleSet.has(input.focusedRoomId)
    ? input.focusedRoomId
    : undefined

  if (input.mode === 'focus') {
    const target = focused ?? pinned[0] ?? input.visibleRoomIds[0]
    return { activeIds: target ? [target] : [], limitedCount: 0 }
  }

  if (input.mode === 'smart') {
    const target = (input.smartRoomId && visibleSet.has(input.smartRoomId) ? input.smartRoomId : undefined)
      ?? focused
      ?? pinned[0]
      ?? input.visibleRoomIds[0]
    return { activeIds: target ? [target] : [], limitedCount: 0 }
  }

  // `all`: prioritize focused room, then pinned rooms, then wall order, capped at `maxStreams`.
  const ordered: string[] = []
  const seen = new Set<string>()
  const push = (id: string | undefined) => {
    if (!id || seen.has(id) || !visibleSet.has(id)) return
    seen.add(id)
    ordered.push(id)
  }
  push(focused)
  for (const id of pinned) push(id)
  for (const id of input.visibleRoomIds) push(id)

  const activeIds = ordered.slice(0, cap)
  const limitedCount = Math.max(0, ordered.length - activeIds.length)
  return { activeIds, limitedCount }
}

export type SmartSpeakerSignal = {
  roomId: string
  playing: boolean
  voiceActive: boolean
  audioLevel: number
  captionActive: boolean
  isFocused: boolean
}

export type SmartSpeakerOptions = {
  confirmMs?: number
  minHoldMs?: number
  switchMargin?: number
  activeThreshold?: number
}

export type SmartSpeakerDecision = {
  activeId?: string
  switched: boolean
  score: number
}

/**
 * Selects the currently speaking room using pre-gain voice/audio activity
 * (works under global or per-room mute) plus recent caption activity, with
 * onset confirmation and minimum hold hysteresis to prevent cross-room flicker.
 */
export class CaptionSmartSelector {
  private readonly confirmMs: number
  private readonly minHoldMs: number
  private readonly switchMargin: number
  private readonly activeThreshold: number

  private activeId?: string
  private lastSwitchAt = 0
  private pendingId?: string
  private pendingSince = 0

  constructor(options: SmartSpeakerOptions = {}) {
    this.confirmMs = options.confirmMs ?? 600
    this.minHoldMs = options.minHoldMs ?? 2500
    this.switchMargin = options.switchMargin ?? 0.25
    this.activeThreshold = options.activeThreshold ?? 0.14
  }

  get current(): string | undefined {
    return this.activeId
  }

  reset(): void {
    this.activeId = undefined
    this.lastSwitchAt = 0
    this.pendingId = undefined
    this.pendingSince = 0
  }

  evaluate(
    signals: readonly SmartSpeakerSignal[],
    fallbackFocusId: string | undefined,
    now = Date.now(),
  ): SmartSpeakerDecision {
    if (signals.length === 0) {
      this.reset()
      return { activeId: undefined, switched: false, score: 0 }
    }

    const byId = new Map<string, { signal: SmartSpeakerSignal; score: number }>()
    let best: { roomId: string; score: number } | undefined

    for (const signal of signals) {
      const score = scoreSpeaker(signal)
      byId.set(signal.roomId, { signal, score })
      if (!best || score > best.score) {
        best = { roomId: signal.roomId, score }
      }
    }

    const currentEntry = this.activeId ? byId.get(this.activeId) : undefined

    // Initial selection or previous active room left the wall.
    if (!currentEntry) {
      const initial =
        (best && best.score >= this.activeThreshold ? best.roomId : undefined)
        ?? (fallbackFocusId && byId.has(fallbackFocusId) ? fallbackFocusId : undefined)
        ?? signals.find(s => s.playing)?.roomId
        ?? signals[0].roomId
      const switched = initial !== this.activeId
      this.activeId = initial
      this.lastSwitchAt = now
      this.pendingId = undefined
      this.pendingSince = 0
      return { activeId: initial, switched, score: byId.get(initial)?.score ?? 0 }
    }

    // Find best challenger other than current room.
    let challenger: { roomId: string; score: number } | undefined
    for (const [roomId, entry] of byId) {
      if (roomId === this.activeId) continue
      if (!entry.signal.playing) continue
      if (!challenger || entry.score > challenger.score) {
        challenger = { roomId, score: entry.score }
      }
    }

    const currentInactive = !currentEntry.signal.playing || currentEntry.score < 0.08
    const holdElapsed = now - this.lastSwitchAt >= this.minHoldMs
    const canChallenge = Boolean(
      challenger
      && challenger.score >= this.activeThreshold
      && (
        (!currentEntry.signal.playing)
        || (currentInactive && challenger.score >= this.activeThreshold)
        || (holdElapsed && challenger.score >= currentEntry.score + this.switchMargin)
      ),
    )

    if (!canChallenge || !challenger) {
      this.pendingId = undefined
      this.pendingSince = 0
      return { activeId: this.activeId, switched: false, score: currentEntry.score }
    }

    if (this.pendingId !== challenger.roomId) {
      this.pendingId = challenger.roomId
      this.pendingSince = now
      if (this.confirmMs > 0) {
        return { activeId: this.activeId, switched: false, score: currentEntry.score }
      }
    }

    if (now - this.pendingSince >= this.confirmMs) {
      this.activeId = challenger.roomId
      this.lastSwitchAt = now
      this.pendingId = undefined
      this.pendingSince = 0
      return { activeId: this.activeId, switched: true, score: challenger.score }
    }

    return { activeId: this.activeId, switched: false, score: currentEntry.score }
  }
}

export function scoreSpeaker(signal: SmartSpeakerSignal): number {
  if (!signal.playing) return 0
  const voiceScore = signal.voiceActive ? 1.0 : 0
  const audioScore = signal.audioLevel >= 0.04 ? Math.min(0.85, signal.audioLevel * 1.4) : 0
  const captionScore = signal.captionActive ? 0.45 : 0
  const focusTieBreak = signal.isFocused ? 0.05 : 0
  return voiceScore + audioScore + captionScore + focusTieBreak
}

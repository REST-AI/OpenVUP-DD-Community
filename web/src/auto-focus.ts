export type HighlightSignal = {
  roomId: string
  voiceActive: boolean
  danmakuCount: number
}

export type AutoFocusDecision = {
  target?: string
  reason?: string
  score: number
}

type RoomStats = {
  danmakuBaseline: number
  voiceBaseline: number
  lastDanmakuTotal: number
}

/**
 * Combines anchor voice activity and per-room danmaku burst relative to each
 * room's rolling baseline to surface exciting moments while always yielding to
 * manual user focus.
 */
export class AutoFocusTracker {
  private readonly stats = new Map<string, RoomStats>()
  private manualHoldUntil = 0
  private lastSwitchAt = 0
  private activeTarget?: string

  noteManualInteraction(now = Date.now(), holdMs = 14_000) {
    this.manualHoldUntil = Math.max(this.manualHoldUntil, now + holdMs)
  }

  reset() {
    this.stats.clear()
    this.manualHoldUntil = 0
    this.lastSwitchAt = 0
    this.activeTarget = undefined
  }

  evaluate(
    signals: readonly HighlightSignal[],
    currentFocus: string | undefined,
    now = Date.now(),
    minSwitchIntervalMs = 6_000,
  ): AutoFocusDecision {
    const seen = new Set<string>()
    let best: { roomId: string; score: number; reason: string } | undefined

    for (const signal of signals) {
      seen.add(signal.roomId)
      const prev = this.stats.get(signal.roomId)
      const deltaDanmaku = prev ? Math.max(0, signal.danmakuCount - prev.lastDanmakuTotal) : 0
      const voiceVal = signal.voiceActive ? 1 : 0
      const danmakuBaseline = prev ? prev.danmakuBaseline * 0.82 + deltaDanmaku * 0.18 : Math.max(0.5, deltaDanmaku)
      const voiceBaseline = prev ? prev.voiceBaseline * 0.85 + voiceVal * 0.15 : voiceVal * 0.5
      this.stats.set(signal.roomId, {
        danmakuBaseline: Math.max(0.35, danmakuBaseline),
        voiceBaseline: Math.max(0.15, voiceBaseline),
        lastDanmakuTotal: signal.danmakuCount,
      })

      const danmakuRatio = deltaDanmaku > 0 ? deltaDanmaku / Math.max(0.5, prev?.danmakuBaseline ?? 1) : 0
      const voiceBurst = signal.voiceActive ? 1 + Math.max(0, 1 - (prev?.voiceBaseline ?? 0.5)) : 0
      const combined = (signal.voiceActive && deltaDanmaku >= 2) ? 0.65 : 0
      const score = voiceBurst * 0.9 + Math.min(4, danmakuRatio) * 0.85 + combined

      if (score >= 2.2 && (!best || score > best.score)) {
        const reason = signal.voiceActive && deltaDanmaku >= 2
          ? '语音与弹幕同步升温'
          : deltaDanmaku >= 3 ? '弹幕突增' : '主播持续发言'
        best = { roomId: signal.roomId, score, reason }
      }
    }

    for (const id of this.stats.keys()) {
      if (!seen.has(id)) this.stats.delete(id)
    }

    if (now < this.manualHoldUntil) {
      return { target: undefined, score: best?.score ?? 0 }
    }
    if (!best) return { target: undefined, score: 0 }
    if (best.roomId === currentFocus || best.roomId === this.activeTarget) {
      return { target: undefined, score: best.score }
    }
    if (now - this.lastSwitchAt < minSwitchIntervalMs) {
      return { target: undefined, score: best.score }
    }

    this.lastSwitchAt = now
    this.activeTarget = best.roomId
    return { target: best.roomId, reason: best.reason, score: best.score }
  }
}

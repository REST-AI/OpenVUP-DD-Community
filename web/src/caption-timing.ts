import type { CaptionEvent } from './caption-client.ts'

export const MAX_DELAY_QUEUE_ITEMS = 64

export type QueuedCaptionItem = {
  seq: number
  event: CaptionEvent
  arrivedAt: number
  releaseAt: number
  providerAudioLagMs?: number
}

export type RoomCaptionDiagnostics = {
  providerId: string
  /** Uploaded PCM audio timeline length (ms) on the current ready stream. */
  sentAudioMs: number
  /** Client-clock arrival-to-display delay (ms): displayAt - arrivedAt. */
  arrivalToDisplayMs?: number
  /**
   * Audio-timeline difference (ms): sentAudioMs - event.endMs.
   * Only reported when uploaded PCM clock and provider endMs are both positive and ordered.
   */
  providerAudioLagMs?: number
  /** Current number of caption events waiting in the local display offset queue. */
  queuedCount: number
  /** Configured manual display offset (ms). */
  displayOffsetMs: number
}

export function computeProviderAudioLagMs(sentAudioMs: number, eventEndMs: number): number | undefined {
  if (!Number.isFinite(sentAudioMs) || !Number.isFinite(eventEndMs)) return undefined
  if (sentAudioMs <= 0 || eventEndMs <= 0) return undefined
  if (eventEndMs > sentAudioMs) return undefined
  return Math.round(sentAudioMs - eventEndMs)
}

/**
 * Bounded FIFO display delay queue used ONLY when manual `displayOffsetMs > 0`.
 * Preserves original arrival ordering for both partial and final events even
 * when `displayOffsetMs` is adjusted live.
 */
export class CaptionDelayQueue {
  private readonly maxItems: number
  private items: QueuedCaptionItem[] = []
  private seq = 0
  private lastReleaseAt = 0

  constructor(maxItems = MAX_DELAY_QUEUE_ITEMS) {
    this.maxItems = Math.max(1, maxItems)
  }

  get size(): number {
    return this.items.length
  }

  enqueue(input: {
    event: CaptionEvent
    arrivedAt: number
    offsetMs: number
    providerAudioLagMs?: number
  }): QueuedCaptionItem {
    const safeOffset = Math.max(0, Math.round(input.offsetMs))
    const targetRelease = input.arrivedAt + safeOffset
    const releaseAt = this.lastReleaseAt > targetRelease ? this.lastReleaseAt : targetRelease
    this.lastReleaseAt = releaseAt

    const item: QueuedCaptionItem = {
      seq: ++this.seq,
      event: input.event,
      arrivedAt: input.arrivedAt,
      releaseAt,
      providerAudioLagMs: input.providerAudioLagMs,
    }
    this.items.push(item)
    if (this.items.length > this.maxItems) {
      this.items.splice(0, this.items.length - this.maxItems)
    }
    return item
  }

  nextReleaseAt(): number | null {
    return this.items.length > 0 ? this.items[0].releaseAt : null
  }

  drainReady(now: number): QueuedCaptionItem[] {
    if (this.items.length === 0) return []
    let readyCount = 0
    while (readyCount < this.items.length && this.items[readyCount].releaseAt <= now) {
      readyCount++
    }
    if (readyCount === 0) return []
    const ready = this.items.splice(0, readyCount)
    if (this.items.length === 0) {
      this.lastReleaseAt = 0
    }
    return ready
  }

  /**
   * Re-schedules queued items safely when `displayOffsetMs` changes while preserving
   * strict FIFO ordering. Setting offset to 0 flushes all buffered items immediately.
   */
  updateOffset(nextOffsetMs: number, now: number): QueuedCaptionItem[] {
    if (this.items.length === 0) return []
    const safeOffset = Math.max(0, Math.round(nextOffsetMs))
    if (safeOffset === 0) {
      const flushed = this.items
      this.items = []
      this.lastReleaseAt = 0
      return flushed
    }
    let prevRelease = 0
    for (const item of this.items) {
      const target = item.arrivedAt + safeOffset
      item.releaseAt = prevRelease > target ? prevRelease : target
      prevRelease = item.releaseAt
    }
    this.lastReleaseAt = prevRelease
    return this.drainReady(now)
  }

  clear(): void {
    this.items = []
    this.lastReleaseAt = 0
  }
}

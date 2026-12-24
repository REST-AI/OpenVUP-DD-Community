import type { CaptionEvent } from './caption-client.ts'
import { computeCaptionRevision, type CaptionRevisionRun } from './caption-revision.ts'
import { cleanDisplayFillers, type CaptionMaxLines, type CaptionWrapMode } from './caption-settings.ts'

export type CaptionSegment = {
  id: string
  text: string
  final: boolean
  startMs: number
  endMs: number
  updatedAt: number
  /** Last interim text seen for the same ID immediately prior to finalization. */
  lastInterimText?: string
  /** Timestamp when this ID transitioned from interim to final. */
  finalizedAt?: number
}

export type CaptionPruneOptions = {
  finalTtlMs?: number
  partialTtlMs?: number
}

export const DEFAULT_FINAL_CAPTION_TTL_MS = 8_000
export const DEFAULT_PARTIAL_CAPTION_TTL_MS = 10_000
const MAX_STORED_SEGMENTS = 12

export function applyCaptionEvent(
  segments: readonly CaptionSegment[],
  event: CaptionEvent,
  now = Date.now(),
): CaptionSegment[] {
  const next = segments.slice()
  const index = next.findIndex(item => item.id === event.id)
  const text = event.text.trim()

  if (!text && event.final) {
    if (index >= 0) next.splice(index, 1)
    return next
  }

  const prev = index >= 0 ? next[index] : undefined
  let lastInterimText: string | undefined
  let finalizedAt: number | undefined

  if (event.final) {
    if (prev && !prev.final && prev.text) {
      lastInterimText = prev.text
      finalizedAt = now
    }
  } else {
    lastInterimText = text || prev?.lastInterimText
  }

  const updated: CaptionSegment = {
    id: event.id,
    text,
    final: event.final,
    startMs: event.startMs,
    endMs: event.endMs,
    updatedAt: now,
    lastInterimText,
    finalizedAt,
  }

  if (index >= 0) {
    next[index] = updated
  } else {
    next.push(updated)
  }

  if (next.length > MAX_STORED_SEGMENTS) {
    return next.slice(next.length - MAX_STORED_SEGMENTS)
  }
  return next
}

export function pruneStaleCaptions(
  segments: readonly CaptionSegment[],
  now = Date.now(),
  options: CaptionPruneOptions = {},
): CaptionSegment[] {
  if (segments.length === 0) return []
  const finalTtl = options.finalTtlMs ?? DEFAULT_FINAL_CAPTION_TTL_MS
  const partialTtl = options.partialTtlMs ?? DEFAULT_PARTIAL_CAPTION_TTL_MS
  let changed = false
  const kept: CaptionSegment[] = []
  for (const segment of segments) {
    const ttl = segment.final ? finalTtl : partialTtl
    if (now - segment.updatedAt < ttl) {
      kept.push(segment)
    } else {
      changed = true
    }
  }
  return changed ? kept : (segments as CaptionSegment[])
}

export type DisplayCaptionItem = {
  id: string
  text: string
  final: boolean
  finalizedAt?: number
  revisionRuns: CaptionRevisionRun[]
  hasRevision: boolean
}

function approxCharBudget(maxLines: CaptionMaxLines, wrapMode: CaptionWrapMode): number {
  const charsPerLine = wrapMode === 'compact' ? 18 : wrapMode === 'balanced' ? 24 : 30
  return Math.max(charsPerLine, maxLines * charsPerLine)
}

/**
 * Selects the newest tail of caption segments for rendering so the most recent
 * spoken words remain visible while respecting `maxLines`, `wrapMode`, and
 * grapheme-level interim->final revision diffs.
 */
export function formatVisibleCaptions(
  segments: readonly CaptionSegment[],
  options: {
    maxLines: CaptionMaxLines
    wrapMode: CaptionWrapMode
    applyFallbackFillerClean: boolean
  },
): DisplayCaptionItem[] {
  if (segments.length === 0) return []
  const prepared: DisplayCaptionItem[] = []
  for (const segment of segments) {
    const text = options.applyFallbackFillerClean
      ? cleanDisplayFillers(segment.text)
      : segment.text.trim()
    if (!text) continue

    let revisionRuns: CaptionRevisionRun[] = [{ text, revised: false }]
    let hasRevision = false
    if (segment.final && segment.lastInterimText) {
      const previousDisplay = options.applyFallbackFillerClean
        ? cleanDisplayFillers(segment.lastInterimText)
        : segment.lastInterimText.trim()
      const diff = computeCaptionRevision(previousDisplay, text)
      revisionRuns = diff.runs
      hasRevision = diff.hasRevision
    }

    prepared.push({
      id: segment.id,
      text,
      final: segment.final,
      finalizedAt: segment.finalizedAt,
      revisionRuns,
      hasRevision,
    })
  }
  if (prepared.length === 0) return []

  const budget = approxCharBudget(options.maxLines, options.wrapMode)
  const chosen: DisplayCaptionItem[] = []
  let totalChars = 0

  for (let i = prepared.length - 1; i >= 0; i--) {
    const item = prepared[i]
    const nextChars = totalChars + item.text.length
    if (chosen.length === 0 || (chosen.length < options.maxLines && nextChars <= budget * 1.15)) {
      chosen.push(item)
      totalChars = nextChars
    } else {
      break
    }
  }

  chosen.reverse()
  return chosen
}

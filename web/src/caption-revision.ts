export type CaptionRevisionRun = {
  text: string
  revised: boolean
}

export type CaptionRevisionDiff = {
  runs: CaptionRevisionRun[]
  hasRevision: boolean
}

export const CAPTION_REVISION_DURATION_MS = 460
const MAX_LCS_CELLS = 40_000

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

export function splitGraphemes(text: string): string[] {
  if (!text) return []
  if (graphemeSegmenter) {
    const out: string[] = []
    for (const part of graphemeSegmenter.segment(text)) {
      out.push(part.segment)
    }
    return out
  }
  return Array.from(text)
}

function coalesceRuns(graphemes: readonly string[], revisedFlags: readonly boolean[]): CaptionRevisionRun[] {
  if (graphemes.length === 0) return []
  const runs: CaptionRevisionRun[] = []
  let currentText = graphemes[0]
  let currentRevised = revisedFlags[0]
  for (let i = 1; i < graphemes.length; i++) {
    if (revisedFlags[i] === currentRevised) {
      currentText += graphemes[i]
    } else {
      runs.push({ text: currentText, revised: currentRevised })
      currentText = graphemes[i]
      currentRevised = revisedFlags[i]
    }
  }
  runs.push({ text: currentText, revised: currentRevised })
  return runs
}

/**
 * Computes grapheme-level changed ranges from `previousText` (last interim) to
 * `nextText` (final) for the same caption ID.
 * - Uses common prefix/suffix trimming + LCS on the middle diff region so
 *   unchanged glyphs are preserved without spurious transitions.
 * - Returns `hasRevision: false` when texts are identical, when `previousText`
 *   is empty (plain new final), or when the edit is a pure deletion with no
 *   new/replaced glyphs to animate.
 */
export function computeCaptionRevision(previousText: string | undefined, nextText: string): CaptionRevisionDiff {
  if (!nextText) return { runs: [], hasRevision: false }
  if (!previousText || previousText === nextText) {
    return { runs: [{ text: nextText, revised: false }], hasRevision: false }
  }

  const prev = splitGraphemes(previousText)
  const next = splitGraphemes(nextText)
  if (next.length === 0) return { runs: [], hasRevision: false }

  let prefix = 0
  const maxPrefix = Math.min(prev.length, next.length)
  while (prefix < maxPrefix && prev[prefix] === next[prefix]) {
    prefix++
  }

  let suffix = 0
  const maxSuffix = Math.min(prev.length - prefix, next.length - prefix)
  while (
    suffix < maxSuffix
    && prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix++
  }

  const prevMidLen = prev.length - prefix - suffix
  const nextMidLen = next.length - prefix - suffix

  if (nextMidLen <= 0) {
    // Pure deletion or identical: every remaining glyph was already present.
    return { runs: [{ text: nextText, revised: false }], hasRevision: false }
  }

  const flags = new Array<boolean>(next.length).fill(false)

  if (prevMidLen <= 0 || prevMidLen * nextMidLen > MAX_LCS_CELLS) {
    // Pure insertion or huge fallback: mark only the middle slice as revised.
    for (let j = 0; j < nextMidLen; j++) {
      flags[prefix + j] = true
    }
  } else {
    // Standard LCS DP over the middle grapheme slices.
    const cols = nextMidLen + 1
    const dp = new Uint16Array((prevMidLen + 1) * cols)
    for (let i = prevMidLen - 1; i >= 0; i--) {
      const prevG = prev[prefix + i]
      const rowOffset = i * cols
      const nextRowOffset = (i + 1) * cols
      for (let j = nextMidLen - 1; j >= 0; j--) {
        if (prevG === next[prefix + j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1
        } else {
          const down = dp[nextRowOffset + j]
          const right = dp[rowOffset + j + 1]
          dp[rowOffset + j] = down >= right ? down : right
        }
      }
    }

    // Walk forward to mark matched LCS graphemes as unchanged, all others revised.
    for (let j = 0; j < nextMidLen; j++) {
      flags[prefix + j] = true
    }
    let i = 0
    let j = 0
    while (i < prevMidLen && j < nextMidLen) {
      if (prev[prefix + i] === next[prefix + j]) {
        flags[prefix + j] = false
        i++
        j++
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        i++
      } else {
        j++
      }
    }
  }

  const hasRevision = flags.some(Boolean)
  if (!hasRevision) {
    return { runs: [{ text: nextText, revised: false }], hasRevision: false }
  }
  return { runs: coalesceRuns(next, flags), hasRevision: true }
}

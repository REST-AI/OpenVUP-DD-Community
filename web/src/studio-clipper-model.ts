import type { ShortcutKeyEvent } from './dd-events.ts'

export type StudioSubMode = 'watch' | 'clip'
export type DvrSourceType = 'bilibili' | 'hls' | 'local'
export type FocusCueOrigin = 'capture' | 'marker' | 'superchat' | 'guard' | 'peak'
export type FocusCueStatus = 'pending' | 'exported' | 'dismissed'
export type ClipContainer = 'mp4' | 'mov'
export type ClipExportMode = 'single' | 'sync-multi-files' | 'side-by-side'
export type ClipRangePreset = 'last30' | 'last60' | 'around15'

export type DvrCapabilities = {
  containers: ClipContainer[]
  supportsRemux: boolean
  supportsSideBySide: boolean
  supportsSidecarAss: boolean
}

export type DvrSourceSession = {
  interrupted?: boolean
  sourceId: string
  roomId?: string
  name: string
  sourceType: DvrSourceType
  sessionId: string
  bufferStartMs: number
  liveEdgeMs: number
  playableUrl: string
  canRemux: boolean
  qualityLabel?: string
  hasAudio: boolean
}

export type DvrSpriteFrame = {
  atMs: number
  url: string
  x: number
  y: number
  w: number
  h: number
}

export type DvrPreviewData = {
  sourceId: string
  startMs: number
  endMs: number
  audioPeaks: number[]
  sprites?: DvrSpriteFrame[]
}

export type FocusCue = {
  markerOnly?: boolean
  captureSession?: string
  id: string
  sourceId: string
  roomId?: string
  sourceName: string
  sourceType: DvrSourceType
  collabGroupId?: string
  origin: FocusCueOrigin
  anchorMs: number
  defaultInMs: number
  defaultOutMs: number
  title: string
  tier?: 'S' | 'A' | 'B'
  amountRmb?: number
  status: FocusCueStatus
  createdAt: number
}

export type QuickClipSelection = {
  primarySourceId: string
  compareSourceId?: string
  selectedSourceIds: string[]
  inMs: number
  outMs: number
  playheadMs: number
  syncClockLocked: boolean
  loopSelection: boolean
  showLivePip: boolean
  title: string
  container: ClipContainer
  remuxOnly: boolean
  exportMode: ClipExportMode
  sidecarAss: boolean
  activeCueId?: string
}

export type ClipExportSourceRef = {
  sourceId: string
  sessionId: string
  role: 'primary' | 'angle'
}

export type ClipExportRequest = {
  clientRequestId: string
  title: string
  sources: ClipExportSourceRef[]
  inMs: number
  outMs: number
  container: ClipContainer
  remuxOnly: boolean
  mode: ClipExportMode
  sidecarAss: boolean
}

export type ClipExportOutput = {
  sourceId: string
  filename: string
  path?: string
  downloadUrl?: string
  sizeBytes?: number
  durationMs: number
  sidecarAssPath?: string
}

export type ClipExportJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type ClipExportJob = {
  cueId?: string
  historyError?: boolean
  jobId: string
  clientRequestId?: string
  status: ClipExportJobStatus
  progress: number
  title: string
  container: ClipContainer
  mode: ClipExportMode
  durationMs: number
  createdAt: number
  sourceCount?: number
  outputs: ClipExportOutput[]
  error?: { code: string; message: string }
  requestSnapshot?: ClipExportRequest
}

export type SyncAlignResult = {
  coverage: 'full' | 'partial' | 'out-of-range'
  inMs: number
  outMs: number
  playheadMs: number
  notice?: string
}

export type ClipShortcutAction =
  | 'wall-blind-capture'
  | 'toggle-clip-mode'
  | 'mark-in'
  | 'mark-out'
  | 'toggle-play'
  | 'toggle-loop'
  | 'step-back-1s'
  | 'step-forward-1s'
  | 'step-back-5s'
  | 'step-forward-5s'
  | 'nudge-back-frame'
  | 'nudge-forward-frame'
  | 'export-clip'
  | 'angle-1'
  | 'angle-2'
  | 'angle-3'
  | 'angle-4'
  | 'angle-5'
  | 'angle-6'
  | 'angle-7'
  | 'angle-8'
  | 'angle-9'

export const MIN_CLIP_DURATION_MS = 1_000
export const MAX_CLIP_DURATION_MS = 30 * 60_000
export const PEAK_CUE_DEDUP_WINDOW_MS = 45_000
export const MAX_FOCUS_CUES = 200

const clockHmFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const clockHmsFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

export function clampClipRange(
  rawInMs: number,
  rawOutMs: number,
  bufferStartMs: number,
  liveEdgeMs: number,
  minDurationMs = MIN_CLIP_DURATION_MS,
  maxDurationMs = MAX_CLIP_DURATION_MS,
): { inMs: number; outMs: number } {
  const safeStart = Math.min(bufferStartMs, liveEdgeMs)
  const safeEnd = Math.max(bufferStartMs, liveEdgeMs)
  const total = safeEnd - safeStart
  if (total <= 0) return { inMs: safeStart, outMs: safeEnd }

  const effectiveMin = Math.min(minDurationMs, total)
  const effectiveMax = Math.max(effectiveMin, Math.min(maxDurationMs, total))

  let inMs = Math.max(safeStart, Math.min(safeEnd, Math.round(rawInMs)))
  let outMs = Math.max(safeStart, Math.min(safeEnd, Math.round(rawOutMs)))

  if (outMs < inMs) {
    const mid = Math.round((inMs + outMs) / 2)
    inMs = mid
    outMs = mid
  }

  if (outMs - inMs < effectiveMin) {
    outMs = Math.min(safeEnd, inMs + effectiveMin)
    if (outMs - inMs < effectiveMin) {
      inMs = Math.max(safeStart, outMs - effectiveMin)
    }
  }

  if (outMs - inMs > effectiveMax) {
    inMs = Math.max(safeStart, outMs - effectiveMax)
  }

  return { inMs, outMs }
}

export function buildRangePreset(
  preset: ClipRangePreset,
  anchorMs: number,
  bufferStartMs: number,
  liveEdgeMs: number,
): { inMs: number; outMs: number; playheadMs: number } {
  const safeAnchor = Math.max(bufferStartMs, Math.min(liveEdgeMs, anchorMs))
  if (preset === 'last30') {
    const { inMs, outMs } = clampClipRange(liveEdgeMs - 30_000, liveEdgeMs, bufferStartMs, liveEdgeMs)
    return { inMs, outMs, playheadMs: inMs }
  }
  if (preset === 'last60') {
    const { inMs, outMs } = clampClipRange(liveEdgeMs - 60_000, liveEdgeMs, bufferStartMs, liveEdgeMs)
    return { inMs, outMs, playheadMs: inMs }
  }
  const { inMs, outMs } = clampClipRange(safeAnchor - 15_000, safeAnchor + 15_000, bufferStartMs, liveEdgeMs)
  return { inMs, outMs, playheadMs: Math.max(inMs, Math.min(outMs, safeAnchor)) }
}

export function snapTimestamp(
  targetMs: number,
  snapPointsMs: readonly number[],
  thresholdMs: number,
): number {
  if (thresholdMs <= 0 || snapPointsMs.length === 0) return targetMs
  let best = targetMs
  let bestDelta = thresholdMs + 1
  for (const pt of snapPointsMs) {
    const delta = Math.abs(pt - targetMs)
    if (delta <= thresholdMs && delta < bestDelta) {
      bestDelta = delta
      best = pt
    }
  }
  return best
}

export function alignRangeToSource(
  selection: Pick<QuickClipSelection, 'inMs' | 'outMs' | 'playheadMs'>,
  target: Pick<DvrSourceSession, 'name' | 'bufferStartMs' | 'liveEdgeMs'>,
): SyncAlignResult {
  const { bufferStartMs, liveEdgeMs } = target
  const intersectIn = Math.max(selection.inMs, bufferStartMs)
  const intersectOut = Math.min(selection.outMs, liveEdgeMs)

  if (selection.inMs >= bufferStartMs && selection.outMs <= liveEdgeMs) {
    const playheadMs = Math.max(selection.inMs, Math.min(selection.outMs, selection.playheadMs))
    return { coverage: 'full', inMs: selection.inMs, outMs: selection.outMs, playheadMs }
  }

  if (intersectOut - intersectIn >= MIN_CLIP_DURATION_MS) {
    const clamped = clampClipRange(intersectIn, intersectOut, bufferStartMs, liveEdgeMs)
    const playheadMs = Math.max(clamped.inMs, Math.min(clamped.outMs, selection.playheadMs))
    return {
      coverage: 'partial',
      inMs: clamped.inMs,
      outMs: clamped.outMs,
      playheadMs,
      notice: `${target.name} 缓冲始于 ${clockHmsFormat.format(bufferStartMs)}，选区已自动对齐交集`,
    }
  }

  const fallback = buildRangePreset('last30', liveEdgeMs, bufferStartMs, liveEdgeMs)
  return {
    coverage: 'out-of-range',
    inMs: fallback.inMs,
    outMs: fallback.outMs,
    playheadMs: fallback.playheadMs,
    notice: `${target.name} DVR 缓冲未覆盖该时刻，已切换至最新可用 30 秒`,
  }
}

// Only export the selected angles. A polling update may remove a source
// between the user choosing a camera and submitting the request.
export function resolveExportSources(
  selection: Pick<QuickClipSelection, 'primarySourceId' | 'compareSourceId' | 'selectedSourceIds' | 'exportMode'>,
  sessions: readonly DvrSourceSession[],
): ClipExportSourceRef[] | undefined {
  const { primarySourceId, compareSourceId, selectedSourceIds, exportMode } = selection
  const ids = new Set([primarySourceId])
  if (exportMode === 'side-by-side' && compareSourceId) ids.add(compareSourceId)
  if (exportMode === 'sync-multi-files') {
    for (const id of selectedSourceIds) ids.add(id)
  }
  if (exportMode !== 'single' && ids.size < 2) return undefined

  const refs: ClipExportSourceRef[] = []
  for (const sourceId of ids) {
    const source = sessions.find(s => s.sourceId === sourceId)
    if (!source) return undefined
    refs.push({ sourceId, sessionId: source.sessionId, role: sourceId === primarySourceId ? 'primary' : 'angle' })
  }
  return refs
}

export function sanitizeClipFilename(raw: string, fallback = 'openvup_clip'): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 72)
  return cleaned || fallback
}

export function defaultClipTitle(sourceName: string, anchorMs: number, summary?: string): string {
  const stamp = clockHmFormat.format(anchorMs).replace(':', '')
  const cleanSummary = summary?.trim().replace(/\s+/g, ' ').slice(0, 24)
  const raw = cleanSummary ? `${sourceName}_${cleanSummary}_${stamp}` : `${sourceName}_高光_${stamp}`
  return sanitizeClipFilename(raw, `clip_${stamp}`)
}

export function formatDurationSec(ms: number): string {
  const clamped = Math.max(0, ms)
  const totalSec = clamped / 1000
  if (totalSec < 60) {
    return `${totalSec.toFixed(1)}s`
  }
  const mins = Math.floor(totalSec / 60)
  const secs = Math.floor(totalSec % 60)
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function formatWallClockMs(ms: number, withDecis = false): string {
  const base = clockHmsFormat.format(ms)
  if (!withDecis) return base
  const decis = Math.floor((((ms % 1000) + 1000) % 1000) / 100)
  return `${base}.${decis}`
}

export function upsertFocusCue(
  list: readonly FocusCue[],
  incoming: FocusCue,
  maxItems = MAX_FOCUS_CUES,
): FocusCue[] {
  const next = list.filter(existing => {
    if (existing.id === incoming.id) return false
    if (
      incoming.origin === 'peak'
      && existing.origin === 'peak'
      && existing.sourceId === incoming.sourceId
      && Math.abs(existing.anchorMs - incoming.anchorMs) <= PEAK_CUE_DEDUP_WINDOW_MS
    ) {
      return false
    }
    return true
  })

  next.unshift(incoming)
  next.sort((a, b) => b.createdAt - a.createdAt)

  if (next.length <= maxItems) return next
  // Keep manual captures / markers and pending cues first when trimming overflow
  const kept: FocusCue[] = []
  const secondary: FocusCue[] = []
  for (const cue of next) {
    if (cue.origin === 'capture' || cue.origin === 'marker' || cue.status === 'pending') {
      kept.push(cue)
    } else {
      secondary.push(cue)
    }
  }
  return [...kept, ...secondary].slice(0, maxItems).sort((a, b) => b.createdAt - a.createdAt)
}

export function matchClipShortcut(
  event: ShortcutKeyEvent,
  options: {
    apple: boolean
    inEditable: boolean
    modalOpen: boolean
    studioActive: boolean
    clipActive: boolean
  },
): ClipShortcutAction | null {
  if (event.defaultPrevented || event.repeat) return null
  if (options.modalOpen || options.inEditable) return null

  const keyLower = (event.key || '').toLowerCase()
  const code = event.code || ''
  const meta = Boolean(event.metaKey)
  const ctrl = Boolean(event.ctrlKey)
  const alt = Boolean(event.altKey)
  const shift = Boolean(event.shiftKey)

  // Never hijack browser Ctrl+E or Cmd+E
  if ((meta || ctrl) && (keyLower === 'e' || code === 'KeyE')) return null

  // Cmd+Enter (macOS) / Ctrl+Enter (Win/Linux) submits export in Clip mode
  if (
    options.studioActive
    && options.clipActive
    && !alt
    && !shift
    && event.key === 'Enter'
    && (options.apple ? (meta && !ctrl) : (ctrl && !meta))
  ) {
    return 'export-clip'
  }

  if (meta || ctrl || alt) return null

  // Plain keys (no modifiers except Shift for arrows)
  if (shift) {
    if (options.studioActive && options.clipActive) {
      if (event.key === 'ArrowLeft') return 'step-back-5s'
      if (event.key === 'ArrowRight') return 'step-forward-5s'
    }
    return null
  }

  // Wall mode: C triggers blind -30s capture without leaving the wall
  if (!options.studioActive) {
    if (keyLower === 'c' || code === 'KeyC') return 'wall-blind-capture'
    return null
  }

  // Studio (Watch or Clip): C toggles clip sub-mode; I / O mark in/out (auto-entering clip mode)
  if (keyLower === 'c' || code === 'KeyC') return 'toggle-clip-mode'
  if (keyLower === 'i' || code === 'KeyI') return 'mark-in'
  if (keyLower === 'o' || code === 'KeyO') return 'mark-out'

  if (!options.clipActive) return null

  if (event.key === ' ' || code === 'Space') return 'toggle-play'
  if (keyLower === 'r' || code === 'KeyR') return 'toggle-loop'
  if (keyLower === 'e' || code === 'KeyE') return 'export-clip'
  if (event.key === 'ArrowLeft') return 'step-back-1s'
  if (event.key === 'ArrowRight') return 'step-forward-1s'
  if (event.key === ',') return 'nudge-back-frame'
  if (event.key === '.') return 'nudge-forward-frame'

  if (event.key >= '1' && event.key <= '9') {
    return `angle-${event.key}` as ClipShortcutAction
  }

  return null
}

// The stream can win the race against the POST response or a reconnect snapshot.
export function mergeClipJob(previous: ClipExportJob | undefined, incoming: ClipExportJob): ClipExportJob {
  if (!previous) return incoming
  const rank = (job: ClipExportJob) => job.status === 'queued' ? 0 : job.status === 'running' ? 1 : 2
  const keep = rank(previous) > rank(incoming) || (rank(previous) === 1 && rank(incoming) === 1 && previous.progress > incoming.progress)
  return {
    ...(keep ? previous : incoming),
    requestSnapshot: incoming.requestSnapshot ?? previous.requestSnapshot,
    cueId: incoming.cueId ?? previous.cueId,
  }
}

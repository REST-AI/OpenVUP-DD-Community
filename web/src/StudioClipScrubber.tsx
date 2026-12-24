import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import type { DDEnergyBucket, DDTimelineMarker } from './dd-events.ts'
import { Pause, Play, Repeat } from './icons.tsx'
import {
  clampClipRange,
  formatDurationSec,
  formatWallClockMs,
  snapTimestamp,
  type ClipRangePreset,
  type DvrPreviewData,
  type DvrSourceSession,
  type QuickClipSelection,
} from './studio-clipper-model.ts'

const ZOOM_SPANS_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000] as const

export function StudioClipScrubber(props: {
  source: DvrSourceSession
  selection: QuickClipSelection
  isPlaying: boolean
  previewData?: DvrPreviewData
  previewLoading?: boolean
  buckets: readonly DDEnergyBucket[]
  markers: readonly DDTimelineMarker[]
  onTogglePlay: () => void
  onToggleLoop: () => void
  onApplyPreset: (preset: ClipRangePreset) => void
  onMarkIn: () => void
  onMarkOut: () => void
  onExitClip: () => void
  onRangeChange: (inMs: number, outMs: number, playheadMs?: number) => void
  onPlayheadChange: (playheadMs: number) => void
}) {
  const [zoomSpanMs, setZoomSpanMs] = createSignal<number>(10 * 60_000)
  const [viewOffsetMs, setViewOffsetMs] = createSignal<number | undefined>(undefined)

  let trackEl: HTMLDivElement | undefined
  let macroEl: HTMLDivElement | undefined

  const totalBufferMs = createMemo(() => Math.max(1_000, props.source.liveEdgeMs - props.source.bufferStartMs))

  const effectiveSpanMs = createMemo(() => Math.min(zoomSpanMs(), totalBufferMs()))

  const viewWindow = createMemo(() => {
    const span = effectiveSpanMs()
    const start = props.source.bufferStartMs
    const end = props.source.liveEdgeMs
    if (span >= end - start) return { startMs: start, endMs: end }
    const manual = viewOffsetMs()
    const desiredStart = manual !== undefined
      ? manual
      : Math.round((props.selection.inMs + props.selection.outMs) / 2 - span / 2)
    const clampedStart = Math.max(start, Math.min(end - span, desiredStart))
    return { startMs: clampedStart, endMs: clampedStart + span }
  })

  // Collect magnetic snap points (markers + high-tier energy buckets)
  const snapPointsMs = createMemo(() => {
    const pts: number[] = []
    for (const m of props.markers) pts.push(m.occurredAt)
    for (const b of props.buckets) {
      if (b.peakTier === 'S' || b.peakTier === 'A' || b.danmakuCount >= 10) {
        pts.push(b.bucketStartAt + 5_000)
      }
    }
    return pts
  })

  // Resample audio peaks / energy buckets into 72 visual bars inside current zoom view
  const bars = createMemo(() => {
    const count = 72
    const { startMs, endMs } = viewWindow()
    const span = Math.max(1, endMs - startMs)
    const peaks = props.previewData?.audioPeaks
    const out: { heightPct: number; level: 'idle' | 'hot' | 'peak' }[] = []

    if (peaks && peaks.length > 0 && props.previewData) {
      const pStart = props.previewData.startMs
      const pSpan = Math.max(1, props.previewData.endMs - pStart)
      for (let i = 0; i < count; i++) {
        const t = startMs + ((i + 0.5) / count) * span
        const idx = Math.floor(((t - pStart) / pSpan) * peaks.length)
        const val = idx >= 0 && idx < peaks.length ? Math.max(0.08, Math.min(1, peaks[idx]!)) : 0.14
        out.push({
          heightPct: Math.round(val * 94),
          level: val >= 0.76 ? 'peak' : val >= 0.45 ? 'hot' : 'idle',
        })
      }
      return out
    }

    // Fallback: project room energy buckets smoothly when audio peaks not yet loaded
    const bucketMap = props.buckets
    let maxScore = 1
    const raw: number[] = []
    for (let i = 0; i < count; i++) {
      const slotStart = startMs + (i / count) * span
      const slotEnd = startMs + ((i + 1) / count) * span
      let sum = 0
      for (const b of bucketMap) {
        if (b.bucketStartAt + 10_000 >= slotStart && b.bucketStartAt <= slotEnd) {
          sum += b.danmakuCount + b.paidCount * 3
        }
      }
      raw.push(sum)
      if (sum > maxScore) maxScore = sum
    }
    for (let i = 0; i < count; i++) {
      const ratio = raw[i]! / maxScore
      const pct = raw[i]! > 0 ? Math.max(18, Math.round(ratio * 92)) : 16 + ((i * 7) % 14)
      out.push({
        heightPct: pct,
        level: ratio >= 0.72 ? 'peak' : ratio >= 0.38 ? 'hot' : 'idle',
      })
    }
    return out
  })

  // Macro 60m minimap bars (36 compact bins)
  const macroBars = createMemo(() => {
    const bins = 36
    const start = props.source.bufferStartMs
    const span = totalBufferMs()
    const bucketMap = props.buckets
    let maxVal = 1
    const vals: { score: number; tier?: 'S' | 'A' | 'B' }[] = []
    for (let i = 0; i < bins; i++) {
      const bStart = start + (i / bins) * span
      const bEnd = start + ((i + 1) / bins) * span
      let score = 0
      let tier: 'S' | 'A' | 'B' | undefined
      for (const b of bucketMap) {
        if (b.bucketStartAt + 10_000 >= bStart && b.bucketStartAt <= bEnd) {
          score += b.danmakuCount + b.paidCount * 3
          if (b.peakTier === 'S') tier = 'S'
          else if (b.peakTier === 'A' && tier !== 'S') tier = 'A'
        }
      }
      vals.push({ score, tier })
      if (score > maxVal) maxVal = score
    }
    return vals.map((v, i) => ({
      heightPct: v.score > 0 ? Math.max(22, Math.round((v.score / maxVal) * 95)) : 18 + ((i * 5) % 16),
      tier: v.tier,
    }))
  })

  // Needles visible inside current zoom window
  const needles = createMemo(() => {
    const { startMs, endMs } = viewWindow()
    const span = Math.max(1, endMs - startMs)
    const list: { leftPct: number; kind: 'marker' | 'tier-S' | 'tier-A' }[] = []
    for (const m of props.markers) {
      if (m.occurredAt >= startMs && m.occurredAt <= endMs) {
        list.push({ leftPct: ((m.occurredAt - startMs) / span) * 100, kind: 'marker' })
      }
    }
    for (const b of props.buckets) {
      const at = b.bucketStartAt + 5_000
      if (at >= startMs && at <= endMs && (b.peakTier === 'S' || b.peakTier === 'A')) {
        list.push({
          leftPct: ((at - startMs) / span) * 100,
          kind: b.peakTier === 'S' ? 'tier-S' : 'tier-A',
        })
      }
    }
    return list
  })

  function msToViewPct(ms: number): number {
    const { startMs, endMs } = viewWindow()
    return Math.max(0, Math.min(100, ((ms - startMs) / Math.max(1, endMs - startMs)) * 100))
  }

  function clientXToMs(clientX: number): number {
    const el = trackEl
    if (!el) return props.selection.playheadMs
    const rect = el.getBoundingClientRect()
    if (!rect.width) return props.selection.playheadMs
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const { startMs, endMs } = viewWindow()
    return startMs + ratio * (endMs - startMs)
  }

  function snapThresholdMs(bypass: boolean): number {
    if (bypass || !trackEl) return 0
    const rect = trackEl.getBoundingClientRect()
    if (!rect.width) return 0
    const { startMs, endMs } = viewWindow()
    return (8 / rect.width) * (endMs - startMs)
  }

  let drag: AbortController | undefined
  onCleanup(() => drag?.abort())

  function beginDrag(mode: 'in' | 'out' | 'move' | 'scrub', startEvent: PointerEvent) {
    startEvent.preventDefault()
    startEvent.stopPropagation()
    drag?.abort()
    const controller = drag = new AbortController()
    const originX = startEvent.clientX
    const initIn = props.selection.inMs
    const initOut = props.selection.outMs
    const dur = initOut - initIn

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== startEvent.pointerId) return
      const rawMs = clientXToMs(ev.clientX)
      const snapMs = snapThresholdMs(ev.altKey)
      if (mode === 'scrub') {
        props.onPlayheadChange(Math.max(props.source.bufferStartMs, Math.min(props.source.liveEdgeMs, rawMs)))
        return
      }
      if (mode === 'in') {
        const snapped = snapTimestamp(rawMs, snapPointsMs(), snapMs)
        const nextIn = Math.min(snapped, initOut - 1_000)
        const clamped = clampClipRange(nextIn, initOut, props.source.bufferStartMs, props.source.liveEdgeMs)
        props.onRangeChange(clamped.inMs, clamped.outMs, clamped.inMs)
        return
      }
      if (mode === 'out') {
        const snapped = snapTimestamp(rawMs, snapPointsMs(), snapMs)
        const nextOut = Math.max(snapped, initIn + 1_000)
        const clamped = clampClipRange(initIn, nextOut, props.source.bufferStartMs, props.source.liveEdgeMs)
        props.onRangeChange(clamped.inMs, clamped.outMs, clamped.outMs)
        return
      }
      // Move whole selection bracket preserving duration
      const rect = trackEl?.getBoundingClientRect()
      if (!rect?.width) return
      const { startMs, endMs } = viewWindow()
      const deltaMs = ((ev.clientX - originX) / rect.width) * (endMs - startMs)
      const nextIn = Math.max(props.source.bufferStartMs, Math.min(props.source.liveEdgeMs - dur, initIn + deltaMs))
      props.onRangeChange(nextIn, nextIn + dur, nextIn)
    }

    const options = { signal: controller.signal }
    const end = (ev: PointerEvent) => {
      if (ev.pointerId === startEvent.pointerId) controller.abort()
    }
    window.addEventListener('pointermove', onMove, options)
    window.addEventListener('pointerup', end, options)
    window.addEventListener('pointercancel', end, options)
    window.addEventListener('blur', () => controller.abort(), options)
  }

  function handleMacroClick(event: MouseEvent) {
    if (!macroEl) return
    const rect = macroEl.getBoundingClientRect()
    if (!rect.width) return
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    const centerMs = props.source.bufferStartMs + ratio * totalBufferMs()
    setViewOffsetMs(centerMs - effectiveSpanMs() / 2)
  }

  function cycleZoom() {
    const idx = ZOOM_SPANS_MS.indexOf(zoomSpanMs() as (typeof ZOOM_SPANS_MS)[number])
    const next = ZOOM_SPANS_MS[(idx + 1) % ZOOM_SPANS_MS.length]!
    setZoomSpanMs(next)
    setViewOffsetMs(undefined)
  }

  const macroWinStyle = createMemo(() => {
    const start = props.source.bufferStartMs
    const total = totalBufferMs()
    const { startMs, endMs } = viewWindow()
    const leftPct = ((startMs - start) / total) * 100
    const widthPct = ((endMs - startMs) / total) * 100
    return { left: `${leftPct.toFixed(2)}%`, width: `${Math.max(4, widthPct).toFixed(2)}%` }
  })

  const bracketStyle = createMemo(() => {
    const left = msToViewPct(props.selection.inMs)
    const right = msToViewPct(props.selection.outMs)
    return {
      left: `${left.toFixed(2)}%`,
      width: `${Math.max(1.5, right - left).toFixed(2)}%`,
    }
  })

  const ticks = createMemo(() => {
    const { startMs, endMs } = viewWindow()
    const span = endMs - startMs
    const nearLive = endMs >= props.source.liveEdgeMs - 2_000
    return [0, 0.25, 0.5, 0.75, 1].map(r =>
      r === 1 && nearLive ? `LIVE ${formatWallClockMs(endMs)}` : formatWallClockMs(startMs + span * r),
    )
  })

  return (
    <div
      class={['studio-clip-scrubber', { 'is-loading': Boolean(props.previewLoading) }]}
      role="region"
      aria-label="即时重放单轨钳柄时间轴"
      data-testid="studio-clip-scrubber"
    >
      {/* Upper 36px Transport & Preset Bar */}
      <div class="clip-scrub-head">
        <div class="clip-scrub-transport">
          <button
            type="button"
            class={['clip-icon-btn', { 'is-active': props.isPlaying }]}
            aria-label={props.isPlaying ? '暂停重放 (Space)' : '播放重放 (Space)'}
            title="播放 / 暂停 (Space)"
            data-testid="clip-play-toggle"
            onClick={() => props.onTogglePlay()}
          >
            <Show when={props.isPlaying} fallback={<Play size={12} aria-hidden="true" />}>
              <Pause size={12} aria-hidden="true" />
            </Show>
          </button>

          <button
            type="button"
            class={['clip-icon-btn', { 'is-active': props.selection.loopSelection }]}
            aria-pressed={props.selection.loopSelection ? 'true' : 'false'}
            aria-label="选区循环试看 (R)"
            title="选区循环试看 (R)"
            data-testid="clip-loop-toggle"
            onClick={() => props.onToggleLoop()}
          >
            <Repeat size={12} aria-hidden="true" />
          </button>

          <span class="clip-timecode" data-testid="clip-playhead-tc">
            {formatWallClockMs(props.selection.playheadMs, true)}
            <span> / LIVE {formatWallClockMs(props.source.liveEdgeMs)}</span>
          </span>

          <span class="clip-dur-pill" data-testid="clip-duration-pill">
            {formatDurationSec(props.selection.outMs - props.selection.inMs)}
          </span>
        </div>

        <div class="clip-scrub-actions">
          <button
            type="button"
            class="clip-mini-btn"
            data-testid="clip-preset-30"
            onClick={() => props.onApplyPreset('last30')}
          >
            前推 30s
          </button>
          <button
            type="button"
            class="clip-mini-btn"
            data-testid="clip-preset-60"
            onClick={() => props.onApplyPreset('last60')}
          >
            前推 60s
          </button>
          <button
            type="button"
            class="clip-mini-btn"
            data-testid="clip-preset-peak"
            onClick={() => props.onApplyPreset('around15')}
          >
            ±15s 锁当前
          </button>
          <span class="clip-mini-sep" aria-hidden="true" />
          <button
            type="button"
            class="clip-mini-btn"
            data-testid="clip-mark-in"
            onClick={() => props.onMarkIn()}
          >
            入点 <kbd>I</kbd>
          </button>
          <button
            type="button"
            class="clip-mini-btn"
            data-testid="clip-mark-out"
            onClick={() => props.onMarkOut()}
          >
            出点 <kbd>O</kbd>
          </button>
          <button
            type="button"
            class="clip-mini-btn"
            title="切换局部缩放窗口"
            onClick={cycleZoom}
          >
            {Math.round(effectiveSpanMs() / 60_000)}m
          </button>
          <button
            type="button"
            class="clip-mini-btn is-back-live"
            data-testid="clip-back-live-btn"
            onClick={() => props.onExitClip()}
          >
            回 LIVE <kbd>Esc</kbd>
          </button>
        </div>
      </div>

      {/* Lower 100px Macro Minimap + Single-Focus Waveform/Heatmap/Bracket Track */}
      <div class="clip-scrub-canvas">
        <div
          ref={macroEl}
          class="clip-macro-strip"
          title="宏观缓冲热力小地图（点击定位任意历史时段）"
          onClick={handleMacroClick}
        >
          <For each={macroBars()}>
            {bar => (
              <span
                class={['clip-macro-bar', bar.tier ? `is-tier-${bar.tier}` : '']}
                style={{ height: `${bar.heightPct}%` }}
              />
            )}
          </For>
          <div class="clip-macro-window" style={macroWinStyle()} aria-hidden="true" />
        </div>

        <div
          ref={trackEl}
          class="clip-main-track"
          data-testid="clip-main-track"
          onPointerDown={e => {
            const targetMs = clientXToMs(e.clientX)
            props.onPlayheadChange(targetMs)
            beginDrag('scrub', e)
          }}
        >
          <div class="clip-wave-layer" aria-hidden="true">
            <For each={bars()}>
              {bar => (
                <span
                  class={['clip-wave-bar', `is-${bar.level}`]}
                  style={{ height: `${bar.heightPct}%` }}
                />
              )}
            </For>
          </div>

          <div class="clip-needles-layer" aria-hidden="true">
            <For each={needles()}>
              {n => (
                <span
                  class={['clip-needle', `is-${n.kind}`]}
                  style={{ left: `${n.leftPct.toFixed(2)}%` }}
                />
              )}
            </For>
          </div>

          <div
            class="clip-bracket"
            style={bracketStyle()}
            data-testid="clip-selection-bracket"
            onPointerDown={e => beginDrag('move', e)}
          >
            <div
              class="clip-handle is-in"
              role="slider"
              tabindex={0}
              aria-label="切片入点手柄"
              aria-valuemin={props.source.bufferStartMs}
              aria-valuemax={props.selection.outMs - 1_000}
              aria-valuenow={props.selection.inMs}
              aria-valuetext={`入点 ${formatWallClockMs(props.selection.inMs)}`}
              data-testid="clip-handle-in"
              onPointerDown={e => beginDrag('in', e)}
              onKeyDown={e => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  e.preventDefault()
                  e.stopPropagation()
                  const step = e.shiftKey ? 5_000 : 1_000
                  const nextIn = props.selection.inMs + (e.key === 'ArrowLeft' ? -step : step)
                  props.onRangeChange(nextIn, props.selection.outMs, nextIn)
                }
              }}
            />
            <span class="clip-bracket-label">
              {formatWallClockMs(props.selection.inMs)} — {formatWallClockMs(props.selection.outMs)} · {formatDurationSec(props.selection.outMs - props.selection.inMs)}
            </span>
            <div
              class="clip-handle is-out"
              role="slider"
              tabindex={0}
              aria-label="切片出点手柄"
              aria-valuemin={props.selection.inMs + 1_000}
              aria-valuemax={props.source.liveEdgeMs}
              aria-valuenow={props.selection.outMs}
              aria-valuetext={`出点 ${formatWallClockMs(props.selection.outMs)}`}
              data-testid="clip-handle-out"
              onPointerDown={e => beginDrag('out', e)}
              onKeyDown={e => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  e.preventDefault()
                  e.stopPropagation()
                  const step = e.shiftKey ? 5_000 : 1_000
                  const nextOut = props.selection.outMs + (e.key === 'ArrowLeft' ? -step : step)
                  props.onRangeChange(props.selection.inMs, nextOut, nextOut)
                }
              }}
            />
          </div>

          <span
            class="clip-playhead"
            style={{ left: `${msToViewPct(props.selection.playheadMs).toFixed(2)}%` }}
            aria-hidden="true"
          />
        </div>

        <div class="clip-ticks" aria-hidden="true">
          <For each={ticks()}>
            {(label, idx) => (
              <span class={{ 'is-live': idx() === ticks().length - 1 && label.startsWith('LIVE') }}>{label}</span>
            )}
          </For>
        </div>
      </div>
    </div>
  )
}

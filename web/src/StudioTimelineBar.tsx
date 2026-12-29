import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from 'solid-js'
import { createPanelContent, createPanelPresence } from './panel-presence.ts'
import { copyText } from './clipboard.ts'
import { shortcutLabels, type DDEnergyBucket, type DDEvent, type DDTimelineMarker } from './dd-events.ts'
import { Bookmark, Scissors, Trash2 } from './icons.tsx'
import type { Room } from './RoomTile.tsx'
import { StudioClipScrubber } from './StudioClipScrubber.tsx'
import type { StudioClipper } from './use-studio-clipper.ts'
import {
  buildSmoothWavePaths,
  buildTimelineModel,
  computeAnchorWindowGeometry,
  formatMarkersForClipboard,
  formatRelativeAgo,
  TIMELINE_SPAN_OPTIONS,
  type TimelineSpanMinutes,
} from './studio-timeline-model.ts'
import { clockFormat, type StudioContextAnchor } from './studio-shared.ts'

const axisClockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export function StudioTimelineBar(props: {
  apple: boolean
  room: Room
  buckets: readonly DDEnergyBucket[]
  liveEvents?: readonly DDEvent[]
  markers: readonly DDTimelineMarker[]
  activeAnchor?: StudioContextAnchor
  clipper?: StudioClipper
  onSelectAnchor: (anchor: StudioContextAnchor | undefined) => void
  onCreateMarker: () => void
  onDeleteMarker?: (id: string) => void
}) {
  const keys = createMemo(() => shortcutLabels(props.apple))
  const [spanMinutes, setSpanMinutes] = createSignal<TimelineSpanMinutes>(15)
  const [nowTick, setNowTick] = createSignal(Date.now())
  const [hoverIdx, setHoverIdx] = createSignal<number | undefined>(undefined)
  const [scrubPct, setScrubPct] = createSignal(0)
  const [popoverOpen, setPopoverOpen] = createSignal(false)
  const markerList = createPanelPresence(popoverOpen)
  const [pinFlash, setPinFlash] = createSignal(false)
  const [markersCopied, setMarkersCopied] = createSignal(false)

  let popoverWrapEl: HTMLDivElement | undefined
  let flashTimer: number | undefined
  let copyTimer: number | undefined

  const spanIndex = createMemo(() => Math.max(0, TIMELINE_SPAN_OPTIONS.indexOf(spanMinutes())))

  const tickInterval = window.setInterval(() => {
    if (!document.hidden) setNowTick(Date.now())
  }, 10_000)

  createEffect(
    () => popoverOpen(),
    open => {
      if (!open) return
      const onDocClick = (event: MouseEvent) => {
        if (popoverWrapEl && !popoverWrapEl.contains(event.target as Node)) {
          setPopoverOpen(false)
        }
      }
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          setPopoverOpen(false)
        }
      }
      document.addEventListener('mousedown', onDocClick)
      document.addEventListener('keydown', onKey)
      return () => {
        document.removeEventListener('mousedown', onDocClick)
        document.removeEventListener('keydown', onKey)
      }
    },
  )

  createEffect(
    () => [props.room.id, props.markers.length] as const,
    ([, len], prev) => {
      if (len === 0 || (prev && prev[0] !== props.room.id)) setPopoverOpen(false)
    },
  )

  onCleanup(() => {
    window.clearInterval(tickInterval)
    window.clearTimeout(flashTimer)
    window.clearTimeout(copyTimer)
  })

  const model = createMemo(() => buildTimelineModel({
    buckets: props.buckets,
    markers: props.markers,
    liveEvents: props.liveEvents,
    spanMinutes: spanMinutes(),
    now: nowTick(),
  }))

  const wavePaths = createMemo(() => buildSmoothWavePaths(model().slots, 600, 40))

  const anchorGeo = createMemo(() => computeAnchorWindowGeometry({
    anchorAt: props.activeAnchor?.at,
    firstStart: model().firstStart,
    latestEnd: model().latestEnd,
  }))

  const hoveredSlot = createPanelContent(() => {
    const idx = hoverIdx()
    return idx === undefined ? undefined : model().slots[idx]
  })

  const axisLabels = createMemo(() => {
    const { firstStart, latestEnd } = model()
    const total = latestEnd - firstStart
    return [0, 0.25, 0.5, 0.75, 1].map(ratio =>
      ratio === 1 ? 'LIVE' : axisClockFormat.format(firstStart + total * ratio),
    )
  })

  function handleTrackPointerMove(event: PointerEvent) {
    const el = event.currentTarget as HTMLElement | null
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (!rect.width) return
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    const slots = model().slots
    const idx = Math.min(slots.length - 1, Math.max(0, Math.round(ratio * (slots.length - 1))))
    setHoverIdx(idx)
    setScrubPct(ratio * 100)
  }

  function handleTrackClick(event: MouseEvent) {
    const el = event.currentTarget as HTMLElement | null
    if (!el) return
    const rect = el.getBoundingClientRect()
    if (!rect.width) return
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    const slots = model().slots
    const idx = Math.min(slots.length - 1, Math.max(0, Math.round(ratio * (slots.length - 1))))
    const slot = slots[idx]
    if (!slot) return
    if (slot.marker) {
      props.onSelectAnchor({
        at: slot.marker.occurredAt,
        seq: slot.marker.triggerEvent?.seq,
      })
    } else {
      props.onSelectAnchor({ at: Math.round(slot.centerAt) })
    }
  }

  function handlePinClick() {
    props.onCreateMarker()
    setPinFlash(true)
    window.clearTimeout(flashTimer)
    flashTimer = window.setTimeout(() => setPinFlash(false), 450)
  }

  async function handleCopyMarkers() {
    if (!props.markers.length) return
    if (await copyText(formatMarkersForClipboard(props.markers))) {
      setMarkersCopied(true)
      window.clearTimeout(copyTimer)
      copyTimer = window.setTimeout(() => setMarkersCopied(false), 1200)
    }
  }

  const gradId = `studio-hm-grad-${createUniqueId()}`

  const clipSource = createMemo(() => props.clipper?.activeSource())
  const clipSelection = createMemo(() => props.clipper?.selection())
  const roomDvrReady = createMemo(() => Boolean(props.clipper?.resolveSessionForRoom(props.room)))
  const isClipExpanded = createMemo(() =>
    props.clipper?.subMode() === 'clip' && Boolean(clipSource()) && Boolean(clipSelection()),
  )

  return (
    <Show
      when={!isClipExpanded()}
      fallback={(
        <StudioClipScrubber
          source={clipSource()!}
          selection={clipSelection()!}
          isPlaying={props.clipper!.isPlaying()}
          previewData={props.clipper!.previewData()}
          previewLoading={props.clipper!.previewLoading()}
          buckets={props.buckets}
          markers={props.markers}
          onTogglePlay={() => props.clipper!.togglePlay()}
          onToggleLoop={() => props.clipper!.toggleLoop()}
          onApplyPreset={preset => props.clipper!.applyPreset(preset)}
          onMarkIn={() => props.clipper!.markInAtPlayhead()}
          onMarkOut={() => props.clipper!.markOutAtPlayhead()}
          onExitClip={() => props.clipper!.exitClipMode()}
          onRangeChange={(inMs, outMs, playheadMs) => {
            props.clipper!.updateSelection(prev => ({
              ...prev,
              inMs,
              outMs,
              playheadMs: playheadMs ?? prev.playheadMs,
            }))
          }}
          onPlayheadChange={playheadMs => {
            props.clipper!.updateSelection(prev => ({ ...prev, playheadMs }))
          }}
        />
      )}
    >
    <div
      class={['studio-timeline-bar', { 'is-anchored': Boolean(props.activeAnchor) }]}
      role="region"
      aria-label="高能热力时间轴与切片锚点槽"
      data-testid="studio-timeline-bar"
    >
      {/* Left: 3-Step Machined Time Span Rail */}
      <div class="studio-tl-left">
        <div class="studio-span-rail" role="radiogroup" aria-label="热力时间窗">
          <div
            class="studio-span-thumb"
            style={{ transform: `translateX(${spanIndex() * 100}%)` }}
            aria-hidden="true"
          />
          <For each={TIMELINE_SPAN_OPTIONS}>
            {span => (
              <button
                type="button"
                role="radio"
                aria-checked={spanMinutes() === span ? 'true' : 'false'}
                class={['studio-span-btn', { 'is-active': spanMinutes() === span }]}
                data-testid={`studio-timeline-span-${span}`}
                onClick={() => setSpanMinutes(span)}
              >
                {span}m
              </button>
            )}
          </For>
        </div>
        <span class="studio-tl-caption">
          <Show
            when={props.activeAnchor}
            fallback={model().peakPerMin > 0 ? `峰值 ${model().peakPerMin}/分` : '等待热力波峰'}
          >
            {anchor => `锚定 ${clockFormat.format(anchor().at)}`}
          </Show>
        </span>
      </div>

      {/* Center: Wave C (Micro-bars + Smooth Envelope) + Precision Needles + Hybrid Axis */}
      <div class="studio-tl-center">
        <Show when={hoveredSlot.value()}>
          {slot => {
            const clampedLeft = () => Math.max(18, Math.min(82, scrubPct()))
            const preview = () => slot().preview
            return (
              <div
                class="studio-tl-hover-card"
                data-dd-panel={hoveredSlot.phase()}
                inert={hoveredSlot.leaving()}
                style={{ left: `${clampedLeft().toFixed(1)}%` }}
                data-testid="studio-timeline-hover-card"
              >
                <div class="studio-tl-hc-top">
                  <div>
                    <span class="studio-tl-hc-time">{clockFormat.format(slot().centerAt)}</span>
                    <span class="studio-tl-hc-rel">{formatRelativeAgo(slot().centerAt, model().latestEnd)}</span>
                  </div>
                  <span class="studio-tl-hc-rate">{slot().danmakuPerMin} 条/分</span>
                </div>
                <div class="studio-tl-hc-preview">
                  <Show
                    when={preview()}
                    fallback={(
                      <>
                        <span class="studio-tl-hc-tag is-neutral">{slot().score > 0 ? '互动波峰' : '平稳时段'}</span>
                        <span>点击锁定前后 ±30s 对话</span>
                      </>
                    )}
                  >
                    {p => (
                      <>
                        <span class={`studio-tl-hc-tag is-${p().tagCls}`}>{p().tag}</span>
                        <span>{p().text}</span>
                      </>
                    )}
                  </Show>
                </div>
              </div>
            )
          }}
        </Show>

        <div
          class="studio-heatmap-track"
          role="slider"
          tabindex={0}
          aria-label="房间高能热力时间轴"
          aria-valuemin={model().firstStart}
          aria-valuemax={model().latestEnd}
          aria-valuenow={props.activeAnchor?.at ?? model().latestEnd}
          data-testid="studio-heatmap-track"
          onPointerMove={handleTrackPointerMove}
          onPointerLeave={() => setHoverIdx(undefined)}
          onClick={handleTrackClick}
          onKeyDown={e => {
            if (e.key === 'ArrowLeft') {
              e.preventDefault()
              const base = props.activeAnchor?.at ?? model().latestEnd
              props.onSelectAnchor({ at: Math.max(model().firstStart, base - 10_000) })
            } else if (e.key === 'ArrowRight') {
              e.preventDefault()
              if (!props.activeAnchor) return
              const next = props.activeAnchor.at + 10_000
              if (next >= model().latestEnd - 5000) props.onSelectAnchor(undefined)
              else props.onSelectAnchor({ at: next })
            }
          }}
        >
          {/* Wave C: Smooth SVG Envelope Curve + Soft Optical Fill */}
          <svg class="studio-tl-wave-svg" viewBox="0 0 600 40" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="var(--tl-wave-fill)" stop-opacity="0.55" />
                <stop offset="100%" stop-color="var(--tl-wave-fill)" stop-opacity="0" />
              </linearGradient>
            </defs>
            <path d={wavePaths().areaPath} fill={`url(#${gradId})`} />
            <path
              d={wavePaths().strokePath}
              fill="none"
              stroke="var(--tl-wave-stroke)"
              stroke-width="1.35"
              stroke-linecap="round"
            />
          </svg>

          {/* Wave C: Delicate Discrete Micro-Bars Layer */}
          <div class="studio-tl-bars-layer" aria-hidden="true">
            <For each={model().slots}>
              {slot => (
                <span
                  class={['studio-tl-micro-bar', { 'is-hot': slot.heightPct >= 70, 'is-mid': slot.heightPct >= 38 && slot.heightPct < 70 }]}
                  data-testid={slot.score > 0 || slot.marker ? 'studio-heat-active-slot' : undefined}
                  style={{ height: `${slot.heightPct}%` }}
                />
              )}
            </For>
          </div>

          {/* Precision Event Needles Layer */}
          <div class="studio-tl-needles-layer" aria-hidden="true">
            <For each={model().needles}>
              {needle => (
                <span
                  class={['studio-tl-needle', `is-${needle.kind}`]}
                  style={{ left: `${needle.leftPct.toFixed(2)}%` }}
                />
              )}
            </For>
          </div>

          {/* Locked ±30s Optical Selection Bracket */}
          <Show when={anchorGeo().visible}>
            <div
              class="studio-tl-anchor-window"
              data-testid="studio-timeline-anchor-window"
              style={{
                left: `${anchorGeo().leftPct.toFixed(2)}%`,
                width: `${anchorGeo().widthPct.toFixed(2)}%`,
              }}
              aria-hidden="true"
            >
              <span
                class="studio-tl-playhead"
                style={{ left: `${anchorGeo().playheadPct.toFixed(1)}%` }}
              />
            </div>
          </Show>

          {/* 1px Optical Hover Scrub Line */}
          <Show when={hoverIdx() !== undefined}>
            <span
              class="studio-tl-scrub-line"
              style={{ left: `${scrubPct().toFixed(2)}%` }}
              aria-hidden="true"
            />
          </Show>
        </div>

        <div class="studio-tl-axis-ticks" aria-hidden="true">
          <For each={axisLabels()}>
            {(label, idx) => (
              <span class={{ 'is-live-tick': idx() === axisLabels().length - 1 }}>{label}</span>
            )}
          </For>
        </div>
      </div>

      {/* Right: Option 3 — Linear Ultra-Minimal Ghost Controls + Floating Marker Popover */}
      <div class="studio-dvr-slot" data-slot="dvr-clip-controls" ref={popoverWrapEl}>
        <button
          type="button"
          class={['studio-ghost-live', { 'is-anchored': Boolean(props.activeAnchor) }]}
          data-testid="studio-timeline-live-btn"
          onClick={() => props.onSelectAnchor(undefined)}
          title={props.activeAnchor ? '回到实时事件流边缘' : '当前处于实时事件流'}
        >
          <Show when={!props.activeAnchor}>
            <i class="studio-tally-dot" aria-hidden="true" />
          </Show>
          <span>{props.activeAnchor ? '回 LIVE' : 'LIVE'}</span>
        </button>

        <button
          type="button"
          class={['studio-ghost-pin', { 'is-flash': pinFlash() }]}
          data-testid="studio-timeline-pin-btn"
          onClick={handlePinClick}
          title={`在当前时刻钉下高光锚点（快捷键 ${keys().marker}）`}
          aria-label={`钉下高光锚点（快捷键 ${keys().marker}）`}
        >
          <Bookmark size={13} filled={pinFlash()} aria-hidden="true" />
        </button>

        <Show when={props.markers.length > 0}>
          <button
            type="button"
            class={['studio-ghost-count', { 'is-open': popoverOpen() }]}
            data-testid="studio-timeline-marker-count"
            onClick={() => setPopoverOpen(prev => !prev)}
            title="查看或导出本场已钉锚点"
            aria-expanded={popoverOpen() ? 'true' : 'false'}
          >
            {props.markers.length}
          </button>
        </Show>

        <Show when={props.clipper}>
          {clipper => (
            <button
              type="button"
              class={['studio-ghost-clip', { 'is-ready': roomDvrReady() }]}
              data-testid="studio-clip-toggle"
              disabled={!roomDvrReady()}
              aria-label={`展开即时重放快切（快捷键 ${keys().clipToggle}）`}
              title={roomDvrReady()
                ? `就地展开即时重放快切轨（快捷键 ${keys().clipToggle}）`
                : clipper().available()
                  ? '当前房间正在建立 DVR 缓冲…'
                  : '后端 DVR 切片缓冲服务未就绪'}
              onClick={() => {
                clipper().enterClipMode({
                  sourceId: props.room.id,
                  anchorMs: props.activeAnchor?.at,
                })
              }}
            >
              <Scissors size={12} aria-hidden="true" />
              <span>快切</span>
              <kbd>{keys().clipToggle}</kbd>
            </button>
          )}
        </Show>

        <Show when={markerList.shown()}>
          <div class="studio-marker-popover" data-testid="studio-marker-popover" role="dialog" aria-label="本场已钉锚点"
            data-dd-panel={markerList.phase()} inert={markerList.leaving()}>
            <div class="studio-mp-head">
              <span>本场已钉锚点 ({props.markers.length})</span>
              <button
                type="button"
                class={['studio-mp-copy', { 'is-copied': markersCopied() }]}
                data-testid="studio-marker-copy-all"
                onClick={() => void handleCopyMarkers()}
              >
                {markersCopied() ? '已复制 ✓' : '复制时间轴'}
              </button>
            </div>
            <div class="studio-mp-list">
              <For each={props.markers} keyed={mk => mk.id}>
                {mk => (
                  <div class="studio-mp-row" data-testid="studio-marker-row">
                    <button
                      type="button"
                      class="studio-mp-jump"
                      onClick={() => {
                        props.onSelectAnchor({
                          at: mk().occurredAt,
                          seq: mk().triggerEvent?.seq,
                        })
                        setPopoverOpen(false)
                      }}
                    >
                      <span class="studio-mp-time">{clockFormat.format(mk().occurredAt)}</span>
                      <span class="studio-mp-label">{mk().label}</span>
                    </button>
                    <Show when={props.onDeleteMarker}>
                      <button
                        type="button"
                        class="studio-mp-del"
                        aria-label={`删除锚点 ${mk().label}`}
                        onClick={() => props.onDeleteMarker?.(mk().id)}
                      >
                        <Trash2 size={11} aria-hidden="true" />
                      </button>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </div>
    </Show>
  )
}

import Hls from 'hls.js'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { Columns2, Lock, Unlock, Volume2, VolumeX } from './icons.tsx'
import {
  formatDurationSec,
  formatWallClockMs,
  type DvrSourceSession,
  type QuickClipSelection,
} from './studio-clipper-model.ts'

function DvrVideoSurface(props: {
  source: DvrSourceSession
  playheadMs: number
  inMs: number
  outMs: number
  isPlaying: boolean
  loopSelection: boolean
  muted: boolean
  volume: number
  isPrimary: boolean
  onPlayheadAdvance?: (wallClockMs: number) => void
  onPlayingChange?: (playing: boolean) => void
}) {
  let videoEl: HTMLVideoElement | undefined
  let hls: Hls | undefined
  let syncingFromVideo = false
  const [mediaState, setMediaState] = createSignal<'loading' | 'ready' | 'error'>('loading')

  const isHlsUrl = createMemo(() => /\.m3u8(\?|$)/i.test(props.source.playableUrl))

  // Polling changes the buffer bounds, but must not recreate a playing HLS instance.
  const mediaIdentity = createMemo(
    () => [props.source.sourceId, props.source.sessionId, props.source.playableUrl] as const,
    { equals: (prev, next) => prev.every((value, i) => value === next[i]) },
  )
  createEffect(
    mediaIdentity,
    ([, , url]) => {
      const el = videoEl
      if (!el) return
      setMediaState('loading')
      hls?.destroy()
      hls = undefined

      if (isHlsUrl() && Hls.isSupported()) {
        const instance = new Hls({ lowLatencyMode: false, enableWorker: true })
        hls = instance
        instance.attachMedia(el)
        instance.on(Hls.Events.MEDIA_ATTACHED, () => instance.loadSource(url))
        instance.on(Hls.Events.MANIFEST_PARSED, () => {
          if (hls !== instance || !videoEl?.isConnected) return
          setMediaState('ready')
          if (props.isPlaying) void el.play().catch(() => {})
        })
        instance.on(Hls.Events.ERROR, (_ev, data) => {
          if (hls === instance && videoEl && data.fatal) setMediaState('error')
        })
      } else {
        el.src = url
      }

      return () => {
        hls?.destroy()
        hls = undefined
      }
    },
  )

  // Seek video element when playheadMs jumps from external scrub/preset
  createEffect(
    () => [props.playheadMs, props.source.bufferStartMs, props.source.liveEdgeMs] as const,
    ([targetMs, startMs]) => {
      const el = videoEl
      if (!el || syncingFromVideo) return
      const targetSec = Math.max(0, (targetMs - startMs) / 1000)
      if (Number.isFinite(el.duration) && el.duration > 0) {
        const clamped = Math.max(0, Math.min(el.duration, targetSec))
        if (Math.abs(el.currentTime - clamped) > 0.35) {
          try {
            el.currentTime = clamped
          } catch {
            // Seek deferred until metadata loaded
          }
        }
      }
    },
  )

  // Play / Pause synchronization
  createEffect(
    () => props.isPlaying,
    playing => {
      const el = videoEl
      if (!el) return
      if (playing) void el.play().catch(() => {})
      else el.pause()
    },
  )

  // Mute control
  createEffect(
    () => [props.muted, props.volume] as const,
    ([muted, volume]) => {
      if (!videoEl) return
      videoEl.volume = volume
      videoEl.muted = muted || volume === 0
    },
  )

  onCleanup(() => {
    // A final decoder event can arrive after the replay has returned to
    // live and the owner has cleared its selection and source.
    videoEl = undefined
    hls?.destroy()
    hls = undefined
  })

  function handleTimeUpdate() {
    const el = videoEl
    if (!el?.isConnected || !props.isPrimary || !props.onPlayheadAdvance) return
    const source = props.source
    if (!source) return
    const wallMs = source.bufferStartMs + el.currentTime * 1000
    if (!Number.isFinite(wallMs)) return
    if (wallMs >= props.outMs) {
      if (props.loopSelection) {
        const backSec = Math.max(0, (props.inMs - source.bufferStartMs) / 1000)
        try {
          el.currentTime = backSec
        } catch {
          // ignore
        }
        props.onPlayheadAdvance(props.inMs)
        return
      }
      el.pause()
      props.onPlayingChange?.(false)
      props.onPlayheadAdvance(props.outMs)
      return
    }
    syncingFromVideo = true
    props.onPlayheadAdvance(wallMs)
    syncingFromVideo = false
  }

  return (
    <video
      ref={videoEl}
      class="clip-dvr-video"
      playsinline
      preload="auto"
      muted={props.muted}
      onLoadedMetadata={() => {
        const el = videoEl
        if (!el?.isConnected || !props.source) return
        setMediaState('ready')
        const targetSec = Math.max(0, (props.playheadMs - props.source.bufferStartMs) / 1000)
        if (Number.isFinite(el.duration) && el.duration > 0) {
          try {
            el.currentTime = Math.min(el.duration, targetSec)
          } catch {
            // ignore
          }
        }
        if (props.isPlaying) void el.play().catch(() => {})
      }}
      onTimeUpdate={handleTimeUpdate}
      onError={() => { if (videoEl?.isConnected) setMediaState('error') }}
      data-media-state={mediaState()}
    />
  )
}

export function StudioReplayStage(props: {
  primarySource: DvrSourceSession
  compareSource?: DvrSourceSession
  orderedSources: readonly DvrSourceSession[]
  selection: QuickClipSelection
  isPlaying: boolean
  syncNotice?: string
  volume: number
  isMuted: (source: DvrSourceSession) => boolean
  onPlayheadChange: (wallClockMs: number) => void
  onPlayingChange: (playing: boolean) => void
  onSelectAngle: (sourceId: string) => void
  onToggleSyncLock: () => void
  onToggleCompareDual: () => void
}) {
  const [dualAudioTarget, setDualAudioTarget] = createSignal<'primary' | 'compare'>('primary')

  const relAgoLabel = createMemo(() => {
    const diffSec = Math.max(0, Math.round((props.primarySource.liveEdgeMs - props.selection.playheadMs) / 1000))
    const m = Math.floor(diffSec / 60)
    const s = diffSec % 60
    return `-${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`
  })

  const coveredCount = createMemo(() => {
    const { inMs, outMs } = props.selection
    return props.orderedSources.filter(s => s.liveEdgeMs > inMs && s.bufferStartMs < outMs).length
  })

  const isDual = createMemo(() => Boolean(props.compareSource))

  return (
    <div class="clip-replay-stage" data-testid="studio-replay-stage">
      <div class={['clip-replay-viewport', { 'is-dual': isDual() }]}>
        <Show
          when={props.compareSource}
          fallback={(
            <div class="clip-replay-pane is-primary">
              <DvrVideoSurface
                source={props.primarySource}
                playheadMs={props.selection.playheadMs}
                inMs={props.selection.inMs}
                outMs={props.selection.outMs}
                isPlaying={props.isPlaying}
                loopSelection={props.selection.loopSelection}
                volume={props.volume}
                muted={props.isMuted(props.primarySource)}
                isPrimary={true}
                onPlayheadAdvance={props.onPlayheadChange}
                onPlayingChange={props.onPlayingChange}
              />
              <div class="clip-hud-top">
                <span class="clip-hud-pill is-dvr" data-testid="clip-dvr-clock-pill">
                  <i class="clip-hud-dot is-warn" aria-hidden="true" />
                  <span>
                    DVR 即时重放 · {props.primarySource.name} · {formatWallClockMs(props.selection.playheadMs)} ({relAgoLabel()})
                  </span>
                </span>
                <span class="clip-hud-pill">
                  {props.primarySource.qualityLabel ?? (props.primarySource.canRemux ? '原画流直切就绪' : 'DVR 缓冲')}
                  {' · '}选区 {formatDurationSec(props.selection.outMs - props.selection.inMs)}
                </span>
              </div>
            </div>
          )}
        >
          {secondary => (
            <>
              <div
                class={['clip-replay-pane is-primary', { 'is-audio-active': dualAudioTarget() === 'primary' }]}
                onClick={() => setDualAudioTarget('primary')}
              >
                <DvrVideoSurface
                  source={props.primarySource}
                  playheadMs={props.selection.playheadMs}
                  inMs={props.selection.inMs}
                  outMs={props.selection.outMs}
                  isPlaying={props.isPlaying}
                  loopSelection={props.selection.loopSelection}
                  volume={props.volume}
                  muted={props.isMuted(props.primarySource) || dualAudioTarget() !== 'primary'}
                  isPrimary={true}
                  onPlayheadAdvance={props.onPlayheadChange}
                  onPlayingChange={props.onPlayingChange}
                />
                <div class="clip-hud-top">
                  <span class="clip-hud-pill is-dvr">
                    <i class="clip-hud-dot is-accent" aria-hidden="true" />
                    <span>主源 · {props.primarySource.name}</span>
                    <Show when={dualAudioTarget() === 'primary'} fallback={<VolumeX size={11} aria-hidden="true" />}>
                      <Volume2 size={11} aria-hidden="true" />
                    </Show>
                  </span>
                </div>
              </div>

              <div
                class={['clip-replay-pane is-compare', { 'is-audio-active': dualAudioTarget() === 'compare' }]}
                onClick={() => setDualAudioTarget('compare')}
              >
                <DvrVideoSurface
                  source={secondary()}
                  playheadMs={props.selection.playheadMs}
                  inMs={props.selection.inMs}
                  outMs={props.selection.outMs}
                  isPlaying={props.isPlaying}
                  loopSelection={props.selection.loopSelection}
                  volume={props.volume}
                  muted={props.isMuted(secondary()) || dualAudioTarget() !== 'compare'}
                  isPrimary={false}
                />
                <div class="clip-hud-top">
                  <span class="clip-hud-pill">
                    <i class="clip-hud-dot is-violet" aria-hidden="true" />
                    <span>副机位 · {secondary().name}</span>
                    <Show when={dualAudioTarget() === 'compare'} fallback={<VolumeX size={11} aria-hidden="true" />}>
                      <Volume2 size={11} aria-hidden="true" />
                    </Show>
                  </span>
                </div>
              </div>
            </>
          )}
        </Show>

        <Show when={props.syncNotice}>
          {notice => (
            <div class="clip-sync-notice" role="status" data-testid="clip-sync-notice">
              {notice()}
            </div>
          )}
        </Show>
      </div>

      {/* Bottom-docked Multi-Source Synced Angle Strip (visible when >= 2 buffered sources exist) */}
      <Show when={props.orderedSources.length >= 2}>
        <div
          class="clip-angle-strip"
          role="region"
          aria-label="多来源同轴切流"
          data-testid="studio-angle-strip"
        >
          <div class="clip-angle-left">
            <button
              type="button"
              class={['clip-angle-chip', { 'is-active': props.selection.syncClockLocked }]}
              aria-pressed={props.selection.syncClockLocked ? 'true' : 'false'}
              data-testid="clip-sync-lock-btn"
              title="切源时锁定相同墙上时间码，便于对比联动与多机位"
              onClick={() => props.onToggleSyncLock()}
            >
              <Show when={props.selection.syncClockLocked} fallback={<Unlock size={11} aria-hidden="true" />}>
                <Lock size={11} aria-hidden="true" />
              </Show>
              <span>{props.selection.syncClockLocked ? '同轴时间码已锁' : '自由切源'}</span>
            </button>

            <span class="clip-angle-sep" aria-hidden="true" />

            <div class="clip-angle-list" role="tablist" aria-label="切换重放机位">
              <For each={props.orderedSources.slice(0, 9)}>
                {(src, idx) => {
                  const isCurrent = () => src.sourceId === props.primarySource.sourceId && !isDual()
                  const coversWindow = () =>
                    src.liveEdgeMs > props.selection.inMs && src.bufferStartMs < props.selection.outMs
                  return (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isCurrent() ? 'true' : 'false'}
                      class={[
                        'clip-angle-chip',
                        { 'is-active': isCurrent(), 'is-out': !coversWindow() },
                      ]}
                      data-testid={`clip-angle-${src.sourceId}`}
                      title={coversWindow()
                        ? `切到 ${src.name}（快捷键 ${idx() + 1}）`
                        : `${src.name} 缓冲始于 ${formatWallClockMs(src.bufferStartMs)}`}
                      onClick={() => props.onSelectAngle(src.sourceId)}
                    >
                      <span>{src.name}</span>
                      <kbd>{idx() + 1}</kbd>
                    </button>
                  )
                }}
              </For>
            </div>

            <button
              type="button"
              class={['clip-angle-chip', { 'is-active': isDual() }]}
              aria-pressed={isDual() ? 'true' : 'false'}
              data-testid="clip-dual-compare-btn"
              title="同时间码双源并排对照"
              onClick={() => props.onToggleCompareDual()}
            >
              <Columns2 size={11} aria-hidden="true" />
              <span>双源对照</span>
            </button>
          </div>

          <span class="clip-angle-status">
            {coveredCount()} 路缓冲覆盖当前区间
          </span>
        </div>
      </Show>
    </div>
  )
}

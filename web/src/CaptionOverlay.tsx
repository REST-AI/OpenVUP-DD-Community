import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { AlertTriangle, Loader2, Music, RotateCcw } from './icons.tsx'
import type { RoomCaptionSnapshot } from './caption-manager.ts'
import {
  CAPTION_REVISION_DURATION_MS,
  splitGraphemes,
  type CaptionRevisionRun,
} from './caption-revision.ts'
import { CAPTION_FONT_STACKS, type CaptionSettings } from './caption-settings.ts'
import {
  formatVisibleCaptions,
  type CaptionSegment,
  type DisplayCaptionItem,
} from './caption-state.ts'

const EMPTY_SEGMENTS: readonly CaptionSegment[] = []
const REVISION_CLEANUP_MS = CAPTION_REVISION_DURATION_MS + 100

function revisionKey(item: DisplayCaptionItem): string | null {
  if (!item.final || !item.hasRevision || !item.finalizedAt) return null
  return `${item.id}:${item.finalizedAt}`
}

function renderRevisedRun(run: CaptionRevisionRun) {
  if (!run.revised) return run.text
  const graphemes = splitGraphemes(run.text)
  return (
    <span class="caption-revised-run" data-caption-revised="true">
      <For each={graphemes}>
        {glyph => (
          /\s/.test(glyph)
            ? glyph
            : <span class="caption-revised-glyph">{glyph}</span>
        )}
      </For>
    </span>
  )
}

export function CaptionOverlay(props: {
  roomName: string
  snapshot?: RoomCaptionSnapshot
  settings: CaptionSettings
  providerSupportsNativeFillers: boolean
  onRetry?: () => void
  class?: string
}) {
  const [settledRevisions, setSettledRevisions] = createSignal<ReadonlySet<string>>(new Set())
  const cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function markSettled(key: string) {
    const timer = cleanupTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      cleanupTimers.delete(key)
    }
    setSettledRevisions(prev => {
      if (prev.has(key)) return prev
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }

  onCleanup(() => {
    for (const timer of cleanupTimers.values()) clearTimeout(timer)
    cleanupTimers.clear()
  })

  const applyFallbackFillerClean = createMemo(() =>
    props.settings.fillers === 'clean' && !props.providerSupportsNativeFillers,
  )

  const segments = createMemo(() => props.snapshot?.segments ?? EMPTY_SEGMENTS)

  const items = createMemo(() => {
    const segs = segments()
    if (segs.length === 0) return []
    return formatVisibleCaptions(segs, {
      maxLines: props.settings.maxLines,
      wrapMode: props.settings.wrapMode,
      applyFallbackFillerClean: applyFallbackFillerClean(),
    })
  })

  // Schedule automatic transient cleanup for newly revised final lines and prune gone keys.
  createEffect(
    () => items().map(revisionKey).filter((k): k is string => k !== null),
    activeKeys => {
      const activeSet = new Set(activeKeys)
      const settled = settledRevisions()

      for (const key of activeKeys) {
        if (settled.has(key) || cleanupTimers.has(key)) continue
        const timer = setTimeout(() => {
          cleanupTimers.delete(key)
          markSettled(key)
        }, REVISION_CLEANUP_MS)
        cleanupTimers.set(key, timer)
      }

      for (const [key, timer] of cleanupTimers) {
        if (!activeSet.has(key)) {
          clearTimeout(timer)
          cleanupTimers.delete(key)
        }
      }

      if (settled.size > 0) {
        let needsPrune = false
        for (const key of settled) {
          if (!activeSet.has(key)) {
            needsPrune = true
            break
          }
        }
        if (needsPrune) {
          setSettledRevisions(prev => {
            const next = new Set<string>()
            for (const key of prev) {
              if (activeSet.has(key)) next.add(key)
            }
            return next
          })
        }
      }
    },
  )

  const musicLane = createMemo<{
    kind: 'music' | 'singing'
    label: string
    musicOnly: boolean
  } | null>(() => {
    if (!props.settings.showMusicLayer) return null
    const snap = props.snapshot
    if (!snap || snap.phase !== 'ready') return null
    const scene = snap.scene
    if (!scene || scene.kind === 'none') return null
    if (scene.kind === 'singing') {
      return {
        kind: 'singing',
        label: '检测到歌声',
        musicOnly: false,
      }
    }
    return {
      kind: 'music',
      label: '背景音乐',
      musicOnly: scene.musicOnlyConfirmed,
    }
  })

  const statusPill = createMemo<{
    tone: 'loading' | 'warn' | 'error'
    text: string
    canRetry: boolean
  } | null>(() => {
    const snap = props.snapshot
    if (!snap) return null
    if (snap.phase === 'connecting') {
      return { tone: 'loading', text: '字幕连接中…', canRetry: false }
    }
    if (snap.phase === 'reconnecting') {
      return { tone: 'warn', text: '字幕重连中…', canRetry: false }
    }
    if (snap.phase === 'error') {
      return { tone: 'error', text: snap.error || '字幕暂不可用', canRetry: true }
    }
    if (snap.phase === 'locked') {
      return { tone: 'warn', text: snap.error || '请解锁音频采集', canRetry: true }
    }
    if (snap.phase === 'fallback') {
      return { tone: 'warn', text: snap.error || '当前播放模式无法采集字幕', canRetry: false }
    }
    if (snap.phase === 'ready' && snap.backpressure) {
      return { tone: 'warn', text: '字幕上传拥堵，已跳过部分片段', canRetry: false }
    }
    if (snap.phase === 'ready' && snap.corsSuspected && snap.segments.length === 0 && !musicLane()) {
      return { tone: 'warn', text: '未检测到音频信号（可能静音或受跨域限制）', canRetry: false }
    }
    return null
  })

  const bgAlpha = createMemo(() => Math.max(0, Math.min(1, props.settings.backgroundOpacity / 100)))
  const borderAlpha = createMemo(() => Math.min(0.14, bgAlpha() * 0.18))
  const shadowAlpha = createMemo(() => Math.min(0.46, bgAlpha() * 0.56))
  const bgBlur = createMemo(() => (props.settings.backgroundOpacity > 0 ? '8px' : '0px'))

  const visible = createMemo(() =>
    Boolean(props.snapshot && (items().length > 0 || musicLane() || statusPill())),
  )

  return (
    <Show when={visible()}>
      <div
        class={props.class ? `caption-overlay ${props.class}` : 'caption-overlay'}
        role="region"
        aria-label={`${props.roomName} 实时字幕`}
        data-testid="caption-overlay"
        data-caption-state={props.snapshot?.phase}
        data-caption-backpressure={props.snapshot?.backpressure ? 'true' : undefined}
        data-caption-max-lines={String(props.settings.maxLines)}
        data-caption-font={props.settings.fontFamily}
        data-caption-wrap={props.settings.wrapMode}
        data-caption-size={String(props.settings.fontSize)}
        data-caption-bg-opacity={String(props.settings.backgroundOpacity)}
        data-caption-low-bg={props.settings.backgroundOpacity < 35 ? 'true' : undefined}
        style={{
          '--caption-font-size': `${props.settings.fontSize}px`,
          '--caption-font-family': CAPTION_FONT_STACKS[props.settings.fontFamily],
          '--caption-max-lines': String(props.settings.maxLines),
          '--caption-bg-alpha': bgAlpha().toFixed(3),
          '--caption-border-alpha': borderAlpha().toFixed(3),
          '--caption-shadow-alpha': shadowAlpha().toFixed(3),
          '--caption-bg-blur': bgBlur(),
        }}
      >
        <Show when={statusPill()}>
          {pill => (
            <div
              class={'caption-status is-' + pill().tone}
              role={pill().tone === 'error' ? 'alert' : 'status'}
              data-testid="caption-status"
            >
              <Show when={pill().tone === 'loading'}>
                <Loader2 size={12} class="feedback-spin" aria-hidden="true" />
              </Show>
              <Show when={pill().tone === 'error' || pill().tone === 'warn'}>
                <AlertTriangle size={12} aria-hidden="true" />
              </Show>
              <span>{pill().text}</span>
              <Show when={pill().canRetry && props.onRetry}>
                <button
                  type="button"
                  class="caption-retry-btn"
                  aria-label={`重试 ${props.roomName} 字幕`}
                  onClick={event => {
                    event.stopPropagation()
                    props.onRetry?.()
                  }}
                >
                  <RotateCcw size={11} aria-hidden="true" />重试
                </button>
              </Show>
            </div>
          )}
        </Show>

        <Show when={musicLane()}>
          {lane => (
            <div
              class={'caption-scene-lane is-' + lane().kind}
              role="status"
              aria-live="off"
              data-testid="caption-music-lane"
              data-caption-scene={lane().kind}
              data-caption-music-only={lane().musicOnly ? 'true' : 'false'}
            >
              <Music size={11} aria-hidden="true" />
              <span>{lane().label}</span>
            </div>
          )}
        </Show>

        <Show when={items().length > 0}>
          <div
            class={'caption-box wrap-' + props.settings.wrapMode}
            aria-live="polite"
            aria-atomic="false"
            data-testid="caption-text"
          >
            <div class="caption-lines">
              <For each={items()} keyed={item => item.id}>
                {item => {
                  const activeRevKey = createMemo(() => {
                    const key = revisionKey(item())
                    if (!key) return null
                    return settledRevisions().has(key) ? null : key
                  })
                  return (
                    <p
                      class={item().final ? 'caption-line is-final' : 'caption-line is-partial'}
                      data-caption-id={item().id}
                      data-caption-final={item().final ? 'true' : 'false'}
                      data-caption-revising={activeRevKey() ? 'true' : undefined}
                      onAnimationEnd={() => {
                        const key = activeRevKey()
                        if (key) markSettled(key)
                      }}
                    >
                      <Show when={activeRevKey()} keyed fallback={item().text}>
                        {_key => item().revisionRuns.map(run => renderRevisedRun(run))}
                      </Show>
                    </p>
                  )
                }}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  )
}

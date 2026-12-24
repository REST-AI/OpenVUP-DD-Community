import { rangeFill } from './range-fill.ts'
import { ChoiceSelect, choices } from './ChoiceSelect.tsx'
import { createMemo, createSignal, createUniqueId, For, onCleanup, Show } from 'solid-js'
import { Captions, Check, Play, RotateCcw, Square } from './icons.tsx'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/solid/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/solid/collapsible'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import { CaptionOverlay } from './CaptionOverlay.tsx'
import type { CaptionManagerSnapshot, RoomCaptionSnapshot } from './caption-manager.ts'
import {
  CAPTION_BG_OPACITY_MAX,
  CAPTION_BG_OPACITY_MIN,
  CAPTION_DISPLAY_OFFSET_MAX_MS,
  CAPTION_DISPLAY_OFFSET_MIN_MS,
  CAPTION_DISPLAY_OFFSET_STEP_MS,
  CAPTION_FONT_LABELS,
  CAPTION_FONT_SIZE_MAX,
  CAPTION_FONT_SIZE_MIN,
  CAPTION_WRAP_LABELS,
  type CaptionFillersMode,
  type CaptionFontFamily,
  type CaptionMaxLines,
  type CaptionSelectionMode,
  type CaptionSettings,
  type CaptionWrapMode,
} from './caption-settings.ts'
import { applyCaptionEvent, type CaptionSegment } from './caption-state.ts'
import { EMPTY_AUDIO_SCENE, type RoomAudioSceneState } from './caption-scene.ts'

const maxLineChoices: readonly CaptionMaxLines[] = [1, 2, 3, 4]
const lineChoices = maxLineChoices.map(lines => ({ value: String(lines), label: `${lines} 行` }))
const fontChoices = choices(CAPTION_FONT_LABELS)
const wrapChoices = choices(CAPTION_WRAP_LABELS)
const offsetPresets: readonly number[] = [0, 250, 500, 1000]

export function CaptionControls(props: {
  snapshot: CaptionManagerSnapshot
  settings: CaptionSettings
  visibleRooms: readonly { id: string; name: string }[]
  onToggle: () => void
  onRetryCatalog: () => void
  onRetryRoom: (roomId: string) => void
  onUpdateSettings: (patch: Partial<CaptionSettings>) => void
}) {
  const speechFilterId = createUniqueId()
  const musicLayerId = createUniqueId()

  // Controlled local calibration preview state (100% local, zero cloud calls).
  const [demoRunning, setDemoRunning] = createSignal(false)
  const [demoBeatActive, setDemoBeatActive] = createSignal(false)
  const [demoStepLabel, setDemoStepLabel] = createSignal('点击下方按钮可本地预览延迟偏移、背景不透明度与修订过渡。')
  const [demoSegments, setDemoSegments] = createSignal<CaptionSegment[]>([])
  const [demoScene, setDemoScene] = createSignal<RoomAudioSceneState>(EMPTY_AUDIO_SCENE)
  const demoTimers = new Set<ReturnType<typeof setTimeout>>()

  function clearDemoTimers() {
    for (const timer of demoTimers) clearTimeout(timer)
    demoTimers.clear()
  }

  function scheduleDemo(delayMs: number, fn: () => void) {
    const timer = setTimeout(() => {
      demoTimers.delete(timer)
      fn()
    }, Math.max(0, delayMs))
    demoTimers.add(timer)
  }

  function stopCalibrationDemo() {
    clearDemoTimers()
    setDemoRunning(false)
    setDemoBeatActive(false)
    setDemoSegments([])
    setDemoScene(EMPTY_AUDIO_SCENE)
    setDemoStepLabel('已停止预览。可随时重新播放本地校准示例。')
  }

  function startCalibrationDemo() {
    clearDemoTimers()
    const offset = props.settings.displayOffsetMs
    setDemoRunning(true)
    setDemoBeatActive(false)
    setDemoSegments([])
    setDemoScene(
      props.settings.showMusicLayer
        ? { kind: 'music', musicOnlyConfirmed: false, speechCoPresent: true, updatedAt: Date.now() }
        : EMPTY_AUDIO_SCENE,
    )
    setDemoStepLabel(
      offset > 0
        ? `节拍已触发：字幕将在 ${offset} ms 本地偏移后落字。`
        : '节拍已触发：默认 0 ms 无额外缓冲，字幕即时显示。',
    )

    // Beat 1: visual cue at t=0, interim caption displayed at t=offset.
    setDemoBeatActive(true)
    scheduleDemo(220, () => setDemoBeatActive(false))
    scheduleDemo(offset, () => {
      const now = Date.now()
      setDemoSegments(prev =>
        applyCaptionEvent(prev, {
          id: 'cal-demo-1',
          text: '今天这首歌的前奏很舒服',
          final: false,
          startMs: 0,
          endMs: 900,
        }, now),
      )
      setDemoStepLabel('预览中：临时字幕已落字，随后演示终稿字符修订过渡…')
    })

    // Beat 2: revision cue at t=1150 ms, final revised caption displayed at t=1150 + offset.
    scheduleDemo(1150, () => {
      setDemoBeatActive(true)
      scheduleDemo(220, () => setDemoBeatActive(false))
    })
    scheduleDemo(1150 + offset, () => {
      const now = Date.now()
      setDemoSegments(prev =>
        applyCaptionEvent(prev, {
          id: 'cal-demo-1',
          text: '今天这首歌的前奏很温暖！',
          final: true,
          startMs: 0,
          endMs: 1400,
        }, now),
      )
      setDemoStepLabel('预览完成：仅修订字符执行轻柔过渡，未改动字形保持静止。')
    })

    // Auto-finish cleanly after final settles.
    scheduleDemo(3200 + offset, () => {
      setDemoRunning(false)
      setDemoBeatActive(false)
    })
  }

  onCleanup(() => {
    clearDemoTimers()
  })

  const demoSnapshot = createMemo<RoomCaptionSnapshot | undefined>(() => {
    if (!demoRunning() && demoSegments().length === 0) return undefined
    return {
      roomId: 'calibration-demo',
      phase: 'ready',
      segments: demoSegments(),
      scene: demoScene(),
      diagnostics: {
        providerId: 'local-demo',
        sentAudioMs: 0,
        arrivalToDisplayMs: props.settings.displayOffsetMs,
        queuedCount: 0,
        displayOffsetMs: props.settings.displayOffsetMs,
      },
      backpressure: false,
      corsSuspected: false,
    }
  })

  const providers = createMemo(() => props.snapshot.catalog?.providers ?? [])
  const selectedProvider = createMemo(() => props.snapshot.selectedProvider)
  const effectiveProviderValue = createMemo(() => {
    if (props.snapshot.missingProviderId) return ''
    return props.settings.providerId || props.snapshot.catalog?.defaultProvider || ''
  })

  const providerChoices = createMemo(() => [
    ...(props.snapshot.missingProviderId ? [{ value: '', label: '请选择可用服务…' }] : []),
    ...providers().map(item => ({
      value: item.id, label: `${item.label}（${item.streaming ? '流式' : '分段'}）`,
    })),
  ])

  const smartRoomName = createMemo(() => {
    const id = props.snapshot.smartRoomId
    if (!id) return ''
    return props.visibleRooms.find(room => room.id === id)?.name ?? ''
  })

  const roomProblem = createMemo(() => {
    for (const [roomId, roomSnap] of props.snapshot.rooms) {
      if (roomSnap.phase === 'error' || roomSnap.phase === 'locked' || roomSnap.phase === 'fallback') {
        const name = props.visibleRooms.find(room => room.id === roomId)?.name ?? '当前房间'
        return { roomId, name, snap: roomSnap }
      }
    }
    return null
  })

  const activeBackpressure = createMemo(() => {
    for (const roomSnap of props.snapshot.rooms.values()) {
      if (roomSnap.backpressure) return true
    }
    return false
  })

  const activeReconnecting = createMemo(() => {
    for (const roomSnap of props.snapshot.rooms.values()) {
      if (roomSnap.phase === 'reconnecting') return true
    }
    return false
  })

  const readyCount = createMemo(() => {
    let count = 0
    for (const roomSnap of props.snapshot.rooms.values()) {
      if (roomSnap.phase === 'ready') count++
    }
    return count
  })

  const roomDiagnostics = createMemo(() => {
    const list: {
      roomId: string
      roomName: string
      providerLabel: string
      arrivalToDisplayMs?: number
      providerAudioLagMs?: number
      queuedCount: number
      phase: RoomCaptionSnapshot['phase']
    }[] = []
    const providerList = providers()
    for (const [roomId, roomSnap] of props.snapshot.rooms) {
      const roomName = props.visibleRooms.find(r => r.id === roomId)?.name ?? roomId
      const providerLabel =
        providerList.find(p => p.id === roomSnap.diagnostics.providerId)?.label
        ?? roomSnap.diagnostics.providerId
      list.push({
        roomId,
        roomName,
        providerLabel,
        arrivalToDisplayMs: roomSnap.diagnostics.arrivalToDisplayMs,
        providerAudioLagMs: roomSnap.diagnostics.providerAudioLagMs,
        queuedCount: roomSnap.diagnostics.queuedCount,
        phase: roomSnap.phase,
      })
    }
    return list
  })

  const onFontSizeChange = (event: Event & { currentTarget: HTMLInputElement }) => {
    const next = Number(event.currentTarget.value)
    if (Number.isFinite(next) && next !== props.settings.fontSize) {
      props.onUpdateSettings({ fontSize: next })
    }
  }

  const onBgOpacityChange = (event: Event & { currentTarget: HTMLInputElement }) => {
    const next = Number(event.currentTarget.value)
    if (Number.isFinite(next) && next !== props.settings.backgroundOpacity) {
      props.onUpdateSettings({
        backgroundOpacity: Math.max(CAPTION_BG_OPACITY_MIN, Math.min(CAPTION_BG_OPACITY_MAX, Math.round(next))),
      })
    }
  }

  const onDisplayOffsetChange = (event: Event & { currentTarget: HTMLInputElement }) => {
    const next = Number(event.currentTarget.value)
    if (Number.isFinite(next) && next !== props.settings.displayOffsetMs) {
      props.onUpdateSettings({
        displayOffsetMs: Math.max(
          CAPTION_DISPLAY_OFFSET_MIN_MS,
          Math.min(CAPTION_DISPLAY_OFFSET_MAX_MS, Math.round(next)),
        ),
      })
    }
  }

  return (
    <div class="control-section caption-controls" data-agent-hidden="">
      <div class="section-title">
        <h3>实时字幕</h3>
        <button
          class="audio-button"
          type="button"
          aria-pressed={props.snapshot.enabled ? 'true' : 'false'}
          data-testid="captions-toggle"
          onClick={() => props.onToggle()}
        >
          <Captions size={14} aria-hidden="true" />
          {props.snapshot.enabled ? '字幕已开' : '开启字幕'}
        </button>
      </div>

      <p class="capability-note caption-privacy-note" data-testid="captions-disclosure">
        开启后会将所选直播间的音频发送至语音识别服务以生成字幕。
      </p>

      <Show when={props.snapshot.audioUnlockError}>
        <p class="inline-alert" role="alert">浏览器尚未启用音频采集，请再次点击开启字幕。</p>
      </Show>

      <Show when={props.snapshot.enabled && props.snapshot.catalogStatus === 'loading'}>
        <p class="caption-meta-note" role="status">正在获取识别服务…</p>
      </Show>

      <Show when={props.snapshot.catalogStatus === 'unavailable'}>
        <div class="inline-alert caption-alert-row" role="alert">
          <span>{props.snapshot.catalogError || '字幕识别服务暂不可用。'}</span>
          <button
            type="button"
            class="quiet-button compact-btn"
            onClick={() => props.onRetryCatalog()}
          >
            <RotateCcw size={12} aria-hidden="true" />重试
          </button>
        </div>
      </Show>

      <Show when={props.snapshot.missingProviderId}>
        {missingId => (
          <div class="inline-alert caption-alert-row" role="alert">
            <span>已保存的服务「{missingId()}」当前不可用，请手动选择其他服务或重试。</span>
            <button
              type="button"
              class="quiet-button compact-btn"
              onClick={() => props.onRetryCatalog()}
            >
              <RotateCcw size={12} aria-hidden="true" />重试
            </button>
          </div>
        )}
      </Show>

      <Show when={props.snapshot.enabled && props.snapshot.catalogStatus === 'ready' && selectedProvider()}>
        <div class="caption-status-summary" role="status" data-testid="captions-summary">
          <span>
            {props.settings.selectionMode === 'smart' && smartRoomName()
              ? `智能跟随：${smartRoomName()}`
              : `已连接 ${readyCount()} / ${props.snapshot.activeRoomIds.length} 路`}
          </span>
          <Show when={props.snapshot.catalog}>
            {cat => (
              <span class="caption-limit-badge" data-testid="captions-limit-badge">
                {props.snapshot.limitedCount > 0
                  ? `并发上限 ${cat().maxStreams} 路（已限 ${props.snapshot.limitedCount} 路）`
                  : `上限 ${cat().maxStreams} 路`}
              </span>
            )}
          </Show>
        </div>
      </Show>

      <Show when={props.snapshot.enabled && activeBackpressure()}>
        <p class="restricted-note" role="status">网络上传拥堵，字幕正在跳过积压音频以保持低延迟。</p>
      </Show>

      <Show when={props.snapshot.enabled && activeReconnecting()}>
        <p class="restricted-note" role="status">部分房间字幕连接中断，正在尝试重连…</p>
      </Show>

      <Show when={props.snapshot.enabled && roomProblem()}>
        {problem => (
          <div class="inline-alert caption-alert-row" role="alert">
            <span>{problem().name}：{problem().snap.error || '字幕暂不可用'}</span>
            <Show when={problem().snap.phase !== 'fallback'}>
              <button
                type="button"
                class="quiet-button compact-btn"
                onClick={() => props.onRetryRoom(problem().roomId)}
              >
                <RotateCcw size={12} aria-hidden="true" />重试
              </button>
            </Show>
          </div>
        )}
      </Show>

      <SegmentedControl
        class="segmented caption-mode-seg"
        aria-label="字幕范围"
        value={props.settings.selectionMode}
        onValueChange={next => {
          if (next === 'focus' || next === 'smart' || next === 'all') {
            props.onUpdateSettings({ selectionMode: next as CaptionSelectionMode })
          }
        }}
      >
        <SegmentedControlItem value="focus">焦点画面</SegmentedControlItem>
        <SegmentedControlItem value="smart">智能发言</SegmentedControlItem>
        <SegmentedControlItem value="all">全部画面</SegmentedControlItem>
      </SegmentedControl>

      <Show when={providers().length > 0}>
        <div class="caption-field-row">
          <ChoiceSelect
            label="识别服务"
            labelClass="caption-select-label"
            ariaLabel="字幕识别服务"
            value={effectiveProviderValue()}
            placeholder="请选择可用服务…"
            options={providerChoices()}
            onChange={next => { if (next) props.onUpdateSettings({ providerId: next }) }}
          />
          <Show when={selectedProvider()}>
            {provider => (
              <p class="capability-note">
                {provider().streaming ? '实时流式识别' : '短句分段识别（出字延迟略高）'}
                {props.snapshot.catalog ? ` · 最多同时 ${props.snapshot.catalog.maxStreams} 路` : ''}
              </p>
            )}
          </Show>
        </div>
      </Show>

      <div class="caption-field-row">
        <SegmentedControl
          class="segmented caption-fillers-seg"
          aria-label="口语词处理"
          value={props.settings.fillers}
          onValueChange={next => {
            if (next === 'clean' || next === 'keep') {
              props.onUpdateSettings({ fillers: next as CaptionFillersMode })
            }
          }}
        >
          <SegmentedControlItem value="clean">精简口语词</SegmentedControlItem>
          <SegmentedControlItem value="keep">保留原话</SegmentedControlItem>
        </SegmentedControl>
        <Show when={selectedProvider()}>
          {provider => (
            <p class="capability-note" data-testid="captions-filler-note">
              {provider().fillers
                ? '当前服务原生支持口语词清理。'
                : props.settings.fillers === 'clean'
                  ? '当前服务不支持原生清理；已启用轻量本地展示过滤，可能残留或偶有误删。'
                  : '当前服务不支持原生口语词清理，将按识别结果原样显示。'}
            </p>
          )}
        </Show>
      </div>

      <Collapsible class="danmaku-options caption-appearance-panel">
        <CollapsibleTrigger class="disclosure-trigger">字幕外观与音频</CollapsibleTrigger>
        <CollapsiblePanel class="disclosure-panel">
          <div class="danmaku-option-fields">
            <ChoiceSelect
              label="最大行数"
              options={lineChoices}
              ariaLabel="字幕最大行数"
              value={String(props.settings.maxLines)}
              onChange={value => {
                const val = Number(value)
                if (val === 1 || val === 2 || val === 3 || val === 4) {
                  props.onUpdateSettings({ maxLines: val })
                }
              }}
            />

            <label>
              字号
              <input
                aria-label="字幕字号"
                type="range"
                min={CAPTION_FONT_SIZE_MIN}
                max={CAPTION_FONT_SIZE_MAX}
                value={props.settings.fontSize}
                style={rangeFill(props.settings.fontSize, CAPTION_FONT_SIZE_MIN, CAPTION_FONT_SIZE_MAX)}
                onInput={onFontSizeChange}
                onChange={onFontSizeChange}
              />
              <output>{props.settings.fontSize}px</output>
            </label>

            <label>
              背景不透明度
              <input
                aria-label="字幕背景不透明度"
                type="range"
                min={CAPTION_BG_OPACITY_MIN}
                max={CAPTION_BG_OPACITY_MAX}
                step={1}
                value={props.settings.backgroundOpacity}
                style={rangeFill(props.settings.backgroundOpacity, CAPTION_BG_OPACITY_MIN, CAPTION_BG_OPACITY_MAX)}
                onInput={onBgOpacityChange}
                onChange={onBgOpacityChange}
              />
              <output data-testid="caption-bg-opacity-value">{props.settings.backgroundOpacity}%</output>
            </label>

            <ChoiceSelect
              label="字体"
              options={fontChoices}
              ariaLabel="字幕字体"
              value={props.settings.fontFamily}
              onChange={value => {
                const val = value as CaptionFontFamily
                if (Object.hasOwn(CAPTION_FONT_LABELS, val)) {
                  props.onUpdateSettings({ fontFamily: val })
                }
              }}
            />

            <ChoiceSelect
              label="换行方式"
              options={wrapChoices}
              ariaLabel="字幕换行方式"
              value={props.settings.wrapMode}
              onChange={value => {
                const val = value as CaptionWrapMode
                if (Object.hasOwn(CAPTION_WRAP_LABELS, val)) {
                  props.onUpdateSettings({ wrapMode: val })
                }
              }}
            />

            <div class="danmaku-checkbox">
              <Checkbox
                id={musicLayerId}
                class="sdk-checkbox"
                aria-label="显示背景音乐层"
                checked={props.settings.showMusicLayer}
                onCheckedChange={value => props.onUpdateSettings({ showMusicLayer: value === true })}
              >
                <CheckboxIndicator class="sdk-checkbox-indicator">
                  <Check size={11} strokeWidth={3} aria-hidden="true" />
                </CheckboxIndicator>
              </Checkbox>
              <label for={musicLayerId}>显示背景音乐提示层</label>
            </div>
            <p class="capability-note">
              本地音频场景检测将背景音乐/歌声提示与人声字幕分层展示（静音收听也生效），不隐藏或丢弃原始字幕。单路混音不做声源分离或归属承诺。
            </p>

            <div class="danmaku-checkbox">
              <Checkbox
                id={speechFilterId}
                class="sdk-checkbox"
                aria-label="人声频段预处理"
                checked={props.settings.speechBandFilter}
                onCheckedChange={value => props.onUpdateSettings({ speechBandFilter: value === true })}
              >
                <CheckboxIndicator class="sdk-checkbox-indicator">
                  <Check size={11} strokeWidth={3} aria-hidden="true" />
                </CheckboxIndicator>
              </Checkbox>
              <label for={speechFilterId}>人声频段预处理（背景音乐）</label>
            </div>
            <p class="capability-note">
              仅作用于字幕采集分支的带通滤波与轻度均衡，不影响收听音质；并非人声分离，强伴奏下仍可能漏词。静音收听时字幕仍可独立采集。
            </p>
          </div>
        </CollapsiblePanel>
      </Collapsible>

      <Collapsible class="danmaku-options caption-calibration-panel" data-testid="caption-calibration-panel">
        <CollapsibleTrigger class="disclosure-trigger">
          <span>
            字幕校准与延迟
            <Show when={props.settings.displayOffsetMs > 0}>
              <span class="caption-offset-pill">+{props.settings.displayOffsetMs}ms</span>
            </Show>
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel class="disclosure-panel">
          <div class="danmaku-option-fields caption-calibration-body">
            <label>
              显示延迟
              <input
                aria-label="字幕显示延迟"
                type="range"
                min={CAPTION_DISPLAY_OFFSET_MIN_MS}
                max={CAPTION_DISPLAY_OFFSET_MAX_MS}
                step={CAPTION_DISPLAY_OFFSET_STEP_MS}
                value={props.settings.displayOffsetMs}
                style={rangeFill(props.settings.displayOffsetMs, CAPTION_DISPLAY_OFFSET_MIN_MS, CAPTION_DISPLAY_OFFSET_MAX_MS)}
                onInput={onDisplayOffsetChange}
                onChange={onDisplayOffsetChange}
              />
              <output data-testid="caption-offset-value">{props.settings.displayOffsetMs} ms</output>
            </label>

            <div class="caption-offset-presets" role="group" aria-label="快捷延迟预设">
              <For each={offsetPresets}>
                {preset => (
                  <button
                    type="button"
                    class={props.settings.displayOffsetMs === preset ? 'quiet-button compact-btn is-selected' : 'quiet-button compact-btn'}
                    onClick={() => props.onUpdateSettings({ displayOffsetMs: preset })}
                  >
                    {preset === 0 ? '0 ms' : `+${preset} ms`}
                  </button>
                )}
              </For>
            </div>

            <p class="capability-note" data-testid="caption-calibration-note">
              默认 0 ms 无额外缓冲队列；偏移量仅在本地延后显示字幕以对齐画面或阅读节奏，无法加速云端识别回传。
            </p>

            <div class="caption-calibration-preview" data-testid="caption-calibration-preview">
              <div class="caption-calibration-preview-bar">
                <span class={demoBeatActive() ? 'caption-beat-dot is-active' : 'caption-beat-dot'} aria-hidden="true" />
                <span class="caption-calibration-step" data-testid="caption-calibration-step">
                  {demoStepLabel()}
                </span>
              </div>

              <div class="caption-calibration-stage">
                <Show
                  when={demoSnapshot()}
                  fallback={
                    <span class="caption-calibration-placeholder">
                      本地校准预览区（实时反映当前字体、背景不透明度与修订效果）
                    </span>
                  }
                >
                  {snap => (
                    <CaptionOverlay
                      roomName="本地校准预览"
                      snapshot={snap()}
                      settings={props.settings}
                      providerSupportsNativeFillers={true}
                      class="is-inline-preview"
                    />
                  )}
                </Show>
              </div>

              <div class="caption-calibration-actions">
                <button
                  type="button"
                  class="quiet-button compact-btn"
                  data-testid="caption-calibration-demo-btn"
                  onClick={() => {
                    if (demoRunning()) stopCalibrationDemo()
                    else startCalibrationDemo()
                  }}
                >
                  <Show when={demoRunning()} fallback={<><Play size={11} aria-hidden="true" />播放本地校准预览</>}>
                    <Square size={11} aria-hidden="true" />停止校准预览
                  </Show>
                </button>
              </div>
            </div>

            <Show when={props.snapshot.enabled && roomDiagnostics().length > 0}>
              <div class="caption-diagnostics-box" data-testid="caption-latency-diagnostics">
                <div class="caption-diagnostics-title">房间延迟诊断</div>
                <For each={roomDiagnostics()}>
                  {diag => (
                    <div class="caption-diag-row" data-room-diag={diag.roomId}>
                      <div class="caption-diag-head">
                        <span class="caption-diag-room">{diag.roomName}</span>
                        <span class="caption-diag-provider">{diag.providerLabel}</span>
                      </div>
                      <div class="caption-diag-metrics">
                        <span title="基于本机时间戳：收到字幕事件到展示上屏的耗时">
                          到达→显示：{diag.arrivalToDisplayMs !== undefined ? `${diag.arrivalToDisplayMs} ms` : '等待首句'}
                        </span>
                        <span title="基于已上传 PCM 时长与服务返回 endMs 的差值估算，不代表完整声学端到端延迟">
                          音频轴差：{diag.providerAudioLagMs !== undefined ? `${diag.providerAudioLagMs} ms` : '—'}
                        </span>
                        <Show when={diag.queuedCount > 0}>
                          <span>缓冲：{diag.queuedCount}</span>
                        </Show>
                      </div>
                    </div>
                  )}
                </For>
                <p class="capability-note">
                  「到达→显示」由本机时钟实测；「音频轴差」为已发 PCM 时长与服务回报 endMs 的差值估算，仅供参考。
                </p>
              </div>
            </Show>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  )
}

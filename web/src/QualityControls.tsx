import { createPanelContent } from './panel-presence.ts'
import { ChoiceSelect } from './ChoiceSelect.tsx'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/solid/collapsible'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import type { MachineProfileRow, Pressure, QualityDirector, QualityRoomView } from './quality-director.ts'
import './QualityControls.css'

type RoomReason = QualityRoomView['reason']

const PRESSURE_LABEL: Record<Pressure, string> = {
  healthy: '流畅',
  network: '网络',
  decode: '解码',
  render: '渲染',
}

const REASON_LABEL: Record<RoomReason, string> = {
  size: '按窗口',
  network: '网络降档',
  decode: '解码降档',
  render: '渲染降档',
  manual: '手动',
  original: '原画优先',
  confirmed: '已降档',
  native: '原生自管',
  single: '仅一档',
}

function fmtNum(value: number | null, unit: string, roundAt: number): string {
  if (value === null || !Number.isFinite(value)) return '未测'
  return `${value >= roundAt ? Math.round(value) : value.toFixed(1)}${unit}`
}

function formatRender(row: MachineProfileRow): string {
  if (row.renderFrameMs === null && row.renderJankPct === null) return '未测'
  if (row.renderFrameMs === null) return `卡顿${fmtNum(row.renderJankPct, '%', 10)}`
  if (row.renderJankPct === null) return fmtNum(row.renderFrameMs, 'ms', 100)
  return `${fmtNum(row.renderFrameMs, 'ms', 100)}/${fmtNum(row.renderJankPct, '%', 10)}`
}

function formatTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '未测'
  const date = new Date(timestamp)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function formatRoomQuality(room: QualityRoomView): string {
  if (room.activeLabel && room.targetLabel && room.activeLabel !== room.targetLabel) {
    return `实际 ${room.activeLabel} → 目标 ${room.targetLabel}`
  }
  if (room.activeLabel) return `实际 ${room.activeLabel}`
  if (room.targetLabel) return `实际 未测 → 目标 ${room.targetLabel}`
  return '实际 未测'
}

function reasonTone(reason: RoomReason): string | undefined {
  if (reason === 'decode') return 'danger'
  if (reason === 'network' || reason === 'render') return 'warn'
  if (reason === 'manual' || reason === 'original') return 'accent'
  return undefined
}

function QualityRoomRow(props: {
  room: QualityRoomView
  director: QualityDirector
  original: boolean
}) {
  const selectable = createMemo(() => !props.room.native && props.room.options.length > 1)
  const preference = createMemo(() =>
    [props.room.preference, props.room.acceptedReduction].find(key => props.room.options.some(option => option.key === key)) ?? '',
  )
  const reasonLabel = createMemo(() =>
    props.room.originalStatus === 'discovering' ? '正在读取档位'
      : props.room.originalStatus === 'fallback' ? '未取得原画'
      : props.room.reason === 'single' && props.room.options.length === 0 ? '待读取'
      : REASON_LABEL[props.room.reason],
  )
  const options = createMemo(() => selectable() ? [
    { value: '', label: props.original ? '跟随原画优先' : '跟随自适应' },
    ...[...props.room.options].reverse().map(option => ({ value: option.key, label: option.label })),
  ] : [{ value: '', label: props.room.native ? '浏览器自管' : props.room.options[0]?.label ?? '待读取' }])

  return (
    <li class="quality-room">
      <div class="quality-room-top">
        <span class="quality-room-name" title={props.room.name}>{props.room.name}</span>
        <ChoiceSelect
          ariaLabel={'画质 ' + props.room.name}
          disabled={!selectable()}
          value={selectable() ? preference() : ''}
          options={options()}
          onChange={value => props.director.setPreference(props.room.id, value || null)}
        />
      </div>
      <div class="quality-room-meta">
        <span class="quality-actual">{formatRoomQuality(props.room)}</span>
        <span class="quality-reason" data-tone={reasonTone(props.room.reason)}>{reasonLabel()}</span>
      </div>
    </li>
  )
}

export function QualityControls(props: {
  director: QualityDirector
  authorizePlayback?: () => void
  expandedRooms?: boolean
}) {
  const [snapshot, setSnapshot] = createSignal(props.director.getSnapshot())

  createEffect(
    () => props.director,
    director => {
      const sync = () => setSnapshot(director.getSnapshot())
      const unsubscribe = director.subscribe(sync)
      sync()
      return unsubscribe
    },
  )

  const mode = createMemo(() => snapshot().mode)
  const rooms = createMemo(() => snapshot().rooms)
  const rows = createMemo(() => [...snapshot().profiles].sort((a, b) => a.rooms - b.rooms))
  const currentProfile = createMemo(() => {
    const count = rooms().length
    return rows().find(row => row.rooms === count)
  })

  return (
    <div
      class={['quality-controls', { 'is-hero-layout': Boolean(props.expandedRooms) }]}
      data-testid="quality-controls"
    >
      <div class={props.expandedRooms ? 'sidebar-zone is-compact quality-policy-zone' : 'quality-policy-inline'}>
        <Show when={props.expandedRooms}>
          <div class="sidebar-zone-head">
            <span class="sidebar-zone-title">全局画质策略</span>
            <Show when={currentProfile()}>
              {profile => (
                <span class="sidebar-zone-meta" data-pressure={profile().pressure}>
                  负载 · {PRESSURE_LABEL[profile().pressure]}
                </span>
              )}
            </Show>
          </div>
        </Show>
        <SegmentedControl
          class="segmented"
          aria-label="画质模式"
          data-agent-capability="quality.mode"
          value={mode()}
          onValueChange={next => {
            if (next === 'auto' || next === 'original') props.director.setMode(next)
          }}
        >
          <SegmentedControlItem
            value="auto"
            title="按画面大小与本机流畅度自动选档"
          >
            自适应
          </SegmentedControlItem>
          <SegmentedControlItem
            value="original"
            title="优先播放原画，检测到持续卡顿时询问是否降档"
          >
            原画优先
          </SegmentedControlItem>
        </SegmentedControl>
        <Show when={props.authorizePlayback && rooms().some(room => room.originalStatus === 'fallback')}>
          <button type="button" class="quiet-button quality-sign-in" onClick={() => props.authorizePlayback?.()}>
            登录 B 站读取画质
          </button>
        </Show>
      </div>

      <Show
        when={props.expandedRooms}
        fallback={(
          <Collapsible class="danmaku-options quality-details" data-agent-capability="quality.rooms">
            <CollapsibleTrigger class="disclosure-trigger">
              逐房间画质{rooms().length ? ` (${rooms().length})` : ''}
            </CollapsibleTrigger>
            <CollapsiblePanel class="disclosure-panel">
              <Show when={rooms().length > 0} fallback={<p class="quality-note">暂无直播间。</p>}>
                <ul class="quality-rooms" aria-label="逐房间画质列表">
                  <For each={rooms()} keyed={room => room.id}>
                    {room => <QualityRoomRow room={room()} director={props.director} original={mode() === 'original'} />}
                  </For>
                </ul>
              </Show>
            </CollapsiblePanel>
          </Collapsible>
        )}
      >
        <div class="sidebar-zone is-hero-zone quality-hero-zone" data-testid="quality-rooms-hero">
          <div class="sidebar-zone-head">
            <span class="sidebar-zone-title">逐房拉流与清晰度监控</span>
            <span class="sidebar-zone-meta">{rooms().length} 路</span>
          </div>
          <div class="sidebar-zone-scroll">
            <Show when={rooms().length > 0} fallback={<p class="quality-note">添加直播源后在此实时监控各路实际清晰度与降档状态。</p>}>
              <ul class="quality-rooms is-hero-list" aria-label="逐房间画质列表">
                <For each={rooms()} keyed={room => room.id}>
                  {room => <QualityRoomRow room={room()} director={props.director} original={mode() === 'original'} />}
                </For>
              </ul>
            </Show>
          </div>
        </div>
      </Show>

      <Collapsible class="danmaku-options quality-details" data-agent-capability="quality.profile">
        <CollapsibleTrigger class="disclosure-trigger">
          本机性能评估{currentProfile() ? ` · ${PRESSURE_LABEL[currentProfile()!.pressure]}` : ''}
        </CollapsibleTrigger>
        <CollapsiblePanel class="disclosure-panel">
          <Show when={rows().length > 0} fallback={<p class="quality-note">未测，播放数秒后自动记录。</p>}>
            <div class="quality-table-wrap">
              <table class="quality-table">
                <thead>
                  <tr>
                    <th scope="col">路数</th>
                    <th scope="col">负载</th>
                    <th scope="col" title="实测网络吞吐 (Mbps)">网络</th>
                    <th scope="col" title="视频解码掉帧率">解码</th>
                    <th scope="col" title="页面渲染帧时 / 卡顿率">渲染</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={rows()} keyed={row => row.rooms}>
                    {row => (
                      <tr
                        class={row().rooms === rooms().length ? 'is-current' : undefined}
                        title={`${row().rooms}路 · 采样${row().samples}次 · ${formatTime(row().measuredAt)}`}
                      >
                        <th scope="row">{row().rooms}路</th>
                        <td data-pressure={row().pressure}>{PRESSURE_LABEL[row().pressure]}</td>
                        <td class={row().throughputMbps === null ? 'is-missing' : 'is-num'}>
                          {fmtNum(row().throughputMbps, 'M', 100)}
                        </td>
                        <td class={row().decodeDropPct === null ? 'is-missing' : 'is-num'}>
                          {fmtNum(row().decodeDropPct, '%', 10)}
                        </td>
                        <td class={row().renderFrameMs === null && row().renderJankPct === null ? 'is-missing' : 'is-num'}>
                          {formatRender(row())}
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  )
}

export function QualityReductionPrompt(props: { director: QualityDirector }) {
  const [suggestions, setSuggestions] = createSignal(props.director.getSnapshot().suggestions)
  createEffect(
    () => props.director,
    director => director.subscribe(() => setSuggestions(director.getSnapshot().suggestions)),
  )
  const prompt = createPanelContent(() => suggestions().length ? suggestions() : undefined)
  return (
    <Show when={prompt.shown()}>
      <section data-dd-panel={prompt.phase()} inert={prompt.leaving()} class="quality-reduction" aria-label="播放性能建议">
        <h2 role="status">检测到持续播放卡顿</h2>
        <ul>
          <For each={prompt.value() ?? []} keyed={item => item.roomId}>
            {item => <li>{item().roomName} · {PRESSURE_LABEL[item().cause]} · {item().from} → {item().to}</li>}
          </For>
        </ul>
        <div class="quality-reduction-actions">
          <button type="button" class="quiet-button" onClick={() => props.director.declineSuggestions()}>保持当前画质</button>
          <button type="button" class="quiet-button" onClick={() => props.director.acceptSuggestions(suggestions())}>确认降质</button>
        </div>
      </section>
    </Show>
  )
}

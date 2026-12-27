import { createMemo, createSignal, For, Show } from 'solid-js'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/solid/checkbox'
import { Check, Play, Repeat, SlidersHorizontal, Square, X } from './icons.tsx'
import { ChoiceSelect, choices } from './ChoiceSelect.tsx'
import { NumberField } from './NumberField.tsx'
import {
  defaultWheelPresets,
  maxWheelIntervalSec,
  minWheelIntervalSec,
  type WheelMode,
  type WheelRoomConfig,
} from './danmaku-wheel.ts'
import type { ComposerRoom, WheelJobView } from './composer-types.ts'

const wheelModes = choices({ sequential: '顺序循环', random: '随机抽取', single: '单句重复' })
const wheelJitters = choices({ 0: '关闭', 1: '±1 秒', 2: '±2 秒' })

export function WheelDeckPopover(props: {
  targetBiliId?: string
  targetRoomName?: string
  targetWheelRoomName?: string
  rooms: readonly ComposerRoom[]
  runningWheelJobs: readonly WheelJobView[]
  multipleWheels: boolean
  currentWheelJob?: WheelJobView
  currentWheelRunning: boolean
  canManualSend: boolean
  sending: boolean
  desktopBlockReason?: string
  wheelRaw: string
  wheelMode: WheelMode
  wheelInterval: number
  wheelJitter: number
  wheelMaxCount: number
  wheelAntiDup: boolean
  wheelFollowFocus: boolean
  wheelLines: readonly string[]
  antiDupId: string
  followFocusId: string
  wheelJobLabel: (job: WheelJobView, separateId?: boolean) => string
  wheelPhaseForJob: (job: WheelJobView | undefined) => string
  onUpdateConfig: (patch: Partial<WheelRoomConfig>) => void
  onSelectRoom: (biliId: string) => void
  onStartWheel: () => void
  onStopWheel: (biliId: string) => void
  onInsertPhrase: (phrase: string) => void
  onOpenWordbankConfig: () => void
  onClose: () => void
}) {
  const [subTab, setSubTab] = createSignal<'run' | 'bank'>('run')

  const activePresetName = createMemo(() => {
    const rawTrimmed = props.wheelRaw.trim()
    const matched = defaultWheelPresets.find(preset => preset.lines.join('\n') === rawTrimmed)
    return matched?.name ?? '自定义词库'
  })

  return (
    <div
      class="composer-popover wheel-popover"
      role="region"
      aria-label="独轮车控制面板"
      data-testid="wheel-panel"
    >
      <div class="composer-popover-head">
        <span>
          <Repeat size={13} aria-hidden="true" />
          <strong>独轮车</strong>
          <Show when={props.targetRoomName}>
            {name => <small class="composer-popover-sub">{name()}</small>}
          </Show>
        </span>
        <div class="composer-popover-head-actions">
          <small class="composer-phase-badge">
            {props.currentWheelRunning ? props.wheelPhaseForJob(props.currentWheelJob) : '≥ 3s'}
          </small>
          <button
            type="button"
            class="icon-button composer-mini-icon-btn"
            aria-label="关闭独轮车面板"
            onClick={() => props.onClose()}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      <div class="wheel-subtab-rail" role="tablist" aria-label="独轮车与词库切换">
        <span
          class="wheel-subtab-thumb"
          aria-hidden="true"
          style={{ transform: subTab() === 'bank' ? 'translateX(100%)' : 'translateX(0)' }}
        />
        <button
          type="button"
          role="tab"
          aria-selected={subTab() === 'run' ? 'true' : 'false'}
          class={['wheel-subtab-btn', { 'is-active': subTab() === 'run' }]}
          data-testid="wheel-subtab-run"
          onClick={() => setSubTab('run')}
        >
          发车控制
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab() === 'bank' ? 'true' : 'false'}
          class={['wheel-subtab-btn', { 'is-active': subTab() === 'bank' }]}
          data-testid="wheel-subtab-bank"
          onClick={() => setSubTab('bank')}
        >
          词库 ({props.wheelLines.length})
        </button>
      </div>

      <Show when={props.runningWheelJobs.length > 0}>
        <div class="wheel-running-jobs" data-testid="wheel-running-jobs">
          <For each={props.runningWheelJobs} keyed={job => job.jobRoomId}>
            {job => (
              <div class="wheel-running-job-item" data-testid={`wheel-job-${job().jobRoomId}`}>
                <button
                  type="button"
                  class="quiet-button compact-btn"
                  title={props.wheelJobLabel(job())}
                  disabled={!props.rooms.some(room => room.biliId === job().jobRoomId)}
                  onClick={() => props.onSelectRoom(job().jobRoomId)}
                >
                  <Show when={props.multipleWheels}>
                    <bdi>{job().jobRoomId}</bdi>
                  </Show>
                  <span class="wheel-job-name">{props.wheelJobLabel(job(), props.multipleWheels)}</span>
                  <span>· 已发 {job().sentCount} · {props.wheelPhaseForJob(job())}</span>
                </button>
                <button
                  type="button"
                  class="wheel-stop-mini"
                  aria-label={`停止 ${props.wheelJobLabel(job())} 独轮车`}
                  onClick={() => props.onStopWheel(job().jobRoomId)}
                >
                  <Square size={10} />停
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show
        when={subTab() === 'run'}
        fallback={(
          <div class="wheel-bank-pane" role="tabpanel" aria-label="独轮车词库" data-testid="wheel-bank-pane">
            <div class="wheel-presets" role="group" aria-label="独轮车预设">
              <For each={defaultWheelPresets} keyed={preset => preset.id}>
                {preset => (
                  <button
                    type="button"
                    class={['quiet-button compact-btn', { 'is-active': activePresetName() === preset().name }]}
                    onClick={() => props.onUpdateConfig({ raw: preset().lines.join('\n') })}
                  >
                    {preset().name}
                  </button>
                )}
              </For>
            </div>

            <Show when={props.wheelLines.length > 0}>
              <div class="wheel-phrase-chips" role="group" aria-label="快捷带入发送框">
                <For each={props.wheelLines.slice(0, 8)}>
                  {line => (
                    <button
                      type="button"
                      class="wheel-phrase-chip"
                      title="点击带入发送框"
                      disabled={props.sending || !props.targetBiliId}
                      onClick={() => props.onInsertPhrase(line)}
                    >
                      {line}
                    </button>
                  )}
                </For>
              </div>
            </Show>

            <label class="wheel-field">
              <span>弹幕词库（每行一条，共 {props.wheelLines.length} 条{props.currentWheelRunning ? ' · 运行中修改将用于后续轮次' : ''}）</span>
              <textarea
                aria-label="独轮车弹幕词库"
                rows={3}
                value={props.wheelRaw}
                placeholder="每行输入一条弹幕文案"
                onInput={event => props.onUpdateConfig({ raw: event.currentTarget.value })}
              />
            </label>

            <div class="wheel-bank-footer">
              <span class="composer-popover-sub">点词条直接带入发送框</span>
              <button
                type="button"
                class="quiet-button compact-btn"
                aria-label="打开弹幕词库"
                data-testid="open-wordbank-config-btn"
                onClick={() => props.onOpenWordbankConfig()}
              >
                <SlidersHorizontal size={11} aria-hidden="true" />
                词库配置…
              </button>
            </div>
          </div>
        )}
      >
        <div class="wheel-run-pane" role="tabpanel" aria-label="发车控制">
          <button
            type="button"
            class="wheel-source-summary"
            onClick={() => setSubTab('bank')}
          >
            <span>当前词库</span>
            <strong>{activePresetName()} · {props.wheelLines.length} 条</strong>
          </button>

          <div class="wheel-grid">
            <ChoiceSelect
              label="顺序模式"
              ariaLabel="独轮车顺序模式"
              value={props.wheelMode}
              disabled={props.currentWheelRunning}
              options={wheelModes}
              onChange={value => props.onUpdateConfig({ mode: value as WheelMode })}
            />
            <NumberField
              label="基础间隔（秒）"
              ariaLabel="独轮车基础间隔"
              min={minWheelIntervalSec}
              max={maxWheelIntervalSec}
              value={props.wheelInterval}
              disabled={props.currentWheelRunning}
              onInput={input => {
                const next = Math.max(minWheelIntervalSec, Math.min(maxWheelIntervalSec, Number(input.value) || minWheelIntervalSec))
                props.onUpdateConfig({ interval: next })
                if (String(next) !== input.value) input.value = String(next)
              }}
            />
            <ChoiceSelect
              label="随机抖动"
              ariaLabel="独轮车随机抖动"
              value={String(props.wheelJitter)}
              disabled={props.currentWheelRunning}
              options={props.wheelJitter > 2
                ? [...wheelJitters, { value: String(props.wheelJitter), label: `±${props.wheelJitter} 秒` }]
                : wheelJitters}
              onChange={value => props.onUpdateConfig({ jitter: Number(value) })}
            />
            <NumberField
              label="上限（0不限）"
              ariaLabel="独轮车发送上限"
              min={0}
              max={200}
              value={props.wheelMaxCount}
              disabled={props.currentWheelRunning}
              onInput={input => {
                const next = Math.max(0, Math.min(200, Math.floor(Number(input.value) || 0)))
                props.onUpdateConfig({ maxCount: next })
                if (String(next) !== input.value) input.value = String(next)
              }}
            />
          </div>

          <div class="wheel-switches">
            <div class="danmaku-checkbox">
              <Checkbox
                id={props.antiDupId}
                class="sdk-checkbox"
                aria-label="防重复微调"
                checked={props.wheelAntiDup}
                disabled={props.currentWheelRunning}
                onCheckedChange={value => props.onUpdateConfig({ antiDup: value === true })}
              >
                <CheckboxIndicator class="sdk-checkbox-indicator">
                  <Check size={11} strokeWidth={3} aria-hidden="true" />
                </CheckboxIndicator>
              </Checkbox>
              <label for={props.antiDupId}>防重复微调</label>
            </div>
            <div class="danmaku-checkbox">
              <Checkbox
                id={props.followFocusId}
                class="sdk-checkbox"
                aria-label="跟随当前焦点房间"
                checked={props.wheelFollowFocus}
                disabled={props.currentWheelRunning}
                onCheckedChange={value => props.onUpdateConfig({ followFocus: value === true })}
              >
                <CheckboxIndicator class="sdk-checkbox-indicator">
                  <Check size={11} strokeWidth={3} aria-hidden="true" />
                </CheckboxIndicator>
              </Checkbox>
              <label for={props.followFocusId}>跟随当前焦点房间</label>
            </div>
          </div>

          <Show when={props.desktopBlockReason}>
            {reason => (
              <p class="wheel-status-line" role="status" data-testid="wheel-desktop-blocked-note">
                {reason()}
              </p>
            )}
          </Show>

          <Show when={!props.desktopBlockReason && (props.currentWheelJob?.note || props.currentWheelJob?.lastLine)}>
            <p class="wheel-status-line" role="status">
              已发 {props.currentWheelJob?.sentCount ?? 0} 条{props.currentWheelJob?.note ? ` · ${props.currentWheelJob?.note}` : ''}
            </p>
          </Show>
        </div>
      </Show>

      <div class="wheel-footer">
        <span class="wheel-target-hint">
          目标：{props.targetWheelRoomName ?? ''}
        </span>
        <Show
          when={props.currentWheelRunning}
          fallback={(
            <button
              type="button"
              class="add-button"
              disabled={!props.canManualSend || !props.wheelLines.length || !props.targetBiliId}
              title={props.desktopBlockReason}
              onClick={() => props.onStartWheel()}
            >
              <Play size={12} />启动独轮车
            </button>
          )}
        >
          <button
            type="button"
            class="wheel-stop-btn"
            onClick={() => {
              if (props.targetBiliId) props.onStopWheel(props.targetBiliId)
            }}
          >
            <Square size={12} />停止独轮车
          </button>
        </Show>
      </div>
    </div>
  )
}

import { rangeFill } from '../range-fill.ts'
import { createEffect, createMemo, createUniqueId, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Check } from '../icons.tsx'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/solid/checkbox'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import { Switch, SwitchThumb } from '@ui-sdk/solid/switch'
import { Mixer, type ManualPan } from '../mixer.ts'

export function SwitchRow(props: {
  label: string
  display?: JSX.Element
  checked: boolean
  class?: string
  capability?: string
  agentHidden?: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const id = createUniqueId()
  return (
    <div class={props.class ? `toggle-row ${props.class}` : 'toggle-row'}>
      <label for={id}>{props.display ?? props.label}</label>
      <Switch
        id={id}
        class="toggle"
        aria-label={props.label}
        data-agent-capability={props.agentHidden ? undefined : props.capability}
        data-agent-hidden={props.agentHidden ? '' : undefined}
        checked={props.checked}
        onCheckedChange={checked => props.onCheckedChange(checked)}
      >
        <SwitchThumb class="toggle-thumb" />
      </Switch>
    </div>
  )
}

export function MixTrackCheckbox(props: {
  roomName: string
  checked: boolean
  muted: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const id = createUniqueId()
  return (
    <div class="mix-track-check">
      <Checkbox
        id={id}
        class="sdk-checkbox"
        aria-label={'混入 ' + props.roomName}
        checked={props.checked}
        onCheckedChange={value => props.onCheckedChange(value === true)}
      >
        <CheckboxIndicator class="sdk-checkbox-indicator">
          <Check size={11} strokeWidth={3} aria-hidden="true" />
        </CheckboxIndicator>
      </Checkbox>
      <label for={id}>
        <span>{props.roomName}</span>
        <Show when={props.muted}><small>已静音</small></Show>
      </label>
    </div>
  )
}

export function PanPicker(props: {
  roomName: string
  value: ManualPan | undefined
  allowAuto?: boolean
  onChange: (pan: ManualPan | undefined) => void
}) {
  const choices = createMemo<{ label: string; value: string; pan: ManualPan | undefined }[]>(() =>
    props.allowAuto
      ? [{ label: '自动', value: 'auto', pan: undefined }, { label: '左', value: '-1', pan: -1 }, { label: '右', value: '1', pan: 1 }]
      : [{ label: '左', value: '-1', pan: -1 }, { label: '中', value: '0', pan: 0 }, { label: '右', value: '1', pan: 1 }],
  )
  return (
    <SegmentedControl
      class="pan-picker"
      aria-label={props.roomName + ' 声道分配'}
      data-agent-hidden=""
      value={props.value === undefined ? 'auto' : String(props.value)}
      onValueChange={next => {
        const picked = choices().find(choice => choice.value === next)
        if (picked) props.onChange(picked.pan)
      }}
    >
      <For each={choices()} keyed={choice => choice.value}>
        {choice => (
          <SegmentedControlItem
            value={choice().value}
            aria-label={`${props.roomName} 声道 ${choice().label}`}
          >
            {choice().label}
          </SegmentedControlItem>
        )}
      </For>
    </SegmentedControl>
  )
}

export function ControlSlider(props: {
  label: string
  value: number
  max: number
  compact?: boolean
  muted?: boolean
  onChange: (value: number) => void
}) {
  return (
    <label data-muted={props.muted || undefined} class={props.compact ? 'slider-label track-volume' : 'slider-label'}>
      <Show when={!props.compact}>
        <span>{props.label}<Show when={props.max !== 100}><small>上限 {props.max}%</small></Show><output>{props.value}%</output></span>
      </Show>
      <input
        type="range"
        min={0}
        max={props.max}
        value={props.value}
        style={rangeFill(props.value, 0, props.max)}
        aria-label={props.label}
        aria-valuetext={props.value + '%' + (props.muted ? '，已静音' : '')}
        onInput={event => props.onChange(+event.currentTarget.value)}
      />
      <Show when={props.compact}><output>{props.value}%</output></Show>
    </label>
  )
}

export function Meter(props: { mixer: Mixer; active: boolean; enabled: boolean }) {
  let fill: HTMLSpanElement | undefined
  createEffect(
    () => props.active,
    () => {
      if (fill) {
        fill.style.transform = 'scaleX(0)'
        fill.parentElement?.setAttribute('data-level', '0')
      }
    },
  )
  createEffect(
    () => props.enabled,
    enabled => {
      if (!enabled) return
      const samples = new Uint8Array(256)
      const timer = window.setInterval(() => {
        const level = props.mixer.level(samples)
        if (fill) {
          fill.style.transform = 'scaleX(' + level + ')'
          fill.parentElement?.setAttribute('data-level', level.toFixed(3))
        }
      }, 100)
      return () => window.clearInterval(timer)
    },
  )
  return (
    <div class="meter" aria-hidden="true" data-testid="audio-meter" data-level="0">
      <span ref={el => { fill = el }} style={{ transform: 'scaleX(0)' }} />
    </div>
  )
}

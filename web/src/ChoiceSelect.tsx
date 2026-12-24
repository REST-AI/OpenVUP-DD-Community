import { createMemo, For, Show } from 'solid-js'
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger } from '@ui-sdk/solid/select'
import { AnchorAvatar } from './AnchorAvatar.tsx'
import { Check, ChevronDown, Grid2X2 } from './icons.tsx'

export type Choice = {
  value: string
  label: string
  roomId?: string
  badge?: string
  menuBadge?: string
  pinned?: boolean
  action?: string
  hint?: string
}

export function choices(labels: Record<string, string>): Choice[] {
  return Object.entries(labels).map(([value, label]) => ({ value, label }))
}

export function roomChoice(room: { id: string; name: string }): Choice {
  return { value: room.id, label: room.name, roomId: room.id }
}

function describe(option: Choice) {
  return [option.action, option.label, option.roomId, option.badge, option.hint].filter(Boolean).join(' ')
}

function ChoiceLabel(props: { option: Choice; compact?: boolean; target?: boolean }) {
  const item = () => props.option
  const badge = () => props.target && !props.compact ? item().menuBadge : item().badge
  return (
    <>
      <Show when={item().roomId}>
        {id => <AnchorAvatar roomId={id()} name={item().label} size={props.compact ? 19 : 28} />}
      </Show>
      <Show when={item().pinned && !item().roomId}>
        <Grid2X2 class="dd-choice-global" size={props.compact ? 13 : 16} aria-hidden="true" />
      </Show>
      <span class="dd-choice-copy">
        <Show when={!props.compact && item().action}>{action => <strong>{action()}</strong>}</Show>
        <span class="dd-choice-name">{item().label}</span>
        <Show when={item().roomId}>{id => <bdi class="dd-choice-id">{id()}</bdi>}</Show>
        <Show when={!props.compact && item().hint}>{hint => <span class="dd-choice-hint">{hint()}</span>}</Show>
      </span>
      <Show when={badge()}>
        <span class="dd-choice-badge">{badge()}</span>
      </Show>
    </>
  )
}

/** One controlled listbox for both compact settings and room pickers. */
export function ChoiceSelect(props: {
  ariaLabel: string
  label?: string
  labelClass?: string
  value: string
  options: Choice[]
  onChange: (value: string) => void
  disabled?: boolean
  kind?: 'room' | 'target'
  placeholder?: string
}) {
  const selected = createMemo(() => props.options.find(item => item.value === props.value))
  const description = () => {
    const item = selected()
    return item ? describe(item) : props.placeholder
  }
  const target = () => props.kind === 'target'
  const trigger = () => (
    <SelectTrigger
      class="dd-choice"
      aria-label={props.ariaLabel}
      aria-description={description()}
      title={description()}
      data-agent-hidden=""
      data-kind={props.kind}
      data-value={selected()?.roomId ?? selected()?.value ?? ''}
      data-choice={selected()?.value}
      onPointerDown={event => {
        // Wait for click. SDK pointerdown schedules a second initial highlight on the
        // next frame, which can undo a fast Home/End or arrow key on a short list.
        if (event.button !== 0 || event.pointerType === 'touch') return
        event.preventDefault()
        event.currentTarget.focus({ preventScroll: true })
      }}
    >
      <Show when={selected()} fallback={<span class="dd-choice-name">{props.placeholder}</span>}>
        {item => <ChoiceLabel option={item()} compact target={target()} />}
      </Show>
      <ChevronDown class="dd-choice-arrow" size={12} aria-hidden="true" />
    </SelectTrigger>
  )
  return (
    <Select<string>
      items={props.options}
      value={selected()?.value ?? null}
      disabled={props.disabled || !props.options.length}
      virtualFocus
      modal="pointer"
      onValueChange={(value, details) => {
        // Typing on a closed room picker must never silently redirect a send or a settings change.
        if (value === null || (props.kind && details.reason === 'list-navigation')) return
        if (props.options.some(item => item.value === value)) props.onChange(value)
      }}
    >
      {/* Top-layer popovers can stay in the DOM. Wrapping their options in a label
          would synthesize another click on the trigger after every selection. */}
      <Show when={props.label} fallback={trigger()}>
        <label class={props.labelClass}>
          <span>{props.label}</span>
          {trigger()}
        </label>
      </Show>
      <SelectContent
        class="dd-choice-menu"
        data-agent-hidden=""
        data-kind={props.kind}
        side={target() ? 'top' : 'bottom'}
        align={target() ? 'start' : 'end'}
        sideOffset={target() ? 10 : 5}
      >
        <For each={props.options} keyed={item => item.value}>
          {item => (
            <SelectItem
              class="dd-choice-item"
              value={item().value}
              data-value={item().value}
              data-room-id={item().roomId}
              data-pinned={item().pinned ? '' : undefined}
              label={item().label}
              aria-label={describe(item())}
              title={describe(item())}
            >
              <ChoiceLabel option={item()} target={target()} />
              <SelectItemIndicator class="dd-choice-check">
                <Check size={14} strokeWidth={2.5} aria-hidden="true" />
              </SelectItemIndicator>
            </SelectItem>
          )}
        </For>
      </SelectContent>
    </Select>
  )
}

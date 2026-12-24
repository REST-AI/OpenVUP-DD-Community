import { createUniqueId } from 'solid-js'
import { Minus, Plus } from './icons.tsx'

/** Keep the spinbutton's keyboard, bounds and optional empty value. Buttons never submit a form. */
export function NumberField(props: {
  label: string
  ariaLabel?: string
  min: number
  max: number
  value: number | string
  disabled?: boolean
  placeholder?: string
  suffix?: string
  onInput?: (input: HTMLInputElement) => void
  onChange?: (input: HTMLInputElement) => void
}) {
  const id = createUniqueId()
  let input!: HTMLInputElement
  const step = (direction: 1 | -1) => {
    if (props.disabled) return
    if (direction > 0) input.stepUp()
    else input.stepDown()
    props.onInput?.(input)
    props.onChange?.(input)
  }
  return (
    <div class="dd-number-field" data-agent-hidden="">
      <label for={id}>{props.label}</label>
      <span class="dd-stepper">
        <button
          type="button"
          aria-label={`减少${props.label.split('（')[0]}`}
          disabled={props.disabled || props.value === '' || Number(props.value) <= props.min}
          onClick={() => step(-1)}
        >
          <Minus size={12} aria-hidden="true" />
        </button>
        <input
          ref={el => { input = el }}
          id={id}
          aria-label={props.ariaLabel}
          type="number"
          min={props.min}
          max={props.max}
          step={1}
          value={props.value}
          disabled={props.disabled}
          placeholder={props.placeholder}
          onInput={event => props.onInput?.(event.currentTarget)}
          onChange={event => props.onChange?.(event.currentTarget)}
        />
        <button
          type="button"
          aria-label={`增加${props.label.split('（')[0]}`}
          disabled={props.disabled || Number(props.value) >= props.max}
          onClick={() => step(1)}
        >
          <Plus size={12} aria-hidden="true" />
        </button>
      </span>
      {props.suffix}
    </div>
  )
}

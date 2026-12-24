import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import {
  ColorPicker, ColorPickerArea, ColorPickerAreaThumb, ColorPickerSlider,
  ColorPickerSliderThumb, ColorPickerSwatches, ColorPickerSwatchItem,
} from '@ui-sdk/solid/color-picker'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ui-sdk/solid/popover'
import { AnchorAvatar } from './AnchorAvatar.tsx'
import { roomSwatches, type RoomLabel } from './danmaku-setup.ts'
import { Check } from './icons.tsx'

const hex = /^#[0-9a-f]{6}$/i

export function RoomColorField(props: { room: RoomLabel; onApply: (id: string, color: string) => void }) {
  const [editing, setEditing] = createSignal<string>()
  const [draft, setDraft] = createSignal('')
  const [preview, setPreview] = createSignal('#000000')
  const errorId = createUniqueId()
  const valid = createMemo(() => hex.test(draft()))
  // If the room disappears, never restore its unapplied draft on re-entry.
  createEffect(() => props.room.id, () => setEditing(undefined))
  const change = (value: string) => {
    setDraft(value)
    if (hex.test(value)) setPreview(value.toLowerCase())
  }
  const apply = () => {
    if (!valid() || editing() !== props.room.id) return
    props.onApply(props.room.id, preview())
    setEditing(undefined)
  }

  return (
    <div class="dd-room-color" data-agent-hidden="">
      <span>主播颜色</span>
      <Popover
        modal
        open={editing() === props.room.id}
        onOpenChange={open => {
          if (open) change(props.room.color.toUpperCase())
          setEditing(open ? props.room.id : undefined)
        }}
      >
        <PopoverTrigger class="dd-color-field" aria-label="主播颜色" aria-description={props.room.color}>
          <span class="dd-color-chip" style={{ background: props.room.color }} />
          {props.room.color.toUpperCase()}
        </PopoverTrigger>
        <PopoverContent
          class="dd-palette"
          data-agent-hidden=""
          align="end"
          side="top"
          sideOffset={6}
          initialFocus="content"
          finalFocus="trigger"
        >
          <PopoverTitle class="dd-palette-title">
            <AnchorAvatar name={props.room.name} roomId={props.room.id} size={19} />
            <span>{props.room.name}</span>
            <bdi>{props.room.id}</bdi>
            <small>仅此主播</small>
          </PopoverTitle>
          <ColorPicker
            aria-label="预览主播颜色"
            class="dd-palette-body"
            value={preview()}
            format="hex"
            onValueChange={value => change(value.toUpperCase())}
          >
            <ColorPickerArea class="dd-palette-area">
              <ColorPickerAreaThumb class="dd-palette-thumb" aria-label="饱和度与明度" />
            </ColorPickerArea>
            <ColorPickerSlider class="dd-palette-hue" channel="hue">
              <ColorPickerSliderThumb class="dd-palette-thumb" aria-label="色相" />
            </ColorPickerSlider>
            <label class="dd-palette-hex">
              HEX
              <span class="dd-color-chip" style={{ background: preview() }} />
              <input
                aria-label="主播颜色 HEX"
                value={draft()}
                aria-invalid={!valid() ? 'true' : undefined}
                aria-describedby={!valid() ? errorId : undefined}
                spellcheck={false}
                autocomplete="off"
                onInput={event => change(event.currentTarget.value)}
              />
            </label>
            <Show when={!valid()}>
              <span id={errorId} class="dd-palette-error" role="alert">请输入 #RRGGBB 格式的颜色</span>
            </Show>
            <ColorPickerSwatches class="dd-palette-presets" aria-label="推荐颜色">
              <For each={roomSwatches}>
                {color => (
                  <ColorPickerSwatchItem value={color} aria-label={color.toUpperCase()} title={color.toUpperCase()}>
                    <Check size={14} aria-hidden="true" />
                  </ColorPickerSwatchItem>
                )}
              </For>
            </ColorPickerSwatches>
          </ColorPicker>
          <div class="dd-palette-actions">
            <button class="quiet-button compact-btn" type="button" onClick={() => setEditing(undefined)}>取消</button>
            <button class="add-button compact-btn" type="button" disabled={!valid()} onClick={apply}>应用</button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}

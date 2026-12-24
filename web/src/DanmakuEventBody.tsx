import { createMemo, Show } from 'solid-js'
import { danmakuBodyColor } from './danmaku-body-color.ts'
import type { DanmakuIdentitySettings } from './danmaku-setup.ts'
import type { DDEvent } from './dd-events.ts'

/** Keep badges separate from the original text used by copy, search and markers. */
export function DanmakuEventBody(props: { event: DDEvent; settings: DanmakuIdentitySettings }) {
  const comment = () => props.event.kind === 'danmaku' && !props.event.retracted
  const color = createMemo(() => comment() ? danmakuBodyColor(props.event, props.settings.guardColors) : undefined)
  return (
    <>
      <Show when={comment() && props.settings.showMedal ? props.event.medal : undefined}>
        {medal => <small class="danmaku-flight-medal">{medal().name} {medal().level} </small>}
      </Show>
      <span
        class={{ 'studio-retracted-text': Boolean(props.event.retracted) }}
        data-body-color={color() ? 'true' : undefined}
        style={{ color: color() }}
      >{props.event.text}</span>
    </>
  )
}

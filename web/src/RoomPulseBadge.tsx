import { createMemo, Show } from 'solid-js'
import { formatPulseSummary, type DDEvent, type DDRoomPulse } from './dd-events.ts'
import { Star, X, Zap } from './icons.tsx'

export function RoomPulseBadge(props: {
  pulse?: DDRoomPulse
  roomName: string
  onInspect: (event: DDEvent) => void
  onDismiss: () => void
}) {
  const summary = createMemo(() => (props.pulse ? formatPulseSummary(props.pulse.event) : undefined))

  return (
    <Show when={props.pulse}>
      {pulse => (
        <div
          class={`room-pulse-badge is-tier-${pulse().event.tier}`}
          data-testid="room-pulse-badge"
          data-pulse-tier={pulse().event.tier}
          data-kind={pulse().event.kind}
          onPointerDown={event => event.stopPropagation()}
        >
          <button
            type="button"
            class="room-pulse-trigger"
            title={`切入 ${props.roomName} 工坊态并回溯前后 30 秒上下文`}
            aria-label={`${props.roomName} 高能提醒：${summary()?.badge} ${summary()?.detail}，点击进入工坊态回溯`}
            onClick={event => {
              event.stopPropagation()
              props.onInspect(pulse().event)
            }}
          >
            <span class="room-pulse-tag">
              <Show
                when={pulse().event.isWatchedUid}
                fallback={<Zap size={11} aria-hidden="true" />}
              >
                <Star size={11} filled aria-hidden="true" />
              </Show>
              <strong>{summary()?.badge}</strong>
            </span>
            <span class="room-pulse-detail">{summary()?.detail}</span>
            <span class="room-pulse-cta" aria-hidden="true">回溯</span>
          </button>
          <button
            type="button"
            class="room-pulse-dismiss"
            aria-label={`忽略 ${props.roomName} 当前高能微章`}
            onClick={event => {
              event.stopPropagation()
              props.onDismiss()
            }}
          >
            <X size={11} aria-hidden="true" />
          </button>
        </div>
      )}
    </Show>
  )
}

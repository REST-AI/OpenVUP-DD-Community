import { createPanelContent } from './panel-presence.ts'
import { createMemo, Show } from 'solid-js'
import { formatPulseSummary, isBlindGift, type DDEvent, type DDRoomPulse } from './dd-events.ts'
import { GiftIcon } from './GiftIcon.tsx'
import { formatGiftGroupCompactAmount } from './gift-display.ts'
import { Shield, Star, X, Zap } from './icons.tsx'

export function RoomPulseBadge(props: {
  pulse?: DDRoomPulse
  roomName: string
  catalogLive?: boolean
  onInspect: (event: DDEvent) => void
  onDismiss: () => void
}) {
  const badgePanel = createPanelContent(() => props.pulse)
  const summary = createMemo(() => {
    const pulse = badgePanel.value()
    return pulse && formatPulseSummary(pulse.event)
  })
  const badge = createMemo(() => {
    const event = badgePanel.value()?.event
    if (event?.kind !== 'gift') return summary()?.badge
    return formatGiftGroupCompactAmount({
      totalAmountRmb: event.amountRmb, totalFaceValueRmb: event.giftFaceValueRmb,
      giftPaymentUnknown: event.giftPaymentUnknown,
    }) ?? '礼物'
  })

  return (
    <Show when={badgePanel.value()}>
      {pulse => (
        <div
          class={`room-pulse-badge is-tier-${pulse().event.tier}`}
          data-testid="room-pulse-badge"
          data-dd-panel={badgePanel.phase()}
          inert={badgePanel.leaving()}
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
                when={pulse().event.kind === 'gift'}
                fallback={(
                  <Show
                    when={pulse().event.isWatchedUid}
                    fallback={(
                      <Show when={pulse().event.kind === 'guard'} fallback={<Zap size={11} aria-hidden="true" />}>
                        <Shield size={11} aria-hidden="true" />
                      </Show>
                    )}
                  >
                    <Star size={11} filled aria-hidden="true" />
                  </Show>
                )}
              >
                <GiftIcon
                  roomId={pulse().event.roomId}
                  giftId={pulse().event.giftId}
                  giftName={pulse().event.giftName ?? pulse().event.text}
                  iconUrl={pulse().event.iconUrl}
                  catalogLive={props.catalogLive}
                  blind={isBlindGift(pulse().event)}
                  size={16}
                />
              </Show>
              <strong>{badge()}</strong>
            </span>
            <Show when={pulse().event.kind !== 'gift'}>
              <span class="room-pulse-detail">{summary()?.detail}</span>
              <span class="room-pulse-cta" aria-hidden="true">回溯</span>
            </Show>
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

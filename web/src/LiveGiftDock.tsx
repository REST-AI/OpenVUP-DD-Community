import { createPanelContent } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import type { DDEvent } from './dd-events.ts'
import type { RoomLabels } from './DanmakuFlow.tsx'
import { GiftIcon } from './GiftIcon.tsx'
import {
  formatGiftGroupCompactAmount,
  aggregateGiftCombos,
  selectActiveGiftGroups,
  type GiftDisplayGroup,
  type GiftOverlayThreshold,
} from './gift-display.ts'
import { Star, X } from './icons.tsx'

export function LiveGiftDock(props: {
  events: readonly DDEvent[]
  labels: RoomLabels
  filterRoomId?: string
  collaborationRoomIds?: ReadonlySet<string>
  threshold: GiftOverlayThreshold
  visible: boolean
  compact?: boolean
  hasRoomPulse?: boolean
  currentAccountUid?: string
  liveRoomIds?: ReadonlySet<string>
  onInspectGift?: (event: DDEvent) => void
  onFocusRoom?: (biliRoomId: string) => void
  onHide?: () => void
}) {
  const mountedAt = Date.now()
  const [now, setNow] = createSignal(mountedAt)
  const [dismissed, setDismissed] = createSignal<Set<string>>(new Set())

  const scopedEvents = createMemo(() => {
    const roomId = props.filterRoomId
    const groupIds = props.collaborationRoomIds
    if (groupIds) return props.events.filter(ev => ev.kind === 'gift' && groupIds.has(ev.roomId))
    if (roomId) return props.events.filter(ev => ev.kind === 'gift' && ev.roomId === roomId)
    return props.events.filter(ev => ev.kind === 'gift')
  })

  const groups = createMemo(() => aggregateGiftCombos(
    scopedEvents().filter(event => !event.giftBackfill),
    { currentAccountUid: props.currentAccountUid },
  ))

  const slots = createMemo<GiftDisplayGroup[]>(() => {
    if (!props.visible || props.threshold === 'off') return []
    return selectActiveGiftGroups(groups(), {
      now: Math.max(now(), Date.now()),
      threshold: props.threshold,
      maxSlots: props.hasRoomPulse ? (props.compact ? 0 : 1) : (props.compact ? 1 : 2),
      mountedAt,
      dismissedKeys: dismissed(),
    })
  })

  createEffect(
    () => props.visible && props.threshold !== 'off' && slots().length > 0,
    hasActive => {
      if (!hasActive) return
      const timer = window.setInterval(() => setNow(Date.now()), 1000)
      onCleanup(() => window.clearInterval(timer))
    },
  )

  const dock = createPanelContent(() => props.visible && slots().length ? slots() : undefined)
  const showRoomOrigin = createMemo(() =>
    (!props.filterRoomId || Boolean(props.collaborationRoomIds)) && props.labels.size > 1,
  )

  function dismissGroup(key: string) {
    setDismissed(prev => {
      const next = new Set(prev)
      next.add(key)
      if (next.size > 200) next.delete(next.values().next().value!)
      return next
    })
  }

  function senderCue(group: GiftDisplayGroup): string {
    if (group.isSelf) return group.sender ? `${group.sender} · 我` : '我 · 已上屏'
    if (group.isHost) return group.sender ? `${group.sender} · 主播` : '主播'
    return group.sender ?? '观众'
  }

  return (
    <Show when={dock.shown()}>
      <section
        class={['live-gift-dock', { 'is-compact': Boolean(props.compact) }]}
        aria-label="画面礼物提示"
        data-testid="live-gift-dock"
        data-dock-phase={dock.phase()}
        inert={dock.leaving()}
        data-compact={props.compact ? 'true' : undefined}
        onPointerDown={event => event.stopPropagation()}
      >
        <div class="live-gift-dock-list" role="list">
          <For each={dock.value() ?? []} keyed={group => group.key}>
            {group => {
              const key = untrack(group).key
              const room = createMemo(() => props.labels.get(group().roomId))
              const amountText = createMemo(() => formatGiftGroupCompactAmount(group()))
              const tickTone = createMemo(() => {
                const g = group()
                if (g.tier === 'S') return 'ruby'
                if (g.tier === 'A') return 'amber'
                if (g.isWatchedUid || g.isSelf || g.isHost) return 'watch'
                return undefined
              })

              return (
                <article
                  role="listitem"
                  class={[
                    'live-gift-card',
                    `is-tier-${group().tier}`,
                    {
                      'is-compact': Boolean(props.compact),
                      'has-origin': showRoomOrigin(),
                    },
                  ]}
                  style={showRoomOrigin() && room()?.color ? { '--gift-room-color': room()!.color } : undefined}
                  data-testid="live-gift-card"
                  data-tier={group().tier}
                  data-room={group().roomId}
                  data-gift-key={key}
                  title={`${room()?.name ?? group().roomId} · ${senderCue(group())} · ${group().giftName} ×${group().totalQuantity} ${amountText() ?? ''}`}
                >
                  <Show when={tickTone()}>
                    {tone => <span class={`live-gift-tick is-${tone()}`} aria-hidden="true" />}
                  </Show>

                  <GiftIcon
                    roomId={group().roomId}
                    giftId={group().giftId}
                    giftName={group().giftName}
                    iconUrl={group().iconUrl}
                    catalogLive={props.liveRoomIds?.has(group().roomId)}
                    blind={group().fromBox}
                    size={props.compact ? 18 : 22}
                    class="live-gift-icon"
                  />

                  <div class="live-gift-main">
                    <div class="live-gift-row">
                      <span class="live-gift-name" title={group().giftName}>{group().giftName}</span>
                      <Show when={group().fromBox}>
                        <span class="live-gift-blind" title={group().blindBoxName ? `来自${group().blindBoxName}` : '盲盒开出'}>盲盒</span>
                      </Show>
                      <span class="live-gift-qty" data-testid="live-gift-qty">×{group().totalQuantity}</span>
                    </div>
                    <div class="live-gift-sub">
                      <Show when={showRoomOrigin() && room()}>
                        {r => (
                          <button
                            type="button"
                            class="live-gift-room-btn"
                            title={`切换主焦点至 ${r().name}`}
                            onClick={event => {
                              event.stopPropagation()
                              props.onFocusRoom?.(r().id)
                            }}
                          >
                            {r().name}
                          </button>
                        )}
                      </Show>
                      <Show when={group().isWatchedUid}>
                        <Star size={10} filled class="live-gift-star" aria-hidden="true" />
                      </Show>
                      <span class="live-gift-sender">{senderCue(group())}</span>
                      <Show when={amountText()}>
                        {amt => (
                          <span class={['live-gift-amount', tickTone() ? `is-${tickTone()}` : '']}>
                            {amt()}
                          </span>
                        )}
                      </Show>
                    </div>
                  </div>

                  <div class="live-gift-actions">
                    <Show when={props.onInspectGift}>
                      <button
                        type="button"
                        class="live-gift-act-btn"
                        title="切入工坊回溯前后 30 秒"
                        aria-label={`回溯 ${group().giftName} 前后 30 秒`}
                        onClick={event => {
                          event.stopPropagation()
                          props.onInspectGift?.(group().latestEvent)
                        }}
                      >
                        ±30s
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="live-gift-act-btn is-icon"
                      title="收起此条礼物提示"
                      aria-label={`收起 ${group().giftName} 提示`}
                      onClick={event => {
                        event.stopPropagation()
                        dismissGroup(key)
                      }}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </div>
                </article>
              )
            }}
          </For>
        </div>

        <Show when={props.onHide}>
          <button
            type="button"
            class="live-gift-hide-btn"
            data-testid="live-gift-hide-btn"
            title="隐藏画面礼物（可在顶栏未读徽标或控制面板一键恢复）"
            aria-label="隐藏画面礼物"
            onClick={event => {
              event.stopPropagation()
              props.onHide?.()
            }}
          >
            <X size={10} aria-hidden="true" />
            <span>隐藏画面礼物</span>
          </button>
        </Show>
      </section>
    </Show>
  )
}

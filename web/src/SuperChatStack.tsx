import { createPanelContent, createPanelPresence } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { Check, ChevronDown, ChevronUp, History, X } from './icons.tsx'
import { animateReceipt, matchingReceipt } from './sc-public-receipt.ts'
import type { SuperChat } from './live-danmaku.ts'
import { handleCardPointerMove } from './studio-motion.ts'
import { SuperChatIdentity, superChatCardClass } from './SuperChatIdentity.tsx'
import type { RoomLabels } from './DanmakuFlow.tsx'
import { buildActiveSuperChatStack, formatRemaining } from './superchat-stack.ts'

export function SuperChatStack(props: {
  messages: readonly SuperChat[]
  labels: RoomLabels
  filterRoomId?: string
  visible?: boolean
  matchOpenReceipt?: boolean
  onHide?: () => void
  onFocusRoom?: (biliRoomId: string) => void
  onOpenHistory: () => void
  onActiveCountChange?: (count: number) => void
}) {
  const [now, setNow] = createSignal(Date.now())
  const [expanded, setExpanded] = createSignal(false)
  const [dismissed, setDismissed] = createSignal<Set<string>>(new Set())

  createEffect(
    () => props.messages.length > 0,
    hasMessages => {
      if (!hasMessages) return
      setNow(Date.now())
      const timer = window.setInterval(() => setNow(Date.now()), 1000)
      return () => window.clearInterval(timer)
    },
  )

  // The tick only triggers recomputation; reading the real clock lets a timing correction
  // (e.g. an already-expired deadline) retire a card at once without restarting the 1s timer.
  const active = createMemo(() => {
    now()
    return buildActiveSuperChatStack(props.messages, dismissed(), props.filterRoomId, Date.now())
  })

  createEffect(
    () => ({ count: active().length, callback: props.onActiveCountChange }),
    ({ count, callback }) => {
      callback?.(count)
    },
  )

  const isVisible = () => props.visible ?? true
  createEffect(() => isVisible() && active().length > 0, visible => {
    if (!visible) setExpanded(false)
  })
  // Feed counts and expiry stay current. Keep only the outgoing presentation.
  const extraCards = createPanelPresence(expanded)
  const stack = createPanelContent(() => {
    if (!isVisible() || !active().length) return
    return { count: active().length, items: extraCards.shown() ? active() : active().slice(0, 1) }
  })

  return (
    <Show when={stack.shown()}>
      <section
        class={expanded() ? 'sc-stack is-expanded' : 'sc-stack'}
        aria-label="实时醒目留言堆叠"
        data-testid="superchat-stack"
        data-dd-panel={stack.phase()}
        inert={stack.leaving()}
      >
        <div class="sc-stack-header">
          <span class="sc-stack-title">
            醒目留言 · {stack.value()?.count}
          </span>
          <div class="sc-stack-actions">
            <Show when={(stack.value()?.count ?? 0) > 1}>
              <button
                type="button"
                class="sc-stack-btn"
                aria-label={expanded() ? '收起' : `展开 ${stack.value()?.count}`}
                aria-expanded={expanded() ? 'true' : 'false'}
                onClick={() => setExpanded(v => !v)}
              >
                <Show when={expanded()} fallback={<><ChevronDown size={12} />展开</>}>
                  <ChevronUp size={12} />收起
                </Show>
              </button>
            </Show>
            <button
              type="button"
              class="sc-stack-btn"
              title="查看全部醒目留言历史"
              aria-label="查看全部醒目留言历史"
              onClick={() => props.onOpenHistory()}
            >
              <History size={13} aria-hidden="true" />历史
            </button>
            <Show when={props.onHide}>
              <button type="button" class="sc-stack-btn"
                title="隐藏卡片和回溯条，可在弹幕与事件中恢复"
                aria-label="隐藏醒目留言卡片和回溯条"
                onClick={() => props.onHide?.()}>
                <X size={13} aria-hidden="true" />隐藏
              </button>
            </Show>
          </div>
        </div>

        <div
          class="sc-stack-cards"
          role={expanded() ? 'region' : undefined}
          aria-label={expanded() ? '当前展示的醒目留言' : undefined}
          tabindex={expanded() ? 0 : undefined}
        >
          <For each={stack.value()?.items ?? []} keyed={item => item.message.id}>
            {(item, index) => {
              const closing = () => index() > 0 && extraCards.leaving()
              const room = createMemo(() => props.labels.get(item().message.roomId))
              return (
                <article
                  class={superChatCardClass(item().message.amount) + ' sc-card sc-tier-' + item().tier.id}
                  onPointerMove={handleCardPointerMove}
                  data-testid="superchat-card"
                  data-collapsing={closing() ? '' : undefined}
                  inert={closing()}
                  data-sc-id={item().message.id}
                >
                  <span class="studio-prism-glint" aria-hidden="true" />
                  <div class="sc-card-head">
                    <SuperChatIdentity
                      message={item().message}
                      roomName={room()?.name}
                      onFocusRoom={props.onFocusRoom}
                    >
                      <span class="sc-card-timer" aria-label="剩余展示时间">
                        {formatRemaining(item().remainingMs)}
                      </span>
                    </SuperChatIdentity>
                    <button
                      type="button"
                      class="sc-card-dismiss"
                      aria-label="收起此条醒目留言"
                      onClick={() => setDismissed(previous => new Set(previous).add(item().message.id))}
                    >
                      <X size={12} />
                    </button>
                  </div>
                  <p class="sc-card-body">{item().message.text}</p>
                  <Show when={props.matchOpenReceipt && !closing() && !stack.leaving() && matchingReceipt(item().message)} keyed>
                    {match => {
                      let badge: HTMLSpanElement | undefined
                      onSettled(() => badge && animateReceipt(match, badge))
                      return (
                        <span class="sc-public-mark" ref={el => { badge = el }} role="status">
                          <Check size={11} aria-hidden="true" />已公开上屏
                        </span>
                      )
                    }}
                  </Show>
                  <Show when={item().progress !== undefined}>
                    <div class="sc-card-progress" aria-hidden="true">
                      <span style={{ transform: `scaleX(${(item().progress ?? 0).toFixed(4)})` }} />
                    </div>
                  </Show>
                </article>
              )
            }}
          </For>
        </div>
      </section>
    </Show>
  )
}

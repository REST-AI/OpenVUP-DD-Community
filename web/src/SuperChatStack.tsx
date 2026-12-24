import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { ChevronDown, ChevronUp, History, Sparkles, X } from './icons.tsx'
import { superChatPrice, type SuperChat } from './live-danmaku.ts'
import type { RoomLabels } from './DanmakuFlow.tsx'
import { buildActiveSuperChatStack, formatRemaining } from './superchat-stack.ts'

export function SuperChatStack(props: {
  messages: readonly SuperChat[]
  labels: RoomLabels
  filterRoomId?: string
  visible?: boolean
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
  const displayed = createMemo(() => (expanded() ? active() : active().slice(0, 1)))
  const hiddenCount = createMemo(() => Math.max(0, active().length - 1))

  return (
    <Show when={isVisible() && active().length > 0}>
      <section
        class={expanded() ? 'sc-stack is-expanded' : 'sc-stack'}
        aria-label="实时醒目留言堆叠"
        data-testid="superchat-stack"
      >
        <div class="sc-stack-header">
          <span class="sc-stack-title">
            <Sparkles size={12} aria-hidden="true" />
            醒目留言 · {active().length}
          </span>
          <div class="sc-stack-actions">
            <Show when={active().length > 1}>
              <button
                type="button"
                class="sc-stack-btn"
                aria-expanded={expanded() ? 'true' : 'false'}
                onClick={() => setExpanded(v => !v)}
              >
                <Show when={expanded()} fallback={<><ChevronDown size={12} />展开 {active().length}</>}>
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
              <History size={12} />
            </button>
          </div>
        </div>

        <div
          class="sc-stack-cards"
          role={expanded() ? 'region' : undefined}
          aria-label={expanded() ? '当前展示的醒目留言' : undefined}
          tabindex={expanded() ? 0 : undefined}
        >
          <Show when={!expanded() && hiddenCount() > 0}>
            <div class="sc-stack-depth sc-depth-1" aria-hidden="true" />
          </Show>
          <Show when={!expanded() && hiddenCount() > 1}>
            <div class="sc-stack-depth sc-depth-2" aria-hidden="true" />
          </Show>
          <For each={displayed()} keyed={item => item.message.id}>
            {item => {
              const room = createMemo(() => props.labels.get(item().message.roomId))
              const accent = createMemo(() => {
                const color = item().message.color
                return color && /^#[a-f0-9]{6}$/i.test(color) ? color : item().tier.accent
              })
              return (
                <article
                  class={'sc-card sc-tier-' + item().tier.id}
                  data-testid="superchat-card"
                  data-sc-id={item().message.id}
                  style={{
                    '--sc-accent': accent(),
                    '--sc-surface': item().tier.surface,
                  }}
                >
                  <div class="sc-card-head">
                    <button
                      type="button"
                      class="sc-card-room"
                      disabled={!props.onFocusRoom}
                      onClick={() => props.onFocusRoom?.(item().message.roomId)}
                      title={props.onFocusRoom ? `聚焦到 ${room()?.name ?? item().message.roomId}` : room()?.name}
                    >
                      <i style={{ background: room()?.color ?? item().tier.accent }} aria-hidden="true" />
                      <span>{room()?.name ?? '直播间'}</span>
                    </button>
                    <Show when={item().message.avatar}>
                      {avatar => (
                        <img class="sc-card-avatar" src={avatar()} alt="" referrerpolicy="no-referrer" />
                      )}
                    </Show>
                    <Show when={item().message.sender}>
                      {sender => <span class="sc-card-sender" title={sender()}>{sender()}</span>}
                    </Show>
                    <strong class="sc-card-price">{superChatPrice(item().message.amount)}</strong>
                    <span class="sc-card-timer" aria-label="剩余展示时间">
                      {formatRemaining(item().remainingMs)}
                    </span>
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

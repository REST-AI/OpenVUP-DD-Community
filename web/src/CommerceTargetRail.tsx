import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { AlertTriangle, Check, ChevronDown, Lock, User } from './icons.tsx'
import type { ComposerRoom } from './composer-types.ts'
import type { CommerceAccountView, CommerceMode } from './commerce-types.ts'
import { formatCommerceRoomLabel } from './commerce-client.ts'

export function CommerceTargetRail(props: {
  account: CommerceAccountView
  rooms: readonly ComposerRoom[]
  targetRoomId: string | undefined
  watchFocusRoomId: string | undefined
  targetRemoved: boolean
  balanceText: string
  mode: CommerceMode
  onSelectTarget: (biliId: string) => void
}) {
  const [menuOpen, setMenuOpen] = createSignal(false)
  let rootRef: HTMLDivElement | undefined
  let triggerRef: HTMLButtonElement | undefined

  const targetRoom = createMemo(() => props.rooms.find(r => r.biliId === props.targetRoomId))
  const targetLabel = createMemo(() => {
    if (props.targetRemoved) return '目标已移除 · 请重选'
    return targetRoom()?.name ?? formatCommerceRoomLabel(props.rooms, props.targetRoomId)
  })
  const decoupledFromFocus = createMemo(() =>
    !props.targetRemoved
    && Boolean(props.targetRoomId)
    && Boolean(props.watchFocusRoomId)
    && props.targetRoomId !== props.watchFocusRoomId,
  )

  const handleOutside = (event: PointerEvent) => {
    if (!menuOpen()) return
    const target = event.target as Node | null
    if (rootRef && target && !rootRef.contains(target)) {
      setMenuOpen(false)
    }
  }
  const handleKeyDown = (event: KeyboardEvent) => {
    if (!menuOpen() || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    setMenuOpen(false)
    triggerRef?.focus()
  }
  window.addEventListener('pointerdown', handleOutside, true)
  window.addEventListener('keydown', handleKeyDown, true)
  onCleanup(() => {
    window.removeEventListener('pointerdown', handleOutside, true)
    window.removeEventListener('keydown', handleKeyDown, true)
  })

  return (
    <div
      ref={el => { rootRef = el }}
      class={['commerce-guard-rail', { 'is-warn': props.targetRemoved || !props.account.signedIn }]}
      data-testid="commerce-guard-rail"
    >
      <div class="commerce-guard-identity">
        <span class="commerce-account-chip" data-testid="commerce-account-name" title={props.account.reason ?? props.account.name}>
          <Show
            when={props.account.avatar}
            fallback={<User size={11} strokeWidth={1.9} aria-hidden="true" />}
          >
            {src => <img class="commerce-mini-avatar" src={src()} alt="" referrerpolicy="no-referrer" />}
          </Show>
          <span>{props.account.name}</span>
        </span>

        <span class="commerce-guard-arrow" aria-hidden="true">→</span>

        <div class="commerce-target-wrap">
          <button
            ref={el => { triggerRef = el }}
            type="button"
            class={['commerce-target-trigger', { 'is-warn': props.targetRemoved, 'is-locked': decoupledFromFocus() }]}
            aria-label="选择消费目标直播间"
            aria-haspopup="listbox"
            aria-expanded={menuOpen() ? 'true' : 'false'}
            data-testid="commerce-target-trigger"
            onClick={() => setMenuOpen(open => !open)}
          >
            <Show
              when={props.targetRemoved}
              fallback={<Lock size={10.5} strokeWidth={1.9} aria-hidden="true" />}
            >
              <AlertTriangle size={11} strokeWidth={1.9} aria-hidden="true" />
            </Show>
            <span class="commerce-target-name">{targetLabel()}</span>
            <Show when={targetRoom() && !props.targetRemoved}>
              <span class="commerce-target-id mono">{targetRoom()!.biliId}</span>
            </Show>
            <ChevronDown size={11} strokeWidth={1.9} aria-hidden="true" />
          </button>

          <Show when={menuOpen()}>
            <div
              class="commerce-target-menu"
              role="listbox"
              aria-label="消费目标直播间列表"
              data-testid="commerce-target-menu"
            >
              <div class="commerce-target-menu-hint">
                消费目标独立锁定，切换观看焦点不会改投
              </div>
              <For each={props.rooms}>
                {room => {
                  const selected = () => room.biliId === props.targetRoomId && !props.targetRemoved
                  const isFocus = () => room.biliId === props.watchFocusRoomId
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected() ? 'true' : 'false'}
                      class={['commerce-target-option', { 'is-selected': selected() }]}
                      data-testid={`commerce-target-option-${room.biliId}`}
                      onClick={() => {
                        props.onSelectTarget(room.biliId)
                        setMenuOpen(false)
                      }}
                    >
                      <span class="commerce-target-opt-main">
                        <span class="commerce-target-opt-name">{room.name}</span>
                        <span class="commerce-target-opt-id mono">{room.biliId}</span>
                      </span>
                      <span class="commerce-target-opt-tags">
                        <Show when={isFocus()}>
                          <span class="commerce-focus-tag">焦点</span>
                        </Show>
                        <Show when={selected()}>
                          <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                        </Show>
                      </span>
                    </button>
                  )
                }}
              </For>
            </div>
          </Show>
        </div>

        <Show when={decoupledFromFocus()}>
          <span class="commerce-lock-note" data-testid="commerce-lock-note">切焦不改投</span>
        </Show>
      </div>

      <div class="commerce-guard-right">
        <Show when={props.mode === 'demo'}>
          <span class="commerce-demo-pill" title="当前未连接真实交易后端，仅演示状态与核对流程，不扣真实费用" data-testid="commerce-demo-badge">
            模拟
          </span>
        </Show>
        <span class="commerce-balance mono" data-testid="commerce-balance">
          {props.balanceText}
        </span>
      </div>
    </div>
  )
}

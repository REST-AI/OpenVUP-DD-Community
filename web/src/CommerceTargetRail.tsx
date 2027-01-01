import { createPanelPresence } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { AlertTriangle, Check, ChevronDown, ExternalLink, Lock, User, Zap } from './icons.tsx'
import type { ComposerRoom } from './composer-types.ts'
import type { CommerceAccountView, CommerceMode } from './commerce-types.ts'
import { BILI_OFFICIAL_ORDER_URL, formatCommerceRoomLabel } from './commerce-client.ts'

export function ArtToMark() {
  return (
    <svg viewBox="0 0 58 40" fill="currentColor" aria-hidden="true">
      <path d="M23.1 4.6C23.5 3.6 24.8 3.6 25.1 4.6L19.1 29.8C18.6 32.0 19.6 33.1 21.1 33.1C22.3 33.1 23.6 32.2 24.9 30.8C25.3 30.4 26.0 30.9 25.6 31.5C23.6 34.1 21.1 35.6 18.6 35.6C15.5 35.6 13.9 33.6 14.7 30.0L20.4 6.2C20.6 5.4 22.8 5.2 23.1 4.6Z" />
      <path d="M7.6 16.5C14.8 14.9 22.8 13.9 30.8 13.3C31.5 13.25 31.6 14.2 30.9 14.35C22.9 15.25 15.1 16.3 8.1 17.75C7.3 17.9 7.0 16.65 7.6 16.5Z" />
      <path fill-rule="evenodd" d="M43.4 13.8C50.2 13.8 53.6 18.6 51.8 25.0C50.0 31.4 44.2 35.4 37.6 35.4C30.8 35.4 27.4 30.6 29.2 24.2C31.0 17.8 36.8 13.8 43.4 13.8ZM43.0 14.9C38.4 14.9 34.4 18.4 33.0 24.2C31.6 30.0 33.8 34.3 38.0 34.3C42.6 34.3 46.6 30.8 48.0 25.0C49.4 19.2 47.2 14.9 43.0 14.9Z" />
    </svg>
  )
}

export function CommerceTargetRail(props: {
  account: CommerceAccountView
  rooms: readonly ComposerRoom[]
  targetRoomId: string | undefined
  composerRoomId: string | undefined
  targetRemoved: boolean
  balanceText: string
  compact?: boolean
  editorial?: boolean
  showRoomId?: boolean
  showAccount?: boolean
  batteryBalance?: string
  targetLocked?: boolean
  hasDraft?: (roomId: string) => boolean
  mode: CommerceMode
  anchorName?: string
  onSelectTarget: (biliId: string) => void
}) {
  const [menuOpen, setMenuOpen] = createSignal(false)
  let rootRef: HTMLDivElement | undefined
  let triggerRef: HTMLButtonElement | undefined

  const targetRoom = createMemo(() => props.rooms.find(r => r.biliId === props.targetRoomId))
  const targetLabel = createMemo(() => {
    if (targetRoom()?.live === false) return '已下播 · 请重选'
    if (props.targetRemoved || !props.targetRoomId) return '请重新选房'
    return props.anchorName ?? targetRoom()?.name ?? formatCommerceRoomLabel(props.rooms, props.targetRoomId)
  })
  const differentRecipient = createMemo(() =>
    !props.targetRemoved && props.targetRoomId !== props.composerRoomId,
  )
  const canChoose = () => props.rooms.length > 1 || props.targetRemoved || !props.targetRoomId
  const menu = createPanelPresence(() => menuOpen() && canChoose())
  const recipient = () => props.targetRemoved ? targetLabel() : [targetLabel(), props.targetRoomId].join(' ')

  // A room may disappear without a pointer event (keyboard, source refresh).
  createEffect(canChoose, available => {
    if (!available) setMenuOpen(false)
  })

  const handleOutside = (event: PointerEvent) => {
    if (!menuOpen()) return
    const target = event.target as Node | null
    if (rootRef && target && !rootRef.contains(target)) {
      setMenuOpen(false)
    }
  }
  function closeRecipientMenu() {
    setMenuOpen(false)
    triggerRef?.focus({ preventScroll: true })
  }
  const handleKeyDown = (event: KeyboardEvent) => {
    if (!menuOpen() || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    closeRecipientMenu()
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
      class={['commerce-guard-rail', {
        'is-editorial': props.editorial,
        'is-warn': props.targetRemoved || !props.account.signedIn || ((props.compact || props.editorial) && targetRoom()?.live === false),
      }]}
      data-testid="commerce-guard-rail"
    >
      <div class="commerce-guard-identity">
        <Show when={props.editorial} fallback={(
          <>
            <Show when={props.compact} fallback={(
              <span class="commerce-account-chip" data-testid="commerce-account-name" title={props.account.reason ?? props.account.name}>
                <Show
                  when={props.account.avatar}
                  fallback={<User size={11} strokeWidth={1.9} aria-hidden="true" />}
                >
                  {src => <img class="commerce-mini-avatar" src={src()} alt="" referrerpolicy="no-referrer" />}
                </Show>
                <span>{props.account.name}</span>
              </span>
            )}>
              <span class="commerce-account-chip" data-testid="commerce-account-name" role="img"
                title={props.account.reason ?? props.account.name} aria-label={`付款账号 ${props.account.name}`}>
                <span class="sc-identity-avatar" aria-hidden="true">
                  <Show when={props.account.avatar} fallback={Array.from(props.account.name)[0] ?? '·'}>
                    {src => <img src={src()} alt="" referrerpolicy="no-referrer" />}
                  </Show>
                </span>
              </span>
            </Show>
            <span class="commerce-guard-arrow" aria-hidden="true">→</span>
          </>
        )}>
          <span class="sc-art-to" aria-hidden="true">
<ArtToMark />
          </span>
        </Show>

        <div class="commerce-target-wrap">
          <button
            ref={el => { triggerRef = el }}
            type="button"
            class={['commerce-target-trigger', {
              'is-editorial': props.editorial,
              'is-warn': props.targetRemoved || (props.editorial && targetRoom()?.live === false),
              'is-locked': differentRecipient(),
            }]}
            aria-label={`收件主播 ${recipient()}${(props.compact || props.editorial) && differentRecipient() ? '，本次锁定' : ''}`}
            title={recipient()}
            disabled={props.targetLocked || !canChoose()}
            aria-haspopup="listbox"
            aria-expanded={menuOpen() ? 'true' : 'false'}
            data-testid="commerce-target-trigger"
            onClick={() => setMenuOpen(open => !open)}
          >
            <Show when={props.editorial} fallback={(
              <>
                <Show
                  when={props.targetRemoved}
                  fallback={(
                    <span class="commerce-target-lock" title={differentRecipient() ? '本次锁定，切换画面不会改变收件人' : '收件人'}
                      data-testid={props.compact && differentRecipient() ? 'commerce-lock-note' : undefined}>
                      <Lock size={10.5} strokeWidth={1.9} aria-hidden="true" />
                    </span>
                  )}
                >
                  <AlertTriangle size={11} strokeWidth={1.9} aria-hidden="true" />
                </Show>
                <span class="commerce-target-name">{targetLabel()}</span>
                <Show when={targetRoom() && !props.targetRemoved}>
                  <span class="commerce-target-id mono">{targetRoom()!.biliId}</span>
                </Show>
              </>
            )}>
              <span class="sc-liver-avatar-wrap" aria-hidden="true">
                <span class="sc-liver-avatar">
                  <Show when={!props.targetRemoved} fallback="!">
                    {Array.from(targetLabel())[0] ?? '·'}
                  </Show>
                </span>
                <Show when={differentRecipient()}>
                  <span class="sc-lock-badge" title="本次锁定，切换画面不会改变收件人" data-testid="commerce-lock-note">
                    <span class="sr-only">本次锁定</span>
                    <Lock size={7} strokeWidth={2.6} aria-hidden="true" />
                  </span>
                </Show>
              </span>
              <span class="commerce-target-name">{targetLabel()}</span>
              <Show when={props.showRoomId && !props.targetRemoved && targetRoom()}>
                <span class="commerce-target-id mono">{props.targetRoomId}</span>
              </Show>
            </Show>
            <Show when={canChoose()}><ChevronDown size={11} strokeWidth={1.9} aria-hidden="true" /></Show>
          </button>

          <Show when={menu.shown()}>
            <div
              class="commerce-target-menu"
              data-dd-panel={menu.phase()}
              inert={menu.leaving()}
              role="listbox"
              aria-label="消费目标直播间列表"
              data-testid="commerce-target-menu"
            >
              <div class="commerce-target-menu-hint">
                仅更改本次收件人
              </div>
              <For each={props.rooms}>
                {room => {
                  const selected = () => room.biliId === props.targetRoomId && !props.targetRemoved
                  const isComposerTarget = () => room.biliId === props.composerRoomId
                  return (
                    <button
                      type="button"
                      role="option"
                      title={`${room.name} ${room.biliId}`}
                      disabled={room.live === false}
                      aria-selected={selected() ? 'true' : 'false'}
                      class={['commerce-target-option', { 'is-selected': selected() }]}
                      data-testid={`commerce-target-option-${room.biliId}`}
                      onClick={() => {
                        props.onSelectTarget(room.biliId)
                        closeRecipientMenu()
                      }}
                    >
                      <span class="commerce-target-opt-main">
                        <span class="commerce-target-opt-name">{room.name}</span>
                        <span class="commerce-target-opt-id mono">{room.biliId}</span>
                      </span>
                      <span class="commerce-target-opt-tags">
                        <Show when={room.live === false}><span class="commerce-focus-tag">已下播</span></Show>
                        <Show when={props.hasDraft?.(room.biliId)}><span class="commerce-focus-tag sc-has-draft">有草稿</span></Show>
                        <Show when={isComposerTarget() && room.live !== false}>
                          <span class="commerce-focus-tag">发送栏</span>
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

        <Show when={differentRecipient() && !props.compact && !props.editorial}>
          <span class="commerce-lock-note" data-testid="commerce-lock-note">本次锁定</span>
        </Show>
      </div>

      <div class="commerce-guard-right">
        <Show when={props.showAccount}>
          <span class="commerce-account-chip" data-testid="commerce-account-name"
            title={props.account.reason ?? `${props.account.name} · UID ${props.account.uid}`}>
            <Show when={props.account.avatar} fallback={<User size={12} aria-hidden="true" />}>
              {src => <img class="commerce-mini-avatar" src={src()} alt="" referrerpolicy="no-referrer" />}
            </Show>
            <span>{props.account.name}</span>
          </span>
        </Show>
        <Show when={props.mode === 'demo'}>
          <span class="commerce-demo-pill" title="当前未连接真实交易后端，仅演示状态与核对流程，不扣真实费用" data-testid="commerce-demo-badge">
            模拟
          </span>
        </Show>
        <span class="commerce-balance mono" data-testid="commerce-balance"
          title={props.batteryBalance ? `余额 ${props.batteryBalance} 电池 · ${props.balanceText}` : undefined}>
          <Show when={props.batteryBalance} fallback={props.balanceText}>{amount => (
            <>
              <strong><Zap size={11} aria-hidden="true" /><span class="sr-only">余额 </span>{amount()}<span class="sr-only"> 电池</span></strong>
              <Show when={!props.editorial}> {props.balanceText}</Show>
            </>
          )}</Show>
        </span>
      </div>
    </div>
  )
}

// Replacing the footer removes the focused button. Keep Escape inside the
// tool without focusing the submit button or moving an existing typing caret.
export function restoreCommerceFocus(target: HTMLElement | undefined) {
  queueMicrotask(() => {
    if (target?.isConnected && document.activeElement === document.body) {
      target.focus({ preventScroll: true })
    }
  })
}

export function orderReference(receipt: { orderId: string; clientRequestId: string }) {
  return receipt.orderId === receipt.clientRequestId
    ? `本机请求号 ${receipt.clientRequestId}`
    : `平台单号 ${receipt.orderId}`
}

export function CommerceOrderLink(props: {
  openOfficialOrders?: () => Promise<void>
  onError: (message: string) => void
}) {
  const hint = '用同一账号在哔哩哔哩 App 的我的直播 → 消费记录核对'
  async function open() {
    try {
      await props.openOfficialOrders?.()
    } catch {
      props.onError('无法打开帮助页，请' + hint + '。')
    }
  }
  return (
    <Show when={props.openOfficialOrders} fallback={(
      <a class="quiet-button commerce-ext-link" title={hint} href={BILI_OFFICIAL_ORDER_URL} target="_blank" rel="noopener noreferrer">
        官方核对入口 <ExternalLink size={11} aria-hidden="true" />
      </a>
    )}>
      <button type="button" class="quiet-button commerce-ext-link" title={hint} onClick={() => void open()}>
        官方核对入口 <ExternalLink size={11} aria-hidden="true" />
      </button>
    </Show>
  )
}

import { createPanelPresence } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { AlertTriangle, Check, ChevronDown, ExternalLink, Lock, User } from './icons.tsx'
import type { ComposerRoom } from './composer-types.ts'
import type { CommerceAccountView, CommerceMode } from './commerce-types.ts'
import { BILI_OFFICIAL_ORDER_URL, formatCommerceRoomLabel } from './commerce-client.ts'

export function CommerceTargetRail(props: {
  account: CommerceAccountView
  rooms: readonly ComposerRoom[]
  targetRoomId: string | undefined
  composerRoomId: string | undefined
  targetRemoved: boolean
  balanceText: string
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
            class={['commerce-target-trigger', { 'is-warn': props.targetRemoved, 'is-locked': differentRecipient() }]}
            aria-label={`收件主播 ${recipient()}`}
            title={recipient()}
            disabled={!canChoose()}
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

        <Show when={differentRecipient()}>
          <span class="commerce-lock-note" data-testid="commerce-lock-note">本次锁定</span>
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

// Replacing the footer removes the focused button. Keep Escape inside the
// tool without focusing the submit button or moving an existing typing caret.
export function restoreCommerceFocus(target: HTMLElement | undefined) {
  queueMicrotask(() => {
    if (target?.isConnected && document.activeElement === document.body) {
      target.focus({ preventScroll: true })
    }
  })
}

export function CommerceConfirmationTarget(props: {
  account: CommerceAccountView
  rooms: readonly ComposerRoom[]
  roomId: string
  quote: { anchorName?: string; anchorUid?: string; canonicalRoomId?: string } | null
  balance: string
  demo: boolean
}) {
  const name = () => props.quote?.anchorName ?? props.rooms.find(room => room.biliId === props.roomId)?.name
  return (
    <>
      <span>
        <strong>{props.account.name}</strong>{props.demo ? '' : ` (UID ${props.account.uid})`} → <strong>{name()} {props.roomId}</strong>
        <Show when={props.quote?.anchorUid}> (UID {props.quote?.anchorUid})</Show>
        <Show when={props.quote?.canonicalRoomId && props.quote.canonicalRoomId !== props.roomId}>
          {' '}· 长房号 {props.quote?.canonicalRoomId}
        </Show>
      </span>
      <span>{props.balance}</span>
    </>
  )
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

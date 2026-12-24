import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import type { DialogFinalFocus } from '@ui-sdk/solid/dialog'
import { Loader2, Plus } from './icons.tsx'
import {
  sanitizeDesktopMessage,
  type DesktopAccountIdentity,
} from './desktop-account.ts'
import { Modal } from './Modal.tsx'

export type DesktopAccountPickerMode = 'onboarding' | 'switch'

const avatarPalettes = [
  'linear-gradient(135deg, #6366f1 0%, #3b82f6 100%)',
  'linear-gradient(135deg, #ec4899 0%, #f43f5e 100%)',
  'linear-gradient(135deg, #14b8a6 0%, #0ea5e9 100%)',
  'linear-gradient(135deg, #f59e0b 0%, #ef4444 100%)',
  'linear-gradient(135deg, #8b5cf6 0%, #d946ef 100%)',
  'linear-gradient(135deg, #10b981 0%, #06b6d4 100%)',
]

function avatarTone(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0
  return avatarPalettes[Math.abs(hash) % avatarPalettes.length]!
}

function monogram(name: string): string {
  const trimmed = name.trim()
  return trimmed ? Array.from(trimmed)[0]!.toUpperCase() : '?'
}

function formatPickerError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : error
  return sanitizeDesktopMessage(raw) ?? fallback
}

function AccountPickerAvatar(props: { name: string; avatar?: string; seed: string }) {
  const [failedSrc, setFailedSrc] = createSignal<string | undefined>(undefined)
  const src = createMemo(() => (props.avatar && props.avatar !== failedSrc() ? props.avatar : undefined))

  return (
    <span class="account-picker-avatar" aria-hidden="true">
      <Show
        when={src()}
        fallback={(
          <span
            class="account-picker-avatar-fallback"
            style={{ background: avatarTone(props.seed + props.name) }}
          >
            {monogram(props.name)}
          </span>
        )}
      >
        {url => (
          <img
            src={url()}
            alt=""
            loading="lazy"
            referrerpolicy="no-referrer"
            onError={() => setFailedSrc(url())}
          />
        )}
      </Show>
    </span>
  )
}

export function DesktopAccountPickerModal(props: {
  open: boolean
  mode: DesktopAccountPickerMode
  listAccounts: () => Promise<DesktopAccountIdentity[]>
  selectAccount: (uid: string) => Promise<void>
  addAccount: () => Promise<void>
  onComplete: () => void
  onDismiss: () => void
  finalFocus?: DialogFinalFocus
}) {
  const [accounts, setAccounts] = createSignal<DesktopAccountIdentity[]>([])
  const [loading, setLoading] = createSignal(false)
  const [listFailed, setListFailed] = createSignal(false)
  const [busyAction, setBusyAction] = createSignal<'select' | 'add' | null>(null)
  const [selectingUid, setSelectingUid] = createSignal<string | null>(null)
  const [error, setError] = createSignal<string | null>(null)

  let sessionId = 0
  let loadSeq = 0

  async function loadList(activeSession: number, clearError = false) {
    const seq = ++loadSeq
    setLoading(true)
    setListFailed(false)
    if (clearError) setError(null)
    try {
      const list = await props.listAccounts()
      if (activeSession !== sessionId || seq !== loadSeq) return
      setAccounts(list)
    } catch (err) {
      if (activeSession !== sessionId || seq !== loadSeq) return
      setListFailed(true)
      setError(formatPickerError(err, '无法读取本机账号列表，请稍后重试。'))
    } finally {
      if (activeSession === sessionId && seq === loadSeq) {
        setLoading(false)
      }
    }
  }

  createEffect(
    () => props.open,
    isOpen => {
      sessionId += 1
      loadSeq += 1
      const activeSession = sessionId
      if (!isOpen) {
        setLoading(false)
        setListFailed(false)
        setBusyAction(null)
        setSelectingUid(null)
        setError(null)
        return
      }
      setAccounts([])
      setListFailed(false)
      setError(null)
      setBusyAction(null)
      setSelectingUid(null)
      void loadList(activeSession)
    },
  )

  async function handleSelect(uid: string) {
    if (busyAction() !== null) return
    const activeSession = sessionId
    setBusyAction('select')
    setSelectingUid(uid)
    setError(null)
    try {
      await props.selectAccount(uid)
      if (activeSession !== sessionId) return
      props.onComplete()
    } catch (err) {
      if (activeSession !== sessionId) return
      setError(formatPickerError(err, '切换账号失败，请重试。'))
      setBusyAction(null)
      setSelectingUid(null)
      void loadList(activeSession)
    }
  }

  async function handleAdd() {
    if (busyAction() !== null) return
    const activeSession = sessionId
    setBusyAction('add')
    setSelectingUid(null)
    setError(null)
    try {
      await props.addAccount()
      if (activeSession !== sessionId) return
      props.onComplete()
    } catch (err) {
      if (activeSession !== sessionId) return
      setError(formatPickerError(err, '添加账号未完成，请重试。'))
      setBusyAction(null)
    }
  }

  const dismissLabel = createMemo(() => (props.mode === 'onboarding' ? '跳过' : '取消'))
  const actionBusy = createMemo(() => busyAction() !== null)

  function handleDismiss() {
    if (actionBusy()) return
    props.onDismiss()
  }

  return (
    <Modal
      open={props.open}
      onDismiss={handleDismiss}
      title="选择账号"
      closeLabel="关闭"
      closeDisabled={actionBusy()}
      className="account-picker-dialog"
      finalFocus={props.finalFocus}
    >
      <div class="account-picker-body" data-testid="desktop-account-picker">
        <Show when={error()}>
          {message => (
            <p class="account-picker-error" role="alert" data-testid="account-picker-error">
              {message()}
            </p>
          )}
        </Show>

        <Show when={loading() && accounts().length === 0}>
          <div class="account-picker-status" role="status" data-testid="account-picker-loading">
            <Loader2 size={15} class="feedback-spin" aria-hidden="true" />
            <span>正在读取本机账号…</span>
          </div>
        </Show>

        <Show when={!loading() && listFailed() && accounts().length === 0}>
          <div class="account-picker-status" data-testid="account-picker-retry">
            <button
              type="button"
              class="quiet-button compact-btn"
              disabled={actionBusy()}
              onClick={() => { void loadList(sessionId, true) }}
            >
              重试读取列表
            </button>
          </div>
        </Show>

        <Show when={!loading() && !listFailed() && accounts().length === 0}>
          <div class="account-picker-empty" data-testid="account-picker-empty">
            暂无已保存的本机账号
          </div>
        </Show>

        <Show when={accounts().length > 0}>
          <div class="account-picker-list" role="list" data-testid="account-picker-list">
            <For each={accounts()}>
              {account => (
                <div class="account-picker-item" role="listitem">
                  <button
                    type="button"
                    class={'account-picker-row' + (selectingUid() === account.uid ? ' is-busy' : '')}
                    data-testid={`account-picker-row-${account.uid}`}
                    disabled={actionBusy()}
                    onClick={() => { void handleSelect(account.uid) }}
                  >
                    <AccountPickerAvatar name={account.name} avatar={account.avatar} seed={account.uid} />
                    <span class="account-picker-name">{account.name}</span>
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>

        <div class="account-picker-actions">
          <button
            type="button"
            class="add-button account-picker-add"
            data-testid="account-picker-add"
            disabled={actionBusy()}
            onClick={() => { void handleAdd() }}
          >
            <Show when={busyAction() === 'add'} fallback={<Plus size={14} aria-hidden="true" />}>
              <Loader2 size={14} class="feedback-spin" aria-hidden="true" />
            </Show>
            <span>添加账号</span>
          </button>
          <button
            type="button"
            class="quiet-button account-picker-dismiss"
            data-testid="account-picker-dismiss"
            disabled={actionBusy()}
            onClick={handleDismiss}
          >
            {dismissLabel()}
          </button>
        </div>
      </div>
    </Modal>
  )
}

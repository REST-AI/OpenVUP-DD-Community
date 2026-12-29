import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { Button } from '@ui-sdk/solid/button'
import { DialogClose } from '@ui-sdk/solid/dialog'
import { Plus, X } from './icons.tsx'
import { AnchorPicker, type DesktopAccountPickerState } from './AnchorPicker.tsx'
import { primeAnchorAvatars } from './avatar-cache.ts'
import { parseRoomId, roomIdPattern } from './live-danmaku.ts'
import { parseSource } from './quality.ts'
import type { Anchor } from './anchor-search.ts'
import type { useFollowedAnchors } from './use-followed-anchors.ts'
import type { RoomSource } from './AddRoomModal.tsx'

type Followings = ReturnType<ReturnType<typeof useFollowedAnchors>['followings']>

export function AddRoomForm(props: {
  active: boolean
  onAdd: (name: string, source: RoomSource, signal: AbortSignal) => Promise<void>
  onAddBatch?: (anchors: readonly Anchor[], signal: AbortSignal) => Promise<void>
  onDismiss: () => void
  followings: Followings
  syncing?: boolean
  lastSyncedAt?: number
  autoJoinCount?: number
  onOpenAutoJoin?: (button: HTMLButtonElement) => void
  desktopAccount?: DesktopAccountPickerState
  known: readonly Anchor[]
  onSync: () => void
  login?: string
  agentEnabled?: boolean
  autoFocusAddress?: boolean
}) {
  const [name, setName] = createSignal('')
  const [address, setAddress] = createSignal('')
  const [selectedAnchors, setSelectedAnchors] = createSignal<Anchor[]>([])
  const [agentAuthorizedRoomId, setAgentAuthorizedRoomId] = createSignal<string | null>(null)
  const [error, setError] = createSignal('')
  const [adding, setAdding] = createSignal(false)
  let request: AbortController | null = null

  const agentEnabled = createMemo(() => props.agentEnabled ?? false)
  const autoFocusAddress = createMemo(() => props.autoFocusAddress ?? true)
  const roomId = createMemo(() => parseRoomId(address()))
  const selectedIds = createMemo(() => new Set(selectedAnchors().map(anchor => anchor.id)))
  const agentSubmittable = createMemo(() => {
    const trimmedAddress = address().trim()
    const authorized = agentAuthorizedRoomId()
    return agentEnabled()
      && authorized !== null
      && trimmedAddress === authorized
      && roomIdPattern.test(trimmedAddress)
  })

  createEffect(() => props.active, active => { if (!active) request?.abort() })
  onSettled(() => () => request?.abort())

  function toggleAnchorSelection(anchor: Anchor) {
    primeAnchorAvatars([anchor])
    setError('')
    setAgentAuthorizedRoomId(null)
    setSelectedAnchors(previous =>
      previous.some(item => item.id === anchor.id)
        ? previous.filter(item => item.id !== anchor.id)
        : [...previous, anchor],
    )
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    if (!props.active || request) return

    const batch = selectedAnchors()
    if (batch.length > 0 && props.onAddBatch) {
      const controller = new AbortController()
      request = controller
      setAdding(true)
      setError('')
      try {
        await props.onAddBatch(batch, controller.signal)
        if (!controller.signal.aborted) props.onDismiss()
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法批量添加直播源，请重试。')
      } finally {
        if (!controller.signal.aborted) setAdding(false)
        request = null
      }
      return
    }

    const currentAddress = address()
    const currentRoomId = roomId()
    const url = currentRoomId ? null : parseSource(currentAddress)
    const source = currentRoomId
      ? { roomId: currentRoomId }
      : url && (url.hostname !== 'live.bilibili.com' || url.pathname.endsWith('.m3u8')) ? { url } : null
    if (!source) {
      setError('请先选择主播，或填写直播间链接、房间号、HTTPS HLS 地址。')
      return
    }
    if (currentRoomId) setAddress('https://live.bilibili.com/' + currentRoomId)
    const controller = new AbortController()
    request = controller
    setAdding(true)
    setError('')
    try {
      await props.onAdd(name().trim(), source, controller.signal)
      if (!controller.signal.aborted) props.onDismiss()
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法添加直播源，请重试。')
    } finally {
      if (!controller.signal.aborted) setAdding(false)
      request = null
    }
  }

  return (
    <form onSubmit={submit}>
      <AnchorPicker
        active={props.active}
        value={address()}
        disabled={adding()}
        autoFocusAddress={autoFocusAddress()}
        followings={props.followings}
        syncing={props.syncing}
        lastSyncedAt={props.lastSyncedAt}
        autoJoinCount={props.autoJoinCount}
        onOpenAutoJoin={props.onOpenAutoJoin}
        desktopAccount={props.desktopAccount}
        known={props.known}
        selectedIds={selectedIds()}
        onToggleSelect={props.onAddBatch ? toggleAnchorSelection : undefined}
        onSync={props.onSync}
        agentEnabled={agentEnabled()}
        agentAuthorizedRoomId={agentAuthorizedRoomId()}
        onAgentRoomId={setAgentAuthorizedRoomId}
        onChange={value => {
          setAddress(value)
          setError('')
        }}
        onPick={anchor => {
          primeAnchorAvatars([anchor])
          setAgentAuthorizedRoomId(null)
          setSelectedAnchors([])
          setAddress('https://live.bilibili.com/' + anchor.id)
          setError('')
        }}
      />
      <Show when={selectedAnchors().length > 0}>
        <div class="batch-selection-tray" data-testid="batch-selection-tray" data-agent-hidden="">
          <div class="batch-selection-head">
            <span>已多选 <strong>{selectedAnchors().length}</strong> 个直播间</span>
            <button
              type="button"
              class="quiet-button compact-btn"
              disabled={adding()}
              onClick={() => setSelectedAnchors([])}
            >
              清空
            </button>
          </div>
          <div class="batch-selection-chips" role="list" aria-label="已多选直播间">
            <For each={selectedAnchors()} keyed={anchor => anchor.id}>
              {anchor => (
                <span class="batch-chip" role="listitem">
                  <span>{anchor().name}</span>
                  <button
                    type="button"
                    aria-label={`移除已选 ${anchor().name}`}
                    disabled={adding()}
                    onClick={() => toggleAnchorSelection(anchor())}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              )}
            </For>
          </div>
        </div>
      </Show>
      <Show when={roomId() && selectedAnchors().length === 0}>
        <p class="source-recognized">已识别 B 站直播间</p>
      </Show>
      <Show when={(roomId() || selectedAnchors().length > 0) && props.login}>
        {login => (
          <p class="source-recognized" data-agent-hidden="">
            <a href={login()}>登录 OpenVUP</a>后可接入观看。
          </p>
        )}
      </Show>
      <Show when={selectedAnchors().length === 0}>
        <label data-agent-hidden="">
          名称
          <input
            maxlength={36}
            disabled={adding()}
            value={name()}
            onInput={event => {
              setAgentAuthorizedRoomId(null)
              setName(event.currentTarget.value)
            }}
            placeholder="选填，B 站直播间自动使用主播名"
          />
        </label>
      </Show>
      <Show when={error()}>
        <p class="form-error" role="alert">{error()}</p>
      </Show>
      <div class="dialog-actions">
        <DialogClose
          class="quiet-button"
          data-agent-dialog-action={agentEnabled() ? 'cancel' : undefined}
        >
          取消
        </DialogClose>
        <Button
          class="add-button"
          type="submit"
          disabled={adding()}
          data-agent-capability={agentEnabled() ? 'add-source.submit' : undefined}
          data-agent-dialog-action={agentEnabled() ? 'submit' : undefined}
          data-agent-submittable={agentSubmittable() ? 'true' : 'false'}
        >
          <Plus size={15} />
          {adding()
            ? '正在添加'
            : selectedAnchors().length > 0
              ? `批量添加 (${selectedAnchors().length})`
              : '添加'}
        </Button>
      </div>
    </form>
  )
}

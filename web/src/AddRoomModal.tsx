import { createDialogSession } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, Match, Show, Switch } from 'solid-js'
import type { DialogController, DialogFinalFocus, DialogInitialFocus } from '@ui-sdk/solid/dialog'
import { Modal } from './Modal.tsx'
import type { DesktopAccountPickerState } from './AnchorPicker.tsx'
import type { Anchor } from './anchor-search.ts'
import type { useFollowedAnchors } from './use-followed-anchors.ts'

export type RoomSource = { roomId: string } | { url: URL }

type Followings = ReturnType<ReturnType<typeof useFollowedAnchors>['followings']>
type AddRoomFormComponent = typeof import('./AddRoomForm.tsx').AddRoomForm
type LoadedForm = { component: AddRoomFormComponent }

let cachedAddRoomForm: AddRoomFormComponent | null = null
let pendingAddRoomForm: Promise<AddRoomFormComponent> | null = null

function loadAddRoomForm(): Promise<AddRoomFormComponent> {
  if (cachedAddRoomForm) return Promise.resolve(cachedAddRoomForm)
  if (!pendingAddRoomForm) {
    pendingAddRoomForm = import('./AddRoomForm.tsx').then(
      module => {
        cachedAddRoomForm = module.AddRoomForm
        pendingAddRoomForm = null
        return module.AddRoomForm
      },
      error => {
        pendingAddRoomForm = null
        throw error
      },
    )
  }
  return pendingAddRoomForm
}

export function preloadAddRoomForm(): Promise<void> {
  return loadAddRoomForm().then(() => undefined)
}

export function AddRoomModal(props: {
  open: boolean
  controller?: DialogController
  onOpenChange?: (open: boolean) => void
  onAdd: (name: string, source: RoomSource, signal: AbortSignal) => Promise<void>
  onAddBatch?: (anchors: readonly Anchor[], signal: AbortSignal) => Promise<void>
  onDismiss: () => void
  initialFocus?: DialogInitialFocus | 'close'
  finalFocus?: DialogFinalFocus
  motionOrigin?: () => DOMRect | null | undefined
  autoFocusAddress?: boolean
  suppressInitialFocus?: boolean
  onFocusInteraction?: () => void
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
}) {
  const session = createDialogSession(() => props.open)
  const [loadedForm, setLoadedForm] = createSignal<LoadedForm | null>(
    cachedAddRoomForm ? { component: cachedAddRoomForm } : null,
  )
  const [loadError, setLoadError] = createSignal(false)
  const [retryCount, setRetryCount] = createSignal(0)

  const agentEnabled = createMemo(() => props.agentEnabled ?? false)
  // Re-reads module cache synchronously when `open` flips true after `preloadAddRoomForm()`.
  const formComponent = createMemo<AddRoomFormComponent | null>(() =>
    session() ? (loadedForm()?.component ?? cachedAddRoomForm) : null,
  )

  createEffect(
    () => ({ open: props.open, retry: retryCount() }),
    ({ open }) => {
      if (!open) {
        setLoadError(false)
        return
      }
      if (cachedAddRoomForm) {
        setLoadError(false)
        return
      }

      let cancelled = false
      setLoadError(false)
      loadAddRoomForm().then(
        ResolvedForm => {
          if (cancelled) return
          setLoadError(false)
          setLoadedForm({ component: ResolvedForm })
        },
        () => {
          if (cancelled) return
          setLoadError(true)
        },
      )
      return () => {
        cancelled = true
      }
    },
  )

  return (
    <Modal
      open={props.open}
      controller={props.controller}
      onOpenChange={props.onOpenChange}
      title="添加直播源"
      onDismiss={props.onDismiss}
      initialFocus={props.initialFocus}
      finalFocus={props.finalFocus}
      motionOrigin={props.motionOrigin}
      suppressInitialFocus={props.suppressInitialFocus}
      onFocusInteraction={props.onFocusInteraction}
      agentHidden={!agentEnabled()}
      agentCapability="add-source.dialog"
      agentCloseAction="close"
    >
      <Show when={session()} keyed>
        <Switch fallback={<p class="add-room-loading" role="status">正在载入直播源表单…</p>}>
          <Match when={formComponent()} keyed>
            {Form => (
              <Form
                active={props.open}
                onAdd={props.onAdd}
                onAddBatch={props.onAddBatch}
                onDismiss={props.onDismiss}
                followings={props.followings}
                syncing={props.syncing}
                lastSyncedAt={props.lastSyncedAt}
                autoJoinCount={props.autoJoinCount}
                onOpenAutoJoin={props.onOpenAutoJoin}
                desktopAccount={props.desktopAccount}
                known={props.known}
                onSync={props.onSync}
                login={props.login}
                agentEnabled={agentEnabled()}
                autoFocusAddress={props.autoFocusAddress}
              />
            )}
          </Match>
          <Match when={loadError()}>
            <div data-agent-hidden="">
              <p class="form-error" role="alert">直播源表单载入失败，请重试。</p>
              <div class="dialog-actions">
                <button
                  class="quiet-button"
                  type="button"
                  onClick={() => {
                    setLoadError(false)
                    setRetryCount(count => count + 1)
                  }}
                >
                  重试
                </button>
              </div>
            </div>
          </Match>
        </Switch>
      </Show>
    </Modal>
  )
}

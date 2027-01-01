import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import type { ComposerRoom } from './composer-types.ts'
import type { CommerceAccountView, GiftContextData, SuperChatConfigData } from './commerce-types.ts'
import { isCommerceSessionCurrent, type openCommerceSession } from './commerce-client.ts'

export type CommercePanelProps = {
  account: CommerceAccountView
  accountRevision?: number
  rooms: readonly ComposerRoom[]
  targetRoomId: string | undefined
  composerRoomId: string | undefined
  targetRemoved: boolean
  followFocus?: boolean
  onToggleFollowFocus?: (follow: boolean) => void
  anchorButtonRef?: () => HTMLElement | undefined
  enterDirection?: 'left' | 'right' | 'none'
  onSelectTarget: (biliId: string) => void
  onClose: () => void
}

type Session = ReturnType<typeof openCommerceSession>

export function useCommerceContext<T extends GiftContextData | SuperChatConfigData>(
  props: CommercePanelProps,
  session: Session,
  read: (roomId: string, uid: string, session: Session) => Promise<T>,
  reset: () => void,
  received: (data: T) => void,
) {
  // Polling refreshes the desktop account object even when the session is unchanged.
  const uid = createMemo(() => props.account.uid)
  const roomPresent = createMemo(() =>
    !props.targetRemoved && props.rooms.some(room => room.biliId === props.targetRoomId && room.live !== false),
  )
  const [online, setOnline] = createSignal(navigator.onLine)
  const onOffline = () => setOnline(false)
  const onOnline = () => setOnline(true)
  if (session.mode !== 'demo') {
    window.addEventListener('offline', onOffline)
    window.addEventListener('online', onOnline)
    onCleanup(() => {
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('online', onOnline)
    })
  }
  const target = createMemo(() => ({
    uid: uid(), revision: props.accountRevision, roomId: props.targetRoomId,
    present: roomPresent(), removed: props.targetRemoved, online: session.mode === 'demo' || online(),
  }))
  const [context, setContext] = createSignal<{ target: ReturnType<typeof target>; data: T } | null>(null)
  const [settled, setSettled] = createSignal<{ target: ReturnType<typeof target>; tick: number } | null>(null)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [refreshTick, setRefreshTick] = createSignal(0)
  const refresh = () => setRefreshTick(t => t + 1)
  const loading = createMemo(() => {
    const current = target()
    return Boolean(current.roomId) && current.present && current.online
      && (settled()?.target !== current || settled()?.tick !== refreshTick())
  })

  let lastTarget: ReturnType<typeof target> | undefined
  createEffect(
    () => ({ current: target(), tick: refreshTick() }),
    ({ current, tick }) => {
      if (lastTarget !== current) {
        lastTarget = current
        setContext(null)
        reset()
      }
      if (!current.roomId || !current.present || !current.online) {
        setLoadError(!current.online ? '网络已断开，恢复后将重新读取。'
          : current.removed || !current.roomId ? '请重新选择消费目标。' : '目标房间已下播，请重新选房。')
        return
      }
      let cancelled = false
      const stale = () => cancelled || target() !== current || refreshTick() !== tick
      setLoadError(null)
      // An empty UID requests only the room's public catalog. Never reuse the previous account's balance.
      void read(current.roomId, current.uid, session).then(data => {
        if (stale()) return
        if (!isCommerceSessionCurrent(session)) throw new Error('消费连接已变化，请重新打开面板。')
        setContext({ target: current, data })
        setSettled({ target: current, tick })
        setLoadError(data.error ?? null)
        received(data)
      }).catch(error => {
        if (stale()) return
        setContext(null)
        setSettled({ target: current, tick })
        setLoadError(error instanceof Error && error.message ? error.message : '读取失败，请刷新重试。')
      })
      return () => { cancelled = true }
    },
  )

  return {
    uid, roomPresent, loading, loadError, setLoadError, refresh,
    data: createMemo(() => context()?.target === target() ? context()!.data : null),
  }
}

export type ConfirmationIdentity = { anchorUid?: string; canonicalRoomId?: string; balance: number | null }

// A failed refresh or price change invalidates this confirmation permanently,
// even if the next refresh happens to return the original quote again.
export function useConfirmationGuard<T extends ConfirmationIdentity>(
  snapshot: () => T | null,
  quote: () => GiftContextData | SuperChatConfigData | null,
  loading: () => boolean,
  validate: () => { ok: true } | { ok: false; reason: string },
  check: (snap: T) => string | null,
) {
  const [invalid, setInvalid] = createSignal<{ snap: T; reason: string } | null>(null)
  const stale = createMemo(() => {
    const snap = snapshot()
    if (!snap) return null
    if (invalid()?.snap === snap) return invalid()!.reason
    if (loading()) return '正在刷新，请稍候。'
    const reason = check(snap)
    if (reason) return reason
    const status = validate()
    if (!status.ok) return status.reason
    const current = quote()
    if (!current || snap.anchorUid !== current.anchorUid || snap.canonicalRoomId !== current.canonicalRoomId) {
      return '收件主播或房号已变化，请重新核对。'
    }
    const balance = 'balance' in current ? current.balance : current.balanceCny
    return snap.balance !== balance ? '余额已变化，请重新核对。' : null
  })
  createEffect(
    () => ({ snap: snapshot(), reason: stale(), busy: loading() }),
    ({ snap, reason, busy }) => {
      if (!snap) setInvalid(null)
      else if (reason && !busy) setInvalid(prev => prev?.snap === snap ? prev : { snap, reason })
    },
  )
  return stale
}

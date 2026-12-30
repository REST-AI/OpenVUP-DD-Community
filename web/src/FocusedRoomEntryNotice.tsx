import { maxHighlightUids } from './danmaku-setup.ts'
import { openUidStream, type UidStream } from './uid-transport.ts'
import { createEffect, createMemo, createSignal, For } from 'solid-js'
import { LogIn } from './icons.tsx'
import { liveApi, normalizeBiliUid, type LiveRoom } from './live-danmaku.ts'

type Notice = { uid: string; label: string }
const noticeDuration = 5000
const maxNotices = 3

export function FocusedRoomEntryNotice(props: {
  room?: LiveRoom
  identity: string
  highlightUids: readonly string[]
}) {
  const [notices, setNotices] = createSignal<Notice[]>([])
  const activeRoomId = createMemo(() => props.room?.id)
  const roomOwnerUid = createMemo(() => props.room?.ownerUid)
  const uidKey = createMemo(() => {
    const ids = new Set([...new Set(props.highlightUids)].slice(0, maxHighlightUids))
    const ownerUid = roomOwnerUid()
    if (ownerUid) ids.add(ownerUid)
    return [...ids].sort().join(',')
  })

  createEffect(
    () => [activeRoomId(), roomOwnerUid(), props.identity, uidKey()] as const,
    ([roomId, ownerUid, identity, key]) => {
      setNotices([])
      if (!roomId || !key) return
      const uids = new Set(key.split(','))
      const query = new URLSearchParams({ rooms: roomId })
      if (identity.startsWith('account:')) query.set('account', identity.slice('account:'.length))
      const path = `${liveApi}entries?${query}`
      let stream: UidStream
      let retry: number | undefined
      const expires = new Map<string, number>()
      const forget = (uid: string) => {
        window.clearTimeout(expires.get(uid))
        expires.delete(uid)
      }

      const receive = (event: Event) => {
        let payload: { roomId?: unknown; uid?: unknown; sender?: unknown } | null
        try { payload = JSON.parse((event as MessageEvent).data) } catch { return }
        const uid = normalizeBiliUid(payload?.uid)
        if (!uid || payload?.roomId !== roomId || !uids.has(uid)) return
        const isHost = uid === ownerUid
        const sender = typeof payload.sender === 'string' ? payload.sender.trim().slice(0, 64) : ''
        const name = sender || (isHost ? props.room?.name : undefined) || `UID ${uid}`
        const label = `${isHost ? '主播 · ' : ''}${name} 进入直播间`
        forget(uid)
        const previous = notices().filter(item => item.uid !== uid)
        for (const item of previous.slice(maxNotices - 1)) forget(item.uid)
        setNotices([{ uid, label }, ...previous.slice(0, maxNotices - 1)])
        expires.set(uid, window.setTimeout(() => {
          expires.delete(uid)
          setNotices(items => items.filter(item => item.uid !== uid))
        }, noticeDuration))
      }
      const connect = () => {
        const current = openUidStream(path, identity, key, true)
        stream = current
        current.addEventListener('room-entry', receive)
        // Native EventSource reconnects on its own, POST streams do not.
        if (current instanceof EventSource) return
        current.onerror = () => {
          if (stream !== current) return
          current.close()
          current.removeEventListener('room-entry', receive)
          retry = window.setTimeout(connect, 4000)
        }
      }
      connect()
      return () => {
        window.clearTimeout(retry)
        stream.onerror = null
        stream.removeEventListener('room-entry', receive)
        stream.close()
        for (const timer of expires.values()) window.clearTimeout(timer)
      }
    },
  )

  return (
    <div class="focused-room-entry-notices" role="status" aria-label="进房提醒" data-testid="focused-room-entry-notices">
      <For each={notices()} keyed={notice => notice}>
        {notice => (
          <div class="focused-room-entry-notice" style={{ '--notice-life': noticeDuration + 'ms' }}>
            <LogIn size={14} aria-hidden="true" />
            <span>{notice().label}</span>
          </div>
        )}
      </For>
    </div>
  )
}

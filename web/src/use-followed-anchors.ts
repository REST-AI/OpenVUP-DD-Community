import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'
import { readAnchor, type Anchor } from './anchor-search.ts'
import { primeAnchorAvatars } from './avatar-cache.ts'

export type FollowState = { status: 'loading' | 'ready' | 'bridge-missing' | 'permission' | 'signed-out' | 'error'; anchors: Anchor[] }
const initial: FollowState = { status: 'loading', anchors: [] }

function readFollowings(signal: AbortSignal, force = false): Promise<FollowState> {
  return new Promise(resolve => {
    // Never fall back to a predictable ID for the account bridge.
    let requestId: string | undefined
    try { requestId = globalThis.crypto?.randomUUID?.() } catch { /* Restricted WebView. */ }
    if (!requestId) return resolve({ status: 'error', anchors: [] })
    let timeout = window.setTimeout(() => finish({ status: 'bridge-missing', anchors: [] }), 500)
    function finish(state: FollowState) {
      window.clearTimeout(timeout)
      window.removeEventListener('message', receive)
      signal.removeEventListener('abort', cancel)
      resolve(state)
    }
    function cancel() { finish(initial) }
    function receive(event: MessageEvent) {
      const data = event.data
      if (event.source !== window || event.origin !== location.origin || data?.channel !== 'openvup-dd:followings' || data.requestId !== requestId) return
      if (data.type === 'ready') {
        window.clearTimeout(timeout)
        timeout = window.setTimeout(() => finish({ status: 'error', anchors: [] }), 30_000)
      } else if (data.type === 'result') {
        if (data.status === 'ready' && Array.isArray(data.anchors)) {
          const anchors = data.anchors.slice(0, 5000).map(readAnchor).filter((anchor: Anchor | undefined): anchor is Anchor => !!anchor)
          finish({ status: 'ready', anchors })
        } else finish({ status: data.status === 'permission' || data.status === 'signed-out' ? data.status : 'error', anchors: [] })
      }
    }
    window.addEventListener('message', receive)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      window.postMessage(
        { channel: 'openvup-dd:followings', type: 'read', requestId, ...(force ? { force: true } : {}) },
        location.origin,
      )
    } catch {
      finish({ status: 'error', anchors: [] })
    }
  })
}

export function useFollowedAnchors(account: Accessor<string | undefined>) {
  const [state, setState] = createSignal<{ account: string; data: FollowState } | undefined>(undefined)
  const [syncing, setSyncing] = createSignal(false)
  const [lastSyncedAt, setLastSyncedAt] = createSignal<number | undefined>(undefined)
  const currentAccount = createMemo(() => account())
  let triggerManualSync: (() => void) | undefined
  let triggerStaleSync: (() => void) | undefined

  createEffect(
    () => currentAccount(),
    owner => {
      if (!owner) {
        triggerManualSync = undefined
        triggerStaleSync = undefined
        setSyncing(false)
        setLastSyncedAt(undefined)
        setState(undefined)
        return
      }
      setLastSyncedAt(undefined)
      const activeAccount = owner
      const lifetime = new AbortController()
      let activeRequest: AbortController | null = null
      let updated = 0
      let sequence = 0

      async function sync(force = false, manual = false) {
        if (!force && (activeRequest || Date.now() - updated < 60_000)) return
        if (force && activeRequest) {
          activeRequest.abort()
          activeRequest = null
        }
        const requestController = new AbortController()
        activeRequest = requestController
        const token = ++sequence
        if (manual) setSyncing(true)
        const signal = AbortSignal.any([lifetime.signal, requestController.signal])
        const data = await readFollowings(signal, force)
        if (activeRequest === requestController) activeRequest = null
        if (lifetime.signal.aborted || requestController.signal.aborted || token !== sequence) return
        if (manual) setSyncing(false)
        updated = data.status === 'ready' ? Date.now() : 0
        if (data.status === 'ready') {
          setLastSyncedAt(updated)
          primeAnchorAvatars(data.anchors)
        }
        setState(previous => ({
          account: activeAccount,
          data: (data.status === 'error' || data.status === 'bridge-missing') && previous && previous.account === activeAccount && previous.data.anchors.length > 0 && manual
            ? { ...data, anchors: previous.data.anchors }
            : data.status === 'error' && previous && previous.account === activeAccount
              ? { ...data, anchors: previous.data.anchors }
              : data,
        }))
      }

      triggerManualSync = () => { void sync(true, true) }
      triggerStaleSync = () => { void sync(false, false) }
      const focus = () => { void sync(false, false) }
      const permissions = (event: MessageEvent) => {
        if (event.source !== window || event.origin !== location.origin || event.data?.channel !== 'openvup-dd:followings'
          || event.data.type !== 'permission-changed') return
        if (event.data.granted !== true) {
          activeRequest?.abort()
          activeRequest = null
          updated = 0
          setLastSyncedAt(undefined)
          setSyncing(false)
          setState({ account: activeAccount, data: { status: 'permission', anchors: [] } })
        } else {
          void sync(true, true)
        }
      }
      void sync(true, false)
      const interval = window.setInterval(focus, 5 * 60_000)
      window.addEventListener('focus', focus)
      window.addEventListener('message', permissions)
      return () => {
        triggerManualSync = undefined
        triggerStaleSync = undefined
        activeRequest?.abort()
        activeRequest = null
        lifetime.abort()
        setSyncing(false)
        window.clearInterval(interval)
        window.removeEventListener('focus', focus)
        window.removeEventListener('message', permissions)
      }
    },
  )

  const followings = createMemo<FollowState | undefined>(() => {
    const owner = currentAccount()
    if (!owner) return undefined
    const current = state()
    return current?.account === owner ? current.data : initial
  })

  return {
    followings,
    syncing,
    lastSyncedAt,
    syncFollowings: () => { triggerManualSync?.() },
    refreshIfStale: () => { triggerStaleSync?.() },
  }
}

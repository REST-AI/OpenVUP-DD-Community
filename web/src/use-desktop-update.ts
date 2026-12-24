import { createMemo, createSignal, onSettled } from 'solid-js'

export type UpdateSnapshot = {
  id: string
  phase: 'offer' | 'download' | 'verifying' | 'confirming' | 'waiting' | 'dialog' | 'installing' | 'error' | 'withdrawn'
  version: string
  currentVersion: string
  notes: string
  received?: number
  total?: number | null
  message?: string
}

type Choice = 'accept' | 'later' | 'retry' | 'cancel' | 'dismiss'

declare global {
  interface Window {
    openvupDDUpdate?: {
      snapshot(): Promise<UpdateSnapshot | null>
      respond(id: string, action: Choice): Promise<boolean>
    }
  }
}

// The event is an invalidation only. Versions, trusted phase and transfer
// details come from the desktop process, including on WebView reload.
export function useDesktopUpdate(blocked: () => boolean) {
  const bridge = window.openvupDDUpdate
  const [snapshot, setSnapshot] = createSignal<UpdateSnapshot | null>(null)
  const [pending, setPending] = createSignal(false)
  const [notice, setNotice] = createSignal('')
  let revision = 0
  let retry: number | undefined
  let disposed = false

  async function refresh() {
    if (!bridge || disposed) return
    window.clearTimeout(retry)
    const current = ++revision
    try {
      const next = await bridge.snapshot()
      if (current !== revision || disposed) return
      setSnapshot(next)
      setNotice('')
    } catch {
      if (current !== revision || disposed) return
      setNotice('暂时无法读取更新进度，正在重新连接。')
      retry = window.setTimeout(refresh, 3000)
    }
  }

  onSettled(() => {
    if (!bridge) return
    window.addEventListener('dd-update-change', refresh)
    window.addEventListener('focus', refresh)
    void refresh()
    return () => {
      disposed = true
      window.clearTimeout(retry)
      window.removeEventListener('dd-update-change', refresh)
      window.removeEventListener('focus', refresh)
    }
  })

  async function respond(action: Choice) {
    const current = snapshot()
    if (!current || !bridge || pending() || disposed) return
    setPending(true)
    try {
      await bridge.respond(current.id, action)
      // A rejected late click must also reconcile with the native state.
      await refresh()
    } catch {
      if (!disposed) setNotice('操作未送达，请重试。')
    } finally {
      if (!disposed) setPending(false)
    }
  }

  const open = createMemo(() => Boolean(snapshot()) && !blocked())
  return { snapshot, open, pending, notice, respond }
}

export type DesktopUpdate = ReturnType<typeof useDesktopUpdate>

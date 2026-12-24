import { createSignal, onSettled } from 'solid-js'
import { defaultSetup, parseSetup, type DanmakuSetup } from './danmaku-setup.ts'
import { liveApi } from './live-danmaku.ts'

const storageKey = 'openvup-dd:danmaku-setup'
export type Access = { mode: 'loading' | 'local' | 'account' | 'sign-in' | 'unavailable'; user?: { id: string; name: string }; loginUrl?: string }

export function useDanmakuSetup() {
  const [setup, setSetup] = createSignal<DanmakuSetup>(defaultSetup)
  const [access, setAccess] = createSignal<Access>({ mode: 'loading' })
  const [saveError, setSaveError] = createSignal(false)
  let queued: number | undefined
  let pendingSave: (() => void) | undefined
  let current: DanmakuSetup = defaultSetup
  let currentAccess: Access = { mode: 'loading' }
  let account: string | undefined
  let needsReload = true

  const applyAccess = (next: Access) => {
    currentAccess = next
    setAccess(next)
  }

  onSettled(() => {
    const lifetime = new AbortController()
    let latest = 0
    let local = false
    function loadLocal() {
      try { current = parseSetup(JSON.parse(localStorage.getItem(storageKey) ?? '{}')) } catch { current = defaultSetup }
      setSetup(current)
    }
    async function load() {
      const operation = ++latest
      try {
        const response = await fetch(`${liveApi}setup`, { signal: lifetime.signal })
        const value = await response.json()
        if (lifetime.signal.aborted || operation !== latest) return
        if (response.ok && value.mode === 'local') {
          local = true
          loadLocal()
          applyAccess({ mode: 'local' })
        } else if (response.ok && value.mode === 'account' && value.user?.id) {
          if (needsReload || account !== value.user.id) {
            window.clearTimeout(queued)
            pendingSave = undefined
            current = parseSetup(value.setup)
            setSetup(current)
          }
          account = value.user.id
          needsReload = false
          applyAccess({ mode: 'account', user: value.user })
        } else {
          window.clearTimeout(queued)
          pendingSave = undefined
          if (account) setSetup(current = defaultSetup)
          account = undefined
          needsReload = true
          applyAccess({ mode: response.status === 401 ? 'sign-in' : 'unavailable', loginUrl: value.loginUrl })
        }
      } catch {
        if (!lifetime.signal.aborted && operation === latest) {
          window.clearTimeout(queued)
          pendingSave = undefined
          if (account) setSetup(current = defaultSetup)
          account = undefined
          needsReload = true
          applyAccess({ mode: 'unavailable' })
        }
      }
    }
    const focus = () => { if (!local) void load() }
    const storage = (event: StorageEvent) => { if (event.key === storageKey && local) loadLocal() }
    const flush = () => pendingSave?.()
    window.addEventListener('focus', focus)
    window.addEventListener('storage', storage)
    window.addEventListener('pagehide', flush)
    void load()
    return () => {
      lifetime.abort()
      window.removeEventListener('focus', focus)
      window.removeEventListener('storage', storage)
      window.removeEventListener('pagehide', flush)
      window.clearTimeout(queued)
      pendingSave = undefined
    }
  })

  function update(patch: Partial<DanmakuSetup> | ((previous: DanmakuSetup) => Partial<DanmakuSetup>)) {
    if (currentAccess.mode !== 'local' && currentAccess.mode !== 'account') return
    const next = parseSetup({ ...current, ...(typeof patch === 'function' ? patch(current) : patch) })
    current = next
    setSetup(next)
    setSaveError(false)
    if (currentAccess.mode === 'local') {
      try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { setSaveError(true) }
    } else if (currentAccess.user) {
      const id = currentAccess.user.id
      window.clearTimeout(queued)
      pendingSave = () => {
        window.clearTimeout(queued)
        pendingSave = undefined
        if (account !== id) return
        const reportError = () => { if (account === id && current === next) setSaveError(true) }
        const body = JSON.stringify(next)
        void fetch(`${liveApi}setup`, { method: 'PUT', keepalive: new TextEncoder().encode(body).length < 60_000,
          headers: { 'Content-Type': 'application/json', 'X-DD-Account': id }, body })
          .then(response => { if (!response.ok) reportError() }).catch(reportError)
      }
      queued = window.setTimeout(pendingSave, 300)
    }
  }
  return { setup, access, update, saveError }
}

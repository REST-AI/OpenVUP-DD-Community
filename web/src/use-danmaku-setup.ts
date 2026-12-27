import { createSignal, onSettled } from 'solid-js'
import { canReplaceHighlightUids, defaultSetup, mergeRoomEdits, parseSetup, perRoomFields, type DanmakuSetup } from './danmaku-setup.ts'
import { liveApi } from './live-danmaku.ts'

const storageKey = 'openvup-dd:danmaku-setup'
const readLocal = () => parseSetup(JSON.parse(localStorage.getItem(storageKey) ?? '{}'))
export type Access = { mode: 'loading' | 'local' | 'account' | 'sign-in' | 'unavailable'; user?: { id: string; name: string }; loginUrl?: string }

export function useDanmakuSetup() {
  const [setup, setSetup] = createSignal<DanmakuSetup>(defaultSetup)
  const [access, setAccess] = createSignal<Access>({ mode: 'loading' })
  const [saveError, setSaveError] = createSignal(false)
  let queued: number | undefined
  let pendingSave: (() => void) | undefined
  const dirty = new Set<string>()
  let pendingBase: DanmakuSetup | undefined
  let uidEdit: { previous: string[]; publish?: (uids: string[]) => void } | undefined
  let writes = Promise.resolve()
  let generation = 0
  let uidRevision = 0
  let current: DanmakuSetup = defaultSetup
  let currentAccess: Access = { mode: 'loading' }
  let account: string | undefined
  let needsReload = true

  function cancelPending() {
    window.clearTimeout(queued)
    pendingSave = undefined
    dirty.clear()
    pendingBase = undefined
    uidEdit = undefined
    generation++
  }

  const applyAccess = (next: Access) => {
    currentAccess = next
    setAccess(next)
  }

  onSettled(() => {
    const lifetime = new AbortController()
    let latest = 0
    let local = false
    function loadLocal() {
      try { current = readLocal() } catch { current = defaultSetup }
      setSetup(current)
    }
    async function load() {
      const operation = ++latest
      try {
        const response = await fetch(`${liveApi}setup`, { signal: lifetime.signal })
        const value = await response.json()
        if (lifetime.signal.aborted || operation !== latest) return
        if (response.ok && value.mode === 'local') {
          cancelPending()
          account = undefined
          local = true
          loadLocal()
          applyAccess({ mode: 'local' })
        } else if (response.ok && value.mode === 'account' && value.user?.id) {
          if (needsReload || account !== value.user.id) {
            cancelPending()
            current = parseSetup(value.setup)
            setSetup(current)
          }
          account = value.user.id
          needsReload = false
          applyAccess({ mode: 'account', user: value.user })
        } else {
          cancelPending()
          if (account) setSetup(current = defaultSetup)
          account = undefined
          needsReload = true
          applyAccess({ mode: response.status === 401 ? 'sign-in' : 'unavailable', loginUrl: value.loginUrl })
        }
      } catch {
        if (!lifetime.signal.aborted && operation === latest) {
          cancelPending()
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
      cancelPending()
    }
  })

  function update(patch: Partial<DanmakuSetup> | ((previous: DanmakuSetup) => Partial<DanmakuSetup>),
    publish?: (uids: string[]) => void) {
    if (currentAccess.mode !== 'local' && currentAccess.mode !== 'account') return
    let base = current
    if (currentAccess.mode === 'local') {
      // Another window may have saved before its storage event reached us.
      try { base = readLocal() } catch { setSaveError(true); return }
    }
    const change = typeof patch === 'function' ? patch(base) : patch
    const proposed = parseSetup({ ...base, ...change })
    const next = base !== current && typeof patch !== 'function'
      ? mergeRoomEdits(base, current, proposed, Object.keys(change)) : proposed
    const editingUids = Object.hasOwn(change, 'highlightUids')
    if (editingUids && (!canReplaceHighlightUids(base.highlightUids, next.highlightUids)
      || base.highlightUids.join(',') !== current.highlightUids.join(','))) {
      setSetup(current = base)
      setSaveError(true)
      return
    }
    current = next
    setSetup(next)
    setSaveError(false)
    if (currentAccess.mode === 'local') {
      try {
        localStorage.setItem(storageKey, JSON.stringify(next))
        if (editingUids) publish?.(next.highlightUids)
      } catch {
        setSetup(current = base)
        setSaveError(true)
      }
    } else if (currentAccess.user) {
      const id = currentAccess.user.id
      pendingBase ??= base
      for (const key of Object.keys(change)) dirty.add(key)
      if (editingUids) {
        uidRevision++
        uidEdit = { previous: uidEdit?.previous ?? base.highlightUids, publish }
      }
      window.clearTimeout(queued)
      pendingSave = () => {
        window.clearTimeout(queued)
        pendingSave = undefined
        if (account !== id || !dirty.size || !pendingBase) return
        const before = pendingBase
        const saving = current
        const edit = uidEdit
        const revision = uidRevision
        const owner = generation
        const fields = [...dirty].filter(key => key !== 'highlightUids')
        const previousRooms = Object.fromEntries(perRoomFields
          .filter(key => dirty.has(key)).map(key => [key, before[key]]))
        dirty.clear()
        uidEdit = undefined
        pendingBase = undefined
        // Keep UID compare-and-set independent of the other edits in this
        // debounce window. A stale list must not discard a valid slider edit.
        writes = writes.then(async () => {
          async function put(changedFields: string[], extra: object) {
            const body = JSON.stringify({ ...saving, changedFields, ...extra })
            return fetch(`${liveApi}setup`, { method: 'PUT', keepalive: new TextEncoder().encode(body).length < 60_000,
              headers: { 'Content-Type': 'application/json', 'X-DD-Account': id }, body })
          }
          if (owner !== generation) return
          if (fields.length) {
            const settings = await put(fields, { previousRooms })
            if (owner !== generation) return
            if (!settings.ok) setSaveError(true)
          }
          if (!edit) return
          const response = await put(['highlightUids'], { previousHighlightUids: edit.previous })
          if (owner !== generation) return
          if (!response.ok) {
            const result = response.status === 409 ? await response.json() : undefined
            if (owner !== generation) return
            if (revision === uidRevision && result?.user?.id === id && result.setup) {
              setSetup(current = { ...current, highlightUids: parseSetup(result.setup).highlightUids })
            }
            setSaveError(true)
          } else if (revision === uidRevision) {
            edit.publish?.(saving.highlightUids)
          }
        }).catch(() => { if (owner === generation) setSaveError(true) })
      }
      queued = window.setTimeout(pendingSave, 300)
    }
  }
  // The editing window already saves the list. Echoing its message as an
  // update here could overwrite newer options with this window's old setup.
  function receiveHighlightUids(highlightUids: string[]) {
    if (uidEdit || current.highlightUids.join(',') === highlightUids.join(',')
      || !canReplaceHighlightUids(current.highlightUids, highlightUids)) return
    uidRevision++
    current = { ...current, highlightUids }
    setSetup(current)
  }

  return { setup, access, update, receiveHighlightUids, saveError }
}

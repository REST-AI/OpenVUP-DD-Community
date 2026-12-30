import { createEffect, createMemo, createSignal } from 'solid-js'

// Keep the last rendered value for the short visual exit only. Requests, focus
// and outside-press listeners still follow the owner's logical open state.
export function createPanelContent<T>(read: () => T | undefined) {
  const current = createMemo(read)
  const [retained, setRetained] = createSignal<{ value: T }>()
  createEffect(current, (next, previous) => {
    if (next !== undefined) {
      setRetained({ value: next })
      return
    }
    if (previous === undefined) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const clear = () => setRetained(undefined)
    if (reduced.matches) return void clear()
    const timer = window.setTimeout(clear, 150) // 130 ms exit + one paint
    reduced.addEventListener('change', clear)
    return () => {
      window.clearTimeout(timer)
      reduced.removeEventListener('change', clear)
    }
  })
  const value = () => current() === undefined ? retained()?.value : current()
  const shown = () => value() !== undefined
  const leaving = () => current() === undefined
  const phase = () => leaving() ? 'closing' : 'open'
  return { value, shown, leaving, phase }
}

export function createPanelPresence(open: () => boolean) {
  return createPanelContent(() => open() ? true : undefined)
}

// A fresh key on rapid reopen prevents a dismissed form from reappearing.
export function createDialogSession(open: () => boolean) {
  return createPanelContent(() => open() ? {} : undefined).value
}

// Keep the presentation, never the underlying draft or request, until this
// session unmounts. An open dialog always reads live state (including resets).
export function createDialogView<T>(open: () => boolean, read: () => T) {
  const session = createDialogSession(open)
  const view = createMemo<T | undefined>(previous => open() ? read() : session() ? previous : undefined)
  return { session, view }
}

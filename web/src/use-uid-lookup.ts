import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'
import type { DDUidFootprint } from './dd-events.ts'
import type { UidBank } from './use-uid-bank.ts'

// Bind all result states to the request itself. The render that first sees a
// different user or UID must not expose any part of the previous response.
export function useUidLookup(
  bank: UidBank,
  uid: Accessor<string | undefined>,
  load: (uid: string, signal: AbortSignal) => Promise<DDUidFootprint | undefined>,
  debounce = 0,
) {
  const [revision, setRevision] = createSignal(0)
  const request = createMemo(() => ({ uid: uid(), owner: bank.owner(), revision: revision() }))
  type Result = { request: ReturnType<typeof request>; footprint?: DDUidFootprint; failed?: true }
  const [result, setResult] = createSignal<Result>()
  const current = createMemo(() => result()?.request === request() ? result() : undefined)
  createEffect(request, key => {
    setResult(undefined)
    const id = key.uid
    if (!id || !key.owner) return
    const controller = new AbortController()
    const run = async () => {
      try {
        const footprint = await load(id, controller.signal)
        if (controller.signal.aborted || request() !== key) return
        if (footprint && footprint.uid !== id) throw Error('UID 不匹配')
        if (footprint) bank.rememberFootprint(footprint)
        setResult({ request: key, footprint })
      } catch {
        if (!controller.signal.aborted && request() === key) setResult({ request: key, failed: true })
      }
    }
    const timer = debounce ? window.setTimeout(run, debounce) : undefined
    if (!debounce) void run()
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  })
  return {
    request,
    footprint: () => current()?.footprint,
    loading: () => Boolean(request().uid && request().owner && !current()),
    failed: () => Boolean(current()?.failed),
    empty: () => Boolean(current() && !current()?.footprint && !current()?.failed),
    refresh: () => setRevision(n => n + 1),
  }
}

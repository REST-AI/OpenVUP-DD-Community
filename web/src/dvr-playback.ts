import type { FragLoadedData } from 'hls.js'

export type DvrSettings = { maxSources: number; budgetGiB: number }
export type DvrAdmission = {
  selected: string[]
  cooling: string[]
  health: Record<string, 'failed' | 'fallback' | 'shared' | 'direct'>
}
const storageKey = 'openvup-dd:dvr:v1'
export function readDvrSettings(): DvrSettings {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? '{}')
    if (
      [4, 8, 16].includes(value.maxSources) &&
      Number.isInteger(value.budgetGiB) &&
      value.budgetGiB >= 1 &&
      value.budgetGiB <= 128
    ) {
      return { maxSources: value.maxSources, budgetGiB: value.budgetGiB }
    }
  } catch {
    /* Storage may be disabled. */
  }
  return { maxSources: 4, budgetGiB: 8 }
}

export function saveDvrSettings(settings: DvrSettings) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(settings))
  } catch {
    /* Session only. */
  }
}

let selected = new Set<string>()
export function admitPlayback(rooms: string[]) {
  selected = new Set(rooms)
}

export async function syncDvr(settings: DvrSettings, priority: string[], signal: AbortSignal) {
  try {
    const response = await fetch('/api/dd/dvr/policy', {
      method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...settings, priority }),
    })
    if (!response.ok) return
    const result = (await response.json()) as DvrAdmission
    if (Array.isArray(result.selected) && Array.isArray(result.cooling) && result.health) return result
  } catch {
    /* Legacy gateways can still serve clips. */
  }
}

// One bounded, non-blocking tap per player. Copy before HLS transfers the buffer
// to its transmuxer. Never send a manifest, cookie, URL or decryption key.
export function playbackTap(room: string) {
  let stream = ''
  let seq = 0
  let last = -1
  let variant = ''
  let init: ArrayBuffer | undefined
  let pending = 0
  let blocked = 0
  let tail = Promise.resolve()
  const ctrl = new AbortController()
  function push({ part, frag, payload }: FragLoadedData) {
    if (frag.type !== 'main' || part || frag.encrypted || frag.stats.aborted || !payload.byteLength) return
    if (frag.sn === 'initSegment') {
      init = payload.byteLength <= 1024 * 1024 ? payload.slice(0) : undefined
      stream = ''
      return
    }
    if (!selected.has(room) || Date.now() < blocked || ctrl.signal.aborted) {
      stream = ''
      return
    }
    if (pending >= 2 || payload.byteLength > 11 * 1024 * 1024) {
      stream = ''
      return
    }
    const key = frag.level + '-' + frag.cc
    if (stream && variant === key && last === frag.sn) return
    if (!stream || variant !== key || last + 1 !== frag.sn) {
      stream = crypto.randomUUID().replaceAll('-', '')
      variant = key
      seq = 0
    }
    last = frag.sn
    const header = frag.initSegment && seq === 0 ? (frag.initSegment.data ?? init) : undefined
    const body = new Blob(header ? [header, payload] : [payload], { type: 'application/octet-stream' })
    const id = stream
    const path = '/api/dd/dvr/fragment/' + room + '/' + id + '/' + seq++
    pending++
    tail = tail
      .then(async () => {
        if (id !== stream || ctrl.signal.aborted) return
        const res = await fetch(path, {
          method: 'POST',
          body,
          signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(6000)]),
        })
        if (!res.ok && id === stream) {
          stream = ''
          blocked = Date.now() + (res.status === 503 ? 60_000 : 5000)
        }
      })
      .catch(() => {
        if (id === stream) {
          stream = ''
          blocked = Date.now() + 5000
        }
      })
      .finally(() => {
        pending--
      })
  }
  return { push, close: () => ctrl.abort() }
}

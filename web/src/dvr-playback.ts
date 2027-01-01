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
  let init: { frag: FragLoadedData['frag']; bytes: ArrayBuffer } | undefined
  let early: FragLoadedData | undefined
  type Batch = { id: string; seq: number; body: Blob; count: number }
  let queued: Batch | undefined
  let uploading = false
  let blocked = 0
  const ctrl = new AbortController()
  const mime = { type: 'application/octet-stream' }
  async function upload(batch: Batch) {
    uploading = true
    try {
      const res = await fetch('/api/dd/dvr/fragment/' + room + '/' + batch.id + '/' + batch.seq, {
        method: 'POST',
        body: batch.body,
        signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(6000)]),
      })
      if (!res.ok && batch.id === stream) {
        stream = ''
        blocked = Date.now() + (res.status === 503 ? 60_000 : 5000)
      }
    } catch {
      if (batch.id === stream) {
        stream = ''
        blocked = Date.now() + 5000
      }
    } finally {
      uploading = false
      const next = queued
      queued = undefined
      if (next && next.id === stream && !ctrl.signal.aborted) void upload(next)
    }
  }

  function push({ part, frag, payload }: FragLoadedData) {
    if (frag.type !== 'main' || part || frag.encrypted || frag.stats.aborted || !payload.byteLength) return
    if (frag.sn === 'initSegment') {
      if (early && early.frag.initSegment !== frag) return
      init = payload.byteLength <= 1024 * 1024 ? { frag, bytes: payload.slice(0) } : undefined
      const first = early
      early = undefined
      stream = ''
      if (first && init) push(first)
      return
    }
    early = undefined
    if (!selected.has(room) || Date.now() < blocked || ctrl.signal.aborted) {
      stream = ''
      return
    }
    // MSE can re-fetch a whole dependency chain after a buffer eviction.
    // Replaying those bytes into FFmpeg would replace the running recorder.
    const key = frag.level + '-' + frag.cc
    if (stream && variant === key && frag.sn <= last) return
    if (payload.byteLength > 11 * 1024 * 1024) {
      stream = ''
      return
    }
    let header
    if (!stream || variant !== key || last + 1 !== frag.sn) {
      // The init and first media requests run in parallel. A media-first
      // response must survive transfer to the HLS worker until its own
      // init arrives. Never prefix it with a previous rendition's header.
      const map = frag.initSegment
      if (map) {
        header = map === init?.frag ? init.bytes : map.data
        if (!header?.byteLength || header.byteLength > 1024 * 1024) {
          stream = ''
          queued = undefined
          if (!header) early = { frag, part, payload: payload.slice(0), networkDetails: null }
          return
        }
      }
      stream = crypto.randomUUID().replaceAll('-', '')
      variant = key
      seq = 0
    }
    last = frag.sn
    // Keep one POST in flight and one queued. The pipe consumes a byte
    // stream, so consecutive startup fragments can share the queued POST.
    // Bound both bytes (gateway limit) and the number of Blob parts.
    if (queued?.id === stream) {
      if (queued.count >= 12 || queued.body.size + payload.byteLength > 12 * 1024 * 1024) {
        stream = ''
        return
      }
      queued.body = new Blob([queued.body, payload], mime)
      queued.count++
      return
    }
    const body = new Blob(header ? [header, payload] : [payload], mime)
    const batch = { id: stream, seq: seq++, body, count: 1 }
    if (uploading) queued = batch
    else void upload(batch)
  }
  function close() {
    ctrl.abort()
    early = undefined
    queued = undefined
    init = undefined
  }
  return { push, close }
}

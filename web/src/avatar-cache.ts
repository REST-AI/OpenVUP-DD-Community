import { emoteUrl, liveApi, roomIdPattern } from './live-danmaku.ts'

export const maxAvatarBatchSize = 32
export const maxAvatarCacheEntries = 1024
const avatarFetchTimeoutMs = 8000

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type AvatarCacheOptions = {
  fetchImpl?: FetchLike
  timeoutMs?: number
  maxBatchSize?: number
  maxEntries?: number
}

type InFlightBatch = {
  ids: string[]
  controller: AbortController
  aborted: boolean
  abortCheckScheduled: boolean
}

export class AvatarCache {
  private readonly fetchImpl: FetchLike
  private readonly timeoutMs: number
  private readonly maxBatchSize: number
  private readonly maxEntries: number

  private readonly resolved = new Map<string, string>()
  private readonly interestCount = new Map<string, number>()
  private readonly inFlight = new Map<string, InFlightBatch>()
  private readonly listeners = new Set<() => void>()

  constructor(options: AvatarCacheOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.timeoutMs = options.timeoutMs ?? avatarFetchTimeoutMs
    this.maxBatchSize = Math.max(1, Math.min(maxAvatarBatchSize, options.maxBatchSize ?? maxAvatarBatchSize))
    this.maxEntries = Math.max(1, options.maxEntries ?? maxAvatarCacheEntries)
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitChange() {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        /* Keep cache updates isolated from listener failures. */
      }
    }
  }

  read(roomId: string, direct?: string): string | undefined {
    if (direct) {
      const valid = emoteUrl(direct)
      if (valid) return valid
    }
    return this.resolved.get(roomId)
  }

  private setResolved(id: string, url: string): boolean {
    if (this.resolved.get(id) === url) return false
    if (!this.resolved.has(id) && this.resolved.size >= this.maxEntries) {
      const oldestKey = this.resolved.keys().next().value
      if (oldestKey !== undefined) {
        this.resolved.delete(oldestKey)
      }
    }
    this.resolved.set(id, url)
    return true
  }

  prime(entries: readonly { id: string; avatar?: string }[]): boolean {
    let changed = false
    for (const entry of entries) {
      if (!entry.avatar || !roomIdPattern.test(entry.id)) continue
      const valid = emoteUrl(entry.avatar)
      if (!valid) continue
      if (this.setResolved(entry.id, valid)) {
        changed = true
      }
    }
    if (changed) this.emitChange()
    return changed
  }

  subscribe(rawIds: readonly string[]): () => void {
    const ids: string[] = []
    const seen = new Set<string>()
    for (const id of rawIds) {
      if (!roomIdPattern.test(id) || seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
    if (!ids.length) return () => {}

    for (const id of ids) {
      this.interestCount.set(id, (this.interestCount.get(id) ?? 0) + 1)
    }
    this.ensureFetching(ids)

    let active = true
    return () => {
      if (!active) return
      active = false
      const affected = new Set<InFlightBatch>()
      for (const id of ids) {
        const nextCount = (this.interestCount.get(id) ?? 0) - 1
        if (nextCount <= 0) this.interestCount.delete(id)
        else this.interestCount.set(id, nextCount)
        const batch = this.inFlight.get(id)
        if (batch) affected.add(batch)
      }
      for (const batch of affected) {
        this.scheduleAbortCheck(batch)
      }
    }
  }

  private scheduleAbortCheck(batch: InFlightBatch) {
    if (batch.aborted || batch.abortCheckScheduled) return
    batch.abortCheckScheduled = true
    queueMicrotask(() => {
      batch.abortCheckScheduled = false
      if (batch.aborted) return
      const stillWanted = batch.ids.some(id => (this.interestCount.get(id) ?? 0) > 0)
      if (stillWanted) return
      batch.aborted = true
      for (const id of batch.ids) {
        if (this.inFlight.get(id) === batch) {
          this.inFlight.delete(id)
        }
      }
      batch.controller.abort()
    })
  }

  private ensureFetching(ids: readonly string[]) {
    const missing: string[] = []
    for (const id of ids) {
      if (this.resolved.has(id) || this.inFlight.has(id)) continue
      missing.push(id)
    }
    for (let offset = 0; offset < missing.length; offset += this.maxBatchSize) {
      this.startBatch(missing.slice(offset, offset + this.maxBatchSize))
    }
  }

  private startBatch(chunk: string[]) {
    if (!chunk.length) return
    const batch: InFlightBatch = {
      ids: chunk,
      controller: new AbortController(),
      aborted: false,
      abortCheckScheduled: false,
    }
    for (const id of chunk) {
      this.inFlight.set(id, batch)
    }
    const query = new URLSearchParams({ rooms: chunk.join(',') })
    const signal = AbortSignal.any([batch.controller.signal, AbortSignal.timeout(this.timeoutMs)])
    void this.fetchImpl(`${liveApi}avatars?${query}`, { signal })
      .then(async response => {
        if (batch.aborted || batch.controller.signal.aborted || !response.ok) return
        let body: unknown
        try {
          body = await response.json()
        } catch {
          return
        }
        if (batch.aborted || batch.controller.signal.aborted) return
        if (!body || typeof body !== 'object' || Array.isArray(body)) return
        const avatars = (body as { avatars?: unknown }).avatars
        if (!avatars || typeof avatars !== 'object' || Array.isArray(avatars)) return

        const map = avatars as Record<string, unknown>
        let changed = false
        for (const id of chunk) {
          const valid = emoteUrl(map[id])
          if (valid && this.setResolved(id, valid)) {
            changed = true
          }
        }
        if (changed) this.emitChange()
      })
      .catch(() => {
        // Never negative-cache transient network failures, timeouts, or aborts.
      })
      .finally(() => {
        for (const id of chunk) {
          if (this.inFlight.get(id) === batch) {
            this.inFlight.delete(id)
          }
        }
        if (batch.aborted) {
          const reNeeded = chunk.filter(id => (this.interestCount.get(id) ?? 0) > 0)
          if (reNeeded.length) this.ensureFetching(reNeeded)
        }
      })
  }

}

export const defaultAvatarCache = new AvatarCache()

export function primeAnchorAvatars(entries: readonly { id: string; avatar?: string }[]): void {
  defaultAvatarCache.prime(entries)
}

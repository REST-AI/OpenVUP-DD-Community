import { roomIdPattern } from '../src/live-danmaku.ts'

export type Policy = { maxSources: number; budgetGiB: number; priority: string[] }
export type Health = 'failed' | 'shared' | 'direct' | 'fallback'
export type Renew = (room: string, avoidHost: string) => Promise<string | undefined>

export function parsePolicy(body: Record<string, unknown>): Policy | undefined {
  const { maxSources, budgetGiB, priority } = body
  if (
    typeof maxSources !== 'number' ||
    ![4, 8, 16].includes(maxSources) ||
    typeof budgetGiB !== 'number' ||
    !Number.isInteger(budgetGiB) ||
    budgetGiB < 1 ||
    budgetGiB > 128 ||
    !Array.isArray(priority) ||
    priority.length > 32 ||
    priority.some((id) => typeof id !== 'string' || !roomIdPattern.test(id))
  )
    return
  return { maxSources, budgetGiB, priority: [...new Set<string>(priority)] }
}

export function validPlayback(url: string) {
  try {
    const u = new URL(url)
    return (
      url.length < 16384 &&
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      /(^|\.)(bilivideo\.(cn|com)|hdslb\.com)$/.test(u.hostname)
    )
  } catch {
    return false
  }
}

export class DvrScheduler {
  policy: Policy = { maxSources: 4, budgetGiB: 8, priority: [] }
  private failures = new Map<string, number>()
  private retryAt = new Map<string, number>()
  private state = new Map<string, Health>()
  selected = new Set<string>()

  select(watching: Iterable<string>, eligible: (id: string) => boolean, reserved: number, now = Date.now()) {
    const seen = new Set(watching)
    for (const id of this.state.keys()) {
      if (!seen.has(id) || !eligible(id)) this.reset(id)
    }
    const next = new Set<string>()
    // Preserve healthy recordings when a background room comes out of cooldown.
    for (const id of [...this.policy.priority, ...this.selected, ...seen]) {
      if (next.size + reserved >= this.policy.maxSources) break
      if (!seen.has(id) || !eligible(id) || (this.retryAt.get(id) ?? 0) > now) continue
      if (this.retryAt.has(id)) this.reset(id)
      next.add(id)
    }
    for (const id of this.selected) if (!next.has(id) && !this.retryAt.has(id)) this.reset(id)
    this.selected = next
    return [...next]
  }

  private reset(id: string) {
    this.state.delete(id)
    this.failures.delete(id)
    this.retryAt.delete(id)
  }

  report(id: string, event: Health, now = Date.now()) {
    if (!this.selected.has(id)) return
    this.state.set(id, event)
    if (event === 'shared' || event === 'direct') this.failures.delete(id)
    if (event !== 'failed') return
    const count = (this.failures.get(id) ?? 0) + 1
    this.failures.set(id, count)
    if (count >= 3) this.retryAt.set(id, now + 90_000)
  }

  snapshot() {
    return {
      selected: [...this.selected],
      cooling: [...this.retryAt].filter(([, until]) => until > Date.now()).map(([id]) => id),
      health: Object.fromEntries([...this.state].filter(([id]) => this.selected.has(id))),
    }
  }
}

import { createEffect, createMemo, untrack, type Accessor } from 'solid-js'
import { liveApi, type LiveChannel } from './live-danmaku.ts'
import { initialLookupStates, type AutoJoinStatus } from './auto-join.ts'

async function readStates(ids: string[], signal: AbortSignal) {
  const states: AutoJoinStatus = {}
  for (let offset = 0; offset < ids.length && !signal.aborted; offset += 32) {
    const query = new URLSearchParams({ rooms: ids.slice(offset, offset + 32).join(',') })
    try {
      const response = await fetch(`${liveApi}statuses?${query}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) })
      if (response.ok) Object.assign(states, (await response.json()).states)
    } catch { /* A failed read leaves the corresponding rooms unknown. */ }
  }
  return states
}

export function useAutoJoin<Wall>(
  account: Accessor<string | undefined>,
  watchKey: Accessor<string>,
  paused: Accessor<boolean>,
  options: {
    beginPoll: () => ReadonlySet<string>
    liveHints: () => ReadonlySet<string>
    candidates: (ids: string[], status: AutoJoinStatus, wall: Wall) => string[]
    channels: (ids: string[], signal: AbortSignal) => Promise<LiveChannel[]>
    update: (ids: string[], status: AutoJoinStatus, channels: LiveChannel[]) => Wall
    resolve?: (channel: LiveChannel, signal: AbortSignal) => Promise<LiveChannel>
  },
) {
  const currentAccount = createMemo(() => account())
  const currentWatchKey = createMemo(() => watchKey())
  const isPaused = createMemo(() => paused())
  const current = (owner: string, key: string) =>
    untrack(() => !paused() && account() === owner && watchKey() === key)

  createEffect(
    () => ({ owner: currentAccount(), key: currentWatchKey(), paused: isPaused() }),
    ({ owner, key, paused: effectPaused }) => {
      if (!owner || effectPaused) return
      const activeOwner = owner
      const ids = key ? key.split(',') : []
      if (!ids.length) { options.update([], {}, []); return }
      const lifetime = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let running = false
      let firstPoll = true
      async function refresh() {
        if (running || lifetime.signal.aborted) return
        running = true
        clearTimeout(timer)
        try {
          // A mounted player may confirm an end during any of the reads below.
          // Only a fresh status poll may consider that ID for admission again.
          const ended = options.beginPoll()
          const observed = await readStates(ids, lifetime.signal)
          if (lifetime.signal.aborted || !current(activeOwner, key)) return
          const wall = options.update(ids, observed, [])
          const status = firstPoll ? initialLookupStates(ids, observed, options.liveHints()) : observed
          firstPoll = false
          const joining = options.candidates(ids, status, wall)
          for (let offset = 0; offset < joining.length && !lifetime.signal.aborted; offset += 16) {
            try {
              const batch = joining.slice(offset, offset + 16).filter(id => !ended.has(id))
              if (!batch.length) continue
              const ready = (await options.channels(batch, lifetime.signal)).filter(channel => !ended.has(channel.id))
              const resolve = options.resolve
              const needsPlayback = (channel: LiveChannel) => Boolean(resolve && channel.live !== false && !channel.playback)
              // Publish channels that already have a URL first so a slow missing CDN doesn't delay them.
              if (!lifetime.signal.aborted && current(activeOwner, key)) options.update(ids, status, ready.filter(channel => !needsPlayback(channel)))
              if (!resolve) continue
              for (const channel of ready.filter(needsPlayback)) {
                if (lifetime.signal.aborted || !current(activeOwner, key)) break
                if (ended.has(channel.id)) continue
                const resolved = await resolve(channel, lifetime.signal).catch(() => channel)
                if (ended.has(channel.id)) continue
                if ((resolved.playback || resolved.live === false) && !lifetime.signal.aborted && current(activeOwner, key)) {
                  options.update(ids, status, [resolved])
                }
              }
            } catch { /* A candidate without a usable stream can be retried on the next read. */ }
          }
        } finally {
          running = false
          if (!lifetime.signal.aborted) timer = setTimeout(refresh, 15_000)
        }
      }
      const foreground = () => { if (!document.hidden) void refresh() }
      document.addEventListener('visibilitychange', foreground)
      void refresh()
      return () => {
        lifetime.abort()
        clearTimeout(timer)
        document.removeEventListener('visibilitychange', foreground)
      }
    },
  )
}

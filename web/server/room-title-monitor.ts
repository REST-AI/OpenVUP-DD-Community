import { anchorActivity, readRoomTitle, type RoomApiRead } from './bilibili.ts'
import type { createDDEventEngine } from './dd-event-engine.ts'

type Engine = ReturnType<typeof createDDEventEngine>
type Watch = { listeners: Set<() => void>; previousCandidate?: string }

// One timer per engine, independent of how many windows watch the same room.
// The desktop account reader supports up to 30 UIDs per status query.
export function createRoomTitleMonitor(engine: Engine, owners: ReadonlyMap<string, string>,
  read?: RoomApiRead, interval = 30_000) {
  const active = new Map<string, Watch>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false

  function schedule() {
    if (running || timer || !active.size) return
    timer = setTimeout(poll, interval)
    timer.unref()
  }

  async function poll() {
    timer = undefined
    running = true
    try {
      const pending = [...active].map(([id, entry]) => {
        const before = engine.roomTitle(id)
        const uid = owners.get(id)
        function accept(raw: unknown) {
          if (active.get(id) !== entry || engine.roomTitle(id) !== before || typeof raw !== 'string') return
          const title = raw.trim().slice(0, 120)
          if (!title || title === before) {
            entry.previousCandidate = undefined
            return
          }
          if (!before) {
            engine.seedRoomTitle(id, title)
            for (const notify of entry.listeners) notify()
            return
          }
          // A cached status response can lag a push. Require confirmation only
          // when a poll would immediately revert the last observed change.
          const last = engine.getRoomStats(id).recentTitleChanges?.[0]
          if (title === last?.titleChange?.previous && entry.previousCandidate !== title) {
            entry.previousCandidate = title
            return
          }
          entry.previousCandidate = undefined
          engine.updateRoomTitle(id, title, 'poll')
        }
        return { id, uid, accept }
      })
      const known = pending.filter(room => room.uid)
      const missing = pending.filter(room => !room.uid)
      for (let i = 0; i < known.length && active.size; i += 30) {
        const batch = known.slice(i, i + 30)
        const rows = await anchorActivity(batch.map(room => room.uid!), AbortSignal.timeout(10_000), read).catch(() => null)
        for (const room of batch) {
          const row = rows?.[room.uid!]
          if (row?.live_status === 1 && String(row.room_id ?? row.roomid) === room.id) room.accept(row.title)
        }
      }
      for (let i = 0; i < missing.length && active.size; i += 3) {
        await Promise.all(missing.slice(i, i + 3).map(async room => {
          if (!active.has(room.id)) return
          const title = await readRoomTitle(room.id, AbortSignal.timeout(8000), read).catch(() => undefined)
          room.accept(title)
        }))
      }
    } finally {
      running = false
      schedule()
    }
  }

  function watch(ids: string[], signal: AbortSignal, baseline: (id: string) => void) {
    if (signal.aborted) return
    const remove = ids.map(id => {
      const entry = active.get(id) ?? { listeners: new Set<() => void>() }
      active.set(id, entry)
      const notify = () => baseline(id)
      entry.listeners.add(notify)
      return () => {
        entry.listeners.delete(notify)
        if (!entry.listeners.size) active.delete(id)
      }
    })
    signal.addEventListener('abort', () => {
      for (const release of remove) release()
      if (!active.size) {
        clearTimeout(timer)
        timer = undefined
      }
    }, { once: true })
    schedule()
  }

  return { watch, watching: (id: string) => active.has(id) }
}

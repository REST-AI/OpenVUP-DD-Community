type State = boolean | null
type Change = { roomId: string; live: boolean; observedAt: number }
type Entry = { state: State; due: number; listeners: Set<(change: Change) => void> }

export function createRoomStatusMonitor(read: (id: string) => Promise<State>, interval = 15_000) {
  const rooms = new Map<string, Entry>()
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function schedule() {
    clearTimeout(timer)
    if (running || !rooms.size) return
    let next = Infinity
    for (const room of rooms.values()) next = Math.min(next, room.due)
    timer = setTimeout(poll, Math.max(0, next - Date.now()))
    timer.unref()
  }

  async function poll() {
    running = true
    try {
      const now = Date.now()
      const due = [...rooms.entries()].filter(([, room]) => room.due <= now)
      for (let offset = 0; offset < due.length; offset += 8) {
        await Promise.all(due.slice(offset, offset + 8).map(async ([roomId, room]) => {
          if (rooms.get(roomId) !== room) return
          const live = await read(roomId).catch(() => null)
          if (rooms.get(roomId) !== room) return
          const observedAt = Date.now()
          room.due = observedAt + interval
          if (live === null || live === room.state) return
          room.state = live
          for (const listener of room.listeners) listener({ roomId, live, observedAt })
        }))
      }
    } finally {
      running = false
      schedule()
    }
  }

  return (ids: string[], notify: (change: Change) => void, signal: AbortSignal) => {
    if (signal.aborted) return {}
    const snapshot: Record<string, State> = {}
    for (const id of ids) {
      const room: Entry = rooms.get(id) ?? { state: null, due: 0, listeners: new Set() }
      room.listeners.add(notify)
      rooms.set(id, room)
      snapshot[id] = room.state
    }
    signal.addEventListener('abort', () => {
      for (const id of ids) {
        const room = rooms.get(id)
        room?.listeners.delete(notify)
        if (!room?.listeners.size) rooms.delete(id)
      }
      schedule()
    }, { once: true })
    schedule()
    return snapshot
  }
}

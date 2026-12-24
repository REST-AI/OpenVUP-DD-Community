export type DecodedEvent = [op: number, payload: unknown, wireJSON?: string]
// false selects viewer events, true selects the registered catalog, and 'all' also includes new commands.
export type ArchiveMode = boolean | 'all'
export type NativeDecode = (frames: Buffer[], archive: ArchiveMode) => Promise<DecodedEvent[]>

type ReaderOptions = {
  native?: NativeDecode
  decodeLocal: (frame: Buffer, archive: ArchiveMode) => DecodedEvent[]
  consume: (events: DecodedEvent[]) => void
  active: () => boolean
  archive: () => ArchiveMode
  overflow: () => void
}

// One in-flight batch per socket keeps arrival order through native-worker errors and reconnects.
export function createFrameReader(options: ReaderOptions) {
  let waiting: Buffer[] = [], waitingBytes = 0, busy = false
  let onEnd: (() => void) | undefined
  function local(frames: Buffer[], archive: ArchiveMode) {
    for (const frame of frames) {
      if (!options.active()) break
      let events: DecodedEvent[]
      try { events = options.decodeLocal(frame, archive) } catch { continue }
      options.consume(events)
    }
  }
  async function drain() {
    busy = true
    try {
      while (waiting.length && options.active()) {
        const frames = waiting
        waiting = []; waitingBytes = 0
        const archive = options.archive()
        let events: DecodedEvent[]
        try { events = await options.native!(frames, archive) }
        catch { local(frames, archive); continue }
        if (options.active()) options.consume(events)
      }
    } finally {
      busy = false
      waiting = []; waitingBytes = 0
      if (options.active()) onEnd?.()
    }
  }
  return {
    push(frame: Buffer) {
      if (!options.active() || onEnd) return
      if (!options.native) return local([frame], options.archive())
      if (frame.length > 2 * 1024 * 1024 || waiting.length >= 128 || waitingBytes + frame.length > 2 * 1024 * 1024) {
        options.overflow()
        return
      }
      waiting.push(frame); waitingBytes += frame.length
      if (!busy) void drain()
    },
    end(then: () => void) {
      if (onEnd) return
      onEnd = then
      if (!busy && options.active()) then()
    },
  }
}

type Sample = { value: number; at: number }
const windowMs = 10_000

export function createRollingPopularity(now = Date.now) {
  const rooms = new Map<string, Sample[]>()

  function current(id: string, time: number) {
    const samples = rooms.get(id) ?? []
    while (samples[0] && time - samples[0].at >= windowMs) samples.shift()
    if (!samples.length) rooms.delete(id)
    return samples
  }

  return {
    record(id: string, live: boolean | null, value: number | null) {
      if (live === false) rooms.delete(id)
      if (live !== true || value === null || !Number.isSafeInteger(value) || value < 0) return
      const at = now()
      const samples = current(id, at)
      while (samples.at(-1) && samples.at(-1)!.value <= value) samples.pop()
      samples.push({ value, at })
      rooms.delete(id)
      rooms.set(id, samples)
      if (rooms.size > 4096) rooms.delete(rooms.keys().next().value!)
    },
    peak(id: string) { return current(id, now())[0]?.value ?? null },
  }
}

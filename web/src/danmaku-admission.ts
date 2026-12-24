// Numeric room keys 0–31, plus bit 5 for an own message or a Super Chat.
const priority = 32
const maxItems = 4096
type Kernel = {
  memory: WebAssembly.Memory
  entries(): number
  kept(): number
  select_recent(length: number, capacity: number): void
}
export type SelectRecent = (rooms: Uint8Array, capacity: number) => Uint8Array

export const selectRecentJS: SelectRecent = (rooms, capacity) => {
  const kept = new Uint8Array(rooms.length)
  const counts = new Uint32Array(priority)
  for (let i = rooms.length - 1; i >= 0; i--) {
    if (rooms[i] & priority) {
      if (capacity > 0) { kept[i] = 1; capacity-- }
    } else counts[rooms[i]]++
  }
  // Reserve an equal share for every active room, then give the remaining
  // places to the newest messages. This matches the binary kernel exactly.
  let low = 0, high = capacity
  while (low < high) {
    const quota = (low + high + 1) >>> 1
    let used = 0
    for (const count of counts) used += Math.min(quota, count)
    if (used <= capacity) low = quota
    else high = quota - 1
  }
  for (const count of counts) capacity -= Math.min(low, count)
  counts.fill(0)
  for (let i = rooms.length - 1; i >= 0; i--) {
    const room = rooms[i]
    if (room & priority) continue
    if (counts[room] < low) {
      counts[room]++
      kept[i] = 1
    } else if (counts[room] === low && capacity > 0) {
      counts[room]++
      capacity--
      kept[i] = 1
    }
  }
  return kept
}

export function wasmSelector(instance: WebAssembly.Instance): SelectRecent {
  const api = instance.exports as unknown as Kernel
  const input = new Uint8Array(api.memory.buffer, api.entries(), maxItems)
  const output = new Uint8Array(api.memory.buffer, api.kept(), maxItems)
  return (rooms, capacity) => {
    if (rooms.length > maxItems) return selectRecentJS(rooms, capacity)
    input.set(rooms)
    api.select_recent(rooms.length, capacity)
    return output.subarray(0, rooms.length)
  }
}

let selector: SelectRecent | undefined
let loading: Promise<void> | undefined
export function loadAdmissionKernel() {
  return loading ??= (async () => {
    try {
      const url = new URL('./wasm/danmaku-admission.wasm', import.meta.url)
      const response = await fetch(url)
      if (!response.ok) return
      const module = await WebAssembly.instantiate(await response.arrayBuffer())
      selector = wasmSelector(module.instance)
    } catch { /* The same admission policy works without WebAssembly. */ }
  })()
}
export function admissionEngine() { return selector ? 'wasm' : 'js' }
export const selectRecent: SelectRecent = (rooms, capacity) => (selector ?? selectRecentJS)(rooms, capacity)

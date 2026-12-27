import type { LiveChannel } from './live-danmaku.ts'

export type AutoJoinRoom = { id: string; bili?: LiveChannel; autoJoinOrder?: number; restoringPlayback?: boolean }
export type AutoJoinWall<Room extends AutoJoinRoom> = { rooms: Room[]; handled: ReadonlySet<string>; order: number }
export type AutoJoinStatus = Record<string, boolean | null>

// A cached live flag can prompt one fresh lookup, never override a known
// state. Admission still requires live === true and a playable URL below.
export function initialLookupStates(ids: readonly string[], status: AutoJoinStatus, hints: ReadonlySet<string>) {
  const lookup = { ...status }
  for (const id of ids) if (status[id] == null && hints.has(id)) lookup[id] = true
  return lookup
}

export function nextAutoJoinWall<Room extends AutoJoinRoom>(
  wall: AutoJoinWall<Room>, eligible: ReadonlySet<string>, status: AutoJoinStatus, ready: readonly LiveChannel[],
  limits: { rooms: number; bili: number }, createRoom: (channel: LiveChannel, order: number) => Room,
): AutoJoinWall<Room> {
  const handled = new Set(wall.handled)
  for (const id of handled) {
    if (!eligible.has(id) || status[id] === false) handled.delete(id)
  }
  const rooms = wall.rooms.filter(room => room.autoJoinOrder === undefined || !!room.bili
    && eligible.has(room.bili.id) && status[room.bili.id] !== false)
  for (const room of rooms) {
    if (!room.restoringPlayback && room.bili && eligible.has(room.bili.id) && status[room.bili.id] === true) handled.add(room.bili.id)
  }
  let order = wall.order
  for (const channel of ready) {
    const { id } = channel
    if (!eligible.has(id) || status[id] !== true || channel.live !== true || !channel.playback || handled.has(id)) continue
    const existing = rooms.findIndex(room => room.bili?.id === id)
    if (existing >= 0) {
      // A restored manual slot can receive its first working stream even on
      // a full wall. Keep the slot manual and leave rotation order unchanged.
      if (rooms[existing].restoringPlayback) {
        rooms[existing] = { ...createRoom(channel, order), autoJoinOrder: undefined }
      }
      handled.add(id)
      continue
    }
    const liveRooms = rooms.filter(room => room.bili).length
    if (rooms.length >= limits.rooms || liveRooms >= limits.bili) {
      if (rooms.length > limits.rooms || liveRooms > limits.bili) continue
      const oldest = rooms.reduce<number>((index, room, candidate) => {
        if (room.autoJoinOrder === undefined) return index
        const previous = rooms[index]?.autoJoinOrder
        return previous === undefined || room.autoJoinOrder < previous ? candidate : index
      }, -1)
      if (oldest < 0) continue
      rooms[oldest] = createRoom(channel, ++order)
    } else rooms.push(createRoom(channel, ++order))
    handled.add(id)
  }
  if (rooms.length === wall.rooms.length && rooms.every((room, index) => room === wall.rooms[index])
    && handled.size === wall.handled.size && [...handled].every(id => wall.handled.has(id))) return wall
  return { rooms, handled, order }
}

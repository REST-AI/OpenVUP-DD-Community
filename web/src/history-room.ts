import type { LiveRoom } from './live-danmaku.ts'

/** Public channel metadata only. Wall aliases and followings stay on the client. */
export type HistoryRoom = {
  roomId: string
  roomSource?: { name?: string; ownerUid?: string }
}

export function knownRoomName(value: unknown, id: string) {
  if (typeof value !== 'string') return
  const name = value.trim().slice(0, 64)
  if (!name || name === '关注的主播' || name === id) return
  if (/^(?:房|房间|直播间)\s*(\d+)$/.exec(name)?.[1] === id) return
  return name
}

export type FollowedRooms = ReadonlyMap<string, LiveRoom>

export function historyRoomName(
  { roomId, roomSource }: HistoryRoom, live?: LiveRoom, followed?: FollowedRooms,
) {
  const compatible = (room?: LiveRoom) => room?.id === roomId
    && !(roomSource?.ownerUid && room.ownerUid && roomSource.ownerUid !== room.ownerUid)
    ? knownRoomName(room.name, roomId) : undefined
  return compatible(live) ?? knownRoomName(roomSource?.name, roomId)
    ?? compatible(followed?.get(roomId)) ?? `房 ${roomId}`
}

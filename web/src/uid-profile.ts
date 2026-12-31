import type { DDUidFootprint } from './dd-events.ts'
import { knownRoomName } from './history-room.ts'
import { emoteUrl, normalizeBiliUid, type LiveRoom } from './live-danmaku.ts'

export type UidProfile = { uid: string; name?: string; avatar?: string }
export type UidDetails = { profile?: UidProfile; footprint?: DDUidFootprint }
export type LoadUidDetails = (uid: string, signal?: AbortSignal) => Promise<UidDetails>

export function profileName(value: unknown) {
  if (typeof value !== 'string') return
  const name = value.trim().slice(0, 64)
  if (!name || /^(?:UID\s*\d+|暂无昵称|待识别|关注的主播|(?:房|房间|直播间)\s*\d+)$/i.test(name)) return
  return name
}

export function profileAvatar(value: unknown) {
  const url = emoteUrl(value)
  if (!url?.startsWith('https://')) return
  return url.split(/[?#]/, 1)[0]
}

export function hostProfile(room: Pick<LiveRoom, 'id' | 'ownerUid' | 'avatar' | 'ownerName'> & { name?: string }): UidProfile | undefined {
  const uid = normalizeBiliUid(room.ownerUid)
  if (!uid) return
  const name = profileName(knownRoomName(room.ownerName ?? room.name, room.id))
  const avatar = profileAvatar(room.avatar)
  if (name || avatar) return { uid, name, avatar }
}

// A local UID read can identify a host even if they never appeared in the event log.
export function readUidDetails(uid: string, data: UidDetails & { found: boolean }, includeRooms: boolean): UidDetails {
  const fp = data.footprint
  if (data.found !== false && (data.found !== true || fp?.uid !== uid || !Array.isArray(fp.names)
    || !Array.isArray(fp.recentEvents) || fp.recentEvents.some(e => !e || (e.senderUid !== undefined && e.senderUid !== uid))
    || (includeRooms && !Array.isArray(fp.rooms)))) throw new Error('人员轨迹与查询不符')
  const footprint = data.found ? fp : undefined
  if (!data.profile) return { footprint }
  if (data.profile.uid !== uid) {
    if (footprint) return { footprint }
    throw new Error('人员资料与查询不符')
  }
  const name = profileName(data.profile.name)
  const avatar = profileAvatar(data.profile.avatar)
  return { footprint, profile: name || avatar ? { uid, name, avatar } : undefined }
}

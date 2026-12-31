import { profileAvatar } from './uid-profile.ts'
import { tryLocalUuid } from './local-id.ts'
import { normalizeBiliUid, roomIdPattern, type LiveRoom } from './live-danmaku.ts'

export const DD_FOCUS_BUS_NAME = 'openvup-dd:focus-bus'

export type DDFocusBusPayload =
  | { type: 'hello' }
  | {
      type: 'rooms-sync'
      biliRooms: LiveRoom[]
      focusedBiliId?: string
      workspaceMode: 'wall' | 'studio'
      studioBiliId?: string
    }
  | { type: 'focus-request'; biliRoomId: string }
  | { type: 'studio-request'; biliRoomId: string; anchorAt?: number; anchorSeq?: number }
  | { type: 'wall-request' }
  | { type: 'uid-watch-sync'; highlightUids: string[] }

export type DDFocusBusMessage = DDFocusBusPayload & { senderId: string }

export type BroadcastChannelLike = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onmessage: ((event: any) => unknown) | null
  postMessage: (data: unknown) => void
  close: () => void
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function sanitizeRoom(value: unknown): LiveRoom | undefined {
  const rec = asRecord(value)
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!roomIdPattern.test(id)) return undefined
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, 64) : `直播间 ${id}`
  const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 140) : ''
  const ownerUid = normalizeBiliUid(rec.ownerUid)
  const ownerName = typeof rec.ownerName === 'string' ? rec.ownerName.trim().slice(0, 64) : undefined
  const avatar = profileAvatar(rec.avatar)
  return { id, name, title, ...(ownerUid ? { ownerUid } : {}),
    ...(ownerName !== undefined ? { ownerName } : {}), ...(avatar ? { avatar } : {}) }
}

export function parseDDFocusBusMessage(raw: unknown, ownSenderId?: string): DDFocusBusMessage | undefined {
  const rec = asRecord(raw)
  const senderId = typeof rec.senderId === 'string' ? rec.senderId.trim() : ''
  if (!senderId || senderId.length > 64 || senderId === ownSenderId) return undefined
  const type = rec.type

  if (type === 'hello') {
    return { type: 'hello', senderId }
  }

  if (type === 'rooms-sync') {
    if (!Array.isArray(rec.biliRooms)) return undefined
    const biliRooms: LiveRoom[] = []
    const seen = new Set<string>()
    for (const item of rec.biliRooms.slice(0, 32)) {
      const room = sanitizeRoom(item)
      if (room && !seen.has(room.id)) {
        seen.add(room.id)
        biliRooms.push(room)
      }
    }
    const focusedBiliId = typeof rec.focusedBiliId === 'string' && roomIdPattern.test(rec.focusedBiliId)
      ? rec.focusedBiliId
      : undefined
    const studioBiliId = typeof rec.studioBiliId === 'string' && roomIdPattern.test(rec.studioBiliId)
      ? rec.studioBiliId
      : undefined
    const workspaceMode = rec.workspaceMode === 'studio' ? 'studio' : 'wall'
    return {
      type: 'rooms-sync',
      senderId,
      biliRooms,
      workspaceMode,
      ...(focusedBiliId ? { focusedBiliId } : {}),
      ...(studioBiliId ? { studioBiliId } : {}),
    }
  }

  if (type === 'focus-request') {
    const biliRoomId = typeof rec.biliRoomId === 'string' ? rec.biliRoomId.trim() : ''
    if (!roomIdPattern.test(biliRoomId)) return undefined
    return { type: 'focus-request', senderId, biliRoomId }
  }

  if (type === 'studio-request') {
    const biliRoomId = typeof rec.biliRoomId === 'string' ? rec.biliRoomId.trim() : ''
    if (!roomIdPattern.test(biliRoomId)) return undefined
    const anchorAt = typeof rec.anchorAt === 'number' && Number.isFinite(rec.anchorAt) ? rec.anchorAt : undefined
    const anchorSeq = typeof rec.anchorSeq === 'number' && Number.isSafeInteger(rec.anchorSeq) && rec.anchorSeq > 0
      ? rec.anchorSeq
      : undefined
    return {
      type: 'studio-request',
      senderId,
      biliRoomId,
      ...(anchorAt !== undefined ? { anchorAt } : {}),
      ...(anchorSeq !== undefined ? { anchorSeq } : {}),
    }
  }

  if (type === 'wall-request') {
    return { type: 'wall-request', senderId }
  }

  if (type === 'uid-watch-sync') {
    if (!Array.isArray(rec.highlightUids)) return undefined
    const highlightUids: string[] = []
    const seen = new Set<string>()
    // Legacy lists can be larger than the current limit. Never turn a
    // reduction into a truncated replacement in the receiving window.
    for (const item of rec.highlightUids) {
      const uid = normalizeBiliUid(item)
      if (uid && !seen.has(uid)) {
        seen.add(uid)
        highlightUids.push(uid)
      }
    }
    return { type: 'uid-watch-sync', senderId, highlightUids }
  }

  return undefined
}

export function createDDFocusBus(
  onMessage: (message: DDFocusBusMessage) => void,
  channelFactory?: (name: string) => BroadcastChannelLike | undefined,
  scope?: string,
) {
  const senderId = tryLocalUuid() || `dd-${Math.random().toString(36).slice(2)}`

  let channel: BroadcastChannelLike | undefined
  const channelName = scope ? `${DD_FOCUS_BUS_NAME}:${scope}` : DD_FOCUS_BUS_NAME
  try {
    if (channelFactory) {
      channel = channelFactory(channelName)
    } else if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(channelName)
    }
  } catch {
    channel = undefined
  }

  if (channel) {
    channel.onmessage = (event: { data?: unknown }) => {
      const parsed = parseDDFocusBusMessage(event?.data, senderId)
      if (parsed) onMessage(parsed)
    }
  }

  return {
    senderId,
    post(payload: DDFocusBusPayload) {
      if (!channel) return
      try {
        channel.postMessage({ ...payload, senderId })
      } catch {
        // Ignore cross-tab serialization or closed channel errors.
      }
    },
    close() {
      if (!channel) return
      try {
        channel.onmessage = null
        channel.close()
      } catch {
        // Ignore cleanup errors.
      }
      channel = undefined
    },
  }
}

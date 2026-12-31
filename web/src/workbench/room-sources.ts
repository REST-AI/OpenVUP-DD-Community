import { tryLocalUuid } from '../local-id.ts'
import type { Room } from '../RoomTile.tsx'
import { liveApi, type LiveChannel, type PlaybackRenewal } from '../live-danmaku.ts'

export const fixtureBase = import.meta.env.VITE_DD_FIXTURE_BASE
  || (import.meta.env.DEV ? 'http://127.0.0.1:8765' : '')
const options = new URLSearchParams(window.location.search)
export const initialSamples = options.get('samples') === '3' ? 3 : options.get('samples') === '32' ? 32 : 16
export const initialDiagnostics = import.meta.env.DEV && options.get('diagnostics') === '1'
const templates = [
  { key: 'studio', name: '录音室' },
  { key: 'stage', name: '舞台现场' },
  { key: 'arcade', name: '游戏实况' },
]

let localRoomSequence = 0

// Samples and direct playlists only need distinct keys within this wall.
// Keep these separate from request, authentication and feedback identifiers.
export function localRoomId() {
  return tryLocalUuid() || `local-room-${++localRoomSequence}`
}

export function fixtures(count: number): Room[] {
  return Array.from({ length: count }, (_, index) => {
    const source = templates[index % templates.length]
    return {
      id: localRoomId(),
      name: source.name + (count > 3 ? ' ' + (index + 1) : ''),
      url: new URL(source.key + '/master.m3u8', fixtureBase.replace(/\/?$/, '/')).href,
      fixture: true,
    }
  })
}

export const roomLimit = 32

export function biliRoom(
  channel: LiveChannel,
  name = channel.name,
  playbackMeta?: { session: string; publicChannel: LiveChannel },
): Room {
  return {
    id: 'bili-' + channel.id,
    name,
    url: channel.playback,
    bili: { ...channel, name, ...(name !== channel.name ? { ownerName: channel.ownerName ?? channel.name } : {}) },
    ...(playbackMeta ? {
      playbackSession: playbackMeta.session,
      publicPlayback: {
        live: playbackMeta.publicChannel.live,
        playback: playbackMeta.publicChannel.playback,
        currentQn: playbackMeta.publicChannel.currentQn,
        qualityOptions: playbackMeta.publicChannel.qualityOptions,
        hasQualityChoices: playbackMeta.publicChannel.hasQualityChoices,
      },
    } : {}),
  }
}

const roomReadMessages = {
  verifying: '正在核对 B 站账号，请稍后再试。',
  expired: 'B 站登录已失效，请重新登录。',
  unavailable: '无法读取 B 站直播间，请稍后再试。',
  empty: '没有查到可接入的直播间。',
}

export class RoomReadError extends Error {
  constructor(readonly reason: keyof typeof roomReadMessages) {
    super(roomReadMessages[reason])
  }
}

export async function readLiveChannels(ids?: string[], signal?: AbortSignal, options?: { allowEmpty?: boolean; renewal?: PlaybackRenewal }) {
  const query = ids?.length ? '?rooms=' + encodeURIComponent(ids.join(',')) : ''
  const renewal = ids?.length === 1 ? options?.renewal : undefined
  const avoid = renewal?.avoidHost ? '&avoidHost=' + encodeURIComponent(renewal.avoidHost) : ''
  const tier = renewal?.qn ? '&renewQn=' + renewal.qn : ''
  const timeout = AbortSignal.timeout(35_000)
  let response: Response
  let body: { rooms?: LiveChannel[]; authMode?: string } | null
  try {
    response = await fetch(liveApi + 'channels' + query + avoid + tier, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    body = await response.json()
  } catch (error) {
    if (signal?.aborted) throw error
    throw new RoomReadError('unavailable')
  }
  if (response.status === 503 && body?.authMode === 'verifying') throw new RoomReadError('verifying')
  if (response.status === 401 && body?.authMode === 'expired') throw new RoomReadError('expired')
  if (!response.ok || !Array.isArray(body?.rooms)) throw new RoomReadError('unavailable')
  if (!body.rooms.length && !options?.allowEmpty) throw new RoomReadError('empty')
  return body.rooms
}

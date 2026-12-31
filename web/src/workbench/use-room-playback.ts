import { createEffect, createMemo, createSignal, untrack } from 'solid-js'
import { SwitchQueue } from '../quality.ts'
import { BILIBILI_ORIGINAL_QN } from '../quality-director.ts'
import type { Room } from '../RoomTile.tsx'
import { playbackHost, type LiveChannel, type PlaybackRenewal } from '../live-danmaku.ts'
import { mergeDesktopPlayback, readDesktopPlayback, type DesktopPlaybackResult } from '../desktop-account.ts'
import { biliRoom, readLiveChannels } from './room-sources.ts'
import type { WallState } from './use-wall-state.ts'
import type { Panels } from './use-panels.ts'
import type { AccountSession } from './use-account-session.ts'

export function useRoomPlayback(wallState: WallState, panels: Panels, accountSession: AccountSession) {
  const { rooms, setRooms } = wallState
  const { setShowAutoJoin } = panels
  const { liveAccess, desktopAccount, updateSetup } = accountSession

  // Scope a confirmed end to the poll that could still publish a stale URL.
  // An inconclusive probe only releases the tile and leaves the lookup valid.
  let endedDuringPoll = new Set<string>()
  function beginAutoJoinPoll(): ReadonlySet<string> {
    endedDuringPoll = new Set()
    return endedDuringPoll
  }

  function discardWaitingRooms(ended: ReadonlySet<string>, unknown: ReadonlySet<string>) {
    if (!ended.size && !unknown.size) return
    for (const id of ended) endedDuringPoll.add(id)
    const next = rooms().filter(room => !room.restoringPlayback || !room.bili ||
      (!ended.has(room.bili.id) && !unknown.has(room.bili.id)))
    const focused = wallState.focus()
    setRooms(next)
    if (focused && !next.some(room => room.id === focused)) {
      wallState.setFocus((next.find(room => room.url) ?? next[0])?.id)
    }
    if (ended.size) updateSetup(previous => ({ rooms: previous.rooms.filter(id => !ended.has(id)) }))
  }

  const playbackSessionKey = createMemo(() => desktopAccount.ready() ? desktopAccount.sessionKey() : '')

  // The first usable stream can arrive via auto-join, an authorized probe
  // or the tile's own recovery. Respect selections made during the wait.
  createEffect(rooms, (current, previous) => {
    if (!previous?.every(room => room.restoringPlayback)) return
    const playable = current.find(room => room.url && room.bili)
    if (!playable || untrack(wallState.lastSelectedRoom) || untrack(wallState.pinned).length) return
    wallState.setFocus(playable.id)
  })

  createEffect(
    playbackSessionKey,
    sessionKey => {
      if (!desktopAccount.available) return
      const activeUid = sessionKey.split(':')[0]
      if (!activeUid) setShowAutoJoin(false)
      setRooms(previous => {
        let changed = false
        const next = previous.map(room => {
          if (!room.playbackSession) return room
          if (room.playbackSession === sessionKey
            || (activeUid && room.playbackSession.split(':')[0] === activeUid)) return room
          changed = true
          if (room.bili && room.publicPlayback) {
            const restored: LiveChannel = {
              id: room.bili.id,
              name: room.bili.ownerName ?? room.bili.name,
              avatar: room.bili.avatar,
              title: room.bili.title,
              ownerUid: room.bili.ownerUid,
              ...room.publicPlayback,
            }
            return { ...biliRoom(restored, room.name), autoJoinOrder: room.autoJoinOrder }
          }
          const { playbackSession: _session, publicPlayback: _pub, ...rest } = room
          return rest
        })
        return changed ? next : previous
      })
    },
  )

  async function readAuthorizedPlayback(id: string, allQualities: boolean, session: string, signal?: AbortSignal) {
    if (!session || signal?.aborted) return null
    const overlay = await readDesktopPlayback(id, allQualities, {
      signal,
      ready: untrack(desktopAccount.ready),
      isActive: () => untrack(playbackSessionKey) === session,
      onExpiredHint: desktopAccount.checkStatus,
    })
    return !signal?.aborted && untrack(playbackSessionKey) === session ? overlay : null
  }

  async function resolvePlaybackOverlay(
    publicChannel: LiveChannel,
    signal?: AbortSignal,
    renewal?: PlaybackRenewal,
  ): Promise<{ channel: LiveChannel; playbackMeta?: { session: string; publicChannel: LiveChannel } }> {
    const session = untrack(playbackSessionKey)
    if (renewal?.qn && renewal.qn !== BILIBILI_ORIGINAL_QN && publicChannel.playback
      && publicChannel.currentQn === renewal.qn) return { channel: publicChannel }
    const avoidHost = renewal?.avoidHost
    const overlay = await readAuthorizedPlayback(publicChannel.id, false, session, signal)
    if (publicChannel.currentQn === BILIBILI_ORIGINAL_QN && overlay?.currentQn !== BILIBILI_ORIGINAL_QN) {
      return { channel: publicChannel }
    }
    // Both reads can be authenticated on desktop. Prefer the alternate
    // returned by the room service only at the same verified quality.
    if (avoidHost && publicChannel.currentQn && publicChannel.currentQn === overlay?.currentQn
      && playbackHost(overlay.playback) === avoidHost && playbackHost(publicChannel.playback)
      && playbackHost(publicChannel.playback) !== avoidHost) return { channel: publicChannel }
    const channel = mergeDesktopPlayback(publicChannel, overlay)
    return overlay?.playback ? { channel, playbackMeta: { session, publicChannel } } : { channel }
  }

  async function discoverPlaybackQualities(biliId: string, signal: AbortSignal) {
    const overlay = await readAuthorizedPlayback(biliId, true, untrack(playbackSessionKey), signal)
    return overlay?.qualityOptions?.length ? overlay.qualityOptions : undefined
  }

  // Fast authenticated original probe (allQualities=false) for every mounted Bilibili room.
  const originalProbeQueue = new SwitchQueue(2)
  const originalProbes = new Map<string, { key: string; controller: AbortController }>()
  const originalProbed = new Map<string, string>()
  const [originalProbePending, setOriginalProbePending] = createSignal<ReadonlySet<string>>(new Set())

  function needsOriginalProbe(room: Room, session: string) {
    const bili = room.bili
    // Explicit and pre-admission reads already tried authenticated playback for this source.
    return Boolean(session && desktopAccount.available && bili && !room.playbackSession
      && (room.url ? bili.currentQn !== BILIBILI_ORIGINAL_QN : bili.live !== false)
      && originalProbed.get(room.id) !== session + '|' + bili.id)
  }
  function markProbePending(roomId: string, pending: boolean) {
    setOriginalProbePending(previous => {
      if (previous.has(roomId) === pending) return previous
      const next = new Set(previous)
      if (pending) next.add(roomId)
      else next.delete(roomId)
      return next
    })
  }
  function dropOriginalProbe(roomId: string) {
    const entry = originalProbes.get(roomId)
    if (entry) {
      entry.controller.abort()
      originalProbes.delete(roomId)
      originalProbeQueue.cancel(roomId)
    }
    originalProbeQueue.clearWaiting(roomId)
    markProbePending(roomId, false)
  }

  function applyProbedOverlay(roomId: string, biliId: string, session: string, startUrl: string | undefined, startSession: string | undefined, overlay: DesktopPlaybackResult) {
    setRooms(previous => previous.map(room => {
      if (room.id !== roomId || room.bili?.id !== biliId) return room
      if (untrack(playbackSessionKey) !== session) return room
      // Discard if the room's source/kind changed while the probe was in flight.
      if (room.url !== startUrl || room.playbackSession !== startSession) return room
      const publicChannel: LiveChannel = room.publicPlayback
        ? { id: room.bili.id, name: room.bili.ownerName ?? room.bili.name, title: room.bili.title,
            ownerUid: room.bili.ownerUid, avatar: room.bili.avatar, ...room.publicPlayback }
        : room.bili
      if (!overlay.playback) {
        if (room.url || overlay.live === null) return room
        const merged = mergeDesktopPlayback(publicChannel, overlay)
        return merged.live === room.bili.live ? room : { ...room, bili: { ...room.bili, live: merged.live } }
      }
      // A signed lower/unknown native response must not replace a usable stream.
      if (room.url && overlay.currentQn !== BILIBILI_ORIGINAL_QN) return room
      if (room.url && room.bili.currentQn === BILIBILI_ORIGINAL_QN) return room
      const channel = mergeDesktopPlayback(publicChannel, overlay)
      if (!channel.playback) return room
      return { ...room, ...biliRoom(channel, room.name, { session, publicChannel }), restoringPlayback: false }
    }))
  }

  createEffect(
    () => ({ session: playbackSessionKey(), list: rooms() }),
    ({ session, list }) => {
      const ids = new Set(list.map(room => room.id))
      for (const roomId of [...originalProbes.keys()]) {
        const entry = originalProbes.get(roomId)
        const room = list.find(r => r.id === roomId)
        if (!room?.bili || !ids.has(roomId) || entry?.key !== session + '|' + room.bili.id) dropOriginalProbe(roomId)
      }
      for (const roomId of [...originalProbed.keys()]) if (!ids.has(roomId)) originalProbed.delete(roomId)
      if (!session) return
      for (const room of list) {
        const bili = room.bili
        if (!bili || !needsOriginalProbe(room, session)) continue
        const key = session + '|' + bili.id
        originalProbed.set(room.id, key)
        const controller = new AbortController()
        const startUrl = room.url
        const startSession = room.playbackSession
        const biliId = bili.id
        originalProbes.set(room.id, { key, controller })
        markProbePending(room.id, true)
        originalProbeQueue.request(room.id, done => {
          void readAuthorizedPlayback(biliId, false, session, controller.signal)
            .then(overlay => {
              if (overlay && !controller.signal.aborted) applyProbedOverlay(room.id, biliId, session, startUrl, startSession, overlay)
            })
            .catch(() => {})
            .finally(() => {
              if (originalProbes.get(room.id)?.controller === controller) {
                originalProbes.delete(room.id)
                markProbePending(room.id, false)
              }
              done()
            })
        })
      }
    },
  )
  // A public lookup can return a named room with no status. Keep its slot
  // during account verification and the signed probe, but not indefinitely.
  createEffect(
    () => ({ list: rooms(), session: playbackSessionKey(), phase: desktopAccount.status()?.phase, pending: originalProbePending() }),
    ({ list, session, phase, pending }) => {
      const ended = new Set<string>()
      const unknown = new Set<string>()
      for (const room of list) {
        if (!room.restoringPlayback || !room.bili) continue
        if (room.bili.live === false) ended.add(room.bili.id)
        if (room.bili.live !== null) continue
        const finished = session
          ? originalProbed.get(room.id) === session + '|' + room.bili.id && !pending.has(room.id) && !originalProbes.has(room.id)
          : phase && phase !== 'checking' && phase !== 'authorizing'
        if (finished) unknown.add(room.bili.id)
      }
      discardWaitingRooms(ended, unknown)
    },
  )
  createEffect(() => 0, () => () => {
    for (const roomId of [...originalProbes.keys()]) dropOriginalProbe(roomId)
  })

  async function refreshChannel(id: string, signal: AbortSignal, renewal: PlaybackRenewal, stillNeeded: () => boolean) {
    const accessAtStart = liveAccess()
    if (!accessAtStart) return
    const session = playbackSessionKey()
    const previous = rooms().find(room => room.bili?.id === id)
    if (!previous) return
    const [publicChannel] = await readLiveChannels([id], signal, { renewal })
    if (signal.aborted || accessAtStart !== liveAccess() || session !== playbackSessionKey() || publicChannel.id !== id) return
    if (!stillNeeded()) return
    const { channel, playbackMeta } = await resolvePlaybackOverlay(publicChannel, signal, renewal)
    if (signal.aborted || accessAtStart !== liveAccess() || session !== playbackSessionKey() || channel.id !== id) return
    if (!stillNeeded() || !rooms().some(room => room.bili?.id === id && room.url === previous.url)) return
    // A temporary play-info failure must not dispose the player. A confirmed
    // offline response, on the other hand, ends the recovery loop.
    if (channel.live !== false && !channel.playback) throw new Error('暂时无法确认直播状态。')
    // A startup probe must not supersede a renewed tier or reopen an offline room.
    if (channel.live === false || (renewal.qn && channel.currentQn === renewal.qn)) {
      if (session) originalProbed.set(previous.id, session + '|' + id)
      if (originalProbes.has(previous.id)) dropOriginalProbe(previous.id)
    }
    setRooms(previous => previous.map(room => room.bili?.id === id
      ? {
          ...biliRoom(channel, room.name, playbackMeta), autoJoinOrder: room.autoJoinOrder,
          // Keep the waiting marker until the offline cleanup above has
          // removed both the tile and the saved ID. A usable URL ends it.
          restoringPlayback: room.restoringPlayback && channel.live === false,
        }
      : room))
    return channel.playback
  }

  return {
    playbackSessionKey, resolvePlaybackOverlay, discoverPlaybackQualities, originalProbePending,
    needsOriginalProbe, refreshChannel, beginAutoJoinPoll,
  }
}

export type RoomPlayback = ReturnType<typeof useRoomPlayback>

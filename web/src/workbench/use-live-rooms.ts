import { createEffect, createMemo, createSignal } from 'solid-js'
import type { AudienceByRoom } from '../live-feed-store.ts'
import { roomLabels } from '../danmaku-setup.ts'
import { maxLiveRooms, type LiveChannel, type LiveUpdate } from '../live-danmaku.ts'
import { nextAutoJoinWall } from '../auto-join.ts'
import { useAutoJoin } from '../use-auto-join.ts'
import { useDDEventEngine } from '../use-dd-event-engine.ts'
import type { ComposerRoom } from '../DanmakuComposer.tsx'
import { roomLimit, biliRoom, readLiveChannels } from './room-sources.ts'
import type { WallState } from './use-wall-state.ts'
import type { Panels } from './use-panels.ts'
import type { AccountSession } from './use-account-session.ts'
import type { RoomPlayback } from './use-room-playback.ts'

export function useLiveRooms(deps: {
  wallState: WallState
  panels: Panels
  accountSession: AccountSession
  roomPlayback: RoomPlayback
}) {
  const { wall, setWall, rooms, layout } = deps.wallState
  const {
    showAdd, showAutoJoin, showSources, showTutorial, showFeedback, showSpotlight, superChatOpen,
  } = deps.panels
  const { setup, liveAccess, eventIdentity, followings } = deps.accountSession
  const { playbackSessionKey, resolvePlaybackOverlay } = deps.roomPlayback

  const [liveLoading, setLiveLoading] = createSignal(false)
  const [notice, setNotice] = createSignal({ message: '', roomRead: false })
  const liveError = () => notice().message
  const setLiveError = (message: string, roomRead = false) => setNotice({ message, roomRead })
  function clearRoomReadError() {
    setNotice(current => current.roomRead ? { message: '', roomRead: false } : current)
  }
  const [danmakuStates, setDanmakuStates] = createSignal<Record<string, LiveUpdate>>({})
  const [danmakuAudience, setDanmakuAudience] = createSignal<AudienceByRoom>({})
  const [ownMessageIds, setOwnMessageIds] = createSignal<Set<string>>(new Set())
  const [roomDraft, setRoomDraft] = createSignal('')
  const [pausing, setPausing] = createSignal(matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [skipRequest, setSkipRequest] = createSignal(0)
  const [danmakuSurfaces, setDanmakuSurfaces] = createSignal<Map<string, HTMLDivElement>>(new Map())

  function registerDanmakuSurface(roomId: string, surface: HTMLDivElement | null) {
    setDanmakuSurfaces(previous => {
      if ((previous.get(roomId) ?? null) === surface) return previous
      const next = new Map(previous)
      if (surface) next.set(roomId, surface)
      else next.delete(roomId)
      return next
    })
  }

  const liveLabels = createMemo(() => roomLabels(rooms().flatMap(room => room.bili ? [room.bili] : []), setup().styles))
  const engineRoomsKey = createMemo(() => [...liveLabels().keys()].sort().join(','))
  const ddEngine = useDDEventEngine(
    engineRoomsKey,
    () => setup().highlightUids,
    () => Boolean(liveAccess() && engineRoomsKey()),
    eventIdentity,
  )
  // Project title metadata only. Keep the current player's URL, local room
  // name, focus and mix untouched even when a title changes during playback.
  const roomStats = createMemo(() => ddEngine.snapshot().roomStatsByRoom)
  createEffect(() => [roomStats(), rooms()] as const, ([stats]) => {
    deps.wallState.setRooms(previous => {
      let changed = false
      const next = previous.map(room => {
        const bili = room.bili
        const title = bili && stats[bili.id]?.title?.trim()
        if (!bili || !title || title === bili.title) return room
        changed = true
        return { ...room, bili: { ...bili, title } }
      })
      return changed ? next : previous
    })
  })
  const composerRooms = createMemo<ComposerRoom[]>(() => rooms().flatMap(room => room.bili
    ? [{ roomId: room.id, biliId: room.bili.id, name: room.name, host: room.bili.name, live: room.bili.live }] : []))
  const knownAnchors = createMemo(() => rooms().flatMap(room => room.bili ? [{ ...room.bili, name: room.name, popularity: null }] : []))
  const followedIds = createMemo(() => new Set(followings()?.anchors.map(anchor => anchor.id)))
  const autoJoinCount = createMemo(() => {
    const followed = followedIds()
    return setup().autoJoin.filter(id => followed.has(id)).length
  })
  const autoJoinKey = createMemo(() => {
    const currentSetup = setup()
    const followed = followedIds()
    return currentSetup.autoJoinReviewed ? currentSetup.autoJoin.filter(id => followed.has(id)).join(',') : ''
  })
  const autoJoinLimits = createMemo(() => {
    const currentLayout = layout()
    return { rooms: currentLayout === 'auto' ? roomLimit : currentLayout, bili: maxLiveRooms }
  })

  const autoJoinMeta = new WeakMap<LiveChannel, { session: string; publicChannel: LiveChannel }>()
  useAutoJoin(liveAccess, autoJoinKey, () => liveLoading() || showAdd(), {
    candidates: (ids, status) => {
      const currentWall = wall()
      const currentRooms = currentWall.rooms
      const limits = autoJoinLimits()
      const labels = liveLabels()
      return (currentRooms.every(room => room.autoJoinOrder === undefined) &&
        (currentRooms.length >= limits.rooms || labels.size >= limits.bili))
        ? [] : ids.filter(id => status[id] === true && !currentWall.handled.has(id) && !labels.has(id))
    },
    channels: readLiveChannels,
    // Live channels without a public URL get a bounded authorized fast probe before admission.
    resolve: async (channel, signal) => {
      if (channel.live === false || channel.playback) return channel
      const timeout = AbortSignal.timeout(12_000)
      const resolved = await resolvePlaybackOverlay(channel, AbortSignal.any([signal, timeout]))
      if (resolved.playbackMeta) autoJoinMeta.set(resolved.channel, resolved.playbackMeta)
      return resolved.channel
    },
    update: (ids, status, ready) => {
      const session = playbackSessionKey()
      const current = ready.map(channel => {
        const meta = autoJoinMeta.get(channel)
        return meta && meta.session !== session ? meta.publicChannel : channel
      })
      const previous = wall()
      const next = nextAutoJoinWall(previous, new Set(ids), status, current,
        autoJoinLimits(), (channel, autoJoinOrder) => ({ ...biliRoom(channel, undefined, autoJoinMeta.get(channel)), autoJoinOrder }))
      setWall(next)
      // A status poll, a skipped candidate or a full wall is not a successful admission.
      if (next.order > previous.order) clearRoomReadError()
    },
  })

  const reviewAutoJoin = createMemo(() => {
    const currentFollowings = followings()
    return !!currentFollowings?.anchors.length && (showAutoJoin() ||
      (!setup().autoJoinReviewed && currentFollowings.status === 'ready' && !showAdd() && !showSources() && !showTutorial() && !showFeedback() && !superChatOpen() && !showSpotlight()))
  })

  return {
    liveLoading, setLiveLoading, liveError, setLiveError, clearRoomReadError, danmakuStates, setDanmakuStates,
    danmakuAudience, setDanmakuAudience, ownMessageIds, setOwnMessageIds, roomDraft, setRoomDraft,
    pausing, setPausing, skipRequest, setSkipRequest, danmakuSurfaces, registerDanmakuSurface,
    liveLabels, ddEngine, composerRooms, knownAnchors, autoJoinCount, reviewAutoJoin,
  }
}

export type LiveRooms = ReturnType<typeof useLiveRooms>

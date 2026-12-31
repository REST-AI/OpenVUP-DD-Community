import { aggregateGiftCombos } from '../gift-display.ts'
import { isBlindGift } from '../dd-events.ts'
import type { OwnReceipt } from '../danmaku-entry.ts'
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
  const { setup, updateSetup, liveAccess, eventIdentity, followings } = deps.accountSession
  const { playbackSessionKey, resolvePlaybackOverlay } = deps.roomPlayback

  const [liveLoading, setLiveLoading] = createSignal(false)
  const [pendingRestore, setPendingRestore] = createSignal<{ ids: string[]; expired: boolean }>()
  const [notice, setNotice] = createSignal({ message: '', roomRead: false })
  const liveError = () => notice().message
  const setLiveError = (message: string, roomRead = false) => setNotice({ message, roomRead })
  function clearRoomReadError() {
    setNotice(current => current.roomRead ? { message: '', roomRead: false } : current)
  }
  const [danmakuStates, setDanmakuStates] = createSignal<Record<string, LiveUpdate>>({})
  const [danmakuAudience, setDanmakuAudience] = createSignal<AudienceByRoom>({})
  const [ownReceipts, setOwnReceipts] = createSignal<Map<string, OwnReceipt>>(new Map())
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
  // Followings are display hints only. Never subscribe to them or use them as send targets.
  const followedRooms = createMemo(() => new Map(followings()?.anchors.map(anchor => [anchor.id, anchor])))
  const engineRoomsKey = createMemo(() => [...liveLabels().keys()].sort().join(','))
  const ddEngine = useDDEventEngine(
    engineRoomsKey,
    () => setup().highlightUids,
    () => Boolean(liveAccess() && engineRoomsKey()),
    eventIdentity,
    () => rooms().flatMap(room => room.bili ? [room.bili] : []),
    () => followings()?.anchors,
  )
  const liveGiftRoomIds = createMemo(() => new Set(rooms().flatMap(room =>
    room.bili?.live === true ? [room.bili.id] : [])))
  const giftEventsByRoom = createMemo(() => ddEngine.snapshot().giftEventsByRoom)
  const giftEvents = createMemo(() => Object.values(giftEventsByRoom()).flat())
  const initialSeq = createMemo(() => ddEngine.snapshot().initialSeq)
  const { showGifts, setGiftHiddenSinceSeq, giftHiddenSinceSeq, setGiftPeekOpen } = deps.panels
  createEffect(() => [showGifts(), engineRoomsKey(), eventIdentity()] as const, ([visible]) => {
    setGiftHiddenSinceSeq(visible ? undefined : ddEngine.snapshot().latestSeq)
    setGiftPeekOpen(false)
  })
  // If the snapshot and first live batch arrive together, keep only the
  // snapshot cursor as the baseline. Newly received gifts are still unread.
  createEffect(initialSeq, cursor => {
    if (!showGifts()) setGiftHiddenSinceSeq(cursor)
  })
  const hiddenGiftGroups = createMemo(() => {
    const since = giftHiddenSinceSeq()
    if (showGifts() || since === undefined) return []
    const recent = giftEvents().filter(ev =>
      ev.seq > since && !ev.giftBackfill && (ev.isPaid || isBlindGift(ev) || ev.tier === 'S' || ev.tier === 'A'))
    return aggregateGiftCombos(recent, {
      currentAccountUid: deps.accountSession.desktopAccount.status()?.account?.uid,
    }).sort((a, b) => b.endedAt - a.endedAt || b.latestEvent.seq - a.latestEvent.seq)
  })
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
  useAutoJoin<ReturnType<typeof wall>>(liveAccess, autoJoinKey, () => liveLoading() || !!pendingRestore() || showAdd(), {
    beginPoll: deps.roomPlayback.beginAutoJoinPoll,
    liveHints: () => new Set(followings()?.anchors.filter(anchor => anchor.live === true).map(anchor => anchor.id)),
    candidates: (ids, status, currentWall) => {
      const currentRooms = currentWall.rooms
      const limits = autoJoinLimits()
      const present = new Set(currentRooms.flatMap(room => room.bili ? [room.bili.id] : []))
      const full = currentRooms.every(room => room.autoJoinOrder === undefined) &&
        (currentRooms.length >= limits.rooms || present.size >= limits.bili)
      const waiting = new Set(currentRooms.flatMap(room => room.restoringPlayback && room.bili ? [room.bili.id] : []))
      return ids.filter(id => status[id] === true && !currentWall.handled.has(id) &&
        (waiting.has(id) || (!full && !present.has(id))))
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
      // A broadcast can end between the poll and the stream lookup. Apply
      // removals and admissions in one write, before checking free slots.
      const ended = new Set<string>()
      for (const room of previous.rooms) {
        if (!room.restoringPlayback || !room.bili) continue
        const id = room.bili.id
        if (status[id] === false || current.some(channel => channel.id === id && channel.live === false)) ended.add(id)
      }
      const available = ended.size
        ? { ...previous, rooms: previous.rooms.filter(room => !room.bili || !ended.has(room.bili.id)) }
        : previous
      const next = nextAutoJoinWall(available, new Set(ids), status, current,
        autoJoinLimits(), (channel, autoJoinOrder) => ({ ...biliRoom(channel, undefined, autoJoinMeta.get(channel)), autoJoinOrder }))
      setWall(next)
      if (ended.size) updateSetup(previous => ({ rooms: previous.rooms.filter(id => !ended.has(id)) }))
      // A status poll, a skipped candidate or a full wall is not a successful admission.
      if (next.order > previous.order) clearRoomReadError()
      return next
    },
  })

  const reviewAutoJoin = createMemo(() => {
    const currentFollowings = followings()
    return !!currentFollowings?.anchors.length && (showAutoJoin() ||
      (!setup().autoJoinReviewed && currentFollowings.status === 'ready' && !showAdd() && !showSources() && !showTutorial() && !showFeedback() && !superChatOpen() && !showSpotlight()))
  })

  return {
    liveLoading, setLiveLoading, pendingRestore, setPendingRestore, liveError, setLiveError, clearRoomReadError, danmakuStates, setDanmakuStates,
    danmakuAudience, setDanmakuAudience, ownReceipts, setOwnReceipts, roomDraft, setRoomDraft,
    pausing, setPausing, skipRequest, setSkipRequest, danmakuSurfaces, registerDanmakuSurface,
    liveGiftRoomIds, giftEventsByRoom, giftEvents, hiddenGiftGroups,
    liveLabels, followedRooms, ddEngine, composerRooms, knownAnchors, autoJoinCount, reviewAutoJoin,
  }
}

export type LiveRooms = ReturnType<typeof useLiveRooms>

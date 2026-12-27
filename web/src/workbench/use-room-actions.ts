import { createEffect, createMemo } from 'solid-js'
import { swapPositions } from '../panes.ts'
import type { Room } from '../RoomTile.tsx'
import { roomLabels } from '../danmaku-setup.ts'
import { liveApi, maxLiveRooms, parseRoomIds, type LiveChannel } from '../live-danmaku.ts'
import { planSavedRooms, resolveQuickJoinChannels } from '../live-load.ts'
import { primeAnchorAvatars } from '../avatar-cache.ts'
import type { RoomSource } from '../AddRoomModal.tsx'
import type { Anchor } from '../anchor-search.ts'
import { fixtures, localRoomId, roomLimit, biliRoom, readLiveChannels, RoomReadError } from './room-sources.ts'
import type { WallState } from './use-wall-state.ts'
import type { MediaSettings } from './use-media-settings.ts'
import type { Panels } from './use-panels.ts'
import type { MediaSession } from './use-media-session.ts'
import type { AccountSession } from './use-account-session.ts'
import type { RoomPlayback } from './use-room-playback.ts'
import type { LiveRooms } from './use-live-rooms.ts'
import type { WallFocus } from './use-wall-focus.ts'
import type { Navigation } from './use-navigation.ts'

export function useRoomActions(deps: {
  wallState: WallState
  mediaSettings: MediaSettings
  panels: Panels
  mediaSession: MediaSession
  accountSession: AccountSession
  roomPlayback: RoomPlayback
  liveRooms: LiveRooms
  wallFocus: WallFocus
  navigation: Navigation
}) {
  const {
    setWall, rooms, roomsById, setRooms, layout, focus, setFocus, lastSelectedRoom,
    setLastSelectedRoom, setSelected, pinned, setPinned, setHover, setHoverPreview,
    setKeyboardPreview,
  } = deps.wallState
  const { mixTracks, setMixTracks, manualPans, setManualPans, setMutes } = deps.mediaSettings
  const { setSampleMenu, setShowAutoJoin, setSuperChatOpen, showAdd } = deps.panels
  const { autoFocusTracker } = deps.mediaSession
  const { setup, access, updateSetup, liveAccess, desktopAccount, followings } = deps.accountSession
  const { resolvePlaybackOverlay } = deps.roomPlayback
  const { liveLoading, setLiveLoading, setLiveError, clearRoomReadError, roomDraft, setRoomDraft, liveLabels } = deps.liveRooms
  const { selectManualFocus, setTrackVolume, setRoomPan } = deps.wallFocus
  const { changeLayout } = deps.navigation

  const { pendingRestore, setPendingRestore } = deps.liveRooms
  const restoreNotice = createMemo(() => {
    const pending = pendingRestore()
    const status = desktopAccount.status()
    if (!pending || status?.error || desktopAccount.ready()) return ''
    if (status?.phase === 'idle' || status?.phase === 'revoking') return ''
    if (status?.phase === 'expired' || (pending.expired && status?.phase !== 'authorizing')) {
      return 'B 站登录已失效，请重新登录。'
    }
    return '正在核对 B 站账号，稍后自动恢复直播间。'
  })

  function loadSamples(count: number) {
    setPendingRestore(undefined)
    clearRoomReadError()
    updateSetup({ rooms: [] })
    setRooms(fixtures(count))
    setFocus(undefined)
    setMutes(new Set<string>())
    setMixTracks(undefined)
    setManualPans(new Map())
    changeLayout(count === 32 ? 32 : 'auto')
    setSampleMenu(false)
  }

  function saveLiveSelection(channels: LiveChannel[], savedIds = channels.map(channel => channel.id)) {
    setPendingRestore(undefined)
    clearRoomReadError()
    updateSetup(previous => {
      const styles = { ...previous.styles }
      for (const room of roomLabels(channels, styles).values()) styles[room.id] = { font: room.font, color: room.color }
      return { rooms: savedIds, styles }
    })
  }

  const followedLiveCount = createMemo(() =>
    (followings()?.anchors ?? []).filter(anchor => anchor.live === true).length,
  )

  async function loadLive(ids?: string[], restore?: 'startup' | 'resume') {
    const accessAtStart = liveAccess()
    if (!accessAtStart) return
    setLiveLoading(true)
    setPendingRestore(undefined)
    const quickJoin = !ids?.length
    const sessionAtStart = desktopAccount.sessionRevision()
    const active = () => liveAccess() === accessAtStart
      && (!quickJoin || desktopAccount.sessionRevision() === sessionAtStart)
    setLiveError('')
    try {
      let publicChannels: LiveChannel[]
      if (ids?.length) {
        publicChannels = (await readLiveChannels(ids)).slice(0, maxLiveRooms)
      } else {
        const deadline = AbortSignal.timeout(35_000)
        publicChannels = await resolveQuickJoinChannels({
          followings: followings(),
          followOnly: setup().quickJoinFollowOnly,
          limit: maxLiveRooms,
          readPublicIds: async () => {
            if (!active()) throw new Error('B 站账号已切换。')
            const response = await fetch(liveApi + 'directory?quickJoin=1', { signal: deadline })
            if (!response.ok) throw new Error('暂时无法读取公开直播间。')
            const { rooms }: { rooms: { id: string }[] } = await response.json()
            return rooms.map(room => room.id)
          },
          readChannels: batchIds => {
            if (!active()) return Promise.reject(new Error('B 站账号已切换。'))
            deadline.throwIfAborted()
            return readLiveChannels(batchIds, deadline, { allowEmpty: true })
          },
        })
      }
      if (!active()) return
      if (restore && ids && setup().rooms.join(',') !== ids.join(',')) return
      const plan = restore && ids ? planSavedRooms(ids, publicChannels, desktopAccount.available) : undefined
      // Restored rooms share the mounted native probe queue. A single slow
      // authorization lookup must not hold up the entire auto-join list.
      const resolved = !plan && ids?.length === 1 && publicChannels.length === 1
        ? [await resolvePlaybackOverlay(publicChannels[0])]
        : (plan?.rooms ?? publicChannels).map(channel => ({ channel, playbackMeta: undefined }))
      if (!active()) return
      const channels = resolved.map(entry => entry.channel)
      const incoming = resolved.map(({ channel, playbackMeta }) => ({
        ...biliRoom(channel, channel.name, playbackMeta), restoringPlayback: !!plan && !channel.playback,
      }))
      setRooms(previous => [
        ...incoming,
        ...previous.filter(room => !room.fixture && !room.bili).slice(0, roomLimit - channels.length),
      ])
      setFocus((incoming.find(room => room.url) ?? incoming[0])?.id)
      saveLiveSelection(channels, plan?.savedIds)
      changeLayout('auto')
    } catch (error) {
      if (!active()) return
      // Public reads can succeed during startup. Only defer a saved selection if the
      // desktop service explicitly blocked it, never an unrelated 503 or a quick join.
      if (restore === 'startup' && ids && desktopAccount.available && error instanceof RoomReadError
        && (error.reason === 'verifying' || error.reason === 'expired')) {
        setPendingRestore({ ids, expired: error.reason === 'expired' })
        desktopAccount.checkStatus()
      } else {
        setLiveError(error instanceof Error ? error.message : '无法接入直播间。', error instanceof RoomReadError)
      }
    } finally {
      if (liveAccess() === accessAtStart) setLiveLoading(false)
    }
  }

  createEffect(
    () => liveAccess(),
    nextAccess => {
      setWall(previous => ({ rooms: previous.rooms.filter(room => !room.bili), handled: new Set(), order: 0 }))
      setShowAutoJoin(false)
      setSuperChatOpen(false)
      setLiveLoading(false)
      setLiveError('')
      setPendingRestore(undefined)
      const savedRooms = setup().rooms
      if (nextAccess && savedRooms.length) void loadLive(savedRooms, 'startup')
    },
  )

  createEffect(
    () => {
      const pending = pendingRestore()
      if (!pending || showAdd()) return
      const status = desktopAccount.status()
      if (status?.phase === 'revoking' || (status?.phase === 'idle' && !status.authorized)) return 'cancel'
      return desktopAccount.ready() ? pending : undefined
    },
    pending => {
      if (!pending) return
      // Consume once. A manual selection, logout or later refresh must not reset the wall.
      if (pending === 'cancel' || setup().rooms.join(',') !== pending.ids.join(',')) setPendingRestore(undefined)
      else void loadLive(pending.ids, 'resume')
    },
  )

  async function watchRoom() {
    const ids = parseRoomIds(roomDraft())
    if (!ids || ids.length !== 1) { setLiveError('请输入一个 B 站直播间房号或链接。'); return }
    const currentWatched = setup().watched
    if (Object.keys(currentWatched).length >= maxLiveRooms && !currentWatched[ids[0]]) {
      setLiveError('最多同时关注 16 个直播间。')
      return
    }
    const accessAtStart = liveAccess()
    setLiveError('')
    try {
      const room = liveLabels().get(ids[0]) ?? (await readLiveChannels(ids))[0]
      if (liveAccess() !== accessAtStart) return
      updateSetup(previous => ({ watched: { ...previous.watched, [room.id]: room.name } }))
      setRoomDraft('')
    } catch {
      if (liveAccess() === accessAtStart) setLiveError('无法读取这个直播间，请核对地址。')
    }
  }

  function dropWatch(id: string) {
    updateSetup(previous => {
      const watched = { ...previous.watched }
      delete watched[id]
      return { watched }
    })
  }

  async function addRoom(name: string, source: RoomSource, signal: AbortSignal) {
    let room: Room
    if ('roomId' in source) {
      const currentAccess = access()
      const accessAtStart = liveAccess()
      if (currentAccess.mode === 'loading' || liveLoading()) throw new Error('观看台正在载入，请稍后再添加。')
      if (!accessAtStart) throw new Error(currentAccess.mode === 'sign-in' ? '请先登录 OpenVUP。' : '暂时无法核验 OpenVUP 登录状态。')
      const [publicChannel] = await readLiveChannels([source.roomId], signal)
      if (signal.aborted) return
      if (liveAccess() !== accessAtStart) throw new Error('登录状态已变更，请重试。')
      const { channel, playbackMeta } = await resolvePlaybackOverlay(publicChannel, signal)
      if (signal.aborted) return
      if (liveAccess() !== accessAtStart) throw new Error('登录状态已变更，请重试。')
      const labels = liveLabels()
      const existing = labels.get(channel.id)
      if (!existing && labels.size >= maxLiveRooms) throw new Error('已接入 16 个 B 站直播间，请先移除一路。')
      room = biliRoom(channel, name || existing?.name || channel.name, playbackMeta)
    } else {
      room = { id: localRoomId(), name: name || source.url.hostname, url: source.url.href }
    }
    const currentRooms = rooms()
    const exists = currentRooms.some(entry => entry.id === room.id)
    if (!exists && currentRooms.length >= roomLimit) throw new Error('观看台已满，请先移除一路。')
    const next = exists ? currentRooms.map(entry => entry.id === room.id ? room : entry) : [...currentRooms, room]
    setRooms(next)
    if (room.bili) saveLiveSelection(next.flatMap(entry => entry.bili && entry.autoJoinOrder === undefined ? [entry.bili] : []))
    const currentLayout = layout()
    if (currentLayout !== 'auto' && next.length > currentLayout) changeLayout('auto')
    selectManualFocus(room.id)
  }

  async function addRoomsBatch(anchors: readonly Anchor[], signal: AbortSignal) {
    const deduped: Anchor[] = []
    const seen = new Set<string>()
    for (const anchor of anchors) {
      if (!anchor.id || seen.has(anchor.id)) continue
      seen.add(anchor.id)
      deduped.push(anchor)
    }
    if (!deduped.length) return
    const currentAccess = access()
    const accessAtStart = liveAccess()
    if (currentAccess.mode === 'loading' || liveLoading()) throw new Error('观看台正在载入，请稍后再添加。')
    if (!accessAtStart) throw new Error(currentAccess.mode === 'sign-in' ? '请先登录 OpenVUP。' : '暂时无法核验 OpenVUP 登录状态。')

    const labels = liveLabels()
    const currentRooms = rooms()
    const newBiliCount = deduped.filter(anchor => !labels.has(anchor.id)).length
    if (labels.size + newBiliCount > maxLiveRooms) {
      const remaining = Math.max(0, maxLiveRooms - labels.size)
      throw new Error(`最多同时接入 ${maxLiveRooms} 个 B 站直播间，当前还可新增 ${remaining} 路。`)
    }
    const newTotalCount = deduped.filter(anchor => !currentRooms.some(entry => entry.id === 'bili-' + anchor.id)).length
    if (currentRooms.length + newTotalCount > roomLimit) {
      const remaining = Math.max(0, roomLimit - currentRooms.length)
      throw new Error(`观看台最多容纳 ${roomLimit} 路，当前还可新增 ${remaining} 路。`)
    }

    primeAnchorAvatars(deduped)
    const channels = await readLiveChannels(deduped.map(anchor => anchor.id), signal)
    if (signal.aborted) return
    if (liveAccess() !== accessAtStart) throw new Error('登录状态已变更，请重试。')
    const latestLabels = liveLabels()
    const latestRooms = rooms()
    const anchorNames = new Map(deduped.map(anchor => [anchor.id, anchor.name]))
    const byId = new Map(channels.map(channel => [channel.id, channel]))
    const resolvedRooms = deduped
      .map(anchor => byId.get(anchor.id))
      .filter((channel): channel is LiveChannel => Boolean(channel))
      .map(channel => {
        const existing = latestLabels.get(channel.id)
        return biliRoom(channel, existing?.name || channel.name || anchorNames.get(channel.id) || channel.id)
      })
    if (!resolvedRooms.length) throw new Error('没有查到可接入的直播间。')

    let nextRooms = [...latestRooms]
    for (const room of resolvedRooms) {
      const idx = nextRooms.findIndex(entry => entry.id === room.id)
      if (idx >= 0) nextRooms[idx] = room
      else nextRooms.push(room)
    }
    if (nextRooms.length > roomLimit) {
      const remaining = Math.max(0, roomLimit - latestRooms.length)
      throw new Error(`观看台最多容纳 ${roomLimit} 路，当前还可新增 ${remaining} 路。`)
    }
    const nextBiliCount = nextRooms.filter(entry => Boolean(entry.bili)).length
    if (nextBiliCount > maxLiveRooms) {
      const remaining = Math.max(0, maxLiveRooms - latestLabels.size)
      throw new Error(`最多同时接入 ${maxLiveRooms} 个 B 站直播间，当前还可新增 ${remaining} 路。`)
    }
    setRooms(nextRooms)
    saveLiveSelection(nextRooms.flatMap(entry => entry.bili && entry.autoJoinOrder === undefined ? [entry.bili] : []))
    const currentLayout = layout()
    if (currentLayout !== 'auto' && nextRooms.length > currentLayout) changeLayout('auto')
    selectManualFocus(resolvedRooms[0].id)
  }

  function removeRoomById(roomId: string) {
    const targetRoom = roomsById().get(roomId)
    setPinned(previous => previous.filter(id => id !== roomId))
    setSelected(previous => previous.filter(id => id !== roomId))
    if (mixTracks()?.has(roomId)) setTrackVolume(roomId)
    if (manualPans().has(roomId)) setRoomPan(roomId, undefined)
    if (focus() === roomId) setFocus(undefined)
    if (lastSelectedRoom() === roomId) setLastSelectedRoom(undefined)
    if (targetRoom?.bili && targetRoom.autoJoinOrder === undefined) {
      const biliId = targetRoom.bili.id
      updateSetup(previous => ({ rooms: previous.rooms.filter(id => id !== biliId) }))
    }
    // A waiting slot (or one just filled by another probe) might not be
    // marked handled yet. Remove it and exclude late results in one write.
    const biliId = targetRoom?.bili?.id
    const suppress = biliId && (targetRoom.restoringPlayback || targetRoom.bili?.live === true)
      && setup().autoJoin.includes(biliId)
    setWall(previous => ({
      ...previous,
      rooms: previous.rooms.filter(entry => entry.id !== roomId),
      handled: suppress ? new Set(previous.handled).add(biliId) : previous.handled,
    }))
  }

  function swapRooms(from: string, to: string) {
    autoFocusTracker.noteManualInteraction()
    const lead = (id: string) => id === from ? to : id === to ? from : id
    const currentPinned = pinned()
    const currentRooms = rooms()
    const changesPrimary = currentPinned.includes(from) !== currentPinned.includes(to)
    const ordered = swapPositions(currentRooms, currentRooms.findIndex(room => room.id === from), currentRooms.findIndex(room => room.id === to))
    if (liveLabels().size) updateSetup({ rooms: ordered.flatMap(room => room.bili && room.autoJoinOrder === undefined ? [room.bili.id] : []) })
    setRooms(previous => swapPositions(previous, previous.findIndex(room => room.id === from), previous.findIndex(room => room.id === to)))
    if (currentPinned.includes(from) || currentPinned.includes(to)) setPinned(previous => previous.map(lead))
    if (changesPrimary) {
      setFocus(previous => previous && currentPinned.includes(previous) ? lead(previous) : previous)
    }
    setKeyboardPreview(undefined)
    setHover(undefined)
    setHoverPreview(undefined)
  }

  return {
    loadSamples, followedLiveCount, loadLive, restoreNotice, watchRoom, dropWatch, addRoom, addRoomsBatch,
    removeRoomById, swapRooms,
  }
}

export type RoomActions = ReturnType<typeof useRoomActions>

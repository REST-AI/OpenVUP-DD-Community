import { createEffect, createMemo } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { AudioMix, ManualPan } from '../mixer.ts'
import { focusAudioPlan, roomAudioContent } from '../focus-audio.ts'
import type { WallState } from './use-wall-state.ts'
import type { MediaSettings } from './use-media-settings.ts'
import type { Panels } from './use-panels.ts'
import type { MediaSession } from './use-media-session.ts'
import type { AccountSession } from './use-account-session.ts'

export type PaneSlot = { id: string; label?: string; empty?: boolean; content: () => JSX.Element }

export function useWallFocus(deps: {
  wallState: WallState
  mediaSettings: MediaSettings
  panels: Panels
  mediaSession: MediaSession
  accountSession: AccountSession
}) {
  const {
    rooms, layout, focus, setFocus, setLastSelectedRoom, setSelected, pinned, setPinned, hover,
    setHover, hoverPreview, setHoverPreview, keyboardPreview, setKeyboardPreview,
  } = deps.wallState
  const {
    diagonal, distance, audio, setAudio, setAudioError, audioMode, setAudioMode, mixTracks,
    setMixTracks, manualPans, setManualPans, hoverAudio, autoFocusEnabled, setAutoFocusNote,
    ambient, master, mutes, setMutes,
  } = deps.mediaSettings
  const { studioRoomId, setStudioRoomId, studioClipMuted } = deps.panels
  const { mixer, captionManager, autoFocusTracker, captionSettings } = deps.mediaSession
  const { setup } = deps.accountSession

  let danmakuCounts: Record<string, number> = {}
  const slotContentCache = new Map<string, () => JSX.Element>()
  const slotCache = new Map<string, PaneSlot>()

  createEffect(
    () => rooms(),
    currentRooms => {
      const ids = new Set(currentRooms.map(room => room.id))
      const keep = (previous: string[]) => previous.every(id => ids.has(id)) ? previous : previous.filter(id => ids.has(id))
      setPinned(keep)
      setSelected(keep)
      setFocus(previous => previous && ids.has(previous) ? previous : undefined)
      setStudioRoomId(previous => previous && ids.has(previous) ? previous : undefined)
      setKeyboardPreview(previous => previous && ids.has(previous) ? previous : undefined)
      for (const id of slotContentCache.keys()) {
        if (!ids.has(id)) {
          slotContentCache.delete(id)
          slotCache.delete(id)
        }
      }
    },
  )

  const viewingDistance = createMemo(() =>
    +diagonal() > 0 && +distance() > 0 ? { diagonalInches: +diagonal(), distanceCm: +distance() } : undefined,
  )

  const visible = createMemo(() => {
    const currentLayout = layout()
    const currentRooms = rooms()
    if (currentLayout === 1) {
      const target = currentRooms.find(room => room.id === focus()) ?? currentRooms[0]
      return target ? [target] : []
    }
    return currentLayout === 'auto' ? currentRooms : currentRooms.slice(0, currentLayout)
  })
  const visibleIds = createMemo(() => visible().map(room => room.id))
  const activePinned = createMemo(() => {
    const ids = visibleIds()
    return pinned().filter(id => ids.includes(id))
  })
  const singlePane = createMemo(() => layout() === 1 || visible().length <= 1)
  const focused = createMemo(() => visible().find(room => room.id === focus()))
  const studioRoom = createMemo(() => {
    const targetId = studioRoomId()
    return targetId ? visible().find(room => room.id === targetId) : undefined
  })
  const dualFocus = createMemo(() => !studioRoom() && !singlePane() && activePinned().length === 2)
  const danmakuRoom = createMemo(() => {
    const currentStudio = studioRoom()
    if (currentStudio) return currentStudio
    const currentVisible = visible()
    if (currentVisible.length === 1) return currentVisible[0]
    const currentPinned = pinned()
    return currentPinned.length === 1 ? currentVisible.find(room => room.id === currentPinned[0]) : undefined
  })
  const hovered = createMemo(() => hoverPreview() === hover() ? hoverPreview() : undefined)
  const preview = createMemo(() => !studioRoom() && !singlePane() && !pinned().length ? keyboardPreview() ?? hovered() : undefined)
  const audioPreviewId = createMemo(() => {
    if (!hoverAudio() || studioRoom() || singlePane()) return undefined
    const id = keyboardPreview() ?? hovered()
    return id && visibleIds().includes(id) && !mutes().has(id) ? id : undefined
  })
  const audioFocusId = createMemo(() => studioRoom()?.id ?? focused()?.id ?? visibleIds()[0])
  const collaborationFocus = createMemo(() => {
    const room = studioRoom() ?? focused() ?? visible()[0]
    const id = room?.bili?.id
    if (!room || !id) return undefined
    const members = setup().collaborationGroups.find(group => group.includes(id))
    return members ? { room, members: new Set(members) } : undefined
  })
  // A pair always has two independent comment surfaces. Keep group audio,
  // event history and SC routing attached to the selected room.
  const overlayGroup = createMemo(() => dualFocus() ? undefined : collaborationFocus())
  const danmakuLayout = createMemo(() => {
    if (studioRoom() || visible().length === 1 || activePinned().length || overlayGroup()) return 'focused'
    return setup().crossPane ? 'shared' : 'grid'
  })
  const audioGroups = createMemo(() => {
    const groups = new Map<string, string>()
    for (const members of setup().collaborationGroups) {
      for (const id of members) groups.set(`bili-${id}`, members[0])
    }
    return groups
  })
  const audioPlan = createMemo(() => {
    const groups = audioGroups()
    const preferences = setup().roomAudioContent
    return focusAudioPlan(visible().map(room => ({
      id: room.id,
      group: groups.get(room.id),
      content: room.bili ? roomAudioContent(room.bili.title, preferences[room.bili.id]) : 'other',
    })), audioFocusId(), studioRoom() ? [] : activePinned(), mutes())
  })
  const effectiveMixTracks = createMemo(() => {
    const tracks = mixTracks()
    const groups = audioGroups()
    if (!tracks || !groups.size) return tracks
    const routed = new Map<string, number>()
    const muted = mutes()
    const active = collaborationFocus()
    const activeGroup = active && groups.get(active.room.id)
    const occupied = new Set<string>()
    let focusVolume = 0
    for (const id of visibleIds()) {
      const volume = tracks.get(id)
      if (volume === undefined || volume <= 0 || muted.has(id)) continue
      const group = groups.get(id)
      if (group && group === activeGroup) {
        focusVolume = Math.max(focusVolume, volume)
      } else if (!group || !occupied.has(group)) {
        routed.set(id, volume)
        if (group) occupied.add(group)
      }
    }
    if (active && focusVolume > 0 && !muted.has(active.room.id)) {
      routed.set(active.room.id, tracks.get(active.room.id) ?? focusVolume)
    }
    return routed
  })
  const audioRoute = createMemo<AudioMix>(() => {
    const previewId = audioPreviewId()
    if (previewId) return { focus: previewId, background: 0 }
    const pans = manualPans()
    return audioMode() === 'mix'
      ? { selected: effectiveMixTracks() ?? new Map(), manualPans: pans }
      : { ...audioPlan(), background: ambient() / 100, manualPans: pans }
  })

  function selectManualFocus(id: string) {
    setLastSelectedRoom(id)
    autoFocusTracker.noteManualInteraction()
    setAutoFocusNote('')
    setFocus(id)
  }

  createEffect(
    () => autoFocusEnabled(),
    enabled => {
      if (!enabled) {
        setAutoFocusNote('')
        return
      }
      const timer = window.setInterval(() => {
        if (document.hidden || pinned().length > 0) return
        const currentVisible = visible()
        const voice = mixer.getVoiceActivity()
        const signals = currentVisible.map(room => ({
          roomId: room.id,
          voiceActive: Boolean(voice.get(room.id)),
          danmakuCount: room.bili ? (danmakuCounts[room.bili.id] ?? 0) : 0,
        }))
        const decision = autoFocusTracker.evaluate(signals, focus())
        if (decision.target) {
          const targetRoom = currentVisible.find(room => room.id === decision.target)
          setFocus(decision.target)
          if (targetRoom && decision.reason) setAutoFocusNote(`${targetRoom.name} · ${decision.reason}`)
        }
      }, 2000)
      return () => window.clearInterval(timer)
    },
  )

  createEffect(
    () => ({ hover: hover(), singlePane: singlePane() }),
    ({ hover: nextHover, singlePane: isSingle }) => {
      if (isSingle) {
        setHover(undefined)
        setHoverPreview(undefined)
        setKeyboardPreview(undefined)
        return
      }
      if (!nextHover) return
      const timer = window.setTimeout(() => setHoverPreview(nextHover), 120)
      return () => window.clearTimeout(timer)
    },
  )

  createEffect(
    () => ({
      route: audioRoute(),
      master: master(),
      audio: audio(),
      mutes: mutes(),
      clipMuted: studioClipMuted(),
    }),
    state => {
      mixer.mix(state.route, state.master / 100, state.mutes, state.audio && !state.clipMuted)
    },
  )

  createEffect(
    () => ({
      visibleRoomIds: visibleIds(),
      focusedRoomId: focused()?.id,
      pinnedRoomIds: activePinned(),
      settings: captionSettings(),
    }),
    next => {
      captionManager.sync(next)
    },
  )

  async function toggleAudio() {
    if (audio()) { setAudio(false); return }
    try {
      await mixer.unlock()
      setAudio(true)
      setAudioError(false)
    } catch {
      setAudioError(true)
    }
  }

  function openMix() {
    const currentAudible = audioFocusId()
    if (!mixTracks() && currentAudible) setMixTracks(new Map([[currentAudible, 1]]))
    setAudioMode('mix')
  }

  function setTrackVolume(id: string, volume?: number) {
    setMixTracks(previous => {
      const tracks = new Map(previous)
      if (volume === undefined) tracks.delete(id)
      else tracks.set(id, volume)
      return tracks
    })
  }

  function setRoomPan(id: string, pan: ManualPan | undefined) {
    setManualPans(previous => {
      const next = new Map(previous)
      if (pan === undefined) next.delete(id)
      else next.set(id, pan)
      return next
    })
  }

  function toggleRoomMute(id: string) {
    setMutes(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function handleDanmakuCounts(counts: Record<string, number>) {
    danmakuCounts = counts
  }

  return {
    slotContentCache, slotCache, viewingDistance, visible, visibleIds, activePinned, singlePane, dualFocus,
    focused, studioRoom, danmakuRoom, danmakuLayout, hovered, preview, collaborationFocus, overlayGroup, audioPlan, audioRoute,
    selectManualFocus, toggleAudio, openMix, setTrackVolume, setRoomPan, toggleRoomMute,
    handleDanmakuCounts,
  }
}

export type WallFocus = ReturnType<typeof useWallFocus>

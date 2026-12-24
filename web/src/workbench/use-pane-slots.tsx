import { createMemo, lazy } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Plus } from '../icons.tsx'
import { toggleSelection } from '../panes.ts'
import type { Room } from '../RoomTile.tsx'
import type { WallState } from './use-wall-state.ts'
import type { MediaSettings } from './use-media-settings.ts'
import type { MediaSession } from './use-media-session.ts'
import type { AccountSession } from './use-account-session.ts'
import type { RoomPlayback } from './use-room-playback.ts'
import type { LiveRooms } from './use-live-rooms.ts'
import type { PaneSlot, WallFocus } from './use-wall-focus.ts'
import type { Navigation } from './use-navigation.ts'
import type { RoomActions } from './use-room-actions.ts'

const RoomTile = lazy(() => import('../RoomTile.tsx'), { export: 'RoomTile' })

export function usePaneSlots(deps: {
  wallState: WallState
  mediaSettings: MediaSettings
  mediaSession: MediaSession
  accountSession: AccountSession
  roomPlayback: RoomPlayback
  liveRooms: LiveRooms
  wallFocus: WallFocus
  navigation: Navigation
  roomActions: RoomActions
}) {
  const {
    roomsById, layout, selected, setSelected, hover, setHover, setHoverPreview, keyboardPreview,
    setKeyboardPreview,
  } = deps.wallState
  const { qualityDirector, diagnostics, renderPerf, audio, master, mutes } = deps.mediaSettings
  const { mixer, captionManager, queue, recovery, captionSettings, captionSnapshot } = deps.mediaSession
  const { setup, liveAccess } = deps.accountSession
  const {
    playbackSessionKey, discoverPlaybackQualities, originalProbePending, needsOriginalProbe,
    refreshChannel,
  } = deps.roomPlayback
  const { danmakuAudience, registerDanmakuSurface, ddEngine } = deps.liveRooms
  const {
    slotContentCache, slotCache, viewingDistance, visible, activePinned, singlePane, dualFocus, focused,
    studioRoom, overlayGroup, danmakuLayout, audioRoute, selectManualFocus, toggleRoomMute,
  } = deps.wallFocus
  const { openAddFrom, enterStudioForRoom, triggerBlindCapture, togglePin, zoom } = deps.navigation
  const { removeRoomById } = deps.roomActions

  const focusActive = createMemo(() => !studioRoom() && !singlePane() && activePinned().length > 0)
  const singleFocusRoom = createMemo(() =>
    !studioRoom() && layout() !== 1 && visible().length > 1 && activePinned().length === 1 && selected().length === 0
      ? visible().find(room => room.id === activePinned()[0])
      : undefined,
  )
  // The header owns a pair. Larger groups and batch selection keep the floating controls.
  const showFocusBar = createMemo(() =>
    !studioRoom() && !singlePane() && !dualFocus() && (activePinned().length > 2 || selected().length > 0),
  )

  const addSourceSlot: PaneSlot = {
    id: 'add-source',
    empty: true,
    content: () => (
      <button class="empty-slot" type="button" onClick={event => openAddFrom(event.currentTarget, event)}>
        <span><Plus size={18} /></span>添加一个来源
      </button>
    ),
  }

  function getRoomSlotContent(roomId: string, initialRoom: Room): () => JSX.Element {
    const existing = slotContentCache.get(roomId)
    if (existing) return existing
    const factory = () => {
      let lastRoom = initialRoom
      const currentRoom = createMemo(() => {
        const found = roomsById().get(roomId)
        if (found) lastRoom = found
        return found ?? lastRoom
      })
      const pinIndex = createMemo(() => focusActive() ? activePinned().indexOf(roomId) : -1)
      const isAudible = createMemo(() => {
        if (!audio() || master() <= 0 || mutes().has(roomId)) return false
        const route = audioRoute()
        return 'selected' in route
          ? (route.selected.get(roomId) ?? 0) > 0
          : roomId === route.focus || roomId === route.secondary
      })
      const danmakuRole = createMemo(() => {
        const bili = currentRoom().bili
        if (!setup().overlay || !bili) return undefined
        if (danmakuLayout() === 'grid') return 'grid' as const
        const group = overlayGroup()
        const activeStudio = studioRoom()
        if (activeStudio) {
          if (activeStudio.id !== roomId) return undefined
          return group ? 'single' as const : 'primary' as const
        }
        if (group?.members.has(bili.id)) return group.room.id === roomId ? 'single' as const : undefined
        if (singlePane()) return 'single' as const
        if (pinIndex() >= 0) return 'primary' as const
        if (activePinned().length === 1) return 'rail' as const
        return undefined
      })
      const roomPulse = createMemo(() => {
        const bili = currentRoom().bili
        return bili ? ddEngine.snapshot().pulsesByRoom[bili.id] : undefined
      })
      const audienceLabel = createMemo(() => {
        const bili = currentRoom().bili
        return bili && liveAccess() && bili.live !== false ? danmakuAudience()[bili.id] : undefined
      })
      return (
        <RoomTile
          room={currentRoom()}
          audienceLabel={audienceLabel()}
          selected={roomId === focused()?.id}
          danmakuRole={danmakuRole()}
          onDanmakuTarget={danmakuRole() ? registerDanmakuSurface : undefined}
          captionSnapshot={captionSnapshot().rooms.get(roomId)}
          captionSettings={captionSettings()}
          captionProviderNativeFillers={Boolean(captionSnapshot().selectedProvider?.fillers)}
          onRetryCaption={() => { void captionManager.retryRoom(roomId) }}
          audible={isAudible()}
          muted={mutes().has(roomId)}
          expanded={layout() === 1 || pinIndex() >= 0}
          focusActive={focusActive()}
          pinIndex={pinIndex() >= 0 ? pinIndex() : undefined}
          pinCount={focusActive() ? activePinned().length : undefined}
          multiSelected={selected().includes(roomId)}
          draggable={!singlePane()}
          diagnostics={diagnostics()}
          renderPerf={diagnostics() ? renderPerf() : undefined}
          director={qualityDirector}
          viewingDistance={viewingDistance()}
          mixer={mixer}
          queue={queue}
          recovery={recovery}
          playbackSessionKey={playbackSessionKey()}
          discoverQualities={discoverPlaybackQualities}
          originalProbePending={originalProbePending().has(roomId)
            || needsOriginalProbe(currentRoom(), playbackSessionKey())}
          refreshChannel={refreshChannel}
          onFocus={() => selectManualFocus(roomId)}
          onSelect={() => setSelected(previous => toggleSelection(previous, roomId))}
          onHover={active => {
            if (active) {
              if (hover() === roomId && !keyboardPreview()) return
              setKeyboardPreview(undefined)
              setHover(roomId)
            } else {
              setHover(previous => previous === roomId ? undefined : previous)
              setHoverPreview(previous => previous === roomId ? undefined : previous)
            }
          }}
          onZoom={() => zoom(roomId)}
          onTogglePin={!singlePane() ? () => togglePin(roomId) : undefined}
          onMute={() => toggleRoomMute(roomId)}
          onRemove={() => removeRoomById(roomId)}
          inStudio={studioRoom()?.id === roomId}
          pulse={roomPulse()}
          onInspectPulse={ev => enterStudioForRoom(roomId, { at: ev.occurredAt, seq: ev.seq })}
          onDismissPulse={() => {
            const bili = currentRoom().bili
            if (bili) ddEngine.acknowledgePulse(bili.id)
          }}
          onEnterStudio={() => enterStudioForRoom(roomId)}
          onBlindCapture={() => triggerBlindCapture(roomId)}
        />
      )
    }
    slotContentCache.set(roomId, factory)
    return factory
  }

  const slots = createMemo<PaneSlot[]>(() => {
    const currentVisible = visible()
    const list: PaneSlot[] = currentVisible.map(room => {
      const cached = slotCache.get(room.id)
      if (cached && cached.label === room.name) return cached
      const nextSlot: PaneSlot = {
        id: room.id,
        label: room.name,
        content: getRoomSlotContent(room.id, room),
      }
      slotCache.set(room.id, nextSlot)
      return nextSlot
    })
    const currentLayout = layout()
    if ((currentLayout === 4 || (currentLayout === 'auto' && currentVisible.length === 3)) && currentVisible.length > 0 && currentVisible.length < 4) {
      list.push(addSourceSlot)
    }
    return list
  })

  return {
    singleFocusRoom, showFocusBar, slots,
  }
}

export type PaneSlots = ReturnType<typeof usePaneSlots>

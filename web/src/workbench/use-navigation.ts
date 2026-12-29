import { createEffect, onSettled } from 'solid-js'
import { focusTargets, previewStep, togglePinnedRoom, type PaneLayout as Layout } from '../panes.ts'
import type { Room } from '../RoomTile.tsx'
import type { SourcesPanelTab } from '../SourcesPanel.tsx'
import { matchGlobalShortcut, matchLayoutShortcut, type DDEvent, type DDTimelineMarker } from '../dd-events.ts'
import { matchClipShortcut } from '../studio-clipper-model.ts'
import type { StudioClipper } from '../use-studio-clipper.ts'
import { useDesktopUpdate } from '../use-desktop-update.ts'
import { createDDFocusBus } from '../dd-focus-bus.ts'
import type { StudioContextAnchor } from '../StudioWorkspace.tsx'
import { tutorialSeenKey, classifyAddOpenSource } from './workbench-settings.ts'
import type { WallState } from './use-wall-state.ts'
import type { Panels } from './use-panels.ts'
import type { ControlsMotion } from './use-controls-motion.ts'
import type { MediaSession } from './use-media-session.ts'
import type { AccountSession } from './use-account-session.ts'
import type { LiveRooms } from './use-live-rooms.ts'
import type { WallFocus } from './use-wall-focus.ts'

export function useNavigation(deps: {
  wallState: WallState
  panels: Panels
  controlsMotion: ControlsMotion
  mediaSession: MediaSession
  accountSession: AccountSession
  liveRooms: LiveRooms
  wallFocus: WallFocus
  transitionStudio: (next: string | undefined, commit: () => void, immediate?: boolean) => void
  clipper?: StudioClipper
}) {
  const {
    rooms, roomsById, initialLayout, layout, setLayout, setResetVersion, focus, setFocus, selected,
    setSelected, pinned, setPinned, setDualArrangement, setHover, setHoverPreview, keyboardPreview,
    setKeyboardPreview, setAutoLayoutTooltipDismissed, autoLayoutTooltipOpen,
  } = deps.wallState
  const {
    sampleMenu, showAdd, setShowAdd, setAddOpenSource, setShowAutoJoin, showSources,
    setShowSources, setSourcesTab, showTutorial, setShowTutorial, showFeedback, setShowFeedback,
    applePlatform, setStudioRoomId, setStudioAnchor, setStudioInspectedUid, showSpotlight,
    setShowSpotlight, setMarkerToast, setLocalMarkers, dialogRefs, setShowWelcome, superChatOpen,
    setSuperChatOpen, composerOpen, setComposerOpen, setIngestMenuOpen, setMoreMenuOpen,
  } = deps.panels
  const { showControls, setControlsOpen, controlsRefs } = deps.controlsMotion
  const { autoFocusTracker } = deps.mediaSession
  const { setup, updateSetup, liveAccess, eventIdentity, accountPickerOpen } = deps.accountSession
  const { ddEngine, composerRooms, reviewAutoJoin } = deps.liveRooms
  const {
    visible, visibleIds, singlePane, focused, studioRoom, hovered, preview, selectManualFocus,
    toggleAudio,
  } = deps.wallFocus

  const modalOpen = () => showAdd() || showSources() || reviewAutoJoin() || showTutorial() || showFeedback() || superChatOpen() || sampleMenu() || accountPickerOpen() || showSpotlight()
  const update = useDesktopUpdate(() => Boolean(modalOpen() || deps.clipper?.libraryOpen()
    || composerOpen() || deps.panels.ingestMenuOpen() || deps.panels.moreMenuOpen()))

  let previousLayout: Layout = initialLayout
  let markerToastTimer: number | undefined

  function dismissWelcome() {
    setShowWelcome(false)
    try { localStorage.setItem(tutorialSeenKey, '1') } catch { /* This session can still dismiss the tip. */ }
  }

  function recordAddOpener(opener?: HTMLElement | null, event?: MouseEvent, origin?: DOMRect) {
    dialogRefs.addOrigin = origin
    dialogRefs.addOpenerEl = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setAddOpenSource(classifyAddOpenSource(event))
  }

  function openAddFrom(opener?: HTMLElement | null, event?: MouseEvent, origin?: DOMRect) {
    recordAddOpener(opener, event, origin)
    setShowAdd(true)
  }

  function closeAdd() {
    setAddOpenSource('default')
    setShowAdd(false)
  }

  function openTutorial(opener?: HTMLElement | null) {
    dialogRefs.tutorialOpenerEl = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    dismissWelcome()
    setShowTutorial(true)
  }

  function openFeedback(opener?: HTMLElement | null) {
    dialogRefs.feedbackOpenerEl = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setShowFeedback(true)
  }

  function openAutoJoin(opener?: HTMLElement | null, origin?: DOMRect) {
    dialogRefs.autoJoinOrigin = origin
    dialogRefs.autoJoinOpenerEl = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setShowAutoJoin(true)
  }

  function openSources(tab: SourcesPanelTab = 'active', opener?: HTMLElement | null) {
    dialogRefs.sourcesOpenerEl = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setSourcesTab(tab)
    setShowSources(true)
  }

  function openSuperChat(opener?: HTMLElement | null) {
    dialogRefs.superChatOpenerEl = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setSuperChatOpen(true)
  }

  let composerOpener: HTMLElement | null = null

  function focusComposer() {
    deps.controlsMotion.closeDrawer()
    composerOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (composerOpen()) controlsRefs.wallEl?.querySelector<HTMLInputElement>('.composer-input-wrap input')?.focus()
    else setComposerOpen(true)
  }

  function toggleComposer() {
    if (composerOpen()) setComposerOpen(false)
    else focusComposer()
  }

  function openSpotlight(opener?: HTMLElement | null) {
    dialogRefs.spotlightOpenerEl = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    ddEngine.clearUnreadHighCount()
    setShowSpotlight(true)
  }

  function enterStudioForRoom(roomId: string, anchor?: StudioContextAnchor, inspectUid?: string) {
    const target = roomsById().get(roomId)
    if (!target) return
    deps.transitionStudio(roomId, () => {
      // A single pane follows focus directly. Only a fixed grid can exclude the target.
      if (layout() !== 1 && layout() !== 'auto' && !visible().some(room => room.id === roomId)) {
        previousLayout = 'auto'
        setLayout('auto')
      }
      selectManualFocus(roomId)
      setStudioRoomId(roomId)
      setStudioAnchor(anchor)
      if (inspectUid !== undefined) setStudioInspectedUid(inspectUid)
      if (target.bili) ddEngine.acknowledgePulse(target.bili.id)
    })
  }

  function enterStudioForBiliId(biliId: string, anchor?: StudioContextAnchor, inspectUid?: string) {
    const target = rooms().find(room => room.bili?.id === biliId)
    if (target) enterStudioForRoom(target.id, anchor, inspectUid)
  }

  function exitStudio() {
    // The replay surface and scrubber cannot be held as a retiring live timeline.
    const fromClip = deps.clipper?.subMode() === 'clip'
    deps.transitionStudio(undefined, () => {
      deps.clipper?.exitClipMode()
      setStudioRoomId(undefined)
      setStudioAnchor(undefined)
    }, fromClip)
  }

  const studioRooms = () => layout() === 1 ? rooms() : visible()

  function triggerBlindCapture(explicitRoomId?: string) {
    const target = (explicitRoomId ? roomsById().get(explicitRoomId) : undefined)
      ?? studioRoom()
      ?? visible().find(room => room.id === (keyboardPreview() ?? hovered()))
      ?? focused()
      ?? visible()[0]
    if (!target || !deps.clipper) return
    deps.clipper.captureBlindCue(target, true)
  }

  function stepStudioRoom(delta: -1 | 1) {
    const current = studioRoom()
    const list = studioRooms()
    if (!current || list.length <= 1) return
    const idx = list.findIndex(room => room.id === current.id)
    if (idx < 0) return
    const next = list[(idx + delta + list.length) % list.length]
    if (deps.clipper?.subMode() === 'clip') {
      deps.clipper.switchClipSource(next.id, id => enterStudioForRoom(id))
    } else {
      enterStudioForRoom(next.id)
    }
  }

  function jumpHotRoom(delta: -1 | 1) {
    const pulses = Object.keys(ddEngine.snapshot().pulsesByRoom)
    const highRooms = pulses.length
      ? pulses
      : [...new Set(ddEngine.snapshot().recentHighValue.map(ev => ev.roomId))]
    const candidateRooms = highRooms
      .map(biliId => rooms().find(room => room.bili?.id === biliId))
      .filter((room): room is Room => Boolean(room))
    if (!candidateRooms.length) return
    const activeId = studioRoom()?.id ?? focused()?.id
    const idx = candidateRooms.findIndex(room => room.id === activeId)
    const next = idx < 0
      ? candidateRooms[0]
      : candidateRooms[(idx + delta + candidateRooms.length) % candidateRooms.length]
    if (studioRoom()) enterStudioForRoom(next.id)
    else focusRoomFromList(next.id)
  }

  function showMarkerNotice(message: string) {
    window.clearTimeout(markerToastTimer)
    setMarkerToast(message)
    markerToastTimer = window.setTimeout(() => setMarkerToast(''), 2000)
  }

  async function triggerQuickMarker(triggerEvent?: DDEvent) {
    const target = studioRoom()
      ?? visible().find(room => room.id === (keyboardPreview() ?? hovered()))
      ?? focused()
      ?? visible()[0]
    if (!target) return
    if (target.bili && liveAccess()) {
      const created = await ddEngine.createMarker({
        roomId: target.bili.id,
        triggerSeq: triggerEvent?.seq,
        occurredAt: triggerEvent?.occurredAt,
      })
      if (created) {
        showMarkerNotice(`📌 已记录高光打点 · ${target.name}`)
        return
      }
    }
    const now = Date.now()
    const localId = target.bili?.id ?? target.id
    const fallbackMarker: DDTimelineMarker = {
      id: `local-mk:${crypto.randomUUID()}`,
      roomId: localId,
      roomSessionId: `${localId}:local`,
      occurredAt: triggerEvent?.occurredAt ?? now,
      createdAt: now,
      label: triggerEvent ? `${triggerEvent.sender ? `${triggerEvent.sender}：` : ''}${triggerEvent.text}`.slice(0, 80) : `高光打点 · ${target.name}`,
    }
    setLocalMarkers(prev => [fallbackMarker, ...prev].slice(0, 200))
    showMarkerNotice(`📌 已记录高光打点 · ${target.name}`)
  }

  let focusBusRef: ReturnType<typeof createDDFocusBus> | undefined

  function setHighlightUids(highlightUids: string[]) {
    updateSetup({ highlightUids }, saved => focusBusRef?.post({ type: 'uid-watch-sync', highlightUids: saved }))
  }

  function toggleHighlightUid(uid: string) {
    const uids = setup().highlightUids
    setHighlightUids(uids.includes(uid) ? uids.filter(item => item !== uid) : [...uids, uid])
  }

  function changeLayout(next: Layout) {
    if (next !== 1) previousLayout = next
    setLayout(next)
    equalize()
  }

  function togglePin(id: string) {
    autoFocusTracker.noteManualInteraction()
    if (layout() === 1) {
      changeLayout(previousLayout)
      return
    }
    const currentVisible = visible()
    if (currentVisible.length <= 1) return
    const next = togglePinnedRoom(pinned(), visibleIds(), id)
    setPinned(next)
    setSelected([])
    if (next.includes(id)) {
      setFocus(id)
    } else if (focus() === id) {
      setFocus(next[0])
    }
    setHover(undefined)
    setHoverPreview(undefined)
    setKeyboardPreview(undefined)
  }

  function focusSelected(id: string) {
    const currentVisible = visible()
    const currentVisibleIds = visibleIds()
    const currentSelected = selected()
    if (currentVisible.length <= 1 || !currentVisibleIds.includes(id) || !currentSelected.includes(id)) return
    autoFocusTracker.noteManualInteraction()
    setPinned(focusTargets(currentVisibleIds, currentSelected, id))
    setSelected([])
    setFocus(id)
    setHover(undefined)
    setHoverPreview(undefined)
    setKeyboardPreview(undefined)
  }

  function swapPinnedPair() {
    autoFocusTracker.noteManualInteraction()
    setPinned(previous => previous.length >= 2 ? [previous[1], previous[0], ...previous.slice(2)] : previous)
  }

  function zoom(id: string) {
    if (layout() !== 1 && selected().includes(id)) focusSelected(id)
    else togglePin(id)
  }

  function equalize() {
    setPinned([])
    setSelected([])
    setDualArrangement('auto')
    setHover(undefined)
    setHoverPreview(undefined)
    setKeyboardPreview(undefined)
    setResetVersion(value => value + 1)
  }

  function focusRoomFromList(targetId: string) {
    if (studioRoom()) {
      enterStudioForRoom(targetId)
      return
    }
    if (layout() !== 1 && !visible().some(entry => entry.id === targetId)) {
      changeLayout(rooms().length > 16 ? 32 : 16)
    }
    selectManualFocus(targetId)
  }

  createEffect(eventIdentity, owner => {
    if (!owner) return
    const bus = createDDFocusBus(msg => {
      if (eventIdentity() !== owner) return
      if (msg.type === 'hello') {
        bus.post({
          type: 'rooms-sync',
          biliRooms: rooms().flatMap(room => room.bili ? [{ id: room.bili.id, name: room.name, title: room.bili.title, ownerUid: room.bili.ownerUid }] : []),
          focusedBiliId: (studioRoom() ?? focused())?.bili?.id,
          workspaceMode: studioRoom() ? 'studio' : 'wall',
          studioBiliId: studioRoom()?.bili?.id,
        })
      } else if (msg.type === 'focus-request') {
        const target = rooms().find(room => room.bili?.id === msg.biliRoomId)
        if (target) {
          if (studioRoom()) enterStudioForRoom(target.id)
          else focusRoomFromList(target.id)
        }
      } else if (msg.type === 'studio-request') {
        enterStudioForBiliId(
          msg.biliRoomId,
          msg.anchorAt !== undefined || msg.anchorSeq !== undefined
            ? { at: msg.anchorAt ?? Date.now(), seq: msg.anchorSeq }
            : undefined,
        )
      } else if (msg.type === 'wall-request') {
        exitStudio()
      } else if (msg.type === 'uid-watch-sync') {
        deps.accountSession.receiveHighlightUids(msg.highlightUids)
      }
    }, undefined, owner)
    focusBusRef = bus
    return () => {
      bus.close()
      focusBusRef = undefined
    }
  })

  onSettled(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229 || deps.clipper?.libraryOpen() || update.open()) return
      const target = event.target
      const anyModalOpen = modalOpen()
      const inEditable = target instanceof HTMLElement && Boolean(target.closest('input, textarea, select, [role="combobox"], .dd-stepper button, .dd-color-field, [contenteditable]'))
      if (target instanceof Element && target.closest('.dd-choice[aria-expanded="true"], .dd-choice-menu, .dd-palette')) return

      if (!event.metaKey && !event.ctrlKey && !event.altKey &&
        document.querySelector(':is(.desktop-account-panel, .studio-marker-popover, .dual-focus-menu):not([inert])')) return

      // Keep unmodified keys in the open menu. Chords such as Ctrl/Cmd+K
      // still go through the existing menu dismissal and focus handling.
      if ((deps.panels.ingestMenuOpen() || deps.panels.moreMenuOpen())
        && !event.metaKey && !event.ctrlKey && !event.altKey) return

      const globalAction = matchGlobalShortcut(event, {
        apple: applePlatform,
        inEditable,
        modalOpen: anyModalOpen,
        studioActive: Boolean(studioRoom()),
      })

      if (globalAction === 'spotlight') {
        event.preventDefault()
        setIngestMenuOpen(false)
        setMoreMenuOpen(false)
        if (showSpotlight()) setShowSpotlight(false)
        else if (!anyModalOpen) openSpotlight()
        return
      }
      if (globalAction === 'sidebar-toggle') {
        event.preventDefault()
        setControlsOpen(!showControls())
        return
      }
      if (globalAction === 'marker') {
        event.preventDefault()
        void triggerQuickMarker()
        return
      }
      if (globalAction === 'audio-toggle') {
        event.preventDefault()
        void toggleAudio()
        return
      }
      if (globalAction === 'danmaku-toggle') {
        if (liveAccess()) {
          event.preventDefault()
          updateSetup({ overlay: !setup().overlay })
        }
        return
      }
      if (globalAction === 'sources-open') {
        event.preventDefault()
        openSources('active')
        return
      }
      if (globalAction === 'help-open') {
        event.preventDefault()
        openTutorial()
        return
      }
      if (globalAction === 'studio-toggle') {
        event.preventDefault()
        if (studioRoom()) exitStudio()
        else {
          const candidate = focused() ?? visible()[0]
          if (candidate) enterStudioForRoom(candidate.id)
        }
        return
      }
      if (globalAction === 'studio-prev-room') {
        event.preventDefault()
        stepStudioRoom(-1)
        return
      }
      if (globalAction === 'studio-next-room') {
        event.preventDefault()
        stepStudioRoom(1)
        return
      }
      if (globalAction === 'jump-prev-hot') {
        event.preventDefault()
        jumpHotRoom(-1)
        return
      }
      if (globalAction === 'jump-next-hot') {
        event.preventDefault()
        jumpHotRoom(1)
        return
      }
      if (globalAction === 'escape' && !anyModalOpen) {
        if (composerOpen() && (!inEditable || (target instanceof Element && target.closest('.danmaku-composer')))) {
          event.preventDefault()
          setComposerOpen(false)
          if (target instanceof Element && target.closest('.danmaku-composer')) {
            composerOpener?.focus({ preventScroll: true })
          }
          composerOpener = null
          return
        }
        if (studioRoom() && !inEditable) {
          event.preventDefault()
          if (deps.clipper?.subMode() === 'clip') deps.clipper.exitClipMode()
          else exitStudio()
          return
        }
      }
      if (event.key === '/' && !event.defaultPrevented && !event.repeat && !event.altKey && !event.ctrlKey
        && !event.metaKey && !inEditable && !anyModalOpen && liveAccess() && composerRooms().length) {
        event.preventDefault()
        focusComposer()
        return
      }

      const clipAction = deps.clipper
        ? matchClipShortcut(event, {
            apple: applePlatform,
            inEditable,
            modalOpen: anyModalOpen,
            studioActive: Boolean(studioRoom()),
            clipActive: deps.clipper.subMode() === 'clip',
          })
        : null
      if (clipAction && deps.clipper) {
        event.preventDefault()
        const clipper = deps.clipper
        if (clipAction === 'wall-blind-capture') {
          triggerBlindCapture()
        } else if (clipAction === 'toggle-clip-mode') {
          if (clipper.subMode() === 'clip') clipper.exitClipMode()
          else clipper.enterClipMode({ sourceId: studioRoom()?.id, anchorMs: deps.panels.studioAnchor()?.at })
        } else if (clipAction === 'mark-in') {
          clipper.markInAtPlayhead()
        } else if (clipAction === 'mark-out') {
          clipper.markOutAtPlayhead()
        } else if (clipAction === 'toggle-play') {
          clipper.togglePlay()
        } else if (clipAction === 'toggle-loop') {
          clipper.toggleLoop()
        } else if (clipAction === 'step-back-1s') {
          clipper.stepPlayhead(-1_000)
        } else if (clipAction === 'step-forward-1s') {
          clipper.stepPlayhead(1_000)
        } else if (clipAction === 'step-back-5s') {
          clipper.stepPlayhead(-5_000)
        } else if (clipAction === 'step-forward-5s') {
          clipper.stepPlayhead(5_000)
        } else if (clipAction === 'nudge-back-frame') {
          clipper.stepPlayhead(-200)
        } else if (clipAction === 'nudge-forward-frame') {
          clipper.stepPlayhead(200)
        } else if (clipAction === 'export-clip') {
          void clipper.submitExport()
        } else if (clipAction.startsWith('angle-')) {
          const idx = Number(clipAction.slice('angle-'.length)) - 1
          const targetSrc = clipper.orderedSources()[idx]
          if (targetSrc) clipper.switchClipSource(targetSrc.sourceId, id => enterStudioForRoom(id))
        }
        return
      }

      const layoutPreset = matchLayoutShortcut(event, {
        inEditable,
        modalOpen: anyModalOpen,
        studioActive: Boolean(studioRoom()),
      })
      if (layoutPreset !== null) {
        event.preventDefault()
        changeLayout(layoutPreset)
        return
      }

      if (anyModalOpen || Boolean(studioRoom()) || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented || inEditable) return
      if (event.key !== 'Escape' && target instanceof HTMLElement
        && target.closest('button, a') && !target.closest('.room-grid')) return
      const currentLayout = layout()
      const currentPinned = pinned()
      const currentSelected = selected()
      const currentPreview = preview()
      const currentVisibleIds = visibleIds()
      const currentKeyboardPreview = keyboardPreview()
      if (event.key === 'Escape') {
        if (autoLayoutTooltipOpen()) setAutoLayoutTooltipDismissed(true)
        else if (currentLayout === 1) changeLayout(previousLayout)
        else if (currentPinned.length || currentSelected.length || currentPreview) equalize()
        else return
      } else if (!singlePane() && !currentPinned.length && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
        setKeyboardPreview(previewStep(currentVisibleIds, currentLayout, currentKeyboardPreview ?? currentPreview ?? focus(), event.key))
        setHover(undefined)
        setHoverPreview(undefined)
      } else if (event.key === 'Enter' && !event.repeat && currentKeyboardPreview && currentVisibleIds.includes(currentKeyboardPreview)) {
        zoom(currentKeyboardPreview)
      } else return
      event.preventDefault()
    }
    window.addEventListener('keydown', handleKey)
    return () => {
      window.removeEventListener('keydown', handleKey)
      window.clearTimeout(markerToastTimer)
    }
  })

  createEffect(
    () => ({
      biliRooms: rooms().flatMap(room => room.bili ? [{ id: room.bili.id, name: room.name, title: room.bili.title, ownerUid: room.bili.ownerUid }] : []),
      focusedBiliId: (studioRoom() ?? focused())?.bili?.id,
      studioBiliId: studioRoom()?.bili?.id,
    }),
    state => {
      focusBusRef?.post({
        type: 'rooms-sync',
        biliRooms: state.biliRooms,
        focusedBiliId: state.focusedBiliId,
        workspaceMode: state.studioBiliId ? 'studio' : 'wall',
        studioBiliId: state.studioBiliId,
      })
    },
  )

  return {
    update, dismissWelcome, recordAddOpener, openAddFrom, closeAdd, openTutorial, openFeedback,
    openAutoJoin, openSources, openSuperChat, openSpotlight, enterStudioForRoom,
    studioRooms, toggleComposer, enterStudioForBiliId, exitStudio, focusRoomFromList, triggerQuickMarker, triggerBlindCapture, toggleHighlightUid, setHighlightUids,
    changeLayout, equalize, togglePin, focusSelected, swapPinnedPair, zoom,
  }
}

export type Navigation = ReturnType<typeof useNavigation>

import { createMemo, createSignal, createUniqueId, onSettled } from 'solid-js'
import { createDialogController } from '@ui-sdk/solid/dialog'
import type { SourcesPanelTab } from '../SourcesPanel.tsx'
import { isApplePlatform, shortcutLabels, type DDTimelineMarker } from '../dd-events.ts'
import { loadSidebarTab, saveSidebarTab, type SidebarTabId } from '../shell-controls.ts'
import type { StudioContextAnchor } from '../StudioWorkspace.tsx'
import type { RoomHistory } from '../support-library.ts'
import {
  type AddOpenSource,
  giftOverlayKey,
  readGiftOverlay,
  readInitialComposerFollowMode,
  readInitialWelcome,
  readSuperChatOverlay,
  superChatOverlayKey,
} from './workbench-settings.ts'
import type { GiftOverlaySettings } from '../gift-display.ts'

export function usePanels() {
  const [sampleMenu, setSampleMenu] = createSignal(false)
  const addDialogController = createDialogController()
  const [showAdd, setShowAdd] = createSignal(false)
  const [addOpenSource, setAddOpenSource] = createSignal<AddOpenSource>('default')
  const [showAutoJoin, setShowAutoJoin] = createSignal(false)
  const [showSources, setShowSources] = createSignal(false)
  const [sourcesTab, setSourcesTab] = createSignal<SourcesPanelTab>('active')
  const [showTutorial, setShowTutorial] = createSignal(false)
  const [showFeedback, setShowFeedback] = createSignal(false)
  const applePlatform = isApplePlatform()
  const platformKeys = shortcutLabels(applePlatform)
  const [studioRoomId, setStudioRoomId] = createSignal<string | undefined>(undefined)
  const [studioClipMuted, setStudioClipMuted] = createSignal(false)
  const [studioAnchor, setStudioAnchor] = createSignal<StudioContextAnchor | undefined>(undefined)
  const [studioInspectedUid, setStudioInspectedUid] = createSignal<string | undefined>(undefined)
  const [showSpotlight, setShowSpotlight] = createSignal(false)
  const [markerToast, setMarkerToast] = createSignal('')
  const [localMarkers, setLocalMarkers] = createSignal<DDTimelineMarker[]>([])
  const dialogRefs: {
    addOrigin?: DOMRect
    autoJoinOrigin?: DOMRect
    addOpenerEl: HTMLElement | null
    topbarAddEl: HTMLButtonElement | undefined
    topbarSpotlightEl: HTMLButtonElement | undefined
    spotlightOpenerEl: HTMLElement | null
    portraitAddEl: HTMLButtonElement | undefined
    tutorialOpenerEl: HTMLElement | null
    helpButtonEl: HTMLButtonElement | undefined
    feedbackOpenerEl: HTMLElement | null
    feedbackButtonEl: HTMLButtonElement | undefined
    sidebarTutorialEl: HTMLButtonElement | undefined
    autoJoinOpenerEl: HTMLElement | null
    sourcesOpenerEl: HTMLElement | null
    superChatOpenerEl: HTMLElement | null
  } = {
    addOpenerEl: null,
    topbarAddEl: undefined,
    topbarSpotlightEl: undefined,
    spotlightOpenerEl: null,
    portraitAddEl: undefined,
    tutorialOpenerEl: null,
    helpButtonEl: undefined,
    feedbackOpenerEl: null,
    feedbackButtonEl: undefined,
    sidebarTutorialEl: undefined,
    autoJoinOpenerEl: null,
    sourcesOpenerEl: null,
    superChatOpenerEl: null,
  }

  const [showWelcome, setShowWelcome] = createSignal(readInitialWelcome())
  const [superChatOpen, setSuperChatOpen] = createSignal(false)
  const [superChatOverlay, setSuperChatOverlay] = createSignal(readSuperChatOverlay())
  function updateSuperChatOverlay(patch: Partial<ReturnType<typeof readSuperChatOverlay>>) {
    const next = { ...superChatOverlay(), ...patch }
    setSuperChatOverlay(next)
    try { localStorage.setItem(superChatOverlayKey, JSON.stringify(next)) } catch { /* session only */ }
  }
  const showSuperChats = createMemo(() => superChatOverlay().visible && superChatOverlay().opacity > 0)
  const [activeSuperChatCount, setActiveSuperChatCount] = createSignal(0)
  const [giftOverlay, setGiftOverlay] = createSignal<GiftOverlaySettings>(readGiftOverlay())
  function updateGiftOverlay(patch: Partial<GiftOverlaySettings>) {
    const next: GiftOverlaySettings = { ...giftOverlay(), ...patch }
    setGiftOverlay(next)
    try { localStorage.setItem(giftOverlayKey, JSON.stringify(next)) } catch { /* session only */ }
  }
  const showGifts = createMemo(() => giftOverlay().threshold !== 'off' && giftOverlay().opacity > 0)
  const [giftPeekOpen, setGiftPeekOpen] = createSignal(false)
  const [giftHiddenSinceSeq, setGiftHiddenSinceSeq] = createSignal<number | undefined>(undefined)
  const composerHistory: { current: RoomHistory } = { current: {} }
  const [composerOpen, setComposerOpen] = createSignal(false)
  const [composerFollowMode, setComposerFollowMode] = createSignal(readInitialComposerFollowMode())
  const composerFollowModeLabel = createUniqueId()
  const [wheelRunning, setWheelRunning] = createSignal(false)
  const [sidebarTab, setSidebarTabSignal] = createSignal<SidebarTabId>(loadSidebarTab())
  const [ingestMenuOpen, setIngestMenuOpen] = createSignal(false)
  const [moreMenuOpen, setMoreMenuOpen] = createSignal(false)
  const menuRefs: {
    ingestMenuRootEl: HTMLDivElement | undefined
    moreMenuRootEl: HTMLDivElement | undefined
    giftPeekRootEl: HTMLDivElement | undefined
  } = {
    ingestMenuRootEl: undefined,
    moreMenuRootEl: undefined,
    giftPeekRootEl: undefined,
  }

  function selectSidebarTab(next: SidebarTabId) {
    setSidebarTabSignal(next)
    saveSidebarTab(next)
  }

  onSettled(() => {
    const closeMenusOutside = (event: Event) => {
      const target = event.target
      if (ingestMenuOpen() && menuRefs.ingestMenuRootEl && target instanceof Node && !menuRefs.ingestMenuRootEl.contains(target)) {
        setIngestMenuOpen(false)
      }
      if (moreMenuOpen() && menuRefs.moreMenuRootEl && target instanceof Node && !menuRefs.moreMenuRootEl.contains(target)) {
        setMoreMenuOpen(false)
      }
      if (giftPeekOpen() && menuRefs.giftPeekRootEl && target instanceof Node && !menuRefs.giftPeekRootEl.contains(target)) {
        setGiftPeekOpen(false)
      }
    }
    const closeMenusOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      if (ingestMenuOpen()) {
        event.preventDefault()
        event.stopPropagation()
        setIngestMenuOpen(false)
        menuRefs.ingestMenuRootEl?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus()
      } else if (moreMenuOpen()) {
        event.preventDefault()
        event.stopPropagation()
        setMoreMenuOpen(false)
        menuRefs.moreMenuRootEl?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus()
      } else if (giftPeekOpen()) {
        event.preventDefault()
        event.stopPropagation()
        setGiftPeekOpen(false)
        menuRefs.giftPeekRootEl?.querySelector<HTMLButtonElement>('button')?.focus()
      }
    }
    document.addEventListener('pointerdown', closeMenusOutside)
    document.addEventListener('focusin', closeMenusOutside)
    window.addEventListener('keydown', closeMenusOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', closeMenusOutside)
      document.removeEventListener('focusin', closeMenusOutside)
      window.removeEventListener('keydown', closeMenusOnEscape, true)
    }
  })

  return {
    sampleMenu, setSampleMenu, addDialogController, showAdd, setShowAdd, addOpenSource,
    setAddOpenSource, showAutoJoin, setShowAutoJoin, showSources, setShowSources, sourcesTab,
    setSourcesTab, showTutorial, setShowTutorial, showFeedback, setShowFeedback, applePlatform,
    platformKeys, studioRoomId, setStudioRoomId, studioClipMuted, setStudioClipMuted, studioAnchor, setStudioAnchor, studioInspectedUid,
    setStudioInspectedUid, showSpotlight, setShowSpotlight, markerToast, setMarkerToast,
    localMarkers, setLocalMarkers, dialogRefs, showWelcome, setShowWelcome, superChatOpen,
    setSuperChatOpen, superChatOverlay, updateSuperChatOverlay, showSuperChats, activeSuperChatCount,
    setActiveSuperChatCount, giftOverlay, updateGiftOverlay, showGifts, giftPeekOpen, setGiftPeekOpen,
    giftHiddenSinceSeq, setGiftHiddenSinceSeq, composerHistory, composerOpen, setComposerOpen, composerFollowMode,
    setComposerFollowMode, composerFollowModeLabel, wheelRunning, setWheelRunning,
    sidebarTab, selectSidebarTab, ingestMenuOpen, setIngestMenuOpen, moreMenuOpen, setMoreMenuOpen,
    menuRefs,
  }
}

export type Panels = ReturnType<typeof usePanels>

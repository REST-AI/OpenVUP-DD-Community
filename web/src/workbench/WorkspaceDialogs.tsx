import { Show } from 'solid-js'
import { parseRoomIds } from '../live-danmaku.ts'
import { DesktopAccountPickerModal } from '../DesktopAccountPickerModal.tsx'
import { AddRoomModal } from '../AddRoomModal.tsx'
import { AutoJoinModal } from '../AutoJoinModal.tsx'
import { SourcesPanel } from '../SourcesPanel.tsx'
import { DesktopUpdateModal } from '../DesktopUpdateModal.tsx'
import { FeedbackModal } from '../FeedbackModal.tsx'
import { TutorialModal } from '../TutorialModal.tsx'
import { resolveModalFinalFocus } from '../Modal.tsx'
import { DDSpotlightModal } from '../DDSpotlightModal.tsx'
import { roomLimit } from './room-sources.ts'
import type { WallState } from './use-wall-state.ts'
import type { MediaSettings } from './use-media-settings.ts'
import type { Panels } from './use-panels.ts'
import type { ControlsMotion } from './use-controls-motion.ts'
import type { AccountSession } from './use-account-session.ts'
import type { LiveRooms } from './use-live-rooms.ts'
import type { WallFocus } from './use-wall-focus.ts'
import type { Navigation } from './use-navigation.ts'
import type { RoomActions } from './use-room-actions.ts'
import type { WallStatus } from './use-wall-status.ts'

export function WorkspaceDialogs(props: {
  wallState: WallState
  mediaSettings: MediaSettings
  panels: Panels
  controlsMotion: ControlsMotion
  accountSession: AccountSession
  liveRooms: LiveRooms
  wallFocus: WallFocus
  navigation: Navigation
  roomActions: RoomActions
  wallStatus: WallStatus
}) {
  const { rooms } = props.wallState
  const { manualPans, mutes } = props.mediaSettings
  const {
    addDialogController, showAdd, setShowAdd, addOpenSource, setAddOpenSource, showAutoJoin, setShowAutoJoin,
    showSources, setShowSources, sourcesTab, showTutorial, setShowTutorial, showFeedback,
    setShowFeedback, applePlatform, setStudioInspectedUid, showSpotlight, setShowSpotlight,
    dialogRefs,
  } = props.panels
  const { controlsRefs } = props.controlsMotion
  const {
    setup, access, updateSetup, liveAccess, desktopAccount, accountPickerOpen, accountPickerMode,
    accountRefs, authorizeDesktopAccount, closeAccountPicker, followings, followingsSyncing,
    followingsSyncedAt, syncFollowings,
  } = props.accountSession
  const {
    liveLoading, setLiveError, roomDraft, setRoomDraft, liveLabels, ddEngine, knownAnchors,
    autoJoinCount, reviewAutoJoin,
  } = props.liveRooms
  const { visibleIds, activePinned, singlePane, focused, studioRoom, toggleRoomMute } = props.wallFocus
  const {
    openAddFrom, closeAdd, openAutoJoin, enterStudioForRoom, enterStudioForBiliId,
    toggleHighlightUid, togglePin, focusRoomFromList,
  } = props.navigation
  const { loadLive, watchRoom, dropWatch, addRoom, addRoomsBatch, removeRoomById } = props.roomActions
  const { localAgentAllowed } = props.wallStatus

  return (
    <>
      <AddRoomModal
        open={showAdd()}
        controller={addDialogController}
        motionOrigin={() => dialogRefs.addOrigin}
        initialFocus={addOpenSource() === 'close' ? 'close' : undefined}
        autoFocusAddress={addOpenSource() !== 'close'}
        suppressInitialFocus={addOpenSource() === 'pointer'}
        onFocusInteraction={() => setAddOpenSource('default')}
        onOpenChange={open => {
          if (!open) setAddOpenSource('default')
          setShowAdd(open)
        }}
        onAdd={addRoom}
        onAddBatch={addRoomsBatch}
        onDismiss={closeAdd}
        finalFocus={() => resolveModalFinalFocus(dialogRefs.addOpenerEl, [
          () => dialogRefs.topbarAddEl,
          () => dialogRefs.portraitAddEl,
          () => controlsRefs.sidebarToggleEl,
          () => controlsRefs.portraitControlsToggleEl,
        ])}
        followings={followings()}
        syncing={followingsSyncing()}
        lastSyncedAt={followingsSyncedAt()}
        autoJoinCount={autoJoinCount()}
        onOpenAutoJoin={button => {
          const origin = button.getBoundingClientRect()
          closeAdd()
          openAutoJoin(dialogRefs.topbarAddEl, origin)
        }}
        desktopAccount={desktopAccount.available ? {
          status: desktopAccount.status(),
          busy: desktopAccount.busy(),
          onAuthorize: () => authorizeDesktopAccount(),
          onRefresh: () => { void desktopAccount.refresh() },
          onForget: () => { void desktopAccount.forget() },
        } : undefined}
        known={knownAnchors()}
        onSync={syncFollowings}
        login={access().mode === 'sign-in' ? access().loginUrl : undefined}
        agentEnabled={localAgentAllowed()}
      />
      <SourcesPanel
        open={showSources()}
        initialTab={sourcesTab()}
        rooms={rooms()}
        roomLimit={roomLimit}
        focusedId={focused()?.id}
        pinnedIds={activePinned()}
        mutes={mutes()}
        manualPans={manualPans()}
        singlePane={singlePane()}
        visibleIds={visibleIds()}
        liveAccess={Boolean(liveAccess())}
        liveLoading={liveLoading()}
        followings={followings()}
        followingsSyncing={followingsSyncing()}
        quickJoinFollowOnly={setup().quickJoinFollowOnly}
        onQuickJoinFollowOnlyChange={quickJoinFollowOnly => {
          updateSetup({ quickJoinFollowOnly })
        }}
        autoJoinIds={setup().autoJoin}
        watched={setup().watched}
        roomDraft={roomDraft()}
        onRoomDraftChange={setRoomDraft}
        onLoadSpecified={() => {
          const ids = parseRoomIds(roomDraft())
          if (ids) void loadLive(ids)
          else setLiveError('请输入 1 到 16 个有效的 B 站直播间房号或链接。')
        }}
        onWatchRoom={() => void watchRoom()}
        onDropWatch={dropWatch}
        onSaveAutoJoin={autoJoin => {
          updateSetup({ autoJoin, autoJoinReviewed: true })
        }}
        onSyncFollowings={syncFollowings}
        onOpenAdd={button => {
          const origin = button.getBoundingClientRect()
          setShowSources(false)
          openAddFrom(dialogRefs.topbarAddEl, undefined, origin)
        }}
        onFocusRoom={id => {
          focusRoomFromList(id)
        }}
        onTogglePin={togglePin}
        onToggleMute={toggleRoomMute}
        onRemoveRoom={removeRoomById}
        onDismiss={() => setShowSources(false)}
        finalFocus={() => resolveModalFinalFocus(dialogRefs.sourcesOpenerEl, [() => controlsRefs.sidebarToggleEl])}
      />
      <AutoJoinModal
        open={reviewAutoJoin()}
        motionOrigin={() => showAutoJoin() ? dialogRefs.autoJoinOrigin : null}
        anchors={followings()?.anchors ?? []}
        initial={setup().autoJoin}
        finalFocus={() => resolveModalFinalFocus(dialogRefs.autoJoinOpenerEl, [() => controlsRefs.sidebarToggleEl])}
        onDismiss={() => {
          setShowAutoJoin(false)
          if (!setup().autoJoinReviewed) updateSetup({ autoJoinReviewed: true })
        }}
        onSave={autoJoin => {
          updateSetup({ autoJoin, autoJoinReviewed: true })
          setShowAutoJoin(false)
        }}
      />
      <TutorialModal
        open={showTutorial()}
        onDismiss={() => setShowTutorial(false)}
        finalFocus={() => resolveModalFinalFocus(dialogRefs.tutorialOpenerEl, [
          () => dialogRefs.sidebarTutorialEl,
          () => dialogRefs.helpButtonEl,
          () => controlsRefs.sidebarToggleEl,
        ])}
      />
      <DesktopUpdateModal update={props.navigation.update} fallback={() => controlsRefs.sidebarToggleEl} />
      <FeedbackModal
        open={showFeedback()}
        onDismiss={() => setShowFeedback(false)}
        finalFocus={() => resolveModalFinalFocus(dialogRefs.feedbackOpenerEl, [
          () => dialogRefs.feedbackButtonEl,
          () => controlsRefs.sidebarToggleEl,
        ])}
      />
      <DDSpotlightModal
        open={showSpotlight()}
        apple={applePlatform}
        rooms={rooms()}
        roomMap={liveLabels()}
        followedRooms={props.liveRooms.followedRooms()}
        setup={setup()}
        recentHighValue={ddEngine.snapshot().recentHighValue}
        searchEngine={ddEngine.searchEngine}
        uidBank={ddEngine.uidBank}
        loadUidFootprint={ddEngine.loadUidFootprint}
        onFocusRoom={roomId => {
          if (studioRoom()) enterStudioForRoom(roomId)
          else focusRoomFromList(roomId)
        }}
        onOpenStudio={(biliId, anchor) => enterStudioForBiliId(biliId, anchor)}
        onInspectUid={(uid, preferredBiliId) => {
          setStudioInspectedUid(uid)
          if (preferredBiliId && rooms().some(r => r.bili?.id === preferredBiliId)) {
            enterStudioForBiliId(preferredBiliId, undefined, uid)
          } else {
            const candidate = studioRoom() ?? focused() ?? rooms().find(r => Boolean(r.bili)) ?? rooms()[0]
            if (candidate) enterStudioForRoom(candidate.id, undefined, uid)
          }
        }}
        onToggleHighlightUid={toggleHighlightUid}
        onDismiss={() => setShowSpotlight(false)}
        finalFocus={() => resolveModalFinalFocus(dialogRefs.spotlightOpenerEl, [
          () => dialogRefs.topbarSpotlightEl,
          () => controlsRefs.sidebarToggleEl,
        ])}
      />
      <Show when={desktopAccount.pickerSupported}>
        <DesktopAccountPickerModal
          open={accountPickerOpen()}
          mode={accountPickerMode()}
          listAccounts={() => desktopAccount.listAccounts()}
          selectAccount={uid => desktopAccount.selectAccount(uid)}
          addAccount={() => desktopAccount.addAccount()}
          onComplete={closeAccountPicker}
          onDismiss={closeAccountPicker}
          finalFocus={() => resolveModalFinalFocus(accountRefs.accountPickerOpenerEl, [
            () => controlsRefs.sidebarToggleEl,
          ])}
        />
      </Show>
    </>
  )
}

import { HandoffNotice } from './DanmakuHandoff.tsx'
import { createEffect, createMemo, For, lazy, Loading, Show } from 'solid-js'
import {
  Columns2,
  Plus,
  Radio,
  RotateCcw,
  Rows2,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
} from './icons.tsx'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import { ClipLibrary } from './ClipLibrary.tsx'
import { PaneBoard } from './PaneBoard.tsx'
import { QualityReductionPrompt } from './QualityControls.tsx'
import { LiveAlerts, LiveOverlay } from './LiveOverlay.tsx'
import { FocusedRoomEntryNotice } from './FocusedRoomEntryNotice.tsx'
import { AmbientBackdrop } from './AmbientBackdrop.tsx'
import { resolveModalFinalFocus } from './Modal.tsx'
import { presentationPatch } from './danmaku-setup.ts'
import { StudioInspectorPane, StudioReplayStage, StudioTimelineBar } from './StudioWorkspace.tsx'
import { useStudioClipper } from './use-studio-clipper.ts'
import { roomLimit } from './workbench/room-sources.ts'
import { useWallState } from './workbench/use-wall-state.ts'
import { useMediaSettings } from './workbench/use-media-settings.ts'
import { usePanels } from './workbench/use-panels.ts'
import { useControlsMotion } from './workbench/use-controls-motion.ts'
import { useMediaSession } from './workbench/use-media-session.ts'
import { useAccountSession } from './workbench/use-account-session.ts'
import { useRoomPlayback } from './workbench/use-room-playback.ts'
import { useMediaDiagnostics } from './workbench/use-media-diagnostics.ts'
import { useLiveRooms } from './workbench/use-live-rooms.ts'
import { useWallFocus } from './workbench/use-wall-focus.ts'
import { useNavigation } from './workbench/use-navigation.ts'
import { useRoomActions } from './workbench/use-room-actions.ts'
import { useDanmakuFeed } from './workbench/use-danmaku-feed.ts'
import { usePaneSlots } from './workbench/use-pane-slots.tsx'
import { useWallStatus } from './workbench/use-wall-status.ts'
import { useStudioMotion } from './workbench/use-studio-motion.ts'
import { WorkbenchHeader } from './workbench/WorkbenchHeader.tsx'
import { ControlPanel } from './workbench/ControlPanel.tsx'
import { WorkspaceDialogs } from './workbench/WorkspaceDialogs.tsx'

const DanmakuComposer = lazy(() => import('./DanmakuComposer.tsx'), { export: 'DanmakuComposer' })

export function App() {
  const wallState = useWallState()
  const mediaSettings = useMediaSettings(wallState)
  const panels = usePanels()
  const controlsMotion = useControlsMotion(wallState)
  const mediaSession = useMediaSession()
  const accountSession = useAccountSession(panels)
  const roomPlayback = useRoomPlayback(wallState, panels, accountSession)
  useMediaDiagnostics(mediaSettings, mediaSession)
  const liveRooms = useLiveRooms({
    wallState, panels, accountSession, roomPlayback,
  })
  const wallFocus = useWallFocus({
    wallState, mediaSettings, panels, mediaSession, accountSession,
  })
  const { transitionStudio, displayedStudio } = useStudioMotion(controlsMotion.controlsRefs, wallFocus.studioRoom)
  const clipper = useStudioClipper({
    rooms: wallState.rooms,
    studioRoom: wallFocus.studioRoom,
    focused: wallFocus.focused,
    pinned: wallFocus.activePinned,
    collaborationGroups: () => accountSession.setup().collaborationGroups,
    engineMarkers: () => liveRooms.ddEngine.snapshot().markers,
    localMarkers: panels.localMarkers,
    recentHighValue: () => liveRooms.ddEngine.snapshot().recentHighValue,
    energyByRoom: () => liveRooms.ddEngine.snapshot().energyByRoom,
  })
  const navigation = useNavigation({
    transitionStudio,
    wallState, panels, controlsMotion, mediaSession, accountSession, liveRooms, wallFocus, clipper,
  })
  const roomActions = useRoomActions({
    wallState, mediaSettings, panels, mediaSession, accountSession, roomPlayback, liveRooms,
    wallFocus, navigation,
  })
  const danmakuFeed = useDanmakuFeed(accountSession, liveRooms, wallFocus)
  const paneSlots = usePaneSlots({
    wallState, mediaSettings, mediaSession, accountSession, roomPlayback, liveRooms, wallFocus,
    navigation, roomActions,
  })
  const wallStatus = useWallStatus({
    wallState, accountSession, liveRooms, wallFocus,
  })

  const {
    danmakuSendQueue, rooms, layout, appearance, mirrorLayout, resetVersion, setResetVersion,
    lastSelectedRoom, selected, setSelected, pinned, dualArrangement, setDualArrangement,
    effectiveDualMode, setEffectiveDualMode, hover, setHover, hoverPreview,
  } = wallState
  const { qualityDirector, audio } = mediaSettings
  const {
    applePlatform, studioAnchor, setStudioAnchor, studioInspectedUid, setStudioInspectedUid,
    markerToast, localMarkers, setLocalMarkers, dialogRefs, superChatOpen, setSuperChatOpen,
    superChatStackVisible, setActiveSuperChatCount, composerHistory, composerOpen, setComposerOpen,
    composerFollowMode, wheelRunning, setWheelRunning,
  } = panels
  const { showControls, controlsRefs, setControlsOpen } = controlsMotion
  const { mixer } = mediaSession
  const {
    setup, access, liveAccess, desktopAccount, authorizeDesktopAccount, dismissedDesktopNotice,
    setDismissedDesktopNotice,
  } = accountSession
  const {
    liveError, ownMessageIds, pausing, skipRequest, danmakuSurfaces, liveLabels, ddEngine,
    composerRooms,
  } = liveRooms
  const {
    visible, activePinned, focused, studioRoom, danmakuRoom, danmakuLayout, preview,
    collaborationFocus, overlayGroup, selectManualFocus, toggleAudio, handleDanmakuCounts,
  } = wallFocus
  const {
    openAddFrom, openSuperChat, enterStudioForRoom, enterStudioForBiliId,
    triggerQuickMarker, toggleHighlightUid, togglePin, focusSelected,
    equalize,
  } = navigation
  const { handleDanmakuStates, handleDanmakuAudience, handleDanmakuSent } = danmakuFeed
  const { swapRooms, restoreNotice } = roomActions
  const { showFocusBar, slots } = paneSlots
  const { ambientRoomId, entryRoom, selectedVisibleRooms } = wallStatus

  // Keep a pending draft and its receipt across an empty wall or revoked send permission.
  // A different account starts with its own composer, even if it rejoins the same rooms.
  const composerSession = createMemo<{ owner: string; uid?: string } | undefined>(previous => {
    const owner = liveAccess()
    if (!owner) return undefined
    const current = previous?.owner === owner ? previous : undefined
    if (!current && !composerRooms().length) return undefined
    const uid = desktopAccount.status()?.account?.uid ?? current?.uid
    return current && current.uid === uid ? current : { owner, uid }
  })
  const studioClipActive = createMemo(() =>
    Boolean(studioRoom())
    && clipper.subMode() === 'clip'
    && Boolean(clipper.activeSource())
    && Boolean(clipper.selection()),
  )
  createEffect(
    () => studioClipActive(),
    active => {
      panels.setStudioClipMuted(active)
    },
  )

  return (
    <div class="app" data-agent-session-mode={access().mode}>
      <HandoffNotice />
      <AmbientBackdrop
        activeRoomId={ambientRoomId()}
        light={appearance() === 'light'}
        focused={activePinned().length > 0 || layout() === 1}
      />
      <Show when={clipper.libraryOpen()}><ClipLibrary clipper={clipper} /></Show>
      <WorkbenchHeader
        wallState={wallState}
        mediaSettings={mediaSettings}
        panels={panels}
        controlsMotion={controlsMotion}
        accountSession={accountSession}
        liveRooms={liveRooms}
        wallFocus={wallFocus}
        navigation={navigation}
        roomActions={roomActions}
        danmakuFeed={danmakuFeed}
        wallStatus={wallStatus}
        clipper={clipper}
      />

      <main
        ref={el => { controlsRefs.workspaceEl = el }}
        class={'workspace' + (showControls() ? '' : ' controls-hidden')}
        data-mirror-layout={mirrorLayout() ? 'true' : undefined}
      >
        <section
          ref={el => { controlsRefs.wallEl = el }}
          class={
            'wall'
            + (studioRoom() ? ' is-studio-mode' : '')
            + (studioClipActive() ? ' is-studio-clip' : '')
            + (liveAccess() && composerRooms().length > 0 && composerOpen() ? ' has-composer-open' : '')
            + (liveAccess() && composerRooms().length > 0 && !composerOpen() && wheelRunning() ? ' has-wheel-strip' : '')
          }
          data-workspace-mode={studioRoom() ? 'studio' : 'wall'}
          data-studio-submode={studioRoom() ? clipper.subMode() : undefined}
          aria-label="多画面观看区"
        >
          <Show when={clipper.jobNotice() && !clipper.libraryOpen()}>
            <div class="dd-capture-toast" role="status">
              <span>{clipper.jobNotice()}</span>
              <button type="button" class="dd-capture-toast-btn" onClick={() => {
                clipper.setJobNotice('')
                clipper.setLibraryOpen(true)
              }}>查看导出</button>
            </div>
          </Show>
          <Show when={markerToast()}>
            {msg => (
              <div class="dd-marker-toast" role="status" data-testid="dd-marker-toast">
                {msg()}
              </div>
            )}
          </Show>
          <Show when={clipper.captureToast()}>
            {toast => (
              <div class="dd-capture-toast" role="status" data-testid="dd-capture-toast">
                <span>{toast().message}</span>
                <button
                  type="button"
                  class="dd-capture-toast-btn"
                  data-testid="dd-capture-toast-jump"
                  onClick={() => {
                    const current = toast()
                    clipper.dismissCaptureToast()
                    enterStudioForRoom(current.sourceId)
                    const cue = clipper.cues().find(c => c.id === current.cueId)
                    if (current.markerOnly) return
                    if (cue) clipper.selectFocusCue(cue)
                    else clipper.enterClipMode({ sourceId: current.sourceId })
                  }}
                >
                  {toast().markerOnly ? '进入工坊' : '进工坊快切'}
                </button>
                <button
                  type="button"
                  class="dd-capture-toast-close"
                  aria-label="关闭抓拍提示"
                  onClick={() => clipper.dismissCaptureToast()}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </div>
            )}
          </Show>
          <Show when={
            restoreNotice() || liveError()
            || access().mode === 'sign-in'
            || access().mode === 'unavailable'
            || (desktopAccount.available && Boolean(desktopAccount.status()?.error)
              && dismissedDesktopNotice() !== `${desktopAccount.status()?.phase}:${desktopAccount.status()?.error}`)
          }>
            <div class="wall-notices">
              <Show when={restoreNotice()}>
                <p class="notice-banner" role="status">{restoreNotice()}</p>
              </Show>
              <Show when={liveError()}>
                {error => <p class="notice-banner is-error" role="alert">{error()}</p>}
              </Show>
              <Show when={
                desktopAccount.available && desktopAccount.status()?.error
                  && dismissedDesktopNotice() !== `${desktopAccount.status()?.phase}:${desktopAccount.status()?.error}`
                  ? desktopAccount.status()
                  : undefined
              }>
                {current => {
                  const key = () => `${current().phase}:${current().error}`
                  return (
                    <div
                      class={'notice-banner desktop-account-banner' + (current().phase === 'error' || current().phase === 'expired' ? ' is-error' : '')}
                      role={current().phase === 'error' ? 'alert' : 'status'}
                      data-testid="desktop-bili-notice"
                      data-agent-hidden=""
                    >
                      <span>本机 B 站：{current().error}</span>
                      <div class="desktop-account-banner-actions">
                        <Show when={current().purgePending}>
                          <button
                            class="quiet-button compact-btn"
                            type="button"
                            disabled={desktopAccount.busy()}
                            onClick={() => { void desktopAccount.forget() }}
                          >
                            重试撤销
                          </button>
                        </Show>
                        <Show when={!current().purgePending && current().phase === 'error' && current().authorized}>
                          <button
                            class="quiet-button compact-btn"
                            type="button"
                            disabled={desktopAccount.busy()}
                            onClick={() => { void desktopAccount.refresh() }}
                          >
                            重试
                          </button>
                        </Show>
                        <Show when={!current().purgePending && (current().phase === 'expired' || current().phase === 'idle' || (current().phase === 'error' && !current().authorized))}>
                          <button
                            class="quiet-button compact-btn"
                            type="button"
                            disabled={desktopAccount.busy()}
                            onClick={event => authorizeDesktopAccount(event.currentTarget)}
                          >
                            重新登录
                          </button>
                        </Show>
                        <button
                          class="icon-button"
                          type="button"
                          aria-label="关闭本机 B 站提示"
                          onClick={() => setDismissedDesktopNotice(key())}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>
                  )
                }}
              </Show>
              <Show when={access().mode === 'sign-in' ? access().loginUrl : undefined}>
                {loginUrl => (
                  <p class="notice-banner live-login"><a href={loginUrl()}>登录 OpenVUP</a>以接入直播并同步设置。</p>
                )}
              </Show>
              <Show when={access().mode === 'unavailable'}>
                <p class="notice-banner is-error" role="status">暂时无法核验 OpenVUP 登录状态。</p>
              </Show>
            </div>
          </Show>

          <Show
            when={rooms().length > 0}
            fallback={(
              <div class="empty-wall">
                <span class="empty-symbol"><Radio size={28} /></span>
                <h2>开始观看</h2>
                <p>搜索主播、粘贴 B 站直播间链接或 HLS 播放地址。</p>
                <button class="add-button" type="button" onClick={event => openAddFrom(event.currentTarget, event)}>
                  <Plus size={15} />添加直播源
                </button>
              </div>
            )}
          >
            <Show when={showFocusBar()}>
              <div class="focus-stage-bar is-floating-island" role="region" aria-label="多焦点控制栏" data-testid="multi-focus-island">
                <Show
                  when={activePinned().length > 0}
                  fallback={(
                    <>
                      <div class="focus-bar-chips" role="list" aria-label="已多选画面">
                        <For each={selectedVisibleRooms()} keyed={room => room.id}>
                          {room => (
                            <span class="focus-chip" role="listitem">
                              <span class="focus-chip-label">{room().name}</span>
                              <button
                                type="button"
                                class="focus-chip-remove"
                                aria-label={`取消选择 ${room().name}`}
                                onClick={() => setSelected(prev => prev.filter(item => item !== room().id))}
                              >
                                <X size={11} />
                              </button>
                            </span>
                          )}
                        </For>
                      </div>
                      <div class="focus-bar-tail">
                        <button type="button" class="add-button compact-btn" onClick={() => focusSelected(selected()[0])}>
                          同屏聚焦 ({selected().length})
                        </button>
                        <button type="button" class="quiet-button compact-btn" onClick={() => setSelected([])}>
                          清空选择
                        </button>
                      </div>
                    </>
                  )}
                >
                  <div class="focus-bar-chips" role="list" aria-label="当前主焦点">
                    <Show when={activePinned().length >= 4}>
                      <span class="focus-chip-summary" aria-label={`共 ${activePinned().length} 路主焦点`}>
                        {activePinned().length}/{visible().length}
                      </span>
                    </Show>
                    <For each={activePinned()}>
                      {(id, idx) => {
                        const room = createMemo(() => visible().find(entry => entry.id === id))
                        return (
                          <Show when={room()}>
                            {current => (
                              <span class={'focus-chip' + (id === focused()?.id ? ' is-active' : '')} role="listitem">
                                <button
                                  type="button"
                                  class="focus-chip-name"
                                  title={`切换到 ${current().name} 声音焦点`}
                                  onClick={() => selectManualFocus(id)}
                                >
                                  <em>{activePinned().length > 1 ? `主${idx() + 1}` : '主'}</em>
                                  <span>{current().name}</span>
                                </button>
                                <button
                                  type="button"
                                  class="focus-chip-remove"
                                  aria-label={`移出主焦点 ${current().name}`}
                                  title={`单独移出 ${current().name}`}
                                  onClick={() => togglePin(id)}
                                >
                                  <X size={11} />
                                </button>
                              </span>
                            )}
                          </Show>
                        )
                      }}
                    </For>
                  </div>

                  <Show
                    when={activePinned().length === 1}
                    fallback={(
                      <div class="focus-bar-layout-tools">
                        <SegmentedControl
                          class="segmented focus-orient-seg"
                          aria-label="双焦点排布"
                          data-agent-capability="layout.dual"
                          value={effectiveDualMode()}
                          onValueChange={next => {
                            if (next === 'columns' || next === 'rows') setDualArrangement(next)
                          }}
                        >
                          <SegmentedControlItem value="columns" title="左右并排主画面，其余画面在下方多列排布">
                            <Columns2 size={12} aria-hidden="true" />左右并排
                          </SegmentedControlItem>
                          <SegmentedControlItem value="rows" title="上下叠放主画面，其余画面在右侧排布">
                            <Rows2 size={12} aria-hidden="true" />上下叠放
                          </SegmentedControlItem>
                        </SegmentedControl>
                        <button
                          type="button"
                          class="quiet-button compact-btn focus-reset-ratio-btn"
                          title="恢复主焦点与分栏默认尺寸"
                          onClick={() => setResetVersion(v => v + 1)}
                        >
                          <RotateCcw size={12} aria-hidden="true" />重置比例
                        </button>
                      </div>
                    )}
                  >
                    <span class="focus-bar-hint">点图钉或双击其他画面，加入第 2 路同屏对照</span>
                  </Show>

                  <div class="focus-bar-tail">
                    <span class="focus-bar-rest">余下 {Math.max(0, visible().length - activePinned().length)} 路</span>
                    <button
                      type="button"
                      class="quiet-button compact-btn focus-bar-exit"
                      title="退出聚焦并恢复等大（Esc）"
                      onClick={equalize}
                    >
                      恢复等大 <kbd>Esc</kbd>
                    </button>
                  </div>
                </Show>
              </div>
            </Show>

            {/* Studio Mode room strip is integrated inline in the unified C1 topbar (zero double-topbar). */}

            <div
              class="video-wall-stage"
              data-studio-live-pip={studioClipActive()
                ? (clipper.selection()?.showLivePip ? 'expanded' : 'collapsed')
                : undefined}
            >
              <Loading fallback={<div class="empty-wall" role="status">正在加载播放器</div>}>
                <PaneBoard
                  layout={layout()}
                  slots={slots()}
                  pinned={pinned()}
                  studioSlotId={studioRoom()?.id}
                  dualArrangement={dualArrangement()}
                  mirror={mirrorLayout()}
                  preview={preview()}
                  resetVersion={resetVersion()}
                  onSwap={swapRooms}
                  onEffectiveDualModeChange={setEffectiveDualMode}
                  onGrab={() => { if (hover() !== hoverPreview()) setHover(undefined) }}
                />
                <Show when={studioClipActive()}>
                  <StudioReplayStage
                    primarySource={clipper.activeSource()!}
                    compareSource={clipper.compareSource()}
                    orderedSources={clipper.orderedSources()}
                    selection={clipper.selection()!}
                    isPlaying={clipper.isPlaying()}
                    syncNotice={clipper.syncNotice()}
                    volume={mediaSettings.master() / 100}
                    isMuted={source => !audio() || mediaSettings.mutes().has(clipper.resolveRoomForSession(source)?.id ?? source.sourceId)}
                    onPlayheadChange={ms => clipper.updateSelection(prev => ({ ...prev, playheadMs: ms }))}
                    onPlayingChange={playing => clipper.setIsPlaying(playing)}
                    onSelectAngle={sourceId => clipper.switchClipSource(sourceId, id => enterStudioForRoom(id))}
                    onToggleSyncLock={() => clipper.toggleSyncLock()}
                    onToggleCompareDual={() => clipper.toggleCompareDual()}
                  />
                  <Show
                    when={clipper.selection()?.showLivePip}
                    fallback={(
                      <button
                        type="button"
                        class="studio-live-pip-pill"
                        data-testid="studio-live-pip"
                        title="展开实时画面小窗"
                        onClick={() => clipper.toggleLivePip()}
                      >
                        <i class="studio-pip-dot" aria-hidden="true" />
                        <span>LIVE 实时画面</span>
                      </button>
                    )}
                  >
                    <div
                      class="studio-live-pip-chrome"
                      data-testid="studio-live-pip"
                      onDblClick={() => clipper.exitClipMode()}
                    >
                      <span class="studio-pip-tag">
                        <i class="studio-pip-dot" aria-hidden="true" />
                        LIVE
                      </span>
                      <div class="studio-pip-actions">
                        <button
                          type="button"
                          class="studio-pip-btn"
                          title="退出快切回到实时画面"
                          onClick={() => clipper.exitClipMode()}
                        >
                          回实时
                        </button>
                        <button
                          type="button"
                          class="studio-pip-btn"
                          aria-label="收起实时画面小窗"
                          title="收起实时画面小窗"
                          onClick={() => clipper.toggleLivePip()}
                        >
                          <X size={10} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </Show>
                </Show>
                <Show when={liveAccess() && liveLabels().size > 0}>
                  <LiveOverlay
                    historyRef={composerHistory}
                    labels={liveLabels()}
                    settings={setup()}
                    paused={pausing()}
                    skipRequest={skipRequest()}
                    superChatOpen={superChatOpen()}
                    superChatFinalFocus={() => resolveModalFinalFocus(dialogRefs.superChatOpenerEl, [() => controlsRefs.sidebarToggleEl])}
                    superChatStackVisible={superChatStackVisible() && !studioRoom()}
                    onOpenSuperChat={() => openSuperChat()}
                    onCloseSuperChat={() => setSuperChatOpen(false)}
                    onFocusRoom={biliId => {
                      const target = rooms().find(room => room.bili?.id === biliId)
                      if (target) selectManualFocus(target.id)
                    }}
                    onSuperChatCountChange={setActiveSuperChatCount}
                    onCountsChange={handleDanmakuCounts}
                    onStatesChange={handleDanmakuStates}
                    onAudienceChange={handleDanmakuAudience}
                    ownMessageIds={ownMessageIds()}
                    focusSurfaces={danmakuLayout() === 'shared' ? undefined : danmakuSurfaces()}
                    singleRoomId={danmakuRoom()?.bili?.id}
                    collaborationFocusId={overlayGroup()?.room.bili?.id}
                    collaborationRoomIds={collaborationFocus()?.members}
                  />
                </Show>
              </Loading>
              <Show when={liveAccess()}>
                {identity => (
                  <FocusedRoomEntryNotice
                    room={entryRoom()}
                    identity={identity()}
                    highlightUids={setup().highlightUids}
                  />
                )}
              </Show>
            </div>

            <Show when={displayedStudio()}>
              {activeStudio => {
                const studioBiliId = createMemo(() => activeStudio().bili?.id)
                const roomMarkers = createMemo(() =>
                  studioBiliId()
                    ? ddEngine.snapshot().markers.filter(m => m.roomId === studioBiliId())
                    : localMarkers().filter(m => m.roomId === activeStudio().id),
                )
                return (
                  <>
                    <StudioTimelineBar
                      apple={applePlatform}
                      room={activeStudio()}
                      buckets={studioBiliId() ? (ddEngine.snapshot().energyByRoom[studioBiliId()!] ?? []) : []}
                      liveEvents={studioBiliId() ? (ddEngine.snapshot().eventsByRoom[studioBiliId()!] ?? []) : []}
                      markers={roomMarkers()}
                      activeAnchor={studioAnchor()}
                      clipper={clipper}
                      onSelectAnchor={setStudioAnchor}
                      onCreateMarker={() => void triggerQuickMarker()}
                      onDeleteMarker={id => {
                        if (id.startsWith('local-mk:')) {
                          setLocalMarkers(prev => prev.filter(m => m.id !== id))
                        } else {
                          void ddEngine.deleteMarker(id)
                        }
                      }}
                    />
                    <StudioInspectorPane
                      apple={applePlatform}
                      room={activeStudio()}
                      roomMap={liveLabels()}
                      setup={setup()}
                      onIdentityChange={patch => accountSession.updateSetup(previous => presentationPatch(previous, studioBiliId(), patch))}
                      liveEvents={studioBiliId() ? (ddEngine.snapshot().eventsByRoom[studioBiliId()!] ?? []) : []}
                      buckets={studioBiliId() ? (ddEngine.snapshot().energyByRoom[studioBiliId()!] ?? []) : []}
                      roomStats={studioBiliId() ? ddEngine.snapshot().roomStatsByRoom[studioBiliId()!] : undefined}
                      markers={roomMarkers()}
                      contextAnchor={studioAnchor()}
                      inspectedUid={studioInspectedUid()}
                      clipper={clipper}
                      loadContextWindow={ddEngine.loadContextWindow}
                      loadRoomStats={ddEngine.loadRoomStats}
                      loadUidFootprint={ddEngine.loadUidFootprint}
                      onAnchorChange={setStudioAnchor}
                      onInspectUidChange={setStudioInspectedUid}
                      onToggleHighlightUid={toggleHighlightUid}
                      onCreateMarker={ev => void triggerQuickMarker(ev)}
                      onDeleteMarker={id => {
                        if (id.startsWith('local-mk:')) {
                          setLocalMarkers(prev => prev.filter(m => m.id !== id))
                        } else {
                          void ddEngine.deleteMarker(id)
                        }
                      }}
                      onFocusBiliRoom={biliId => enterStudioForBiliId(biliId)}
                      onSelectRoom={roomId => {
                        if (clipper.subMode() === 'clip') {
                          clipper.switchClipSource(roomId, id => enterStudioForRoom(id))
                        } else {
                          enterStudioForRoom(roomId)
                        }
                      }}
                    />
                  </>
                )
              }}
            </Show>
          </Show>
          <Show when={composerSession()} keyed>
            <Loading fallback={null}>
              <DanmakuComposer
                mixer={mixer}
                history={composerHistory}
                sendQueue={danmakuSendQueue}
                rooms={composerRooms()}
                activeBiliId={(studioRoom() ?? visible().find(room => room.id === activePinned()[0]) ?? focused())?.bili?.id}
                clickedBiliId={rooms().find(room => room.id === lastSelectedRoom())?.bili?.id}
                followMode={composerFollowMode()}
                open={composerOpen()}
                desktopMode={desktopAccount.available}
                desktopAccountStatus={desktopAccount.status()}
                desktopSendSupported={desktopAccount.sendSupported}
                desktopPickerSupported={desktopAccount.pickerSupported}
                desktopEmoteRevision={desktopAccount.sessionRevision()}
                onOpenChange={setComposerOpen}
                onWheelRunningChange={setWheelRunning}
                onDanmakuSent={handleDanmakuSent}
              />
            </Loading>
          </Show>
        </section>

        <ControlPanel
          wallState={wallState}
          mediaSettings={mediaSettings}
          panels={panels}
          controlsMotion={controlsMotion}
          mediaSession={mediaSession}
          accountSession={accountSession}
          liveRooms={liveRooms}
          wallFocus={wallFocus}
          navigation={navigation}
          roomActions={roomActions}
          danmakuFeed={danmakuFeed}
          wallStatus={wallStatus}
        />
      </main>

      <nav class="portrait-dock" aria-label="快捷控制" data-agent-hidden="">
        <button class="quiet-button" type="button" aria-pressed={audio() ? 'true' : 'false'} onClick={() => void toggleAudio()}>
          <Show when={audio()} fallback={<VolumeX size={14} />}><Volume2 size={14} /></Show>
          {audio() ? '声音开' : '开声音'}
        </button>
        <button
          ref={el => { dialogRefs.portraitAddEl = el }}
          class="quiet-button"
          type="button"
          onClick={event => openAddFrom(event.currentTarget, event)}
          disabled={rooms().length >= roomLimit}
        >
          <Plus size={14} />添加
        </button>
        <button
          ref={el => { controlsRefs.portraitControlsToggleEl = el }}
          class="quiet-button"
          type="button"
          aria-pressed={showControls() ? 'true' : 'false'}
          onClick={() => setControlsOpen(v => !v)}
        >
          <SlidersHorizontal size={14} />{showControls() ? '收起控制' : '观看控制'}
        </button>
      </nav>

      <Show when={liveAccess()} keyed>
        {_account => <LiveAlerts watched={setup().watched} />}
      </Show>
      <QualityReductionPrompt director={qualityDirector} />

      <WorkspaceDialogs
        wallState={wallState}
        mediaSettings={mediaSettings}
        panels={panels}
        controlsMotion={controlsMotion}
        accountSession={accountSession}
        liveRooms={liveRooms}
        wallFocus={wallFocus}
        navigation={navigation}
        roomActions={roomActions}
        wallStatus={wallStatus}
      />
    </div>
  )
}

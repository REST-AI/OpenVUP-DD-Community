import { createPanelContent, createPanelPresence } from '../panel-presence.ts'
import { createMemo, For, Show } from 'solid-js'
import { Portal } from '@solidjs/web'
import {
  Bell,
  Bookmark,
  ChevronDown,
  CircleHelp,
  ExternalLink,
  FeedbackIcon,
  Gift,
  Grid2X2,
  Layers,
  MessageSquare,
  MoreHorizontal,
  Plus,
  Radio,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
  Zap,
} from '../icons.tsx'
import { Button } from '@ui-sdk/solid/button'
import { DialogTrigger } from '@ui-sdk/solid/dialog'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import { Toggle } from '@ui-sdk/solid/toggle'
import type { PaneLayout as Layout } from '../panes.ts'
import { DualFocusBar } from './DualFocusBar.tsx'
import { navigateMenu } from './header-menu.ts'
import { DesktopAccountMenu } from '../DesktopAccountMenu.tsx'
import { WindowControls } from '../WindowControls.tsx'
import { StudioInlineRoomStrip } from '../StudioWorkspace.tsx'
import { historyRoomName } from '../history-room.ts'
import { GiftIcon } from '../GiftIcon.tsx'
import { DEFAULT_GIFT_OVERLAY, formatGiftGroupCompactAmount } from '../gift-display.ts'
import { fixtureBase, roomLimit } from './room-sources.ts'
import type { WallState } from './use-wall-state.ts'
import type { MediaSettings } from './use-media-settings.ts'
import type { Panels } from './use-panels.ts'
import type { ControlsMotion } from './use-controls-motion.ts'
import type { AccountSession } from './use-account-session.ts'
import type { LiveRooms } from './use-live-rooms.ts'
import type { WallFocus } from './use-wall-focus.ts'
import type { Navigation } from './use-navigation.ts'
import type { RoomActions } from './use-room-actions.ts'
import type { DanmakuFeed } from './use-danmaku-feed.ts'
import type { WallStatus } from './use-wall-status.ts'
import type { StudioClipper } from '../use-studio-clipper.ts'

const layouts: Layout[] = ['auto', 1, 4, 8, 16, 32]
const sampleMenuItems = [
  { value: '3', label: '装载 3 路样本' },
  { value: '16', label: '装载 16 路样本' },
  { value: '32', label: '装载 32 路样本' },
]

export function WorkbenchHeader(props: {
  wallState: WallState
  mediaSettings: MediaSettings
  panels: Panels
  controlsMotion: ControlsMotion
  accountSession: AccountSession
  liveRooms: LiveRooms
  wallFocus: WallFocus
  navigation: Navigation
  roomActions: RoomActions
  danmakuFeed: DanmakuFeed
  wallStatus: WallStatus
  clipper?: StudioClipper
}) {
  const {
    rooms, layout, pinned, selected, setAutoLayoutHovered, setAutoLayoutFocused,
    setAutoLayoutTooltipDismissed, autoLayoutTooltipOpen, autoLayoutTooltipId,
    autoLayoutTooltipPosition, tooltipRefs, leaveAutoLayoutTooltip,
  } = props.wallState
  const { audio } = props.mediaSettings
  const {
    addDialogController, applePlatform, platformKeys, dialogRefs, composerOpen,
    wheelRunning, ingestMenuOpen, setIngestMenuOpen, moreMenuOpen,
    setMoreMenuOpen, showGifts, giftOverlay, updateGiftOverlay, giftPeekOpen,
    setGiftPeekOpen, menuRefs,
  } = props.panels
  const { showControls, controlsRefs, setControlsOpen } = props.controlsMotion
  const {
    setup, updateSetup, liveAccess, desktopAccount, openAccountPicker, authorizeDesktopAccount, followings,
  } = props.accountSession
  const { liveLoading, liveLabels, hiddenGiftGroups, liveGiftRoomIds, ddEngine, composerRooms, autoJoinCount } = props.liveRooms
  const { visible, activePinned, focused, studioRoom, toggleAudio } = props.wallFocus
  const {
    recordAddOpener, openTutorial, openFeedback, openAutoJoin, openSources, openSpotlight,
    studioRooms, toggleComposer, enterStudioForRoom, exitStudio, triggerQuickMarker, changeLayout, equalize,
  } = props.navigation
  const { loadSamples, followedLiveCount, loadLive } = props.roomActions
  const { danmakuWallHref, danmakuEventsHref } = props.danmakuFeed
  const { samplesAgentAllowed, localAgentAllowed } = props.wallStatus

  const layoutCount = createPanelContent(() => autoLayoutTooltipOpen() ? autoLayoutTooltipPosition() : undefined)
  const ingestPanel = createPanelPresence(ingestMenuOpen)
  const morePanel = createPanelPresence(moreMenuOpen)
  const peekPanel = createPanelPresence(giftPeekOpen)
  const hiddenGiftHasHigh = createMemo(() =>
    hiddenGiftGroups().some(g => g.tier === 'S' || g.tier === 'A'),
  )
  const hiddenGiftHasRuby = createMemo(() =>
    hiddenGiftGroups().some(g => g.tier === 'S'),
  )

  const multiFocus = createMemo(() => !studioRoom() && !props.wallFocus.singlePane() && activePinned().length >= 2)
  const singleFocusRoom = createMemo(() =>
    !studioRoom() && layout() !== 1 && visible().length > 1 && activePinned().length === 1 && selected().length === 0
      ? visible().find(room => room.id === activePinned()[0])
      : undefined,
  )

  let ingestTrigger: HTMLButtonElement | undefined
  let moreTrigger: HTMLButtonElement | undefined

  return (
    <header class="topbar is-c1" data-dual-focus={multiFocus() || undefined}>
      <div class="topbar-left">
        <h1 class="sr-only">观看台</h1>
        <a
          class="wordmark wordmark-compact"
          href="./"
          aria-label="OpenVUP DD 首页"
          title="OpenVUP DD 首页"
        >
          <span class="product">DD</span>
        </a>

        <Show when={rooms().length > 0}>
          <div class="c1-mode-rail" role="group" aria-label="工作模式切换">
            <button
              type="button"
              class={['c1-rail-btn', { 'is-active': !studioRoom() }]}
              aria-pressed={!studioRoom() ? 'true' : 'false'}
              onClick={() => { if (studioRoom()) exitStudio() }}
            >
              观看墙
            </button>
            <button
              type="button"
              class={['c1-rail-btn', { 'is-active': Boolean(studioRoom()) }]}
              data-testid="topbar-studio-btn"
              aria-pressed={studioRoom() ? 'true' : 'false'}
              title={studioRoom()
                ? `退出单房工坊返回观看墙（Esc / ${platformKeys.studioToggle}）`
                : `切换单房工坊与时间轴检视（${platformKeys.studioToggle}）`}
              onClick={() => {
                if (studioRoom()) exitStudio()
                else {
                  const candidate = focused() ?? visible()[0]
                  if (candidate) enterStudioForRoom(candidate.id)
                }
              }}
            >
              <span>工坊</span>
              <kbd>{studioRoom() ? 'Esc' : platformKeys.studioToggle}</kbd>
            </button>
          </div>
        </Show>

        <Show
          when={studioRoom()}
          fallback={(
            <>
              <Show when={multiFocus()}>
                <DualFocusBar wallState={props.wallState} wallFocus={props.wallFocus} navigation={props.navigation} layouts={layouts} />
              </Show>
              <Show when={!multiFocus()}>
                <div class="layout-picker">
                  <Grid2X2 size={13} aria-hidden="true" />
                  <SegmentedControl
                    class="layout-segmented"
                    aria-label="画面布局"
                    data-agent-capability="layout.grid"
                    value={String(layout())}
                    onValueChange={next => {
                      if (next !== null) changeLayout(next === 'auto' ? 'auto' : Number(next) as Layout)
                    }}
                  >
                    <For each={layouts}>
                      {size => (
                        <SegmentedControlItem
                          value={String(size)}
                          aria-label={size === 'auto' ? '自动布局' : size + ' 格布局'}
                          aria-describedby={size === 'auto' && autoLayoutTooltipOpen() && autoLayoutTooltipPosition() ? autoLayoutTooltipId : undefined}
                          onMouseEnter={size === 'auto' ? event => {
                            tooltipRefs.autoLayoutAnchor = event.currentTarget
                            setAutoLayoutHovered(true)
                            setAutoLayoutTooltipDismissed(false)
                          } : undefined}
                          onMouseLeave={size === 'auto' ? leaveAutoLayoutTooltip : undefined}
                          onFocus={size === 'auto' ? event => {
                            tooltipRefs.autoLayoutAnchor = event.currentTarget
                            setAutoLayoutFocused(event.currentTarget.matches(':focus-visible'))
                            setAutoLayoutTooltipDismissed(false)
                          } : undefined}
                          onPointerDown={size === 'auto' ? () => setAutoLayoutFocused(false) : undefined}
                          onBlur={size === 'auto' ? () => setAutoLayoutFocused(false) : undefined}
                        >
                          {size === 'auto' ? '自动' : size}
                        </SegmentedControlItem>
                      )}
                    </For>
                  </SegmentedControl>
                  <Show when={layoutCount.value()}>
                    {position => (
                      <Portal>
                        <div
                          ref={el => { tooltipRefs.autoLayoutTooltip = el }}
                          id={autoLayoutTooltipId}
                          class="layout-count-tooltip"
                          data-dd-panel={layoutCount.phase()}
                          inert={layoutCount.leaving()}
                          role="tooltip"
                          style={{ left: `${position().left}px`, top: `${position().top}px` }}
                          onMouseEnter={() => setAutoLayoutHovered(true)}
                          onMouseLeave={leaveAutoLayoutTooltip}
                        >
                          {visible().length} 路
                        </div>
                      </Portal>
                    )}
                  </Show>
                  <Show when={!singleFocusRoom() && (pinned().length > 0 || (layout() !== 1 && visible().length > 1))}>
                    <span class="picker-divider" aria-hidden="true" />
                    <Button
                      class="picker-reset"
                      title={pinned().length ? '退出聚焦（Esc）' : '恢复等大与默认比例（Esc）'}
                      aria-label={pinned().length ? '退出聚焦' : '恢复等大'}
                      aria-keyshortcuts="Escape"
                      data-agent-capability="layout.reset"
                      onClick={equalize}
                    >
                      <Show when={pinned().length > 0} fallback={<RotateCcw size={13} aria-hidden="true" />}>
                        <X size={13} aria-hidden="true" />
                      </Show>
                    </Button>
                  </Show>
                </div>
              </Show>

              <Show when={singleFocusRoom()}>
                {focusedRoom => (
                  <div class="topbar-single-focus-pill" data-testid="topbar-single-focus-pill">
                    <em>主焦点</em>
                    <span title={focusedRoom().name}>{focusedRoom().name}</span>
                    <Button
                      class="topbar-single-focus-exit"
                      title="退出聚焦并恢复等大（Esc）"
                      aria-label="退出聚焦"
                      aria-keyshortcuts="Escape"
                      data-agent-capability="layout.reset"
                      onClick={equalize}
                    >
                      <X size={11} aria-hidden="true" />
                    </Button>
                  </div>
                )}
              </Show>
            </>
          )}
        >
          {activeStudio => (
            <StudioInlineRoomStrip
              apple={applePlatform}
              activeRoom={activeStudio()}
              rooms={studioRooms()}
              roomMap={liveLabels()}
              pulsesByRoom={ddEngine.snapshot().pulsesByRoom}
              dvrSourcesById={props.clipper?.sourcesById()}
              pendingCountBySource={props.clipper?.pendingCountBySource()}
              onSelectRoom={roomId => {
                if (props.clipper?.subMode() === 'clip') {
                  props.clipper.switchClipSource(roomId, id => enterStudioForRoom(id))
                } else {
                  enterStudioForRoom(roomId)
                }
              }}
            />
          )}
        </Show>
      </div>

      <WindowControls />
      <div class="topbar-center">
        <button
          ref={el => { dialogRefs.topbarSpotlightEl = el }}
          class="c1-spotlight-pill"
          aria-label="速查 UID · SC · 房间"
          type="button"
          data-testid="topbar-spotlight-btn"
          title={`全局速查与大海捞针（${platformKeys.spotlight}）`}
          onClick={event => openSpotlight(event.currentTarget)}
        >
          <span class="c1-spotlight-left">
            <Search size={13} aria-hidden="true" />
            <span>速查 UID · SC · 房间</span>
          </span>
          <span class="c1-spotlight-right">
            <Show when={ddEngine.snapshot().unreadHighCount > 0}>
              <em class="spotlight-unread-dot" data-testid="spotlight-unread-badge">
                {ddEngine.snapshot().unreadHighCount > 99 ? '99+' : ddEngine.snapshot().unreadHighCount}
              </em>
            </Show>
            <kbd>{platformKeys.spotlight}</kbd>
          </span>
        </button>
      </div>

      <div class="top-actions">
        <div class="c1-interact-rail" role="group" aria-label="高频看播控制">
          <button
            type="button"
            class={['c1-rail-btn', { 'is-live': audio() }]}
            data-testid="topbar-audio-btn"
            aria-label={audio() ? '静音或关闭声音' : '开启声音'}
            aria-pressed={audio() ? 'true' : 'false'}
            title={`声音总开关（${platformKeys.audioToggle}）`}
            onClick={() => void toggleAudio()}
          >
            <Show when={audio()} fallback={<VolumeX size={13} aria-hidden="true" />}>
              <Volume2 size={13} aria-hidden="true" />
            </Show>
            <kbd>{platformKeys.audioToggle}</kbd>
          </button>

          <Show when={liveAccess()}>
            <button
              type="button"
              class={['c1-rail-btn', { 'is-active': setup().overlay }]}
              data-testid="topbar-danmaku-toggle-btn"
              aria-label={setup().overlay ? '隐藏滚动弹幕' : '显示滚动弹幕'}
              aria-pressed={setup().overlay ? 'true' : 'false'}
              title={`滚动弹幕浮层开关（${platformKeys.danmakuToggle}）`}
              onClick={() => updateSetup({ overlay: !setup().overlay })}
            >
              <MessageSquare size={13} aria-hidden="true" />
              <kbd>{platformKeys.danmakuToggle}</kbd>
            </button>
          </Show>

          <Show when={liveAccess() && !showGifts() && hiddenGiftGroups().length > 0}>
            <div ref={el => { menuRefs.giftPeekRootEl = el }} class="topbar-hidden-gifts-anchor">
              <button
                type="button"
                class="topbar-hidden-gifts-btn"
                data-testid="topbar-hidden-gifts-btn"
                aria-expanded={giftPeekOpen() ? 'true' : 'false'}
                aria-haspopup="dialog"
                title="画面礼物已隐藏，点击查看隐藏期间收到的礼物并一键恢复"
                onClick={() => {
                  setIngestMenuOpen(false)
                  setMoreMenuOpen(false)
                  setGiftPeekOpen(open => !open)
                }}
              >
                <Gift size={12} aria-hidden="true" />
                <span>礼 · {hiddenGiftGroups().length > 99 ? '99+' : hiddenGiftGroups().length}</span>
                <Show when={hiddenGiftHasHigh()}>
                  <i class={['topbar-hidden-gifts-dot', { 'is-ruby': hiddenGiftHasRuby() }]} aria-hidden="true" />
                </Show>
              </button>

              <Show when={peekPanel.shown()}>
                <div
                  data-dd-panel={peekPanel.phase()} inert={peekPanel.leaving()} class="topbar-hidden-gifts-popover"
                  role="dialog"
                  aria-label="隐藏期间收到的礼物"
                  data-testid="topbar-hidden-gifts-popover"
                >
                  <div class="topbar-hidden-gifts-head">
                    <span>隐藏期间收礼 ({hiddenGiftGroups().length})</span>
                    <small>画面零遮挡 · 列表照常记录</small>
                  </div>
                  <ul class="topbar-hidden-gifts-list">
                    <For each={hiddenGiftGroups().slice(0, 6)} keyed={g => g.key}>
                      {group => {
                        const roomName = createMemo(() => historyRoomName(group().latestEvent, liveLabels().get(group().roomId), props.liveRooms.followedRooms()))
                        const amt = createMemo(() => formatGiftGroupCompactAmount(group()))
                        return (
                          <li class="topbar-hidden-gift-item">
                            <GiftIcon
                              roomId={group().roomId}
                              giftId={group().giftId}
                              giftName={group().giftName}
                              iconUrl={group().iconUrl}
                              catalogLive={liveGiftRoomIds().has(group().roomId)}
                              blind={group().fromBox}
                              size={20}
                            />
                            <div class="topbar-hidden-gift-meta">
                              <strong>{group().giftName} ×{group().totalQuantity}</strong>
                              <span>{roomName()} · {group().sender ?? '观众'}</span>
                            </div>
                            <Show when={amt()}>
                              {a => <span class="topbar-hidden-gift-amt">{a()}</span>}
                            </Show>
                          </li>
                        )
                      }}
                    </For>
                  </ul>
                  <div class="topbar-hidden-gifts-foot">
                    <button
                      type="button"
                      class="quiet-button compact-btn"
                      data-testid="topbar-restore-gifts-btn"
                      onClick={() => {
                        updateGiftOverlay({
                          threshold: giftOverlay().threshold === 'off' ? DEFAULT_GIFT_OVERLAY.threshold : giftOverlay().threshold,
                          opacity: giftOverlay().opacity <= 0 ? DEFAULT_GIFT_OVERLAY.opacity : giftOverlay().opacity,
                        })
                        setGiftPeekOpen(false)
                      }}
                    >
                      恢复画面礼物
                    </button>
                    <a
                      class="quiet-button compact-btn"
                      href={danmakuEventsHref()}
                      target="_blank"
                      rel="noopener"
                      onClick={() => setGiftPeekOpen(false)}
                    >
                      <ExternalLink size={11} aria-hidden="true" />
                      <span>打开事件机</span>
                    </a>
                  </div>
                </div>
              </Show>
            </div>
          </Show>

          <Show when={liveAccess() && composerRooms().length > 0}>
            <button
              type="button"
              class={'c1-rail-btn composer-top-btn' + (composerOpen() ? ' is-active' : '') + (wheelRunning() ? ' is-wheel-running' : '')}
              aria-label="打开发送弹幕面板"
              aria-pressed={composerOpen() ? 'true' : 'false'}
              title={`发弹幕 · 表情 · 独轮车（${platformKeys.composer}）`}
              onClick={toggleComposer}
            >
              <Send size={13} aria-hidden="true" />
              <kbd>{platformKeys.composer}</kbd>
              <Show when={wheelRunning()}><i class="wheel-dot" aria-hidden="true" /></Show>
            </button>
          </Show>

          <Show when={window.openvupDDClips || props.clipper?.available() || props.clipper?.jobs().length}>
            <button type="button" class="c1-rail-btn" title="导出任务与保存位置" data-testid="clip-library-open"
              onClick={event => props.clipper?.openLibraryFrom(event.currentTarget)}>导出</button>
          </Show>
          <Show when={rooms().length > 0 && !studioRoom()}>
            <button
              type="button"
              class="c1-rail-btn marker-top-btn"
              data-testid="topbar-marker-btn"
              aria-label="记录高光打点"
              title={`对当前焦点直播间记录高光时间点（${platformKeys.marker} / ${platformKeys.markerAlt}）`}
              onClick={() => void triggerQuickMarker()}
            >
              <Bookmark size={13} aria-hidden="true" />
              <Show when={window.openvupDDWindow}><span>打点</span></Show>
              <kbd>{platformKeys.marker}</kbd>
            </button>
          </Show>
        </div>

        <div
          ref={el => { menuRefs.ingestMenuRootEl = el }}
          class={['c1-split-ingest', { 'is-accent': rooms().length === 0 }]}
        >
          <DialogTrigger
            ref={el => { dialogRefs.topbarAddEl = el }}
            controller={addDialogController}
            class="c1-split-main"
            aria-label="添加直播源"
            title="添加直播源"
            disabled={rooms().length >= roomLimit}
            data-agent-capability={localAgentAllowed() ? 'add-source.dialog' : undefined}
            data-agent-hidden={localAgentAllowed() ? undefined : ''}
            onClick={event => {
              setIngestMenuOpen(false)
              recordAddOpener(event.currentTarget, event)
            }}
          >
            <Plus size={13} aria-hidden="true" />
            <span>直播源</span>
          </DialogTrigger>
          <button
            type="button"
            ref={el => { ingestTrigger = el }}
            class="c1-split-caret"
            onKeyDown={event => navigateMenu(event, menuRefs.ingestMenuRootEl, () => setIngestMenuOpen(true))}
            data-testid="topbar-ingest-menu-btn"
            aria-label="更多直播源操作"
            aria-expanded={ingestMenuOpen() ? 'true' : 'false'}
            aria-haspopup="menu"
            onClick={() => {
              setMoreMenuOpen(false)
              setIngestMenuOpen(open => !open)
            }}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>

          <Show when={ingestPanel.shown()}>
            <div data-dd-panel={ingestPanel.phase()} inert={ingestPanel.leaving()} class="c1-popover-menu" role="menu"
              onKeyDown={event => navigateMenu(event, menuRefs.ingestMenuRootEl, () => setIngestMenuOpen(true))}
              aria-label="直播源快捷操作" data-testid="topbar-ingest-menu">
              <div class="c1-popover-label">快速接入</div>
              <button
                type="button"
                role="menuitem"
                class="c1-popover-item"
                disabled={!liveAccess() || liveLoading() || followings()?.status === 'loading'}
                onClick={() => {
                  setIngestMenuOpen(false)
                  void loadLive()
                }}
              >
                <span class="c1-popover-item-l">
                  <Radio size={13} aria-hidden="true" />
                  <span>{liveLoading() ? '正在读取…' : '一键接入 16 路直播'}</span>
                </span>
                <small>{followedLiveCount() > 0 ? `${followedLiveCount()} 关注在播` : '关注优先'}</small>
              </button>
              <button
                type="button"
                role="menuitem"
                class="c1-popover-item"
                data-testid="topbar-sources-btn"
                onClick={() => {
                  setIngestMenuOpen(false)
                  openSources('active', ingestTrigger)
                }}
              >
                <span class="c1-popover-item-l">
                  <Layers size={13} aria-hidden="true" />
                  <span>管理直播来源面板</span>
                </span>
                <kbd>{platformKeys.sources}</kbd>
              </button>
              <Show when={liveAccess()}>
                <button
                  type="button"
                  role="menuitem"
                  class="c1-popover-item"
                  disabled={!followings()?.anchors.length}
                  onClick={() => {
                    setIngestMenuOpen(false)
                    openAutoJoin(ingestTrigger)
                  }}
                >
                  <span class="c1-popover-item-l">
                    <Bell size={13} aria-hidden="true" />
                    <span>开播自动加入配置</span>
                  </span>
                  <small>{autoJoinCount() > 0 ? `已订 ${autoJoinCount()} 位` : '未订阅'}</small>
                </button>
              </Show>

              <Show when={fixtureBase}>
                <div class="c1-popover-div" role="separator" />
                <div class="c1-popover-label">本地样本</div>
                <div class="c1-popover-samples" data-agent-hidden={samplesAgentAllowed() ? undefined : ''}>
                  <For each={sampleMenuItems}>
                    {item => (
                      <button
                        type="button"
                        role="menuitem"
                        class="c1-popover-chip"
                        onClick={() => {
                          const count = Number(item.value)
                          setIngestMenuOpen(false)
                          if (count === 3 || count === 16 || count === 32) loadSamples(count)
                        }}
                      >
                        {item.label}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </div>

        <span class="top-separator" aria-hidden="true" />

        <div ref={el => { menuRefs.moreMenuRootEl = el }} class="c1-more-anchor">
          <button
            type="button"
            class={['icon-button', { 'is-active': moreMenuOpen() }]}
            ref={el => { moreTrigger = el }}
            data-testid="topbar-more-btn"
            onKeyDown={event => navigateMenu(event, menuRefs.moreMenuRootEl, () => setMoreMenuOpen(true))}
            aria-label="更多功能与帮助"
            aria-expanded={moreMenuOpen() ? 'true' : 'false'}
            aria-haspopup="menu"
            title="副屏事件机 · 操作教程 · 反馈"
            onClick={() => {
              setIngestMenuOpen(false)
              setMoreMenuOpen(open => !open)
            }}
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>

          <Show when={morePanel.shown()}>
            <div data-dd-panel={morePanel.phase()} inert={morePanel.leaving()} class="c1-popover-menu" role="menu"
              onKeyDown={event => navigateMenu(event, menuRefs.moreMenuRootEl, () => setMoreMenuOpen(true))}
              aria-label="更多功能" data-testid="topbar-more-menu">
              <a
                class="c1-popover-item danmaku-link"
                role="menuitem"
                href={danmakuWallHref()}
                target="_blank"
                rel="noopener"
                data-testid="studio-open-subscreen-link"
                onClick={() => setMoreMenuOpen(false)}
              >
                <span class="c1-popover-item-l">
                  <Zap size={13} aria-hidden="true" />
                  <span>副屏三栏弹幕事件机</span>
                </span>
                <ExternalLink size={12} aria-hidden="true" />
              </a>
              <div class="c1-popover-div" role="separator" />
              <button
                ref={el => { dialogRefs.helpButtonEl = el }}
                type="button"
                role="menuitem"
                class="c1-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false)
                  openTutorial(moreTrigger)
                }}
              >
                <span class="c1-popover-item-l">
                  <CircleHelp size={13} aria-hidden="true" />
                  <span>操作教程与快捷键</span>
                </span>
                <kbd>{platformKeys.help}</kbd>
              </button>
              <button
                ref={el => { dialogRefs.feedbackButtonEl = el }}
                type="button"
                role="menuitem"
                class="c1-popover-item"
                onClick={() => {
                  setMoreMenuOpen(false)
                  openFeedback(moreTrigger)
                }}
              >
                <span class="c1-popover-item-l">
                  <FeedbackIcon size={13} aria-hidden="true" />
                  <span>提交问题反馈</span>
                </span>
              </button>
            </div>
          </Show>
        </div>

        <Show when={desktopAccount.available}>
          <DesktopAccountMenu
            compact
            status={desktopAccount.status()}
            followings={desktopAccount.followings()}
            busy={desktopAccount.busy()}
            sendSupported={desktopAccount.sendSupported}
            sendAuthError={desktopAccount.sendAuthError()}
            pickerSupported={desktopAccount.pickerSupported}
            onAuthorize={() => authorizeDesktopAccount()}
            onRefresh={() => { void desktopAccount.refresh() }}
            onForget={() => { void desktopAccount.forget() }}
            onSetSendAuthorization={enabled => { void desktopAccount.setSendAuthorization(enabled) }}
            onOpenAccountPicker={openAccountPicker}
          />
        </Show>

        <Toggle
          ref={el => { controlsRefs.sidebarToggleEl = el }}
          class="icon-button sidebar-toggle c1-sidebar-toggle"
          aria-label={showControls() ? '隐藏观看控制' : '显示观看控制'}
          title={`观看控制（${platformKeys.sidebarToggle}）`}
          data-agent-capability="controls.toggle"
          pressed={showControls()}
          onPressedChange={next => setControlsOpen(next)}
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
          <kbd class="c1-toggle-kbd">{platformKeys.sidebarToggle}</kbd>
        </Toggle>
      </div>
    </header>
  )
}

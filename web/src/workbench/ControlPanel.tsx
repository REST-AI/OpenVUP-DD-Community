import { RoomRetry } from '../RoomRetry.tsx'
import { NumberField } from '../NumberField.tsx'
import { createMemo, For, Show } from 'solid-js'
import { ChoiceSelect, choices } from '../ChoiceSelect.tsx'
import {
  Activity,
  AudioLines,
  Bell,
  ChevronDown,
  CircleHelp,
  ExternalLink,
  FeedbackIcon,
  MessageSquare,
  Pin,
  Plus,
  Radio,
  Send,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  VolumeX,
  X,
  Zap,
} from '../icons.tsx'
import { Button } from '@ui-sdk/solid/button'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/solid/collapsible'
import { Menu, MenuContent, MenuItems, MenuTrigger } from '@ui-sdk/solid/menu'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import { CaptionControls } from '../CaptionControls.tsx'
import { QualityControls } from '../QualityControls.tsx'
import { DanmakuOptions } from '../DanmakuOptions.tsx'
import { AnchorAvatar, useAnchorAvatars } from '../AnchorAvatar.tsx'
import { changeGroups } from '../collaboration.ts'
import { CollaborationGroups } from '../CollaborationGroups.tsx'
import { maxLiveRooms, parseRoomIds } from '../live-danmaku.ts'
import { describeRoomOrigin } from '../SourcesPanel.tsx'
import { parseComposerFollowMode } from '../danmaku-wheel.ts'
import { createViewMotion } from '../view-motion.ts'
import { SIDEBAR_TABS } from '../shell-controls.ts'
import { GIFT_THRESHOLD_OPTIONS, parseGiftOverlayThreshold } from '../gift-display.ts'
import { fixtureBase, roomLimit } from './room-sources.ts'
import { composerFollowModeKey } from './workbench-settings.ts'
import { SwitchRow, MixTrackCheckbox, PanPicker, ControlSlider, Meter } from './ControlFields.tsx'
import type { WallState } from './use-wall-state.ts'
import type { MediaSettings } from './use-media-settings.ts'
import type { Panels } from './use-panels.ts'
import type { ControlsMotion } from './use-controls-motion.ts'
import type { MediaSession } from './use-media-session.ts'
import type { AccountSession } from './use-account-session.ts'
import type { LiveRooms } from './use-live-rooms.ts'
import type { WallFocus } from './use-wall-focus.ts'
import type { Navigation } from './use-navigation.ts'
import type { RoomActions } from './use-room-actions.ts'
import type { DanmakuFeed } from './use-danmaku-feed.ts'
import type { WallStatus } from './use-wall-status.ts'

const sampleMenuItems = [
  { value: '3', label: '装载 3 路样本' },
  { value: '16', label: '装载 16 路样本' },
  { value: '32', label: '装载 32 路样本' },
]

const audioContents = choices({ '': '自动（直播标题）', chat: '杂谈', singing: '唱歌', other: '其他' })

export function ControlPanel(props: {
  wallState: WallState
  mediaSettings: MediaSettings
  panels: Panels
  controlsMotion: ControlsMotion
  mediaSession: MediaSession
  accountSession: AccountSession
  liveRooms: LiveRooms
  wallFocus: WallFocus
  navigation: Navigation
  roomActions: RoomActions
  danmakuFeed: DanmakuFeed
  wallStatus: WallStatus
}) {
  const { rooms, roomsById, appearance, setAppearance, mirrorLayout, setMirrorLayout } = props.wallState
  const {
    qualityDirector, diagonal, setDiagonal, distance, setDistance, diagnostics, setDiagnostics,
    renderPerf, audio, audioError, audioMode, setAudioMode, mixTracks, manualPans, hoverAudio,
    setHoverAudio, autoFocusEnabled, setAutoFocusEnabled, autoFocusNote, setAutoFocusNote,
    restrictedAudioCount, ambient, setAmbient, master, setMaster, mutes,
  } = props.mediaSettings
  const {
    sampleMenu, setSampleMenu, platformKeys, dialogRefs, showWelcome, superChatOverlay,
    updateSuperChatOverlay, activeSuperChatCount, giftOverlay, updateGiftOverlay, composerOpen,
    composerFollowMode, setComposerFollowMode, composerFollowModeLabel, sidebarTab, selectSidebarTab,
  } = props.panels
  const { showControls, controlsRefs, setControlsOpen } = props.controlsMotion
  const {
    mixer, captionManager, captionSettings, captionSnapshot, updateCaptionSettings, toggleCaptions,
  } = props.mediaSession
  const {
    setup, updateSetup, saveError, liveAccess, desktopAccount, authorizeDesktopAccount, followings,
  } = props.accountSession
  const {
    liveLoading, setLiveError, roomDraft, setRoomDraft, pausing, setPausing, setSkipRequest,
    liveLabels, composerRooms, autoJoinCount,
  } = props.liveRooms
  const {
    visible, visibleIds, activePinned, singlePane, focused, danmakuRoom, danmakuLayout, collaborationFocus, overlayGroup,
    audioPlan, toggleAudio, openMix, setTrackVolume, setRoomPan,
  } = props.wallFocus
  const {
    dismissWelcome, openAddFrom, openTutorial, openFeedback, openAutoJoin, openSources,
    openSuperChat, toggleComposer, enterStudioForRoom, togglePin, focusRoomFromList,
  } = props.navigation
  useAnchorAvatars(props.liveRooms.knownAnchors, () => !!liveAccess() && (
    composerOpen() || props.panels.superChatOpen() || (showControls() && (sidebarTab() === 'sources' || sidebarTab() === 'danmaku'))
  ))
  const { loadSamples, followedLiveCount, loadLive, watchRoom, dropWatch } = props.roomActions
  const { danmakuEventsHref, collaborationEventsHref } = props.danmakuFeed
  const { samplesAgentAllowed, localAgentAllowed, danmakuStatus } = props.wallStatus
  const danmakuSwitchLabel = createMemo(() => {
    if (danmakuLayout() !== 'focused') return '显示跨画面弹幕'
    if (overlayGroup()) return '显示联动弹幕'
    return !danmakuRoom() && activePinned().length > 1 ? '各主画面显示本房间弹幕' : '显示当前直播间弹幕'
  })

  createViewMotion(
    () => SIDEBAR_TABS.findIndex(item => item.id === sidebarTab()),
    () => showControls() ? controlsRefs.controlsEl?.querySelector<HTMLElement>('.sidebar-tab-panel:not([hidden])') : null,
  )

  function moveTab(event: KeyboardEvent, current: number) {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const count = SIDEBAR_TABS.length
    let index: number
    switch (event.key) {
      case 'Home': index = 0; break
      case 'End': index = count - 1; break
      case 'ArrowLeft': index = (current + count - 1) % count; break
      case 'ArrowRight': index = (current + 1) % count; break
      default: return
    }
    event.preventDefault()
    selectSidebarTab(SIDEBAR_TABS[index].id)
    controlsRefs.controlsEl?.querySelectorAll<HTMLElement>('.sidebar-tab-btn')[index]?.focus()
  }

  return (
    <aside
      ref={el => { controlsRefs.controlsEl = el }}
      class="controls is-tabbed"
      aria-label="观看控制面板"
      aria-hidden={showControls() ? undefined : 'true'}
      inert={!showControls()}
    >
      <div class="controls-heading is-tabbed-head">
        <div class="controls-heading-top">
          <h2><SlidersHorizontal size={13} aria-hidden="true" />观看控制</h2>
          <button
            class="icon-button drawer-close"
            type="button"
            aria-label="收起观看控制"
            title={`收起观看控制（${platformKeys.sidebarToggle}）`}
            onClick={() => setControlsOpen(false)}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <div
          class="sidebar-tabbar"
          role="tablist"
          aria-label="观看控制分组"
        >
          <For each={SIDEBAR_TABS}>
            {tab => (
              <Button
                type="button"
                role="tab"
                data-agent-capability="controls.tab"
                aria-label={tab.label}
                tabindex={sidebarTab() === tab.id ? 0 : -1}
                onKeyDown={event => moveTab(event, SIDEBAR_TABS.indexOf(tab))}
                class={['sidebar-tab-btn', { 'is-active': sidebarTab() === tab.id }]}
                data-testid={`sidebar-tab-${tab.id}`}
                aria-selected={sidebarTab() === tab.id ? 'true' : 'false'}
                aria-controls={`sidebar-panel-${tab.id}`}
                title={tab.hint}
                onClick={() => selectSidebarTab(tab.id)}
              >
                {tab.label}
              </Button>
            )}
          </For>
        </div>
      </div>

      <div class="controls-tab-body">
        {/* TAB 1: SOURCES (Fill Wall ~11% -> Active Rooms Hero ~62% -> AutoJoin & Collab ~17% -> Manual Room ~10%) */}
        <div
          id="sidebar-panel-sources"
          class="sidebar-tab-panel"
          role="tabpanel"
          aria-label="直播来源"
          hidden={sidebarTab() !== 'sources'}
          data-testid="sidebar-sources-section"
        >
          <Show when={showWelcome()}>
            <div class="first-run-guide" aria-label="首次使用引导">
              <p>贴手拖曳换位 · 图钉加入主焦点 · <kbd>Esc</kbd> 恢复</p>
              <button class="icon-button" type="button" aria-label="关闭首次使用引导" onClick={dismissWelcome}>
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          </Show>

          <div class="sidebar-zone is-compact">
            <div class="sidebar-fill-actions">
              <button
                type="button"
                class="quiet-button compact-btn sidebar-fill-btn"
                disabled={rooms().length >= roomLimit}
                onClick={event => openAddFrom(event.currentTarget, event)}
              >
                <Plus size={12} aria-hidden="true" />
                <span>添加源</span>
              </button>
              <button
                type="button"
                class="quiet-button compact-btn sidebar-fill-btn live-load"
                disabled={!liveAccess() || liveLoading() || followings()?.status === 'loading'}
                title={
                  followings()?.status === 'loading'
                    ? '正在读取关注列表'
                    : setup().quickJoinFollowOnly
                      ? '仅接入已关注的在播直播间（最多 16 路）'
                      : followedLiveCount() >= maxLiveRooms
                        ? '优先接入已关注的 16 路在播直播间'
                        : followedLiveCount() > 0
                          ? `优先接入已关注的 ${followedLiveCount()} 路在播直播间，不足 16 路时用公开在播补齐`
                          : '优先接入已关注的在播直播间，未同步或无关注在播时接入公开在播'
                }
                onClick={() => void loadLive()}
              >
                <Radio size={12} aria-hidden="true" />
                <span>{liveLoading() ? '正在读取' : '接入 16 路直播'}</span>
              </button>
            </div>
          </div>

          <Show when={saveError()}>
            <p class="inline-alert" role="alert">设置未能保存，重新打开后可能丢失。</p>
          </Show>
          <CollaborationGroups
            sources={rooms()}
            rooms={liveLabels()}
            groups={setup().collaborationGroups}
            identity={props.accountSession.eventIdentity()}
            active={showControls() && sidebarTab() === 'sources'}
            focusId={(props.wallFocus.studioRoom() ?? focused() ?? visible()[0])?.bili?.id}
            dualFocus={props.wallFocus.dualFocus()}
            overlay={setup().overlay}
            sourcesShortcut={platformKeys.sources}
            onOpenSources={opener => openSources('active', opener)}
            onChange={(original, members) => updateSetup(previous => ({
              collaborationGroups: changeGroups(previous.collaborationGroups, original, members),
            }))}
            renderRoom={room => {
              const pan = createMemo(() => manualPans().get(room().id))
              const pinIdx = createMemo(() => activePinned().indexOf(room().id))
              const isPinnedRoom = createMemo(() => pinIdx() >= 0)
              const canPinFromList = createMemo(() => !singlePane() && visibleIds().includes(room().id))
              const origin = createMemo(() => describeRoomOrigin(room()))
              return (
                <div class="room-list-row">
                  <button
                    type="button"
                    class={isPinnedRoom() ? 'room-list-item is-pinned-item' : 'room-list-item'}
                    aria-pressed={room().id === focused()?.id ? 'true' : 'false'}
                    aria-label={'聚焦来源 ' + room().name}
                    title={`${room().name} · ${origin().badge}${origin().roomId ? ` (${origin().roomId})` : ''}`}
                    onClick={() => focusRoomFromList(room().id)}
                  >
                    <Show when={room().bili} fallback={<Radio size={12} aria-hidden="true" />}>
                      {anchor => <AnchorAvatar roomId={anchor().id} name={room().name} size={34} />}
                    </Show>
                    <span class="room-list-name">{room().name}</span>
                    <Show when={isPinnedRoom()}>
                      <small class="pinned-tag">{activePinned().length > 1 ? `主${pinIdx() + 1}` : '主'}</small>
                    </Show>
                    <Show when={pan() !== undefined}>
                      <small class="pan-tag">{pan() === -1 ? '左' : pan() === 1 ? '右' : '中'}</small>
                    </Show>
                    <small class={`origin-tag is-${origin().kind}`}>
                      {origin().kind === 'autojoin'
                        ? '自动'
                        : origin().kind === 'bili-manual'
                          ? 'B站'
                          : origin().kind === 'hls'
                            ? 'HLS'
                            : '样本'}
                    </small>
                  </button>
                  <button
                    type="button"
                    class="icon-button room-list-studio"
                    aria-label={'进入工坊 ' + room().name}
                    title="在单房工坊检视"
                    onClick={() => enterStudioForRoom(room().id)}
                  >
                    <Zap size={11} aria-hidden="true" />
                  </button>
                  <Show when={canPinFromList()}>
                    <button
                      type="button"
                      class={'icon-button room-list-pin' + (isPinnedRoom() ? ' is-pinned' : '')}
                      aria-label={(isPinnedRoom() ? '移出主焦点 ' : '加入主焦点 ') + room().name}
                      title={isPinnedRoom() ? '移出主焦点' : '加入主焦点'}
                      onClick={() => togglePin(room().id)}
                    >
                      <Pin size={11} aria-hidden="true" />
                    </button>
                  </Show>
                </div>
              )
            }}
          />

          <Show when={liveAccess()}>
            <div class="sidebar-zone is-compact">
              <div class="autojoin-entry-card is-compact-row" data-agent-hidden="">
                <div class="autojoin-entry-meta">
                  <span class="autojoin-entry-title">
                    <Bell size={12} aria-hidden="true" />
                    <span>开播自动加入</span>
                  </span>
                  <span class="autojoin-entry-badge">
                    {followings()?.anchors.length
                      ? (autoJoinCount() > 0 ? `已订 ${autoJoinCount()} 位` : `${followings()!.anchors.length} 位关注`)
                      : '需同步关注'}
                  </span>
                </div>
                <button
                  class="autojoin-entry-btn compact-inline"
                  type="button"
                  disabled={!followings()?.anchors.length}
                  onClick={event => openAutoJoin(event.currentTarget)}
                >
                  配置开播自动加入
                </button>
              </div>
            </div>

            <div class="sidebar-zone is-compact is-tight-disclosure">
              <Collapsible class="danmaku-options live-room-options" data-agent-hidden="">
                <CollapsibleTrigger class="disclosure-trigger">指定频道与开播提醒</CollapsibleTrigger>
                <CollapsiblePanel class="disclosure-panel">
                  <label>
                    直播间房号或链接
                    <input value={roomDraft()} placeholder="房号或分享链接" onInput={event => setRoomDraft(event.currentTarget.value)} />
                  </label>
                  <div class="live-room-actions">
                    <button
                      class="quiet-button compact-btn"
                      type="button"
                      disabled={!roomDraft().trim() || liveLoading()}
                      onClick={() => {
                        const ids = parseRoomIds(roomDraft())
                        if (ids) void loadLive(ids)
                        else setLiveError('请输入 1 到 16 个有效的 B 站直播间房号或链接。')
                      }}
                    >
                      接入指定频道
                    </button>
                    <button class="quiet-button compact-btn" type="button" disabled={!roomDraft().trim()} onClick={() => void watchRoom()}>
                      关注开播和下播
                    </button>
                  </div>
                  <For each={Object.entries(setup().watched)} keyed={([id]) => id}>
                    {entry => (
                      <div class="live-watcher">
                        <span>{entry()[1]}</span>
                        <button class="icon-button" type="button" aria-label={'取消关注 ' + entry()[1]} onClick={() => dropWatch(entry()[0])}>
                          <X size={13} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </For>
                  <p class="capability-note">当前通过打开中的页面轮询与前台恢复检测；跨设备同步关注名单、多 B 站账号绑定与挂起推送待后端接入。</p>
                </CollapsiblePanel>
              </Collapsible>
            </div>
          </Show>

          <Show when={fixtureBase}>
            <div class="sidebar-zone is-compact is-sample-zone" data-agent-hidden={samplesAgentAllowed() ? undefined : ''}>
              <div class="sidebar-zone-head">
                <span class="sidebar-zone-title">开发与本地样本</span>
                <div class="sample-anchor">
                  <Menu
                    open={sampleMenu()}
                    onOpenChange={open => setSampleMenu(open)}
                    items={sampleMenuItems}
                    onAction={value => {
                      const count = Number(value)
                      if (count === 3 || count === 16 || count === 32) loadSamples(count)
                    }}
                  >
                    <MenuTrigger
                      class="quiet-button compact-btn sample-button"
                      aria-label="本地样本"
                      data-agent-capability={samplesAgentAllowed() ? 'samples.menu' : undefined}
                    >
                      本地样本<ChevronDown size={12} aria-hidden="true" />
                    </MenuTrigger>
                    <MenuContent
                      class="sample-menu"
                      align="end"
                      sideOffset={6}
                      data-agent-capability={samplesAgentAllowed() ? 'samples.menu' : undefined}
                      data-agent-hidden={samplesAgentAllowed() ? undefined : ''}
                    >
                      <MenuItems items={sampleMenuItems} />
                    </MenuContent>
                  </Menu>
                </div>
              </div>
            </div>
          </Show>
        </div>

        {/* TAB 2: DANMAKU & EVENTS (Switches ~20% -> Readability & UID Hero ~44% -> Sending ~22% -> Subscreen ~14%) */}
        <div
          id="sidebar-panel-danmaku"
          class="sidebar-tab-panel live-controls"
          role="tabpanel"
          aria-label="弹幕与事件"
          hidden={sidebarTab() !== 'danmaku'}
          data-testid="sidebar-events-section"
        >
          <Show
            when={liveAccess()}
            fallback={(
              <div class="sidebar-zone is-hero-zone">
                <p class="sidebar-empty-hint">登录 OpenVUP 或接入 B 站直播间后可使用弹幕浮层、醒目留言与事件机功能。</p>
              </div>
            )}
          >
            <div class="sidebar-zone is-compact">
              <SwitchRow
                label={danmakuSwitchLabel()}
                capability={localAgentAllowed() ? 'danmaku.overlay' : undefined}
                agentHidden={!localAgentAllowed()}
                checked={danmakuLayout() === 'focused' ? setup().overlay : setup().crossPane}
                onCheckedChange={checked => updateSetup(danmakuLayout() === 'focused' ? { overlay: checked } : { crossPane: checked })}
              />
              <Show when={danmakuLayout() !== 'focused' && !setup().overlay}>
                <p class="restricted-note">滚动弹幕已隐藏，按 D 或点击顶栏弹幕按钮恢复。</p>
              </Show>
              <Show when={danmakuStatus()}>
                {status => (
                  <div class="restricted-note" role="status" data-testid="danmaku-connections">
                    {status().summary}
                    <For each={status().problems}>
                      {item => (
                        <div>
                          {item.name} · {item.state.reason ?? '弹幕暂不可用'}{' '}
                          <RoomRetry state={item.state} name={item.name} />
                        </div>
                      )}
                    </For>
                  </div>
                )}
              </Show>
              <SwitchRow
                label="显示醒目留言卡片和回溯条"
                capability="danmaku.superchat-stack"
                checked={superChatOverlay().visible}
                onCheckedChange={visible => updateSuperChatOverlay({ visible })}
              />
              <Show when={superChatOverlay().visible}>
                <ControlSlider
                  label="醒目留言不透明度"
                  value={superChatOverlay().opacity}
                  max={100}
                  onChange={opacity => updateSuperChatOverlay({ opacity })}
                />
              </Show>
              <ChoiceSelect
                label={props.liveRooms.hiddenGiftGroups().length
                  ? '画面礼物 · ' + props.liveRooms.hiddenGiftGroups().length
                  : '画面礼物'}
                ariaLabel="画面礼物显示门槛"
                value={giftOverlay().threshold}
                onChange={value => updateGiftOverlay({ threshold: parseGiftOverlayThreshold(value) })}
                options={GIFT_THRESHOLD_OPTIONS.map(opt => ({ value: opt.value, label: opt.label, hint: opt.hint }))}
              />
              <Show when={giftOverlay().threshold !== 'off'}>
                <ControlSlider
                  label="画面礼物不透明度"
                  value={giftOverlay().opacity}
                  max={100}
                  onChange={opacity => updateGiftOverlay({ opacity })}
                />
              </Show>
              <div class="section-row-actions">
                <button
                  class="quiet-button compact-btn"
                  type="button"
                  disabled={!setup().overlay || !liveLabels().size}
                  onClick={() => setPausing(value => !value)}
                >
                  {pausing() ? '继续滚动' : '暂停滚动'}
                </button>
                <button
                  class="quiet-button compact-btn superchat-open"
                  type="button"
                  aria-label="醒目留言"
                  disabled={!liveLabels().size}
                  onClick={event => openSuperChat(event.currentTarget)}
                >
                  <MessageSquare size={12} aria-hidden="true" />
                  <span>醒目留言</span>
                  <Show when={activeSuperChatCount() > 0}>
                    <em class="sc-count-badge" aria-hidden="true">{activeSuperChatCount()}</em>
                  </Show>
                </button>
              </div>
            </div>

            <div class="sidebar-zone is-hero-zone">
              <div class="sidebar-zone-head">
                <span class="sidebar-zone-title">弹幕阅读参数</span>
              </div>
              <div class="sidebar-zone-scroll">
                <DanmakuOptions
                  layout="inline-hero"
                  bank={props.liveRooms.ddEngine.uidBank}
                  onHighlightChange={props.navigation.setHighlightUids}
                  active={showControls() && sidebarTab() === 'danmaku'}
                  setup={setup()}
                  update={updateSetup}
                  labels={liveLabels()}
                  focusedRoomId={danmakuRoom()?.bili?.id}
                  allowAgentWrite={localAgentAllowed()}
                  desktopMode={desktopAccount.available}
                  desktopSendSupported={desktopAccount.sendSupported}
                  onSkip={() => setSkipRequest(value => value + 1)}
                />
                <Show when={saveError()}>
                  <p class="inline-alert" role="alert">未能保存弹幕设置。</p>
                </Show>
              </div>
            </div>

            <div class="sidebar-zone is-compact">
              <div class="composer-follow-setting">
                <span id={composerFollowModeLabel}>默认发送目标</span>
                <SegmentedControl
                  class="segmented"
                  aria-labelledby={composerFollowModeLabel}
                  value={composerFollowMode()}
                  onValueChange={next => {
                    const mode = parseComposerFollowMode(next)
                    setComposerFollowMode(mode)
                    try { localStorage.setItem(composerFollowModeKey, mode) } catch { /* ignore */ }
                  }}
                >
                  <SegmentedControlItem value="clicked">跟随点选房间</SegmentedControlItem>
                  <SegmentedControlItem value="main">跟随主焦点</SegmentedControlItem>
                </SegmentedControl>
              </div>
              <Show when={composerRooms().length > 0}>
                <button
                  class="quiet-button compact-btn sidebar-composer-launch"
                  type="button"
                  aria-pressed={composerOpen() ? 'true' : 'false'}
                  onClick={toggleComposer}
                >
                  <Send size={12} aria-hidden="true" />
                  <span>发弹幕 / 表情 / 独轮车</span>
                  <kbd>{platformKeys.composer}</kbd>
                </button>
              </Show>
            </div>

            <div class="sidebar-zone is-compact is-subscreen-zone">
              <Show when={collaborationEventsHref()}>
                {href => <a class="events-workbench-link" href={href()} target="_blank" rel="noopener">查看联动组互动</a>}
              </Show>
              <a
                class="events-workbench-link"
                href={danmakuEventsHref()}
                target="_blank"
                rel="noopener"
                data-testid="open-events-workbench"
              >
                <Zap size={13} aria-hidden="true" />
                <span>副屏三栏 DD 弹幕事件机</span>
                <ExternalLink size={12} aria-hidden="true" class="workbench-ext-icon" />
              </a>
            </div>
          </Show>
        </div>

        {/* TAB 3: AUDIO & ASR (Master & Mode ~17% -> Faders & Pan Hero ~47% -> Smart Assist ~18% -> ASR ~18%) */}
        <div
          id="sidebar-panel-audio"
          class="sidebar-tab-panel"
          role="tabpanel"
          aria-label="声音与字幕"
          hidden={sidebarTab() !== 'audio'}
          data-testid="sidebar-audio-section"
        >
          <div class="sidebar-zone is-compact">
            <div class="sidebar-zone-head">
              <span class="sidebar-zone-title">总声音与收听模式</span>
              <button class="audio-button compact-btn" type="button" aria-pressed={audio() ? 'true' : 'false'} onClick={() => void toggleAudio()}>
                <Show when={audio()} fallback={<VolumeX size={13} aria-hidden="true" />}><Volume2 size={13} aria-hidden="true" /></Show>
                {audio() ? '已开启' : '开启声音'}
              </button>
            </div>
            <Show when={audioError()}>
              <p class="inline-alert" role="alert">浏览器尚未启用音频，请再试一次。</p>
            </Show>
            <Show when={audio() && restrictedAudioCount() > 0}>
              <p class="restricted-note" role="status">
                {restrictedAudioCount()} 路音轨受浏览器播放或跨域策略限制，无法进行人声分析（仍保留基础音量控制）。
              </p>
            </Show>
            <SegmentedControl
              class="segmented audio-mode"
              aria-label="声音模式"
              data-agent-capability="audio.mode"
              value={audioMode()}
              onValueChange={next => {
                if (next === 'focus') setAudioMode('focus')
                else if (next === 'mix') openMix()
              }}
            >
              <SegmentedControlItem value="focus">跟随焦点</SegmentedControlItem>
              <SegmentedControlItem value="mix">多路混音</SegmentedControlItem>
            </SegmentedControl>
            <Show when={collaborationFocus()}>
              {group => <p class="sidebar-inline-meta">联动组收听：{group().room.name}（组内其他音轨已静音）</p>}
            </Show>
          </div>

          <div class="sidebar-zone is-hero-zone">
            <div class="sidebar-zone-head">
              <span class="sidebar-zone-title">音量推子与声道分配</span>
              <span class="sidebar-zone-meta">{audioMode() === 'focus' ? '聚焦立体声' : '逐路混音'}</span>
            </div>
            <ControlSlider label="主音量" value={master()} max={100} onChange={setMaster} />
            <div class="sidebar-zone-scroll">
              <Show
                when={audioMode() === 'focus'}
                fallback={(
                  <div class="mix-tracks" role="group" aria-label="混音来源" data-agent-hidden="">
                    <Show when={visible().length === 0}><p class="sidebar-empty-hint">添加画面后可以选择声音来源。</p></Show>
                    <For each={visible()} keyed={room => room.id}>
                      {room => {
                        const volume = createMemo(() => mixTracks()?.get(room().id))
                        return (
                          <div class="mix-track">
                            <MixTrackCheckbox
                              roomName={room().name}
                              checked={volume() !== undefined}
                              muted={mutes().has(room().id)}
                              onCheckedChange={checked => setTrackVolume(room().id, checked ? 1 : undefined)}
                            />
                            <Show when={volume() !== undefined}>
                              <ControlSlider
                                label={room().name + ' 音量'}
                                value={Math.round((volume() ?? 0) * 100)}
                                compact
                                muted={mutes().has(room().id)}
                                max={100}
                                onChange={value => setTrackVolume(room().id, value / 100)}
                              />
                              <div class="mix-pan-row">
                                <span>声道</span>
                                <PanPicker
                                  roomName={room().name}
                                  value={manualPans().get(room().id) ?? 0}
                                  onChange={pan => setRoomPan(room().id, pan === 0 ? undefined : pan)}
                                />
                              </div>
                            </Show>
                          </div>
                        )
                      }}
                    </For>
                  </div>
                )}
              >
                <Show when={audioPlan().secondary}>
                  {id => <p class="sidebar-inline-meta">副焦点 {roomsById().get(id())?.name} · 双声道</p>}
                </Show>
                <ControlSlider label="背景人声音量" value={ambient()} max={35} onChange={setAmbient} />
                <Show when={visible().length > 0}>
                  <div class="pan-list is-hero-pan" data-agent-hidden="">
                    <For each={visible()} keyed={room => room.id}>
                      {room => (
                        <div class="pan-card-item">
                          <div class="pan-row">
                            <span title={room().name}>{room().name}</span>
                            <PanPicker
                              roomName={room().name}
                              value={manualPans().get(room().id)}
                              allowAuto
                              onChange={pan => setRoomPan(room().id, pan)}
                            />
                          </div>
                          <Show when={room().bili}>
                            {bili => (
                              <ChoiceSelect
                                label="内容类型"
                                labelClass="pan-row audio-content-row"
                                options={audioContents}
                                ariaLabel={room().name + ' 内容类型'}
                                value={setup().roomAudioContent[bili().id] ?? ''}
                                onChange={value => {
                                  const id = bili().id
                                  updateSetup(previous => {
                                    const roomAudioContent = { ...previous.roomAudioContent }
                                    if (value === 'chat' || value === 'singing' || value === 'other') roomAudioContent[id] = value
                                    else delete roomAudioContent[id]
                                    return { roomAudioContent }
                                  })
                                }}
                              />
                            )}
                          </Show>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
            </div>
          </div>

          <Show when={audioMode() === 'focus'}>
            <div class="sidebar-zone is-compact">
              <SwitchRow
                label="悬停预听"
                capability="audio.hover"
                checked={hoverAudio()}
                onCheckedChange={setHoverAudio}
              />
              <SwitchRow
                label="自动焦点（语音与弹幕）"
                capability="audio.auto-focus"
                display={<span><Sparkles size={12} class="inline-icon" aria-hidden="true" />自动焦点（语音与弹幕）</span>}
                checked={autoFocusEnabled()}
                onCheckedChange={checked => {
                  setAutoFocusEnabled(checked)
                  if (!checked) setAutoFocusNote('')
                }}
              />
              <Show when={autoFocusNote()}>
                {note => <p class="autofocus-note" role="status">已切换：{note()}</p>}
              </Show>
            </div>
          </Show>

          <div class="sidebar-zone is-compact is-asr-zone">
            <CaptionControls
              snapshot={captionSnapshot()}
              settings={captionSettings()}
              visibleRooms={visible().map(room => ({ id: room.id, name: room.name }))}
              onToggle={() => { void toggleCaptions() }}
              onRetryCatalog={() => { void captionManager.reloadCatalog() }}
              onRetryRoom={roomId => { void captionManager.retryRoom(roomId) }}
              onUpdateSettings={updateCaptionSettings}
            />
          </div>
        </div>

        {/* TAB 4: QUALITY & PREFS (Policy ~16% -> Per-Room Stream Hero ~48% -> Diagnostics ~16% -> Appearance & Mirror ~20%) */}
        <div
          id="sidebar-panel-quality"
          class="sidebar-tab-panel"
          role="tabpanel"
          aria-label="画质与偏好"
          hidden={sidebarTab() !== 'quality'}
          data-testid="sidebar-quality-section"
        >
          <QualityControls
            expandedRooms
            director={qualityDirector}
            authorizePlayback={desktopAccount.available && !desktopAccount.ready()
              && !desktopAccount.busy() && !desktopAccount.status()?.purgePending
              ? () => authorizeDesktopAccount() : undefined}
          />

          <div class="sidebar-zone is-compact">
            <SwitchRow
              class="diag-toggle"
              label="播放诊断"
              capability="diagnostics.toggle"
              display={<span><Activity size={12} class="inline-icon" aria-hidden="true" />播放诊断</span>}
              checked={diagnostics()}
              onCheckedChange={setDiagnostics}
            />
            <Show when={diagnostics()}>
              <div class="diag-summary" role="status" data-testid="render-diagnostics">
                <span>渲染帧耗 {renderPerf().avgFrameMs}ms</span>
                <span>渲染卡顿 {renderPerf().jankFrames}</span>
              </div>
            </Show>
            <Collapsible class="calibration" data-agent-hidden="">
              <CollapsibleTrigger class="disclosure-trigger">屏幕与视距</CollapsibleTrigger>
              <CollapsiblePanel class="disclosure-panel" keepMounted>
                <NumberField
                  label="屏幕对角线（英寸）"
                  min={1}
                  max={150}
                  value={diagonal()}
                  placeholder="选填"
                  onInput={input => setDiagonal(input.value)}
                />
                <NumberField
                  label="观看距离（厘米）"
                  min={1}
                  max={1000}
                  value={distance()}
                  placeholder="选填"
                  onInput={input => setDistance(input.value)}
                />
              </CollapsiblePanel>
            </Collapsible>
          </div>

          <div class="sidebar-zone is-compact">
            <div class="appearance-row">
              <span>界面外观</span>
              <SegmentedControl
                class="segmented appearance-seg"
                aria-label="界面外观"
                data-agent-capability="appearance.theme"
                value={appearance()}
                onValueChange={next => { if (next === 'dark' || next === 'light') setAppearance(next) }}
              >
                <SegmentedControlItem value="dark">深色</SegmentedControlItem>
                <SegmentedControlItem value="light">浅色</SegmentedControlItem>
              </SegmentedControl>
            </div>
            <SwitchRow
              class="mirror-layout-toggle"
              label="镜像布局"
              capability="layout.mirror"
              checked={mirrorLayout()}
              onCheckedChange={setMirrorLayout}
            />
          </div>
        </div>
      </div>

      <div class="controls-footer">
        <div class="output-meter" role="group" aria-label="总输出">
          <div class="output-meter-heading">
            <Show when={audio()} fallback={<VolumeX size={14} aria-hidden="true" />}>
              <AudioLines size={14} aria-hidden="true" />
            </Show>
            <span>总输出</span>
            <span class="output-meter-state">{audio() ? `主音量 ${master()}%` : '已静音'}</span>
          </div>
          <Meter mixer={mixer} active={audio()} enabled={audio() && showControls()} />
        </div>
        <div class="controls-footer-actions">
          <button
            ref={el => { dialogRefs.sidebarTutorialEl = el }}
            class="icon-button footer-utility-btn"
            type="button"
            aria-label="操作教程"
            title={`操作教程与快捷键（${platformKeys.help}）`}
            onClick={event => openTutorial(event.currentTarget)}
          >
            <CircleHelp size={14} aria-hidden="true" />
          </button>
          <button
            class="icon-button footer-utility-btn"
            type="button"
            aria-label="反馈"
            title="提交问题反馈"
            onClick={event => openFeedback(event.currentTarget)}
          >
            <FeedbackIcon size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </aside>
  )
}

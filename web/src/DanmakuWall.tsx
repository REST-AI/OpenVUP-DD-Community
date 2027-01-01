import { connectionSummary } from './live-feed-store.ts'
import { createViewMotion } from './view-motion.ts'
import { HandoffNotice } from './DanmakuHandoff.tsx'
import { createEffect, createMemo, createSignal, Match, onSettled, Show, Switch } from 'solid-js'
import { AppMark, ArrowLeft, MessageSquare, Radio, Zap } from './icons.tsx'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/solid/collapsible'
import { SegmentedControl, SegmentedControlItem } from '@ui-sdk/solid/segmented-control'
import { Toggle } from '@ui-sdk/solid/toggle'
import { liveApi, maxLiveRooms, parseRoomIds, type LiveRoom } from './live-danmaku.ts'
import { presentationPatch, roomLabels, setupForRoom } from './danmaku-setup.ts'
import { isApplePlatform, type DDEvent } from './dd-events.ts'
import { createDDFocusBus } from './dd-focus-bus.ts'
import { readInitialAppearance, themeKey } from './workbench/workbench-settings.ts'
import { DanmakuOptions } from './DanmakuOptions.tsx'
import { useDanmakuSetup } from './use-danmaku-setup.ts'
import { useLiveFeedStore } from './use-live-feed.ts'
import { useDDEventEngine } from './use-dd-event-engine.ts'
import { SuperChatPanel } from './SuperChatPanel.tsx'
import { SuperChatStack } from './SuperChatStack.tsx'
import { resolveModalFinalFocus } from './Modal.tsx'
import { WindowControls } from './WindowControls.tsx'
import {
  createSolidSuperChats,
  DDEventMachineView,
  DanmakuWallFlow,
  DanmakuWallGifts,
  DanmakuWallRooms,
  DanmakuWallStatus,
  DanmakuWallTimeline,
  superChatEmptyText,
  WALL_RENDERER,
} from './danmaku-wall/index.ts'

type WallMode = 'flow' | 'list' | 'events'

function readInitialMode(): WallMode {
  const param = new URLSearchParams(location.search).get('mode')
  if (param === 'list' || param === 'flow') return param
  return 'events'
}

function readInitialRooms(): string[] | null {
  const raw = new URLSearchParams(location.search).get('rooms')
  return raw ? parseRoomIds(raw) : null
}

function readInitialFollow(): boolean {
  return new URLSearchParams(location.search).get('follow') !== '0'
}

export function DanmakuWall() {
  // The secondary window follows the main window without writing back to its preferences.
  onSettled(() => {
    const syncTheme = () => { document.documentElement.dataset.theme = readInitialAppearance() }
    const onStorage = (event: StorageEvent) => {
      if (event.key === themeKey || event.key === null) syncTheme()
    }
    syncTheme()
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  })

  const applePlatform = isApplePlatform()
  const initialQueryRooms = readInitialRooms()
  const [rooms, setRooms] = createSignal<LiveRoom[]>([])
  const [active, setActive] = createSignal<LiveRoom[] | null>(null)
  const [filter, setFilter] = createSignal<string | undefined>(undefined)
  const [finding, setFinding] = createSignal(false)
  const [error, setError] = createSignal('')
  const [draft, setDraft] = createSignal(initialQueryRooms ? initialQueryRooms.join('\n') : '')
  const [mode, setMode] = createSignal<WallMode>(readInitialMode())
  let app: HTMLDivElement | undefined
  createViewMotion(
    () => ['flow', 'list', 'events'].indexOf(mode()),
    (current, previous) => app?.querySelector<HTMLElement>(
      current === 2 || previous === 2 ? '.danmaku-workspace' : '.danmaku-main > :is(.danmaku-flow-shell, .danmaku-timeline)',
    ),
  )
  let classicMode: 'flow' | 'list' = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'list' : 'flow'
  function switchView() {
    const current = mode()
    if (current === 'events') setMode(classicMode)
    else {
      classicMode = current
      setMode('events')
    }
  }
  const [eventsPaused, setEventsPaused] = createSignal(false)
  const [followingMain, setFollowingMain] = createSignal(readInitialFollow())
  const [mainFocusedRoomId, setMainFocusedRoomId] = createSignal<string | undefined>(undefined)
  const [mainStudioRoomId, setMainStudioRoomId] = createSignal<string | undefined>(undefined)
  const preferences = useDanmakuSetup()
  const { setup, update, access } = preferences
  const [skipRequest, setSkipRequest] = createSignal(0)
  const [paused, setPaused] = createSignal(false)
  const [streamVersion, setStreamVersion] = createSignal(0)
  const [superChatOpen, setSuperChatOpen] = createSignal(false)
  const [activeSuperChatCount, setActiveSuperChatCount] = createSignal(0)
  let superChatOpener: HTMLElement | null = null
  let focusBusRef: ReturnType<typeof createDDFocusBus> | undefined
  let syncedFromMain = false
  let connectEpoch = 0

  const openSuperChat = (opener?: HTMLElement | null) => {
    superChatOpener = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setSuperChatOpen(true)
  }

  const roomMap = createMemo(() => roomLabels(rooms(), setup().styles))
  const singleRoomId = createMemo(() =>
    filter() ?? (roomMap().size === 1 ? roomMap().keys().next().value : undefined),
  )
  const appearance = createMemo(() => setupForRoom(setup(), singleRoomId()))
  const showOrigin = createMemo(() => !filter() && roomMap().size > 1)
  const identity = createMemo(() => (access().mode === 'local' ? 'local' : access().user?.id))
  const allowed = createMemo(() => Boolean(identity()))
  const key = createMemo(() => (allowed() ? active()?.map(room => room.id).join(',') ?? '' : ''))
  const feedKey = createMemo(() => (mode() !== 'events' ? key() : ''))
  const feedStore = useLiveFeedStore(feedKey, identity)
  const superChats = createSolidSuperChats(() => feedStore)
  const filteredSuperChatCount = createMemo(() => {
    const targetRoom = filter()
    return targetRoom
      ? superChats().filter(message => message.roomId === targetRoom).length
      : superChats().length
  })

  const engineEnabled = createMemo(() => mode() === 'events' && Boolean(key()))
  const eventIdentity = createMemo(() => {
    const current = access()
    return current.mode === 'local' ? 'local' : current.user?.id ? `account:${current.user.id}` : undefined
  })
  const ddEngine = useDDEventEngine(
    key,
    () => setup().highlightUids,
    engineEnabled,
    eventIdentity,
    rooms,
  )

  onSettled(() => feedStore.subscribe(() => ddEngine.uidBank.observe(feedStore.getSnapshot().feed)))

  createEffect(eventIdentity, owner => {
    if (!owner) return
    const bus = createDDFocusBus(msg => {
      if (eventIdentity() !== owner) return
      if (msg.type === 'rooms-sync') {
        setMainFocusedRoomId(msg.focusedBiliId)
        setMainStudioRoomId(msg.studioBiliId)
        if (followingMain()) {
          const currentKey = active()?.map(r => r.id).join(',') ?? ''
          const incomingKey = msg.biliRooms.map(r => r.id).join(',')
          if (incomingKey) {
            syncedFromMain = true
            if (currentKey !== incomingKey) connect(msg.biliRooms, identity(), true)
          } else if (syncedFromMain || !initialQueryRooms?.length) {
            if (currentKey) {
              setRooms([])
              setActive(null)
              setFilter(undefined)
            }
          }
        }
      } else if (msg.type === 'uid-watch-sync') {
        preferences.receiveHighlightUids(msg.highlightUids)
      }
    }, undefined, owner)
    focusBusRef = bus
    bus.post({ type: 'hello' })
    return () => {
      bus.close()
      focusBusRef = undefined
    }
  })

  createEffect(identity, nextIdentity => {
    connectEpoch += 1
    syncedFromMain = false
    setRooms([])
    setActive(null)
    setFilter(undefined)
    setDraft(initialQueryRooms ? initialQueryRooms.join('\n') : '')
    setError('')
    setFinding(false)
    setSuperChatOpen(false)
    setMainFocusedRoomId(undefined)
    setMainStudioRoomId(undefined)
    if (nextIdentity && initialQueryRooms?.length) {
      void connectByIds(initialQueryRooms, nextIdentity, true, true)
    }
  })

  function connect(next: LiveRoom[], expectedIdentity: string | undefined, preserveFilter = false) {
    if (!expectedIdentity || identity() !== expectedIdentity) return
    connectEpoch += 1
    if (!preserveFilter) setFilter(undefined)
    else if (filter() && !next.some(r => r.id === filter())) setFilter(undefined)
    setStreamVersion(previous => previous + 1)
    setPaused(false)
    setEventsPaused(false)
    setError('')
    setFinding(false)
    setRooms(next)
    setActive(next)
    update(previous => {
      const styles = { ...previous.styles }
      for (const room of roomLabels(next, styles).values()) styles[room.id] = { font: room.font, color: room.color }
      return { styles }
    })
  }

  async function connectByIds(
    ids: string[],
    startedIdentity: string | undefined,
    allowFallback = false,
    fromInitialQuery = false,
  ) {
    if (!startedIdentity || !ids.length) return
    const requestEpoch = ++connectEpoch
    setFinding(true)
    setError('')
    try {
      const response = await fetch(`${liveApi}channels?rooms=${encodeURIComponent(ids.join(','))}`, {
        signal: AbortSignal.timeout(35_000),
      })
      if (!response.ok) throw new Error()
      const { rooms: channels, aliases }: { rooms: LiveRoom[]; aliases?: Record<string, string> } = await response.json()
      if (requestEpoch !== connectEpoch || (fromInitialQuery && syncedFromMain)) return
      if (!channels.length && !allowFallback) throw new Error()
      const byId = new Map(channels.map(channel => [channel.id, channel]))
      const resolved = allowFallback
        ? [...new Set(ids.map(id => aliases?.[id] ?? id))].map(id => byId.get(id) ?? { id, name: `直播间 ${id}`, title: '' })
        : channels
      connect(resolved, startedIdentity)
    } catch {
      if (identity() === startedIdentity && requestEpoch === connectEpoch && !(fromInitialQuery && syncedFromMain)) {
        setError('无法读取这些直播间，请核对房间号或链接。')
      }
    } finally {
      if (identity() === startedIdentity && requestEpoch === connectEpoch) setFinding(false)
    }
  }

  async function fromDirectory() {
    const startedIdentity = identity()
    const requestEpoch = ++connectEpoch
    setFollowingMain(false)
    setFinding(true)
    setError('')
    try {
      const response = await fetch(`${liveApi}directory`, { signal: AbortSignal.timeout(35_000) })
      if (!response.ok) throw new Error()
      const { rooms: available }: { rooms: LiveRoom[] } = await response.json()
      if (requestEpoch !== connectEpoch) return
      if (!available.length) {
        if (identity() === startedIdentity) setError('暂时没有查到公开开播的房间，可以输入房间号。')
        return
      }
      connect(available.slice(0, maxLiveRooms), startedIdentity)
    } catch {
      if (identity() === startedIdentity && requestEpoch === connectEpoch) {
        setError('无法读取 B 站开播列表，请重试或输入房间号。')
      }
    } finally {
      if (identity() === startedIdentity && requestEpoch === connectEpoch) setFinding(false)
    }
  }

  function disconnectRooms() {
    connectEpoch += 1
    setFinding(false)
    setFollowingMain(false)
    setActive(null)
  }

  async function fromInput(event: SubmitEvent) {
    event.preventDefault()
    const startedIdentity = identity()
    const ids = parseRoomIds(draft())
    if (!ids) { setError('请输入 1 到 16 个有效的 B 站直播间房号或链接。'); return }
    setFollowingMain(false)
    await connectByIds(ids, startedIdentity)
  }

  function setHighlightUids(highlightUids: string[]) {
    update({ highlightUids }, saved => focusBusRef?.post({ type: 'uid-watch-sync', highlightUids: saved }))
  }

  function toggleHighlightUid(uid: string) {
    const uids = setup().highlightUids
    setHighlightUids(uids.includes(uid) ? uids.filter(item => item !== uid) : [...uids, uid])
  }

  function handleCreateMarker(roomId: string, trigger?: DDEvent) {
    void ddEngine.createMarker({
      roomId,
      triggerSeq: trigger?.seq,
      occurredAt: trigger?.occurredAt,
    })
  }

  const customRoomsCollapsible = () => (
    <Collapsible class="danmaku-custom-rooms" data-agent-hidden="">
      <CollapsibleTrigger class="disclosure-trigger">自选房间</CollapsibleTrigger>
      <CollapsiblePanel class="disclosure-panel">
        <form onSubmit={fromInput}>
          <label>
            房间号或直播间链接
            <textarea
              value={draft()}
              onInput={event => setDraft(event.currentTarget.value)}
              rows={3}
              maxlength={3000}
              placeholder="每行一个，最多 16 路"
            />
          </label>
          <button class="add-button" disabled={finding() || !allowed()}>接入这些房间</button>
        </form>
      </CollapsiblePanel>
    </Collapsible>
  )

  return (
    <div ref={app} class="app" data-agent-session-mode={access().mode}>
      <HandoffNotice />
      <header class="topbar">
        <div class="topbar-left">
          <a class={window.openvupDDWindow ? 'wordmark wordmark-compact' : 'wordmark'}
            href="./" aria-label="OpenVUP DD 首页" title="OpenVUP DD 首页">
            <Show when={!window.openvupDDWindow} fallback={<span class="product">DD</span>}>
              <AppMark size={24} />
              <span>OpenVUP<span class="product">DD</span></span>
            </Show>
          </a>
          <span class="top-separator" aria-hidden="true" />
          <span class="page-name">{mode() === 'events' ? (window.openvupDDWindow ? '弹幕事件机' : 'DD 弹幕事件机') : '经典弹幕墙'}</span>
          <Show when={mode() === 'events'}>
            <span class="events-topbar-status" role="status" data-testid="events-status-line">
              {ddEngine.snapshot().reconnecting ? '重连中 · ' : ''}
              {active()
                ? `${connectionSummary(rooms().map(room => room.id), ddEngine.snapshot().states)} · 高能账本 ${ddEngine.snapshot().recentHighValue.length} 条 · 主副屏联动`
                : '等待主台同步或手动接入'}
            </span>
          </Show>
        </div>
        <WindowControls />
        <div class="top-actions">
          <Show when={mode() === 'events'}>
            {customRoomsCollapsible()}
            <Show
              when={active()}
              fallback={(
                <button
                  class="add-button"
                  type="button"
                  disabled={finding() || !allowed()}
                  onClick={() => void fromDirectory()}
                >
                  <Radio size={15} />{finding() ? '正在查找开播房间' : '接入 16 个在播房间'}
                </button>
              )}
            >
              <button
                class="quiet-button"
                type="button"
                onClick={disconnectRooms}
              >
                断开
              </button>
            </Show>
          </Show>
          <button
            class="quiet-button"
            type="button"
            data-testid={mode() === 'events' ? 'switch-to-classic-wall-btn' : 'switch-to-event-machine-btn'}
            onClick={switchView}
          >
            <Show when={mode() === 'events'} fallback={<><Zap size={13} aria-hidden="true" />三栏事件机</>}>
              <MessageSquare size={13} aria-hidden="true" />经典弹幕墙
            </Show>
          </button>
          <a class="quiet-button danmaku-link" href="./"><ArrowLeft size={14} />观看台</a>
        </div>
      </header>

      {/* Discard frozen rows and the current history window together on account changes. */}
      <Show
        keyed
        when={mode() === 'events' && (eventIdentity() ?? 'anonymous')}
        fallback={(
          <main class="danmaku-workspace" data-renderer={WALL_RENDERER}>
            <DanmakuWallRooms
              store={feedStore}
              rooms={rooms()}
              roomMap={roomMap()}
              active={Boolean(active())}
              filter={filter()}
              onFilterChange={setFilter}
            />

            <section class="danmaku-main" aria-labelledby="danmaku-title">
              <div class="danmaku-heading">
                <div>
                  <h1 id="danmaku-title">合并弹幕</h1>
                  <DanmakuWallStatus store={feedStore} rooms={rooms()} active={Boolean(active())} />
                </div>
                <Show
                  when={active()}
                  fallback={(
                    <button
                      class="add-button"
                      type="button"
                      disabled={finding() || !allowed()}
                      onClick={() => void fromDirectory()}
                    >
                      <Radio size={16} />{finding() ? '正在查找开播房间' : '接入 16 个在播房间'}
                    </button>
                  )}
                >
                  <button
                    class="quiet-button"
                    type="button"
                    onClick={disconnectRooms}
                  >
                    断开
                  </button>
                </Show>
              </div>

              <Show when={access().mode === 'sign-in' ? access().loginUrl : undefined}>
                {loginUrl => <p class="form-error"><a href={loginUrl()}>登录 OpenVUP 后使用</a></p>}
              </Show>
              <Show when={access().mode === 'unavailable'}>
                <p class="form-error">账户服务暂不可用。</p>
              </Show>
              <Show when={preferences.saveError()}>
                <p class="form-error" role="status">当前配置未保存。</p>
              </Show>
              <Show when={error()}>
                {message => <p class="form-error" role="alert">{message()}</p>}
              </Show>

              <div class="danmaku-tools">
                <SegmentedControl
                  class="segmented"
                  aria-label="弹幕显示方式"
                  data-agent-capability="danmaku.view-mode"
                  value={mode()}
                  onValueChange={next => { if (next === 'flow' || next === 'list') setMode(next) }}
                >
                  <SegmentedControlItem value="flow">滚动</SegmentedControlItem>
                  <SegmentedControlItem value="list">列表</SegmentedControlItem>
                </SegmentedControl>

                <Show when={mode() === 'flow'}>
                  <button
                    class="quiet-button"
                    type="button"
                    onClick={() => setPaused(previous => !previous)}
                  >
                    {paused() ? '继续滚动' : '暂停滚动'}
                  </button>
                </Show>

                <DanmakuOptions
                  bank={ddEngine.uidBank}
                  onHighlightChange={setHighlightUids}
                  setup={setup()}
                  update={update}
                  labels={roomMap()}
                  focusedRoomId={singleRoomId()}
                  allowAgentWrite={access().mode === 'local'}
                  allowSuperChatInline={false}
                  onSkip={mode() === 'flow' ? () => setSkipRequest(previous => previous + 1) : undefined}
                />
                <button
                  class="quiet-button"
                  type="button"
                  disabled={!rooms().length}
                  onClick={event => openSuperChat(event.currentTarget)}
                >
                  醒目留言
                </button>
                <Toggle
                  class="quiet-button"
                  data-agent-hidden=""
                  pressed={!filter()}
                  onPressedChange={pressed => { if (pressed) setFilter(undefined) }}
                >
                  全部房间
                </Toggle>
                <Show when={filter()}>
                  {roomId => <span>{roomMap().get(roomId())?.name}</span>}
                </Show>

                {customRoomsCollapsible()}
              </div>

              <Switch>
                <Match when={mode() === 'flow'}>
                  <DanmakuWallFlow
                    store={feedStore}
                    streamVersion={streamVersion()}
                    roomMap={roomMap()}
                    filter={filter()}
                    paused={paused()}
                    settings={setup()}
                    skipRequest={skipRequest()}
                  />
                </Match>
                <Match when={mode() === 'list'}>
                  <DanmakuWallTimeline
                    store={feedStore}
                    roomMap={roomMap()}
                    filter={filter()}
                    active={Boolean(active())}
                    singleRoomId={singleRoomId()}
                    showOrigin={showOrigin()}
                    source={setup().source}
                    showSender={appearance().showSender}
                    showMedal={appearance().showMedal}
                    guardColors={appearance().guardColors}
                    highlightUids={setup().highlightUids}
                    merge={appearance().merge}
                    onSelectRoom={setFilter}
                  />
                </Match>
              </Switch>
            </section>

            <div class="danmaku-side-rail" data-testid="danmaku-side-rail">
              <section
                class="danmaku-superchats"
                aria-label="醒目留言分区"
                data-testid="danmaku-superchat-section"
                data-renderer={WALL_RENDERER}
              >
                <div class="danmaku-section-head">
                  <h2>醒目留言</h2>
                  <div class="danmaku-section-head-actions">
                    <span class="danmaku-section-count" data-testid="danmaku-superchat-count">
                      {activeSuperChatCount() > 0
                        ? `${activeSuperChatCount()} 进行中`
                        : filteredSuperChatCount() > 0
                          ? `历史 ${filteredSuperChatCount()}`
                          : '0'}
                    </span>
                    <button
                      class="danmaku-inline-btn"
                      type="button"
                      disabled={!rooms().length && filteredSuperChatCount() === 0}
                      onClick={event => openSuperChat(event.currentTarget)}
                    >
                      历史
                    </button>
                  </div>
                </div>
                <SuperChatStack
                  messages={superChats()}
                  labels={roomMap()}
                  filterRoomId={filter()}
                  onFocusRoom={roomId => setFilter(roomId)}
                  onOpenHistory={() => openSuperChat()}
                  onActiveCountChange={setActiveSuperChatCount}
                />
                <Show when={activeSuperChatCount() === 0}>
                  <p class="danmaku-section-empty" data-testid="danmaku-superchat-empty">
                    {superChatEmptyText(Boolean(active()), filter(), filteredSuperChatCount())}
                  </p>
                </Show>
              </section>
              <DanmakuWallGifts
                highlightUids={setup().highlightUids}
                store={feedStore}
                roomMap={roomMap()}
                filter={filter()}
                active={Boolean(active())}
                showOrigin={showOrigin()}
                source={setup().source}
                showSender={appearance().showSender}
                onSelectRoom={setFilter}
              />
            </div>
          </main>
        )}
      >
        <main class="danmaku-workspace is-events-mode" data-renderer={WALL_RENDERER}>
          <Show when={access().mode === 'sign-in' || access().mode === 'unavailable' || preferences.saveError() || error()}>
            <div class="dd-machine-alerts">
              <Show when={access().mode === 'sign-in' ? access().loginUrl : undefined}>
                {loginUrl => <p class="form-error"><a href={loginUrl()}>登录 OpenVUP 后使用</a></p>}
              </Show>
              <Show when={access().mode === 'unavailable'}>
                <p class="form-error">账户服务暂不可用。</p>
              </Show>
              <Show when={preferences.saveError()}>
                <p class="form-error" role="status">当前配置未保存。</p>
              </Show>
              <Show when={error()}>
                {message => <p class="form-error" role="alert">{message()}</p>}
              </Show>
            </div>
          </Show>

          <DDEventMachineView
            apple={applePlatform}
            active={Boolean(active())}
            rooms={rooms()}
            roomMap={roomMap()}
            filter={filter()}
            mainFocusedRoomId={mainFocusedRoomId()}
            mainStudioRoomId={mainStudioRoomId()}
            followingMain={followingMain()}
            setup={setup()}
            singleRoomId={singleRoomId()}
            onIdentityChange={(roomId, patch) => update(previous => presentationPatch(previous, roomId, patch))}
            engineSnapshot={ddEngine.snapshot()}
            paused={eventsPaused()}
            onPausedChange={setEventsPaused}
            onFilterChange={setFilter}
            onSyncMainFocus={roomId => focusBusRef?.post({ type: 'focus-request', biliRoomId: roomId })}
            onOpenMainStudio={(roomId, anchor) => {
              focusBusRef?.post({
                type: 'studio-request',
                biliRoomId: roomId,
                anchorAt: anchor?.at,
                anchorSeq: anchor?.seq,
              })
            }}
            onExitMainStudio={() => focusBusRef?.post({ type: 'wall-request' })}
            onToggleFollowMain={next => {
              setFollowingMain(next)
              if (next) focusBusRef?.post({ type: 'hello' })
            }}
            onToggleHighlightUid={toggleHighlightUid}
            searchEngine={ddEngine.searchEngine}
            loadContextWindow={ddEngine.loadContextWindow}
            uidBank={ddEngine.uidBank}
            loadUidFootprint={ddEngine.loadUidFootprint}
            onCreateMarker={handleCreateMarker}
            onDeleteMarker={id => { void ddEngine.deleteMarker(id) }}
          />
        </main>
      </Show>

      <SuperChatPanel
        open={superChatOpen()}
        messages={superChats()}
        labels={roomMap()}
        roomId={singleRoomId()}
        settings={setup()}
        onClose={() => setSuperChatOpen(false)}
        finalFocus={() => resolveModalFinalFocus(superChatOpener)}
      />
    </div>
  )
}

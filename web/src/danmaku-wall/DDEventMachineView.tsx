import { roomLabel } from '../live-feed-store.ts'
import { RoomRetry } from '../RoomRetry.tsx'
import { createPanelContent } from '../panel-presence.ts'
import { createViewMotion } from '../view-motion.ts'
import { HandoffButton } from '../DanmakuHandoff.tsx'
import { createMemo, For, onSettled, Show } from 'solid-js'
import { setupForRoom } from '../danmaku-setup.ts'
import { DanmakuIdentityControls } from '../DanmakuOptions.tsx'
import { DanmakuEventBody } from '../DanmakuEventBody.tsx'
import { GiftIcon } from '../GiftIcon.tsx'
import { ReadingNotice, useReadingWindow } from '../ReadingWindow.tsx'
import { displayEvent, formatGiftGroupAmount } from '../gift-display.ts'
import { copyText } from '../clipboard.ts'
import {
  ddEventKindLabels,
  formatPulseSummary,
  formatRmb,
  type DDEvent,
  type DDEventKind,
  type DDTimelineMarker,
} from '../dd-events.ts'
import { ArrowLeft, Bookmark, Check, Copy, Pause, Play, Radio, Search, Shield, Star, Trash2, User, Zap } from '../icons.tsx'
import { eventAmountLabel } from '../studio-inspector-model.ts'
import { historyRoomName } from '../history-room.ts'
import { UidFootprintPanel } from '../UidFootprintPanel.tsx'
import { timelineClock, WALL_RENDERER } from './types.ts'
import type { DDEventMachineProps } from './event-machine-types.ts'
import { BUCKET_MS, RoomMiniHeatmap, useCenterHeatmap } from './EventHeatmaps.tsx'
import { useEventStream } from './use-event-stream.ts'

export type { DDEventMachineProps } from './event-machine-types.ts'

const amountFilters: readonly { label: string; value: number | undefined }[] = [
  { label: '全部金额', value: undefined },
  { label: '≥¥30', value: 30 },
  { label: '≥¥100', value: 100 },
  { label: '≥¥500', value: 500 },
]

const categoryFilters: readonly { id: 'all' | DDEventKind; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'superchat', label: '醒目留言' },
  { id: 'gift', label: '礼物' },
  { id: 'guard', label: '大航海' },
  { id: 'danmaku', label: '弹幕' },
  { id: 'entry', label: '进场' },
  { id: 'room', label: '直播间' },
]

export function DDEventMachineView(props: DDEventMachineProps) {
  const {
    query, setQuery, minAmount, setMinAmount, category, setCategory, foldFreeGifts,
    setFoldFreeGifts, rightTab, setRightTab, inspectedUid, setInspectedUid, contextAnchor,
    setContextAnchor, contextData, contextLoading, remoteTotal, searching, copiedKey, setCopiedKey,
    keys, pausedNewCount, hasRemoteQuery, foldedEvents, highValueSwimlane,
  } = useEventStream(props)

  let inspector: HTMLElement | undefined
  let timeline: HTMLOListElement | undefined
  const contextBanner = createPanelContent(contextAnchor)
  function locateEvent({ roomId, roomSource, occurredAt, seq }: DDEvent) {
    setContextAnchor({ roomId, roomSource, at: occurredAt, seq })
  }
  createViewMotion(() => Number(rightTab() === 'markers'), () =>
    inspector?.querySelector<HTMLElement>(':scope > :is(.dd-markers-box, .uid-footprint-panel)'))
  createViewMotion(() => categoryFilters.findIndex(item => item.id === category()), () => timeline)

  const reading = useReadingWindow(foldedEvents, item => item.key, () => JSON.stringify([
    props.filter, props.paused, contextAnchor(), category(), query(), minAmount(), foldFreeGifts(),
  ]))

  // A UID or marker can open another room's history without changing the live filter.
  const liveSettings = createMemo(() => setupForRoom(props.setup, props.singleRoomId))
  const readingRoom = () => contextAnchor()?.roomId ?? props.singleRoomId
  const readingSettings = createMemo(() => setupForRoom(props.setup, readingRoom()))

  let searchInputEl: HTMLInputElement | undefined

  const visibleMarkers = createMemo<readonly DDTimelineMarker[]>(() => {
    const targetRoom = props.filter
    return targetRoom
      ? props.engineSnapshot.markers.filter(m => m.roomId === targetRoom)
      : props.engineSnapshot.markers
  })

  const centerHeatmap = useCenterHeatmap(props, visibleMarkers)
  const quickMarkerRoomId = createMemo(() =>
    props.filter ?? props.mainStudioRoomId ?? props.mainFocusedRoomId ?? props.rooms[0]?.id,
  )

  onSettled(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const target = event.target
      const inEditable = target instanceof HTMLElement && Boolean(target.closest('input, textarea, select, [contenteditable]'))
      const primaryMod = props.apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      const keyLower = event.key.toLowerCase()

      if (primaryMod && !event.altKey && keyLower === 'k') {
        event.preventDefault()
        searchInputEl?.focus()
        searchInputEl?.select()
        return
      }
      if (event.key === 'Escape') {
        if (contextAnchor()) {
          event.preventDefault()
          setContextAnchor(undefined)
          return
        }
        if (inEditable && document.activeElement === searchInputEl) {
          if (query()) setQuery('')
          searchInputEl?.blur()
        }
        return
      }
      if (inEditable || event.ctrlKey || event.metaKey || event.altKey) return

      if (event.key === '/') {
        event.preventDefault()
        searchInputEl?.focus()
        searchInputEl?.select()
      } else if (keyLower === 'm') {
        const roomId = quickMarkerRoomId()
        if (roomId) {
          event.preventDefault()
          props.onCreateMarker(roomId)
        }
      } else if ((event.key === '[' || event.key === ']') && props.rooms.length > 0) {
        event.preventDefault()
        const delta = event.key === '[' ? -1 : 1
        const currentIdx = props.filter ? props.rooms.findIndex(room => room.id === props.filter) : -1
        const nextIdx = currentIdx < 0
          ? (delta > 0 ? 0 : props.rooms.length - 1)
          : (currentIdx + delta + props.rooms.length) % props.rooms.length
        const nextRoom = props.rooms[nextIdx]
        if (nextRoom) {
          setContextAnchor(undefined)
          props.onFilterChange(nextRoom.id)
          props.onSyncMainFocus(nextRoom.id)
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  })

  async function handleCopy(key: string, text: string, event?: MouseEvent) {
    event?.stopPropagation()
    if (await copyText(text)) {
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(prev => (prev === key ? '' : prev)), 1500)
    }
  }

  function handleCopyMarkers() {
    const list = visibleMarkers()
    if (!list.length) return
    const formatted = list
      .slice()
      .reverse()
      .map(mk => {
        const roomName = historyRoomName(mk, props.roomMap.get(mk.roomId))
        return `[${timelineClock.format(mk.occurredAt)}] ${roomName} · ${mk.label}`
      })
      .join('\n')
    void handleCopy('markers-list', formatted)
  }

  function inspectUser(uid: string) {
    setInspectedUid(uid)
    setRightTab('uid')
  }

  return (
    <div
      class="dd-machine-grid"
      data-testid="dd-event-machine"
      data-renderer={WALL_RENDERER}
    >
      {/* Left Column: 16-Room Focus & Heatmap Matrix */}
      <aside class="dd-machine-rooms" aria-label="直播间焦点与热力矩阵" data-testid="dd-machine-rooms">
        <div class="dd-machine-col-head">
          <strong>房间焦点矩阵 <span>{props.rooms.length}</span></strong>
          <Show when={props.onToggleFollowMain}>
            {toggle => (
              <label class="dd-follow-main-toggle" title="自动跟随同一浏览器主观看台接入的直播间与焦点">
                <input
                  class="dd-check"
                  type="checkbox"
                  checked={props.followingMain}
                  onChange={e => toggle()(e.currentTarget.checked)}
                />
                <span>跟随主屏</span>
              </label>
            )}
          </Show>
        </div>

        <Show when={props.mainStudioRoomId ? props.onExitMainStudio : undefined}>
          {exitStudio => {
            const studioName = createMemo(() => props.roomMap.get(props.mainStudioRoomId!)?.name ?? `房 ${props.mainStudioRoomId}`)
            return (
              <div class="dd-main-studio-strip" data-testid="dd-main-studio-strip">
                <span class="dd-main-studio-label">
                  主屏工坊：<strong>{studioName()}</strong>
                </span>
                <button
                  type="button"
                  class="danmaku-inline-btn"
                  data-testid="dd-exit-main-studio-btn"
                  onClick={() => exitStudio()()}
                >
                  <ArrowLeft size={10} aria-hidden="true" />
                  <span>回巡航墙</span>
                </button>
              </div>
            )
          }}
        </Show>

        <button
          type="button"
          class={['dd-matrix-all-btn', { 'is-active': !props.filter }]}
          onClick={() => {
            setContextAnchor(undefined)
            props.onFilterChange(undefined)
          }}
        >
          <span>全部观看房间混流</span>
          <em>{props.engineSnapshot.mergedEvents.length}</em>
        </button>

        <div class="dd-matrix-list" role="list">
          <For each={props.rooms} keyed={room => room.id}>
            {room => {
              const label = createMemo(() => props.roomMap.get(room().id))
              const selected = createMemo(() => props.filter === room().id)
              const isMainFocus = createMemo(() => props.mainFocusedRoomId === room().id)
              const isMainStudio = createMemo(() => props.mainStudioRoomId === room().id)
              const paidTotal = createMemo(() => props.engineSnapshot.paidTotalsByRoom[room().id] ?? 0)
              const pulse = createMemo(() => props.engineSnapshot.pulsesByRoom[room().id])
              const pulseSummary = createMemo(() => (pulse() ? formatPulseSummary(pulse()!.event) : undefined))
              const count = createMemo(() => props.engineSnapshot.countsByRoom[room().id] ?? 0)
              const roomBuckets = createMemo(() => props.engineSnapshot.energyByRoom[room().id] ?? [])
              const state = createMemo(() => props.engineSnapshot.states[room().id])
              const phase = createMemo(() => state()?.phase)

              return (
                <div
                  role="listitem"
                  class={[
                    'dd-matrix-item',
                    { 'is-selected': selected(), 'is-main-focused': isMainFocus(), 'is-main-studio': isMainStudio() },
                    pulse() ? `has-pulse-${pulse()!.event.tier}` : '',
                  ]}
                  data-testid="dd-matrix-room"
                  data-room-id={room().id}
                >
                  <div class="dd-matrix-item-top">
                    <button
                      type="button"
                      class="dd-matrix-room-main"
                      onClick={() => {
                        setContextAnchor(undefined)
                        props.onFilterChange(selected() ? undefined : room().id)
                        props.onSyncMainFocus(room().id)
                      }}
                      onDblClick={() => props.onOpenMainStudio(room().id)}
                      title={state()?.reason ?? '单击筛选并同步主屏焦点 · 双击让主屏进入单房工坊态'}
                    >
                      <span
                        class={['dd-matrix-dot', phase() ? `is-${phase()}` : '']}
                        style={{ background: label()?.color ?? 'var(--accent)' }}
                        aria-hidden="true"
                      />
                      <span class="dd-matrix-info">
                        <strong>{room().name}</strong>
                        <small>
                          {roomLabel(state())} · {paidTotal() > 0 ? `${formatRmb(paidTotal())} · ` : ''}
                          {count()} 条
                        </small>
                      </span>
                      <Show
                        when={isMainStudio()}
                        fallback={(
                          <Show when={isMainFocus()}>
                            <span class="dd-main-focus-badge">主焦点</span>
                          </Show>
                        )}
                      >
                        <span class="dd-main-focus-badge is-studio">主工坊</span>
                      </Show>
                    </button>
                    <RoomRetry state={state()} name={room().name} />
                    <Show
                      when={isMainStudio() ? props.onExitMainStudio : undefined}
                      fallback={(
                        <button
                          type="button"
                          class="danmaku-inline-btn dd-matrix-studio-btn"
                          title={`在主观看台打开 ${room().name} 单房工坊`}
                          aria-label={`主屏工坊打开 ${room().name}`}
                          onClick={() => props.onOpenMainStudio(room().id)}
                        >
                          工坊
                        </button>
                      )}
                    >
                      {exitStudio => (
                        <button
                          type="button"
                          class="danmaku-inline-btn dd-matrix-studio-btn is-active"
                          title={`退出主观看台 ${room().name} 单房工坊`}
                          aria-label={`退出主屏工坊 ${room().name}`}
                          onClick={() => exitStudio()()}
                        >
                          退工坊
                        </button>
                      )}
                    </Show>
                  </div>

                  <div class="dd-matrix-item-foot">
                    <RoomMiniHeatmap
                      buckets={roomBuckets()}
                      color={label()?.color ?? 'var(--accent)'}
                    />
                    <Show when={pulseSummary()}>
                      {summary => (
                        <span class={`dd-matrix-pulse-tag is-tier-${pulse()!.event.tier}`}>
                          {summary().badge}
                        </span>
                      )}
                    </Show>
                  </div>
                </div>
              )
            }}
          </For>
        </div>
      </aside>

      {/* Center Column: High-Value Radar Swimlane + 10s Heatmap Strip + Compound Search + Structured Event Stream */}
      <section class="dd-machine-center" aria-label="双轨高能雷达与事件检索流">
        <Show when={highValueSwimlane().length > 0}>
          <div class="dd-radar-swimlane" role="region" aria-label="跨房高能雷达泳道" data-testid="dd-radar-swimlane">
            <span class="dd-radar-label">
              <Zap size={12} aria-hidden="true" />高能雷达
            </span>
            <div class="dd-radar-cards">
              <For each={highValueSwimlane()} keyed={ev => ev.id}>
                {ev => {
                  const room = createMemo(() => props.roomMap.get(ev().roomId))
                  return (
                    <button
                      type="button"
                      class={`dd-radar-chip is-tier-${ev().tier}`}
                      data-testid="dd-radar-chip"
                      title={`定位到 ${historyRoomName(ev(), room())} 前后 30 秒上下文并同步主屏焦点`}
                      onClick={() => {
                        props.onSyncMainFocus(ev().roomId)
                        locateEvent(ev())
                      }}
                    >
                      <strong class="dd-room-label" style={{ '--dd-room-color': room()?.color }}>{historyRoomName(ev(), room())}</strong>
                      <Show when={ev().kind === 'gift'}>
                        <GiftIcon
                          roomId={ev().roomId}
                          giftId={ev().giftId}
                          giftName={ev().giftName ?? ev().text}
                          iconUrl={ev().iconUrl}
                          size={15}
                        />
                      </Show>
                      <Show when={ev().kind === 'guard'}><Shield size={14} aria-hidden="true" /></Show>
                      <Show when={ev().isWatchedUid}><Star size={12} filled aria-hidden="true" /></Show>
                      <span class="dd-radar-price">
                        {eventAmountLabel(ev()) ?? (ev().isWatchedUid ? '盯防' : '主播')}
                      </span>
                      <span class="dd-radar-text">
                        {ev().sender ? `${ev().sender}：` : ''}
                        <DanmakuEventBody event={ev()} settings={liveSettings()} />
                      </span>
                    </button>
                  )
                }}
              </For>
            </div>
          </div>
        </Show>

        {/* Center 10-Second Energy Heatmap Strip */}
        <div
          class="dd-machine-heatmap-strip"
          role="region"
          aria-label="中栏 10 秒高能热力带"
          data-testid="dd-machine-heatmap"
        >
          <div class="dd-machine-heatmap-meta">
            <span class="dd-machine-heatmap-title">
              10s 热力带
              <em>{props.filter ? (props.roomMap.get(props.filter)?.name ?? `房 ${props.filter}`) : '全房聚合'}</em>
            </span>
            <span class="dd-machine-heatmap-stats">
              <Show
                when={contextAnchor()}
                fallback={(
                  <>
                    近 10m · 峰值 {centerHeatmap().peakDanmaku} 条/10s
                    {centerHeatmap().totalWindowPaid > 0 ? ` · 付费 ${formatRmb(centerHeatmap().totalWindowPaid)}` : ''}
                  </>
                )}
              >
                {anchor => `已锚定 ${timelineClock.format(anchor().at)} (±30s)`}
              </Show>
            </span>
            <div class="dd-machine-heatmap-actions">
              <button
                type="button"
                class={['studio-live-pill', { 'is-live': !contextAnchor() }]}
                onClick={() => setContextAnchor(undefined)}
                title="回到实时事件流边缘"
              >
                <i aria-hidden="true" />
                <span>{contextAnchor() ? '回 LIVE' : 'LIVE'}</span>
              </button>
              <Show when={quickMarkerRoomId()}>
                {roomId => (
                  <button
                    type="button"
                    class="danmaku-inline-btn"
                    title={`对当前房间记录高光时间点（${keys().marker}）`}
                    onClick={() => props.onCreateMarker(roomId())}
                  >
                    <Bookmark size={10} aria-hidden="true" />
                    <span>打点</span>
                  </button>
                )}
              </Show>
            </div>
          </div>

          <div class="dd-machine-heatmap-track" role="group" aria-label="10秒粒度高能热力柱">
            <For each={centerHeatmap().slots} keyed={slot => slot.startAt}>
              {slot => {
                const hasActivity = () => slot().score > 0 || Boolean(slot().marker)
                const isSelected = createMemo(() => {
                  const anchor = contextAnchor()
                  if (!anchor) return false
                  return Math.abs(anchor.at - (slot().startAt + 5000)) <= BUCKET_MS
                })
                const targetRoomName = createMemo(() => {
                  const marker = slot().marker
                  if (marker) return historyRoomName(marker, props.roomMap.get(marker.roomId))
                  const id = slot().topRoomId
                  return id ? (props.roomMap.get(id)?.name ?? `房 ${id}`) : ''
                })
                return (
                  <button
                    type="button"
                    class={[
                      'dd-machine-heat-slot',
                      slot().peakTier ? `is-tier-${slot().peakTier}` : '',
                      {
                        'has-marker': Boolean(slot().marker),
                        'is-selected': isSelected(),
                        'is-idle': !hasActivity(),
                      },
                    ]}
                    data-testid={hasActivity() ? 'dd-machine-heat-active-slot' : undefined}
                    disabled={!hasActivity() || (!slot().topRoomId && !slot().marker)}
                    title={
                      `${timelineClock.format(slot().startAt)}`
                      + (targetRoomName() ? ` · ${targetRoomName()}` : '')
                      + ` · 弹幕 ${slot().danmaku} 条`
                      + (slot().paid > 0 ? ` · 付费 ${formatRmb(slot().paid)}` : '')
                      + (slot().marker ? ` · 📌 ${slot().marker!.label}` : '')
                    }
                    aria-label={`定位到 ${timelineClock.format(slot().startAt)} 上下文`}
                    onClick={() => {
                      const current = slot()
                      if (current.marker) {
                        setContextAnchor({
                          roomId: current.marker.roomId,
                          roomSource: current.marker.roomSource,
                          at: current.marker.occurredAt,
                          seq: current.marker.triggerEvent?.seq,
                        })
                      } else if (current.topRoomId) {
                        setContextAnchor({
                          roomId: current.topRoomId,
                          at: current.startAt + 5000,
                        })
                      }
                    }}
                  >
                    <Show when={slot().marker}>
                      <i class="studio-marker-flag" aria-hidden="true" />
                    </Show>
                    <span class="dd-machine-heat-col" style={{ height: `${slot().heightPct}%` }} />
                  </button>
                )
              }}
            </For>
          </div>
        </div>

        <div class="dd-machine-toolbar" data-testid="dd-machine-toolbar">
          <div class="dd-machine-search-row">
            <label class="dd-machine-search">
              <Search size={14} aria-hidden="true" />
              <input
                ref={el => { searchInputEl = el }}
                value={query()}
                placeholder={`大海捞针：搜弹幕、昵称、uid:12345、¥>=100、SC、#舰长… (${keys().spotlight})`}
                aria-label="大海捞针复合检索"
                data-testid="dd-machine-search-input"
                onInput={e => {
                  setContextAnchor(undefined)
                  setQuery(e.currentTarget.value)
                }}
              />
            </label>

            <div class="dd-amount-pills" role="group" aria-label="金额快速筛选" title="连击按累计金额筛选，盲盒取奖品面值和计入金额中较高的一项">
              <For each={amountFilters}>
                {item => (
                  <button
                    type="button"
                    class={['dd-preset-chip', { 'is-active': minAmount() === item.value }]}
                    onClick={() => {
                      setContextAnchor(undefined)
                      setMinAmount(item.value)
                    }}
                  >
                    {item.label}
                  </button>
                )}
              </For>
            </div>
          </div>

          <div class="dd-machine-filter-row">
            <div class="dd-category-pills" role="tablist" aria-label="事件类型过滤">
              <For each={categoryFilters}>
                {entry => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={category() === entry.id ? 'true' : 'false'}
                    class={['autojoin-tab', { 'is-active': category() === entry.id }]}
                    onClick={() => {
                      setContextAnchor(undefined)
                      setCategory(entry.id)
                    }}
                  >
                    {entry.label}
                  </button>
                )}
              </For>
            </div>

            <div class="dd-machine-stream-controls">
              <DanmakuIdentityControls
                settings={readingSettings()}
                onChange={patch => props.onIdentityChange(readingRoom(), patch)}
              />
              <label class="studio-fold-toggle">
                <input
                  class="dd-check"
                  type="checkbox"
                  checked={foldFreeGifts()}
                  onChange={e => setFoldFreeGifts(e.currentTarget.checked)}
                />
                <span>折叠免费小礼</span>
              </label>
              <button
                type="button"
                class="quiet-button compact-btn"
                aria-pressed={props.paused ? 'true' : 'false'}
                onClick={() => props.onPausedChange(!props.paused)}
              >
                <Show when={props.paused} fallback={<Pause size={12} aria-hidden="true" />}>
                  <Play size={12} aria-hidden="true" />
                </Show>
                <span>{props.paused ? '继续滚屏' : '暂停滚屏'}</span>
              </button>
            </div>
          </div>
        </div>

        <Show when={props.paused && pausedNewCount() > 0 && !contextAnchor() && !hasRemoteQuery()}>
          <button
            type="button"
            class="dd-paused-new-pill"
            data-testid="dd-paused-new-pill"
            onClick={() => props.onPausedChange(false)}
          >
            新增 {pausedNewCount()} 条实时事件 · 点击恢复滚屏
          </button>
        </Show>

        <Show when={contextBanner.value()}>
          {anchor => {
            const room = createMemo(() => props.roomMap.get(anchor().roomId))
            return (
              <div class="studio-context-banner" role="status" data-testid="machine-context-banner"
                data-dd-panel={contextBanner.phase()} inert={contextBanner.leaving()}>
                <div class="studio-context-info">
                  <strong>
                    {contextLoading()
                      ? '正在加载时间窗上下文…'
                      : `已定位 ${historyRoomName(anchor(), room())} · ${timelineClock.format(anchor().at)} 前后 ±30 秒`}
                  </strong>
                  <span>共 {contextData()?.items.length ?? 0} 条完整互动</span>
                </div>
                <div class="studio-context-actions">
                  <button
                    type="button"
                    class="danmaku-inline-btn"
                    disabled={props.followingMain && !room()}
                    onClick={() => props.onOpenMainStudio(anchor().roomId, { at: anchor().at, seq: anchor().seq })}
                  >
                    主屏工坊同步打开
                  </button>
                  <button
                    type="button"
                    class="danmaku-inline-btn"
                    onClick={() => setContextAnchor(undefined)}
                  >
                    返回实时检索流
                  </button>
                </div>
              </div>
            )
          }}
        </Show>

        <Show when={hasRemoteQuery() && !contextAnchor()}>
          <div class="dd-search-summary-bar" role="status" data-testid="dd-search-summary">
            {searching() ? '正在从后端会话索引检索…' : `会话索引共命中 ${remoteTotal()} 条匹配事件`}
          </div>
        </Show>

        <ol ref={timeline} class="dd-machine-timeline" aria-label="DD 结构化事件流" data-testid="dd-machine-timeline" onScroll={reading.onScroll}>
          <ReadingNotice count={reading.pending()} resume={reading.resume} testId="dd-machine-scroll-freeze-pill" />
          <For
            each={reading.rows()}
            keyed={item => item.key}
            fallback={(
              <li class="danmaku-empty">
                <Radio size={26} aria-hidden="true" />
                <span>
                  {props.active
                    ? (hasRemoteQuery() ? '没有命中当前筛选条件的会话事件。' : '等待直播间新的弹幕、SC、付费礼物或重点观众事件…')
                    : '接入直播间或打开主观看台后，这里将实时汇聚所有高可读 DD 事件。'}
                </span>
              </li>
            )}
          >
            {item => {
              const combo = createMemo(() => {
                const cur = item()
                return cur.kind === 'gift-combo' ? cur.group : undefined
              })
              const ev = createMemo(() => displayEvent(item()))
              const room = createMemo(() => props.roomMap.get(ev().roomId))
              const copyKey = () => `m-ev:${item().key}`
              const uidCopyKey = () => `m-uid:${item().key}`
              const effectiveTier = createMemo(() => combo()?.tier ?? ev().tier)
              const amountLabel = createMemo(() => {
                const grp = combo()
                return grp ? formatGiftGroupAmount(grp) : eventAmountLabel(ev())
              })
              const copyTextValue = createMemo(() => {
                const grp = combo()
                if (grp) {
                  return `送出 ${grp.giftName} ×${grp.totalQuantity}${grp.blindBoxName ? `（来自${grp.blindBoxName}）` : ''}`
                }
                return ev().text
              })
              const isAnchor = createMemo(() => Boolean(contextAnchor()?.seq && contextAnchor()!.seq === ev().seq))

              return (
                <li
                  class={[
                    'dd-event-card',
                    `is-tier-${effectiveTier()}`,
                    { 'is-anchor-highlight': isAnchor(), 'is-retracted': Boolean(ev().retracted) },
                  ]}
                  data-testid="dd-event-row"
                  data-event-kind={ev().kind}
                  data-event-tier={effectiveTier()}
                  data-gift-combo={combo() ? String(combo()!.comboCount) : undefined}
                >
                  <div class="dd-event-head">
                    <time datetime={new Date(ev().occurredAt).toISOString()}>
                      {timelineClock.format(ev().occurredAt)}
                    </time>
                    <Show when={!props.filter}>
                      <button
                        type="button"
                        class="dd-origin-pill dd-room-label"
                        style={{ '--dd-room-color': room()?.color }}
                        title="筛选该房间并同步主屏焦点"
                        onClick={() => {
                          props.onFilterChange(ev().roomId)
                          props.onSyncMainFocus(ev().roomId)
                        }}
                      >
                        {historyRoomName(ev(), room())}
                      </button>
                    </Show>
                    <span class={`dd-tier-pill is-tier-${effectiveTier()}`}>
                      <Show when={ev().kind === 'guard'}><Shield size={12} aria-hidden="true" /></Show>
                      <Show when={ev().isWatchedUid}><Star size={11} filled aria-hidden="true" /></Show>
                      {amountLabel()
                        ? `${amountLabel()} ${ev().kind === 'superchat' ? 'SC' : ev().kind === 'guard' ? (ev().giftName ?? '舰队') : '礼'}`
                        : ev().isHost
                          ? '主播'
                          : ev().isWatchedUid
                            ? '盯防'
                            : ddEventKindLabels[ev().kind]}
                    </span>
                    <Show when={ev().sender}>
                      {sender => (
                        <button
                          type="button"
                          class="dd-sender-btn"
                          disabled={!ev().senderUid}
                          onClick={() => { if (ev().senderUid) inspectUser(ev().senderUid!) }}
                        >
                          {sender()}
                        </button>
                      )}
                    </Show>

                    <div class="dd-event-actions">
                      <Show when={ev().senderUid}>
                        {uid => (
                          <>
                            <button
                              type="button"
                              class={['danmaku-inline-btn', { 'is-active': inspectedUid() === uid() }]}
                              aria-label={`查看 UID ${uid()}`}
                              onClick={() => inspectUser(uid())}
                            >
                              <User size={10} aria-hidden="true" />
                              <span>UID {uid()}</span>
                            </button>
                            <button
                              type="button"
                              class={['danmaku-inline-btn', { 'is-copied': copiedKey() === uidCopyKey() }]}
                              data-testid="dd-copy-uid-btn"
                              title={`一键复制 UID ${uid()}`}
                              aria-label={`复制 UID ${uid()}`}
                              onClick={e => void handleCopy(uidCopyKey(), uid(), e)}
                            >
                              <Show when={copiedKey() === uidCopyKey()} fallback={<Copy size={10} aria-hidden="true" />}>
                                <Check size={10} aria-hidden="true" />
                              </Show>
                              <span>{copiedKey() === uidCopyKey() ? '已复制 UID' : '复制 UID'}</span>
                            </button>
                          </>
                        )}
                      </Show>
                      <button
                        type="button"
                        class="danmaku-inline-btn"
                        title="查看此事件前后 30 秒完整对话"
                        onClick={() => locateEvent(ev())}
                      >
                        ±30s
                      </button>
                      <HandoffButton class="danmaku-inline-btn" roomId={ev().roomId} event={ev()} />
                      <button
                        type="button"
                        class="danmaku-inline-btn"
                        title="驱动主观看台切入此房间工坊态并定位该时刻"
                        disabled={props.followingMain && !room()}
                        onClick={() => props.onOpenMainStudio(ev().roomId, { at: ev().occurredAt, seq: ev().seq })}
                      >
                        主屏工坊
                      </button>
                      <button
                        type="button"
                        class="danmaku-inline-btn"
                        aria-label={`打点：${copyTextValue()}`}
                        onClick={() => props.onCreateMarker(ev().roomId, ev())}
                      >
                        <Bookmark size={10} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        class={['danmaku-inline-btn', { 'is-copied': copiedKey() === copyKey() }]}
                        title="复制事件正文"
                        aria-label={`复制内容：${copyTextValue()}`}
                        onClick={e => void handleCopy(copyKey(), copyTextValue(), e)}
                      >
                        <Show when={copiedKey() === copyKey()} fallback={<Copy size={10} aria-hidden="true" />}>
                          <Check size={10} aria-hidden="true" />
                        </Show>
                      </button>
                    </div>
                  </div>
                  <p class="dd-event-body">
                    <Show when={ev().kind === 'gift'}>
                      <GiftIcon
                        roomId={ev().roomId}
                        giftId={ev().giftId}
                        giftName={combo()?.giftName ?? ev().giftName ?? ev().text}
                        iconUrl={combo()?.iconUrl ?? ev().iconUrl}
                        size={20}
                        class="dd-gift-inline-icon"
                      />
                    </Show>
                    <Show
                      when={combo()}
                      fallback={<DanmakuEventBody event={ev()} settings={readingSettings()} />}
                    >
                      {grp => (
                        <span>
                          送出 {grp().giftName}{' '}
                          <strong class="dd-combo-qty">×{grp().totalQuantity}</strong>
                          {grp().blindBoxName ? `（来自${grp().blindBoxName}）` : ''}
                          <span class="dd-combo-span">
                            {timelineClock.format(grp().startedAt)}–{timelineClock.format(grp().endedAt)} · {grp().comboCount} 连击
                          </span>
                        </span>
                      )}
                    </Show>
                    <Show when={ev().retracted}>
                      <em class="dd-retracted-tag">已撤回</em>
                    </Show>
                  </p>
                </li>
              )
            }}
          </For>
        </ol>
      </section>

      {/* Right Column: Persistent UID Cross-Room Footprint & Timeline Markers Box */}
      <aside ref={inspector} class="dd-machine-inspector" aria-label="人员跨房画像与高光打点箱" data-testid="dd-machine-inspector">
        <div class="dd-inspector-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={rightTab() === 'uid' ? 'true' : 'false'}
            class={['autojoin-tab', { 'is-active': rightTab() === 'uid' }]}
            onClick={() => setRightTab('uid')}
          >
            <User size={12} aria-hidden="true" />UID 跨房画像
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={rightTab() === 'markers' ? 'true' : 'false'}
            class={['autojoin-tab', { 'is-active': rightTab() === 'markers' }]}
            onClick={() => setRightTab('markers')}
          >
            <Bookmark size={12} aria-hidden="true" />打点箱 <em>{visibleMarkers().length}</em>
          </button>
        </div>

        <Show
          when={rightTab() === 'uid'}
          fallback={(
            <div class="dd-markers-box" data-testid="dd-markers-box">
              <Show when={visibleMarkers().length > 0}>
                <div class="dd-markers-toolbar">
                  <span>共 {visibleMarkers().length} 个高光锚点</span>
                  <button
                    type="button"
                    class={['danmaku-inline-btn', { 'is-copied': copiedKey() === 'markers-list' }]}
                    data-testid="dd-copy-markers-btn"
                    onClick={handleCopyMarkers}
                  >
                    <Show when={copiedKey() === 'markers-list'} fallback={<Copy size={10} aria-hidden="true" />}>
                      <Check size={10} aria-hidden="true" />
                    </Show>
                    <span>{copiedKey() === 'markers-list' ? '已复制清单' : '复制时间点清单'}</span>
                  </button>
                </div>
              </Show>
              <ol class="studio-events-list">
                <For
                  each={visibleMarkers()}
                  keyed={mk => mk.id}
                  fallback={<li class="studio-empty-hint">暂无本场打点记录。在主屏或副屏按 <kbd>M</kbd> 或点击事件书签即可添加高光锚点。</li>}
                >
                  {mk => {
                    const room = createMemo(() => props.roomMap.get(mk().roomId))
                    return (
                      <li class="dd-event-card is-marker-card" data-testid="machine-marker-row">
                        <div class="dd-event-head">
                          <span class="dd-origin-pill dd-room-label" style={{ '--dd-room-color': room()?.color }}>
                            {historyRoomName(mk(), room())}
                          </span>
                          <time datetime={new Date(mk().occurredAt).toISOString()}>
                            {timelineClock.format(mk().occurredAt)}
                          </time>
                          <div class="dd-event-actions">
                            <button
                              type="button"
                              class="danmaku-inline-btn"
                              onClick={() => setContextAnchor({
                                roomId: mk().roomId,
                                roomSource: mk().roomSource,
                                at: mk().occurredAt,
                                seq: mk().triggerEvent?.seq,
                              })}
                            >
                              ±30s
                            </button>
                            <button
                              type="button"
                              class="danmaku-inline-btn"
                              disabled={props.followingMain && !room()}
                              onClick={() => props.onOpenMainStudio(mk().roomId, {
                                at: mk().occurredAt,
                                seq: mk().triggerEvent?.seq,
                              })}
                            >
                              主屏工坊
                            </button>
                            <button
                              type="button"
                              class="danmaku-inline-btn"
                              aria-label={`删除打点 ${mk().label}`}
                              onClick={() => props.onDeleteMarker(mk().id)}
                            >
                              <Trash2 size={11} aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                        <p class="dd-event-body">{mk().label}</p>
                      </li>
                    )
                  }}
                </For>
              </ol>
            </div>
          )}
        >
          <UidFootprintPanel
            uid={inspectedUid()}
            roomMap={props.roomMap}
            setup={props.setup}
            bank={props.uidBank}
            loadFootprint={props.loadUidFootprint}
            onSelectUid={setInspectedUid}
            onToggleHighlightUid={props.onToggleHighlightUid}
            onJumpContext={locateEvent}
            onFocusRoom={roomId => {
              props.onFilterChange(roomId)
              props.onSyncMainFocus(roomId)
            }}
          />
        </Show>
      </aside>
    </div>
  )
}

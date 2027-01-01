import { roomLabel } from './live-feed-store.ts'
import { RoomRetry } from './RoomRetry.tsx'
import { createViewMotion } from './view-motion.ts'
import { createPanelContent } from './panel-presence.ts'
import { HandoffButton } from './DanmakuHandoff.tsx'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { setupForRoom } from './danmaku-setup.ts'
import { DanmakuIdentityControls } from './DanmakuOptions.tsx'
import { DanmakuEventBody } from './DanmakuEventBody.tsx'
import { isBlindGift } from './dd-events.ts'
import { GiftIcon } from './GiftIcon.tsx'
import { ReadingNotice, useReadingWindow } from './ReadingWindow.tsx'
import { displayEvent, formatGiftGroupAmount } from './gift-display.ts'
import { formatRmb, type DDEvent } from './dd-events.ts'
import { Check, Copy, Radio, Scissors, Search, Shield, Star, X } from './icons.tsx'
import { StudioClipInspectorTab } from './StudioClipInspectorTab.tsx'
import {
  avatarGradientFor,
  avatarMonogram,
  classifyStudioCardModel,
  eventBadgeInfo,
  formatCompactNumber,
  formatEventsForClipboard,
  formatObservedDuration,
  STUDIO_AMOUNT_THRESHOLDS,
  STUDIO_FOCUS_CATEGORIES,
} from './studio-inspector-model.ts'
import { UidFootprintPanel } from './UidFootprintPanel.tsx'
import { handleCardPointerMove } from './studio-motion.ts'
import { clockFormat } from './studio-shared.ts'
import { TAB_ORDER, type StudioInspectorProps, useStudioInspector } from './use-studio-inspector.ts'

function CircularAvatar(props: {
  src?: string
  sender?: string
  uid?: string
  kind?: DDEvent['kind']
  isHost?: boolean
  compact?: boolean
  interactive?: boolean
  title?: string
  onClick?: (event: MouseEvent) => void
}) {
  const [imgFailed, setImgFailed] = createSignal(false)
  createEffect(
    () => props.src,
    () => {
      setImgFailed(false)
    },
  )
  const showImg = () => Boolean(props.src && !imgFailed())
  const bg = () => avatarGradientFor(props.uid ?? props.sender ?? 'dd', props.isHost)
  const mono = () => avatarMonogram(props.sender, props.kind)

  return (
    <Show
      when={props.interactive && props.onClick}
      fallback={(
        <span
          class={['studio-avatar', { 'is-compact': Boolean(props.compact) }]}
          style={{ background: showImg() ? undefined : bg() }}
          aria-hidden="true"
        >
          <Show when={showImg()} fallback={mono()}>
            <img
              src={props.src!}
              alt=""
              referrerpolicy="no-referrer"
              onError={() => setImgFailed(true)}
            />
          </Show>
        </span>
      )}
    >
      <button
        type="button"
        class={['studio-avatar', 'is-interactive', { 'is-compact': Boolean(props.compact) }]}
        data-testid="studio-avatar-btn"
        style={{ background: showImg() ? undefined : bg() }}
        title={props.title}
        aria-label={props.title}
        onClick={event => props.onClick?.(event)}
      >
        <Show when={showImg()} fallback={mono()}>
          <img
            src={props.src!}
            alt=""
            referrerpolicy="no-referrer"
            onError={() => setImgFailed(true)}
          />
        </Show>
      </button>
    </Show>
  )
}

export function StudioInspectorPane(props: StudioInspectorProps) {
  const {
    tab, setTab, filterText, setFilterText, foldFreeGifts, setFoldFreeGifts, focusCategory,
    setFocusCategory, focusMinAmount, setFocusMinAmount, rankMode, setRankMode, contextData,
    contextLoading, statsLoading, copiedKey, toastMsg, ambientRgb, nowTick, biliId, tabIndex,
    amountIndex, isAsyncLoading, focusCounts, visibleEvents, foldedItems, statsView, statsSparkSlots,
    headerStatusText, handleCopy,
  } = useStudioInspector(props)

  let inspector: HTMLElement | undefined
  const drawer = createPanelContent(() => props.inspectedUid)
  const contextBanner = createPanelContent(() => props.contextAnchor)
  createViewMotion(tabIndex, () => inspector?.querySelector<HTMLElement>(
    ':scope > :is(.studio-clip-tab-host:not([hidden]), .studio-events-list, .studio-nonbili-state, .studio-stats-panel)',
  ))
  createViewMotion(() => Number(rankMode() === 'chat'), () => inspector?.querySelector<HTMLElement>('.studio-rank-list'))

  const identitySettings = createMemo(() => setupForRoom(props.setup, biliId()))
  const reading = useReadingWindow(foldedItems, item => item.key, () => JSON.stringify([
    props.room.id, props.contextAnchor, tab(), filterText(), foldFreeGifts(), focusCategory(), focusMinAmount(),
  ]))

  return (
    <aside
      ref={inspector}
      class={['studio-inspector', { 'is-loading': isAsyncLoading() }]}
      style={{ '--studio-amb-rgb': ambientRgb() }}
      aria-label="工坊事件流与人员检视器"
      data-testid="studio-inspector"
    >
      <div class="studio-inspector-header">
        <div class="studio-ins-head-row">
          <span class="studio-ins-room-title">
            <i class="studio-ins-live-dot" aria-hidden="true" />
            <span>{props.room.name}</span>
          </span>
          <span class="studio-ins-status">
            <span class="studio-mini-spinner" aria-hidden="true" />
            <Show when={biliId()}>
              <span title={props.connection?.reason}>{roomLabel(props.connection)}</span>
              <RoomRetry state={props.connection} name={props.room.name} />
            </Show>
            <span>{headerStatusText()}</span>
          </span>
        </div>

        <div class="studio-top-tabs" role="tablist" aria-label="工坊检视面板">
          <div
            class="studio-top-thumb"
            style={{ transform: `translateX(${tabIndex() * 100}%)` }}
            aria-hidden="true"
          />
          <For each={TAB_ORDER}>
            {item => (
              <button
                type="button"
                role="tab"
                aria-selected={tab() === item.id ? 'true' : 'false'}
                class={['studio-top-tab', { 'is-active': tab() === item.id }]}
                data-testid={`studio-tab-${item.id}`}
                onClick={() => setTab(item.id)}
              >
                <span>{item.label}</span>
                <Show when={item.id === 'clip' && (props.clipper?.pendingCueCount() ?? 0) > 0}>
                  <em class="studio-tab-badge" data-testid="studio-clip-pending-badge">
                    {props.clipper!.pendingCueCount()}
                  </em>
                </Show>
              </button>
            )}
          </For>
        </div>

        <Show when={tab() !== 'stats' && tab() !== 'clip'}>
          <Show when={biliId()}>
            <DanmakuIdentityControls settings={identitySettings()} onChange={props.onIdentityChange} />
          </Show>
          <div class="studio-search-row">
            <label class="studio-inline-search">
              <Search size={12} aria-hidden="true" />
              <input
                value={filterText()}
                placeholder="搜索昵称、UID、>=100 或正文…"
                aria-label="过滤工坊房间事件"
                onInput={event => setFilterText(event.currentTarget.value)}
              />
              <Show when={filterText()}>
                <button
                  type="button"
                  class="studio-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setFilterText('')}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </Show>
            </label>
            <Show when={tab() === 'all' && !props.contextAnchor}>
              <label class="studio-fold-toggle" title="在全部视图中折叠免费银瓜子小礼物">
                <input
                  class="dd-check"
                  type="checkbox"
                  checked={foldFreeGifts()}
                  onChange={event => setFoldFreeGifts(event.currentTarget.checked)}
                />
                <span>降噪小礼</span>
              </label>
            </Show>
          </div>
        </Show>

        <div class="studio-load-beam" aria-hidden="true" />
      </div>

      <Show when={tab() === 'focus' && biliId()}>
        <div class="studio-focus-tray" data-testid="studio-focus-tray">
          <div class="studio-detent-grid" role="radiogroup" aria-label="重点筛选类别">
            <For each={STUDIO_FOCUS_CATEGORIES}>
              {cat => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={focusCategory() === cat.id ? 'true' : 'false'}
                  class={['studio-detent-slot', { 'is-active': focusCategory() === cat.id }]}
                  data-accent={cat.accent}
                  data-testid={`studio-focus-cat-${cat.id}`}
                  onClick={() => setFocusCategory(cat.id)}
                >
                  <span>{cat.label}</span>
                  <span class="studio-slot-count">{focusCounts()[cat.id]}</span>
                </button>
              )}
            </For>
          </div>

          <div class="studio-focus-subrow">
            <div class="studio-amt-rail" role="radiogroup" aria-label="金额门槛" title="连击按累计金额筛选，盲盒取奖品面值和计入金额中较高的一项">
              <div
                class="studio-amt-thumb"
                style={{ transform: `translateX(${amountIndex() * 100}%)` }}
                aria-hidden="true"
              />
              <For each={STUDIO_AMOUNT_THRESHOLDS}>
                {item => (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={focusMinAmount() === item.min ? 'true' : 'false'}
                    class={['studio-amt-slot', { 'is-active': focusMinAmount() === item.min }]}
                    data-testid={`studio-focus-min-${item.min}`}
                    onClick={() => setFocusMinAmount(item.min)}
                  >
                    {item.label}
                  </button>
                )}
              </For>
            </div>
            <button
              type="button"
              class={['studio-copy-list-btn', { 'is-copied': copiedKey() === 'focus-export' }]}
              data-testid="studio-focus-copy-list"
              disabled={visibleEvents().length === 0}
              onClick={e => {
                const items = visibleEvents()
                if (!items.length) return
                void handleCopy('focus-export', formatEventsForClipboard(items), `已复制 ${items.length} 条清单`, e)
              }}
            >
              {copiedKey() === 'focus-export' ? '已复制 ✓' : '复制清单'}
            </button>
          </div>
        </div>
      </Show>

      <Show when={props.clipper}>
        {clipper => (
          <div class="studio-clip-tab-host" hidden={tab() !== 'clip'}>
            <StudioClipInspectorTab
              apple={Boolean(props.apple)}
              room={props.room}
              clipper={clipper()}
              onSelectRoom={roomId => props.onSelectRoom?.(roomId)}
            />
          </div>
        )}
      </Show>

      <Show when={tab() !== 'clip'}>
      <Show when={contextBanner.value()}>
        {anchor => (
          <div class="studio-context-banner" role="status" data-testid="studio-context-banner"
            data-dd-panel={contextBanner.phase()} inert={contextBanner.leaving()}>
            <div class="studio-context-info">
              <strong>
                {contextLoading()
                  ? '正在读取时间窗上下文…'
                  : `时间轴回溯 · ${clockFormat.format(anchor().at)} (±30s)`}
              </strong>
              <span>共 {contextData()?.items.length ?? 0} 条前后互动</span>
            </div>
            <div class="studio-context-actions">
              <button
                type="button"
                class="studio-banner-btn"
                data-testid="studio-ctx-nudge-prev"
                title="前移 10 秒"
                onClick={() => props.onAnchorChange({ at: anchor().at - 10_000 })}
              >
                -10s
              </button>
              <button
                type="button"
                class="studio-banner-btn"
                data-testid="studio-ctx-nudge-next"
                title="后移 10 秒"
                onClick={() => {
                  const next = anchor().at + 10_000
                  if (next >= Date.now() - 5000) props.onAnchorChange(undefined)
                  else props.onAnchorChange({ at: next })
                }}
              >
                +10s
              </button>
              <button
                type="button"
                class="studio-banner-btn"
                onClick={() => props.onAnchorChange(undefined)}
              >
                返回实时流
              </button>
            </div>
          </div>
        )}
      </Show>

      <Show
        when={biliId()}
        fallback={(
          <div class="studio-nonbili-state" data-testid="studio-nonbili-state">
            <Radio size={22} aria-hidden="true" />
            <p>
              <strong>{props.room.name}</strong> 为本地样本或自定义 HLS 流，无 B 站实时弹幕事件。
            </p>
            <p class="studio-nonbili-sub">点时间轴右侧的书签按钮或按 M，可练习标记高光时刻。</p>
          </div>
        )}
      >
        <Show
          when={tab() !== 'stats'}
          fallback={(
            <div class="studio-stats-panel" data-testid="studio-stats-panel">
              <Show
                when={!statsLoading()}
                fallback={(
                  <div class="studio-skeleton-wrap" aria-label="正在加载房间统计">
                    <div class="studio-skel-card is-sm" />
                    <div class="studio-skel-card is-lg" />
                    <div class="studio-skel-card" />
                  </div>
                )}
              >
                {(() => {
                  const st = statsView
                  const paidSum = () => Math.max(1, st().scRmb + st().guardRmb + st().giftRmb)
                  const scPct = () => (st().scRmb > 0 ? Math.max(4, Math.round((st().scRmb / paidSum()) * 100)) : 0)
                  const guardPct = () => (st().guardRmb > 0 ? Math.max(4, Math.round((st().guardRmb / paidSum()) * 100)) : 0)
                  const giftPct = () => (st().giftRmb > 0 ? Math.max(4, Math.round((st().giftRmb / paidSum()) * 100)) : 0)
                  const activeRank = () => (rankMode() === 'paid' ? st().topPaid : st().topChatters)

                  return (
                    <div class="studio-stats-body">
                      <div class="studio-stats-card studio-status-strip">
                        <div class="studio-status-top">
                          <span class="studio-status-title" title={st().title || props.room.bili?.title || props.room.name}>
                            {st().title || props.room.bili?.title || props.room.name}
                          </span>
                          <Show when={st().areaName}>
                            {area => <span class="studio-badge is-neutral">{area()}</span>}
                          </Show>
                        </div>
                        <div class="studio-status-meta">
                          <span>本场已观测 {formatObservedDuration(st().observedSinceAt, nowTick())}</span>
                          <Show when={st().titleChangeCount > 0}>
                            <span>·</span>
                            <span>改标题 {st().titleChangeCount} 次</span>
                          </Show>
                        </div>
                      </div>

                      <div class="studio-kpi-grid">
                        <div class="studio-stats-card studio-kpi-card">
                          <span class="studio-kpi-label">高能在线 / 看过</span>
                          <span class="studio-kpi-val">{formatCompactNumber(st().onlineCount)}</span>
                          <span class="studio-kpi-sub">
                            {st().watchedText ?? (st().watchedCount !== undefined ? `累计看过 ${formatCompactNumber(st().watchedCount)}` : '等待实时人数推送')}
                          </span>
                        </div>
                        <div class="studio-stats-card studio-kpi-card">
                          <span class="studio-kpi-label">本场估算营收</span>
                          <span class="studio-kpi-val">{formatRmb(st().paidTotalRmb)}</span>
                          <span class="studio-kpi-sub">付费 {st().paidCount} 笔</span>
                        </div>
                        <div class="studio-stats-card studio-kpi-card">
                          <span class="studio-kpi-label">弹幕速率</span>
                          <span class="studio-kpi-val">
                            {st().danmakuPerMin}
                            <small> /分</small>
                          </span>
                          <span class="studio-kpi-sub">
                            本场 {st().totalDanmaku.toLocaleString('zh-CN')} 条 · {st().activeSpeakers} 人
                          </span>
                        </div>
                        <div class="studio-stats-card studio-kpi-card">
                          <span class="studio-kpi-label">点赞 &amp; 粉丝</span>
                          <span class="studio-kpi-val">{formatCompactNumber(st().likeCount)}</span>
                          <span class="studio-kpi-sub">
                            <Show
                              when={st().fansDelta !== undefined}
                              fallback={st().fansCount !== undefined ? `总粉丝 ${formatCompactNumber(st().fansCount)}` : '等待点赞/粉丝推送'}
                            >
                              <em class={['studio-fans-delta', { 'is-up': (st().fansDelta ?? 0) >= 0 }]}>
                                粉丝 {(st().fansDelta ?? 0) >= 0 ? `+${st().fansDelta}` : st().fansDelta}
                              </em>
                              <Show when={st().fansCount !== undefined}>
                                <span>({formatCompactNumber(st().fansCount)})</span>
                              </Show>
                            </Show>
                          </span>
                        </div>
                      </div>

                      <div class="studio-stats-card studio-box-card">
                        <div class="studio-box-head">
                          <span>近 15 分钟弹幕与高能曲线</span>
                          <span class="studio-box-sub">
                            {st().peakAt ? `峰值 ${clockFormat.format(st().peakAt)} (${st().peakPerMin}/分)` : '点击波峰回看 ±30s'}
                          </span>
                        </div>
                        <div class="studio-spark-track" role="group" aria-label="近15分钟弹幕趋势">
                          <For each={statsSparkSlots()}>
                            {slot => (
                              <button
                                type="button"
                                class={['studio-spark-bar', slot.peakTier ? `is-peak-${slot.peakTier}` : '']}
                                style={{ height: `${slot.heightPct}%` }}
                                title={`${clockFormat.format(slot.startAt)} · 弹幕 ${slot.danmaku} 条${slot.paid > 0 ? ` · 付费 ${formatRmb(slot.paid)}` : ''}`}
                                onClick={() => {
                                  setTab('all')
                                  props.onAnchorChange({ at: slot.startAt + 15_000 })
                                }}
                              />
                            )}
                          </For>
                        </div>
                      </div>

                      <div class="studio-stats-card studio-box-card">
                        <div class="studio-box-head">
                          <span>营收结构拆解</span>
                          <span class="studio-box-sub">SC / 舰队 / 金瓜子礼物</span>
                        </div>
                        <div class="studio-split-bar" aria-hidden="true">
                          <Show when={scPct() > 0}>
                            <span class="is-sc" style={{ width: `${scPct()}%` }} />
                          </Show>
                          <Show when={guardPct() > 0}>
                            <span class="is-guard" style={{ width: `${guardPct()}%` }} />
                          </Show>
                          <Show when={giftPct() > 0}>
                            <span class="is-gift" style={{ width: `${giftPct()}%` }} />
                          </Show>
                        </div>
                        <div class="studio-split-legend">
                          <span>SC {formatRmb(st().scRmb)} ({st().scCount})</span>
                          <span>舰队 {formatRmb(st().guardRmb)} ({st().guardCount})</span>
                          <span>礼物 {formatRmb(st().giftRmb)}</span>
                        </div>
                      </div>

                      <div class="studio-stats-card studio-box-card">
                        <div class="studio-box-head">
                          <span>本场活跃排行</span>
                          <div class="studio-rank-toggle" role="tablist" aria-label="排行榜维度">
                            <button
                              type="button"
                              role="tab"
                              aria-selected={rankMode() === 'paid' ? 'true' : 'false'}
                              class={['studio-rank-btn', { 'is-active': rankMode() === 'paid' }]}
                              onClick={() => setRankMode('paid')}
                            >
                              付费 Top
                            </button>
                            <button
                              type="button"
                              role="tab"
                              aria-selected={rankMode() === 'chat' ? 'true' : 'false'}
                              class={['studio-rank-btn', { 'is-active': rankMode() === 'chat' }]}
                              onClick={() => setRankMode('chat')}
                            >
                              话痨 Top
                            </button>
                          </div>
                        </div>
                        <div class="studio-rank-list">
                          <For
                            each={activeRank()}
                            fallback={<div class="studio-rank-empty">本场暂无对应排行记录</div>}
                          >
                            {(item, idx) => (
                              <div class="studio-rank-row">
                                <span class="studio-rank-no">{idx() + 1}</span>
                                <CircularAvatar
                                  src={item.avatar}
                                  sender={item.name}
                                  uid={item.uid}
                                  compact
                                  interactive
                                  title={`查看 ${item.name} (UID ${item.uid}) 跨房画像`}
                                  onClick={() => props.onInspectUidChange(props.inspectedUid === item.uid ? undefined : item.uid)}
                                />
                                <button
                                  type="button"
                                  class="studio-rank-name-btn"
                                  title={`点击复制 UID ${item.uid}`}
                                  onClick={e => void handleCopy(`rk-uid:${item.uid}`, item.uid, `已复制 UID · ${item.uid}`, e)}
                                >
                                  {item.name}
                                </button>
                                <span class="studio-rank-val">
                                  {rankMode() === 'paid' ? formatRmb(item.value) : `${item.value} 条`}
                                </span>
                              </div>
                            )}
                          </For>
                        </div>
                      </div>

                      <Show when={st().hotWords.length > 0}>
                        <div class="studio-stats-card studio-box-card">
                          <div class="studio-box-head">
                            <span>近 5 分钟高频词 / 刷屏梗</span>
                            <span class="studio-box-sub">点击跳去筛选</span>
                          </div>
                          <div class="studio-word-row">
                            <For each={st().hotWords}>
                              {hw => (
                                <button
                                  type="button"
                                  class="studio-word-chip"
                                  onClick={() => {
                                    setFilterText(hw.phrase)
                                    setTab('all')
                                  }}
                                >
                                  <span>{hw.phrase}</span>
                                  <em>×{hw.count}</em>
                                </button>
                              )}
                            </For>
                          </div>
                        </div>
                      </Show>
                    </div>
                  )
                })()}
              </Show>
            </div>
          )}
        >
          <ol
            class="studio-events-list"
            aria-label="工坊直播间结构化事件流"
            data-testid="studio-events-list"
            onScroll={reading.onScroll}
          >
            <ReadingNotice count={reading.pending()} resume={reading.resume} testId="studio-scroll-freeze-pill" />
            <For
              each={reading.rows()}
              keyed={item => item.key}
              fallback={(
                <li class="studio-empty-hint">
                  {props.contextAnchor
                    ? '该 ±30 秒时间窗口内没有匹配的事件。'
                    : tab() === 'focus'
                      ? '当前重点筛选档位下暂无匹配事件。'
                      : '等待本直播间新的弹幕、SC、礼物或重点人员动态…'}
                </li>
              )}
            >
              {item => {
                const combo = createMemo(() => {
                  const cur = item()
                  return cur.kind === 'gift-combo' ? cur.group : undefined
                })
                const ev = createMemo(() => displayEvent(item()))
                const isAnchorTarget = createMemo(() =>
                  Boolean(props.contextAnchor?.seq && props.contextAnchor.seq === ev().seq),
                )
                const effectiveTier = createMemo(() => combo()?.tier ?? ev().tier)
                const model = createMemo(() => classifyStudioCardModel(ev()))
                const badge = createMemo(() => {
                  const grp = combo()
                  if (grp) {
                    const amt = formatGiftGroupAmount(grp)
                    if (amt) return { cls: grp.tier === 'S' ? 'ruby' as const : 'gold' as const, text: `礼物 ${amt}` }
                    return undefined
                  }
                  return eventBadgeInfo(ev(), ev().kind !== 'danmaku')
                })
                const uidCopyKey = () => `st-uid:${item().key}`
                const textCopyKey = () => `st-txt:${item().key}`
                const copyTextValue = createMemo(() => {
                  const grp = combo()
                  if (grp) {
                    return `送出 ${grp.giftName} ×${grp.totalQuantity}${grp.blindBoxName ? `（来自${grp.blindBoxName}）` : ''}`
                  }
                  return ev().text
                })
                const subline = createMemo(() => {
                  const grp = combo()
                  if (grp) {
                    return `${clockFormat.format(grp.startedAt)}–${clockFormat.format(grp.endedAt)} · ${grp.comboCount} 连击合并`
                  }
                  const current = ev()
                  if (current.kind === 'superchat' && current.scDurationSec) {
                    const mins = Math.max(1, Math.round(current.scDurationSec / 60))
                    return `醒目留言 · 持续 ${mins} 分钟`
                  }
                  if (current.kind === 'guard' && current.quantity && current.quantity > 1) {
                    return `大航海 ×${current.quantity}`
                  }
                  return undefined
                })
                const displayName = () => ev().sender ?? (ev().senderUid ? `UID ${ev().senderUid}` : '房间动态')
                const isTiered = () => effectiveTier() === 'S' || effectiveTier() === 'A' || effectiveTier() === 'B'

                return (
                  <li
                    class={[
                      'studio-glass-card',
                      `model-${model().toLowerCase()}`,
                      isTiered() ? `is-tier-${effectiveTier()}` : '',
                      {
                        'is-anchor-highlight': isAnchorTarget(),
                        'is-retracted': Boolean(ev().retracted),
                      },
                    ]}
                    data-testid="studio-event-row"
                    data-event-tier={effectiveTier()}
                    data-card-model={model()}
                    data-gift-combo={combo() ? String(combo()!.comboCount) : undefined}
                    onPointerMove={handleCardPointerMove}
                  >
                    <Show when={isTiered() && model() !== 'XS'}>
                      <span class="studio-prism-glint" aria-hidden="true" />
                    </Show>

                    <div class="studio-card-head">
                      <CircularAvatar
                        src={ev().senderAvatar}
                        sender={ev().sender}
                        uid={ev().senderUid}
                        kind={ev().kind}
                        isHost={ev().isHost}
                        compact={model() === 'XS'}
                        interactive={Boolean(ev().senderUid)}
                        title={ev().senderUid ? `查看 ${displayName()} (UID ${ev().senderUid}) 跨房画像` : undefined}
                        onClick={e => {
                          e.stopPropagation()
                          const uid = ev().senderUid
                          if (uid) props.onInspectUidChange(props.inspectedUid === uid ? undefined : uid)
                        }}
                      />

                      <div class="studio-card-identity">
                        <Show
                          when={ev().senderUid}
                          fallback={<span class="studio-name-static">{displayName()}</span>}
                        >
                          {uid => (
                            <button
                              type="button"
                              class={['studio-name-btn', { 'is-copied': copiedKey() === uidCopyKey() }]}
                              data-testid="studio-copy-uid-btn"
                              title={`点击复制 UID ${uid()}`}
                              aria-label={`复制 ${displayName()} 的 UID ${uid()}`}
                              onClick={e => void handleCopy(uidCopyKey(), uid(), `已复制 UID · ${uid()}`, e)}
                            >
                              <span class="studio-name-text">{displayName()}</span>
                            </button>
                          )}
                        </Show>

                        <Show when={model() === 'XS'}>
                          <button
                            type="button"
                            class={['studio-xs-action', { 'is-copied': copiedKey() === textCopyKey() }]}
                            data-testid="studio-copy-text-btn"
                            title="点击复制内容"
                            onClick={e => void handleCopy(textCopyKey(), copyTextValue(), `已复制 · ${copyTextValue().slice(0, 20)}`, e)}
                          >
                            {copyTextValue()}
                          </button>
                        </Show>

                        <Show when={ev().senderUid}>
                          {uid => (
                            <span
                              class={['studio-uid-tag', { 'is-copied': copiedKey() === uidCopyKey() }]}
                              data-testid="studio-hover-uid"
                            >
                              UID {uid()}
                            </span>
                          )}
                        </Show>

                        <Show when={model() !== 'XS' && badge()}>
                          {b => <span class={`studio-badge is-${b().cls}`}>{b().text}</span>}
                        </Show>
                      </div>

                      <time class="studio-card-time" datetime={new Date(ev().occurredAt).toISOString()}>
                        {clockFormat.format(ev().occurredAt)}
                      </time>
                    </div>

                    <Show when={model() !== 'XS'}>
                      <div class="studio-card-body">
                        <button
                          type="button"
                          class={['studio-text-trigger', { 'is-copied': copiedKey() === textCopyKey() }]}
                          title="点击复制事件正文"
                          onClick={e => {
                            const txt = copyTextValue()
                            const preview = txt.length > 22 ? `${txt.slice(0, 22)}…` : txt
                            void handleCopy(textCopyKey(), txt, `已复制内容 · ${preview}`, e)
                          }}
                        >
                          <Show when={ev().kind === 'guard'}><Shield size={16} aria-hidden="true" /></Show>
                          <Show when={ev().isWatchedUid}><Star size={12} filled aria-hidden="true" /></Show>
                          <Show when={ev().kind === 'gift'}>
                            <GiftIcon
                              roomId={ev().roomId}
                              giftId={ev().giftId}
                              giftName={combo()?.giftName ?? ev().giftName ?? ev().text}
                              iconUrl={combo()?.iconUrl ?? ev().iconUrl}
                              catalogLive={props.room.bili?.live === true}
                              blind={isBlindGift(ev())}
                              size={20}
                              class="dd-gift-inline-icon"
                            />
                          </Show>
                          <Show
                            when={combo()}
                            fallback={<DanmakuEventBody event={ev()} settings={identitySettings()} />}
                          >
                            {grp => (
                              <span>
                                送出 {grp().giftName}{' '}
                                <strong class="dd-combo-qty">×{grp().totalQuantity}</strong>
                                {grp().blindBoxName ? `（来自${grp().blindBoxName}）` : ''}
                              </span>
                            )}
                          </Show>
                          <Show when={subline()}>
                            {sub => <span class="studio-card-subline">{sub()}</span>}
                          </Show>
                        </button>

                        <div class="studio-card-right-actions">
                          <HandoffButton class="studio-ctx-mini-btn" roomId={ev().roomId} event={ev()} />
                          <Show when={props.clipper?.available()}>
                            <button
                              type="button"
                              class="studio-ctx-mini-btn studio-ev-clip-btn"
                              data-testid="studio-event-clip-btn"
                              title="以该事件为中心快切前后 15 秒"
                              onClick={e => {
                                e.stopPropagation()
                                props.clipper?.enterClipMode({
                                  sourceId: props.room.id,
                                  anchorMs: ev().occurredAt,
                                  title: `${props.room.name}_${copyTextValue().slice(0, 14)}`,
                                })
                              }}
                            >
                              <Scissors size={10} aria-hidden="true" />
                              <span>快切</span>
                            </button>
                            <Show when={props.clipper?.subMode() === 'clip'}>
                              <button
                                type="button"
                                class="studio-ctx-mini-btn"
                                data-testid="studio-event-mark-in-btn"
                                title="将该事件前 2 秒设为切片入点"
                                onClick={e => {
                                  e.stopPropagation()
                                  props.clipper?.markInAtPlayhead(ev().occurredAt - 2_000)
                                }}
                              >
                                设入点
                              </button>
                            </Show>
                          </Show>
                          <Show when={!props.contextAnchor}>
                            <button
                              type="button"
                              class="studio-ctx-mini-btn"
                              title="查看该事件前后 30 秒上下文"
                              onClick={e => {
                                e.stopPropagation()
                                props.onAnchorChange({ at: ev().occurredAt, seq: ev().seq })
                              }}
                            >
                              ±30s
                            </button>
                          </Show>
                          <button
                            type="button"
                            class={['studio-copy-btn', { 'is-copied': copiedKey() === textCopyKey() }]}
                            data-testid="studio-copy-text-btn"
                            title="复制事件正文"
                            aria-label={`复制内容：${copyTextValue()}`}
                            onClick={e => {
                              const txt = copyTextValue()
                              const preview = txt.length > 22 ? `${txt.slice(0, 22)}…` : txt
                              void handleCopy(textCopyKey(), txt, `已复制内容 · ${preview}`, e)
                            }}
                          >
                            <Copy class="ic-copy" size={12} aria-hidden="true" />
                            <Check class="ic-check" size={12} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </Show>
                  </li>
                )
              }}
            </For>
          </ol>
        </Show>
      </Show>
      </Show>

      <Show when={drawer.value()}>
        {uid => (
          <div class="studio-uid-drawer" data-testid="studio-uid-drawer"
            data-dd-panel={drawer.phase()} inert={drawer.leaving()}>
            <UidFootprintPanel
              uid={uid()}
              compact
              roomMap={props.roomMap}
              followedRooms={props.followedRooms}
              setup={props.setup}
              bank={props.uidBank}
              loadFootprint={props.loadUidFootprint}
              onSelectUid={next => props.onInspectUidChange(next)}
              onToggleHighlightUid={props.onToggleHighlightUid}
              onJumpContext={ev => {
                props.onFocusBiliRoom(ev.roomId)
                props.onAnchorChange({ at: ev.occurredAt, seq: ev.seq })
              }}
              onFocusRoom={props.onFocusBiliRoom}
              onClose={() => props.onInspectUidChange(undefined)}
            />
          </div>
        )}
      </Show>

      <div class={['studio-copy-toast', { 'is-visible': Boolean(toastMsg()) }]} role="status" aria-live="polite">
        <i class="studio-copy-toast-dot" aria-hidden="true" />
        <span>{toastMsg()}</span>
      </div>
    </aside>
  )
}

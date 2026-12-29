import { createViewMotion } from '../view-motion.ts'
import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { createPanelContent } from '../panel-presence.ts'
import { copyText } from '../clipboard.ts'
import { GiftIcon } from '../GiftIcon.tsx'
import { formatRmb, isFreeGift } from '../dd-events.ts'
import { aggregateGiftCombos, formatGiftGroupCompactAmount, giftGroupEvent, wallGiftEvent, type GiftDisplayGroup } from '../gift-display.ts'
import { ReadingNotice, useReadingWindow } from '../ReadingWindow.tsx'
import { Check, Copy, ExternalLink, User, X } from '../icons.tsx'
import type { DanmakuSetup, RoomLabel } from '../danmaku-setup.ts'
import { createSolidFeedState } from './feed.ts'
import {
  giftsEmptyText,
  timelineClock,
  WALL_RENDERER,
  type DanmakuWallGiftsProps,
} from './types.ts'

function GiftCopyButton(props: {
  text: string
  label: string
  copiedLabel?: string
  ariaLabel: string
}) {
  const [copied, setCopied] = createSignal(false)
  let timer: number | undefined

  async function trigger(event: MouseEvent) {
    event.stopPropagation()
    if (await copyText(props.text)) {
      setCopied(true)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setCopied(false), 1500)
    }
  }

  return (
    <button
      type="button"
      class={['danmaku-inline-btn', { 'is-copied': copied() }]}
      aria-label={props.ariaLabel}
      title={props.ariaLabel}
      onClick={event => void trigger(event)}
    >
      <Show when={copied()} fallback={<Copy size={11} aria-hidden="true" />}>
        <Check size={11} aria-hidden="true" />
      </Show>
      <span>{copied() ? (props.copiedLabel ?? '已复制') : props.label}</span>
    </button>
  )
}

function GiftListRow(props: {
  gift: GiftDisplayGroup
  roomMap: ReadonlyMap<string, RoomLabel>
  showOrigin: boolean
  source: DanmakuSetup['source']
  showSender: boolean
  compact: boolean
  inspected: boolean
  retiring: boolean
  onToggleInspect: () => void
  onSelectRoom: (roomId: string) => void
}) {
  const room = createMemo(() => props.roomMap.get(props.gift.roomId))
  const isoTime = createMemo(() => new Date(props.gift.startedAt).toISOString())
  const formattedTime = createMemo(() => timelineClock.format(props.gift.startedAt))
  const bodyText = createMemo(() => giftGroupEvent(props.gift).text)
  const copyValue = createMemo(() => (props.gift.sender ? `${props.gift.sender} ${bodyText()}` : bodyText()))
  const amount = createMemo(() => formatGiftGroupCompactAmount(props.gift))
  const span = createMemo(() => props.gift.comboCount > 1
    ? formattedTime() + '–' + timelineClock.format(props.gift.endedAt) + ' · ' + props.gift.comboCount + ' 笔'
    : formattedTime())

  return (
    <li
      class={['danmaku-gift-row is-airy', { 'is-inspected': props.inspected, 'is-compact': props.compact }]}
      data-testid="danmaku-gift-row"
      data-kind="gift"
      data-tier={props.gift.tier}
      data-gift-combo={props.gift.comboCount}
      data-room={props.gift.roomId}
      data-gift-id={props.gift.giftId}
    >
      <div class="danmaku-gift-row-main">
        <button
          type="button"
          class="danmaku-gift-row-trigger"
          aria-expanded={props.inspected ? 'true' : 'false'}
          onClick={() => props.onToggleInspect()}
        >
          <GiftIcon
            roomId={props.gift.roomId}
            giftId={props.gift.giftId}
            giftName={props.gift.giftName}
            iconUrl={props.gift.iconUrl}
            blind={props.gift.fromBox}
            size={props.compact ? 20 : 26}
            imgClass="danmaku-gift-icon"
          />
          <div class="danmaku-gift-content">
            <div class="danmaku-gift-headline">
              <strong class="danmaku-gift-name">{props.gift.giftName}</strong>
              <span class="danmaku-gift-qty">×{props.gift.totalQuantity}</span>
              <Show when={amount()}>{value => <small class="danmaku-gift-amount">{value()}</small>}</Show>
            </div>
            <div class="danmaku-gift-meta">
              <Show when={props.showSender ? props.gift.sender : undefined}>
                {sender => <small class="danmaku-gift-sender" title={sender()}>{sender()}</small>}
              </Show>
              <time datetime={isoTime()} title={span()}>{formattedTime()}</time>
              <Show when={props.gift.fromBox}><small>{props.gift.blindBoxName ?? '盲盒'}</small></Show>
            </div>
          </div>
        </button>
        <Show when={props.showOrigin}>
          <button
            class="danmaku-gift-origin dd-room-label"
            aria-label={room()?.name}
            type="button"
            style={{ '--dd-room-color': room()?.color }}
            onClick={event => {
              event.stopPropagation()
              props.onSelectRoom(props.gift.roomId)
            }}
          >
            <span>{props.source === 'header' ? room()?.name : '●'}</span>
          </button>
        </Show>
        <div class="danmaku-gift-actions">
          <GiftCopyButton
            text={copyValue()}
            label="复制"
            ariaLabel={`复制礼物记录：${copyValue()}`}
          />
          <button
            type="button"
            class={['danmaku-inline-btn', { 'is-active': props.inspected }]}
            aria-expanded={props.inspected ? 'true' : 'false'}
            aria-label={props.gift.senderUid ? `查看送礼用户 UID ${props.gift.senderUid}` : '查看礼物详情'}
            onClick={event => {
              event.stopPropagation()
              props.onToggleInspect()
            }}
          >
            <User size={11} aria-hidden="true" />
            <span>{props.gift.senderUid ? 'UID' : '详情'}</span>
          </button>
        </div>
      </div>

      <Show when={props.inspected || props.retiring}>
        <div class="danmaku-row-detail" data-dd-panel={props.retiring ? 'closing' : 'open'}
          inert={props.retiring} role="region" aria-label="礼物详情" data-testid="danmaku-gift-detail">
          <div class="danmaku-gift-detail-sections">
            <div class="danmaku-gift-detail-group">
              <span class="danmaku-gift-detail-label">事件事实</span>
              <div class="danmaku-detail-meta">
                <span class="danmaku-detail-chip">{span()}</span>
                <Show when={props.gift.fromBox}>
                  <span class="danmaku-detail-chip">来自{props.gift.blindBoxName || '盲盒'} · 面值 {props.gift.totalFaceValueRmb === undefined ? '未知' : formatRmb(props.gift.totalFaceValueRmb)}</span>
                </Show>
                <span class="danmaku-detail-chip">{props.gift.giftPaymentUnknown
                  ? '金额未知 · 未计入营收'
                  : '计入营收 ' + formatRmb(props.gift.totalAmountRmb)}</span>
                <Show when={props.gift.sender}>
                  {sender => <span class="danmaku-detail-chip"><strong>{sender()}</strong></span>}
                </Show>
                <Show
                  when={props.gift.senderUid}
                  fallback={<span class="danmaku-detail-chip is-muted">UID 未返回</span>}
                >
                  {uid => (
                    <>
                      <span class="danmaku-detail-chip is-uid" data-testid="danmaku-gift-uid">UID {uid()}</span>
                      <GiftCopyButton
                        text={uid()}
                        label="复制 UID"
                        copiedLabel="已复制 UID"
                        ariaLabel={`复制发送者 UID ${uid()}`}
                      />
                      <a
                        class="danmaku-inline-btn"
                        href={`https://space.bilibili.com/${uid()}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={event => event.stopPropagation()}
                      >
                        <ExternalLink size={11} aria-hidden="true" />主页
                      </a>
                    </>
                  )}
                </Show>
                <Show when={props.gift.giftId}>
                  {gid => <span class="danmaku-detail-chip is-muted">礼物 ID {gid()}</span>}
                </Show>
                <GiftCopyButton
                  text={copyValue()}
                  label="复制记录"
                  ariaLabel={`复制礼物记录：${copyValue()}`}
                />
              </div>
            </div>

            <div class="danmaku-gift-detail-group">
              <span class="danmaku-gift-detail-label">目录补全（仅供参考）</span>
              <div class="danmaku-detail-meta">
                <span class="danmaku-detail-chip is-muted">未命中货架目录</span>
              </div>
              <p class="danmaku-gift-boundary-note">公屏礼物事件仅作直播互动展示，不代表消费支付回执。</p>
            </div>
          </div>
          <button
            type="button"
            class="icon-button danmaku-detail-close"
            aria-label="收起礼物详情"
            onClick={event => {
              event.stopPropagation()
              props.onToggleInspect()
            }}
          >
            <X size={12} />
          </button>
        </div>
      </Show>
    </li>
  )
}

export function DanmakuWallGifts(props: DanmakuWallGiftsProps) {
  const { gifts } = createSolidFeedState(() => props.store)
  const [inspectedId, setInspectedId] = createSignal<string | undefined>(undefined)
  const detail = createPanelContent(inspectedId)
  const [compactMode, setCompactMode] = createSignal(false)

  const [showFree, setShowFree] = createSignal(false)
  let list: HTMLOListElement | undefined
  createViewMotion(() => Number(compactMode()), () => list)
  createViewMotion(() => Number(showFree()), () => list, 'Y')

  const giftHistory = createMemo(() => (props.filter ? gifts().byRoom[props.filter] : gifts()))
  const groups = createMemo(() => {
    const watched = new Set(props.highlightUids)
    const history = giftHistory()
    if (!history) return []
    return aggregateGiftCombos(history.items.map((gift, index) =>
      wallGiftEvent(gift, history.total - index, watched, props.roomMap.get(gift.roomId)?.ownerUid)))
      .sort((a, b) => b.firstEvent.seq - a.firstEvent.seq)
  })
  const paidOrImportant = createMemo(() => groups().filter(g => !isFreeGift(giftGroupEvent(g))))
  const freeCount = createMemo(() => groups().length - paidOrImportant().length)
  const items = createMemo(() => showFree() ? groups() : paidOrImportant())
  const reading = useReadingWindow(items, group => group.key, () => JSON.stringify([props.filter, showFree(), props.active]))
  const total = createMemo(() => giftHistory()?.total ?? 0)

  function toggleInspect(id: string) {
    setInspectedId(prev => (prev === id ? undefined : id))
  }

  return (
    <section
      class="danmaku-gifts"
      aria-label="礼物列表"
      data-testid="danmaku-gifts-section"
      data-renderer={WALL_RENDERER}
    >
      <div class="danmaku-section-head">
        <h2>礼物</h2>
        <div class="danmaku-section-head-actions">
          <div class="danmaku-gifts-view-toggle" role="group" aria-label="礼物列表密度" data-testid="danmaku-gifts-density">
            <button
              type="button"
              class={['danmaku-gifts-view-btn', { 'is-active': !compactMode() }]}
              aria-pressed={!compactMode() ? 'true' : 'false'}
              onClick={() => setCompactMode(false)}
            >
              卡片
            </button>
            <button
              type="button"
              class={['danmaku-gifts-view-btn', { 'is-active': compactMode() }]}
              aria-pressed={compactMode() ? 'true' : 'false'}
              onClick={() => setCompactMode(true)}
            >
              紧凑
            </button>
          </div>
          <span class="danmaku-section-count" data-testid="danmaku-gifts-count">{total()}</span>
        </div>
      </div>
      <Show when={freeCount() > 0}>
        <button type="button" class="danmaku-inline-btn" aria-expanded={showFree() ? 'true' : 'false'}
          onClick={() => setShowFree(value => !value)}>
          {showFree() ? '收起' : '展开'}降噪小礼 · {freeCount()} 组
        </button>
      </Show>
      <ol ref={list} class="danmaku-gifts-list" aria-label="实时礼物" data-testid="danmaku-gifts-list" onScroll={reading.onScroll}>
        <ReadingNotice count={reading.pending()} resume={reading.resume} testId="danmaku-gift-freeze-pill" />
        <For
          each={reading.rows()}
          keyed={gift => gift.key}
          fallback={(
            <li class="danmaku-section-empty">
              {freeCount() ? '免费小礼已折叠' : giftsEmptyText(props.active, props.filter)}
            </li>
          )}
        >
          {gift => {
            const id = untrack(gift).key
            return (
              <GiftListRow
                gift={gift()}
                roomMap={props.roomMap}
                showOrigin={props.showOrigin}
                source={props.source}
                showSender={props.showSender}
                compact={compactMode()}
                inspected={inspectedId() === id}
                retiring={detail.leaving() && detail.value() === id}
                onToggleInspect={() => toggleInspect(id)}
                onSelectRoom={roomId => props.onSelectRoom(roomId)}
              />
            )
          }}
        </For>
      </ol>
    </section>
  )
}

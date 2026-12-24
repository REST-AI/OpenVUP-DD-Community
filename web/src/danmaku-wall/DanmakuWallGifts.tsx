import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { copyText } from '../clipboard.ts'
import { Check, Copy, ExternalLink, User, X } from '../icons.tsx'
import { formatGiftText, type LiveGift } from '../live-danmaku.ts'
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
  gift: LiveGift
  roomMap: ReadonlyMap<string, RoomLabel>
  showOrigin: boolean
  source: DanmakuSetup['source']
  showSender: boolean
  inspected: boolean
  onToggleInspect: () => void
  onSelectRoom: (roomId: string) => void
}) {
  const [failedIconUrl, setFailedIconUrl] = createSignal<string | undefined>(undefined)

  const room = createMemo(() => props.roomMap.get(props.gift.roomId))
  const isoTime = createMemo(() => new Date(props.gift.occurredAt).toISOString())
  const formattedTime = createMemo(() => timelineClock.format(props.gift.occurredAt))
  const bodyText = createMemo(() => formatGiftText(props.gift))
  const copyValue = createMemo(() => (props.gift.sender ? `${props.gift.sender} ${bodyText()}` : bodyText()))
  const iconSrc = createMemo(() => {
    const url = props.gift.iconUrl
    return url && failedIconUrl() !== url ? url : undefined
  })

  return (
    <li
      class={['danmaku-gift-row', { 'is-inspected': props.inspected }]}
      data-testid="danmaku-gift-row"
      data-kind="gift"
      data-room={props.gift.roomId}
      data-gift-id={props.gift.giftId}
    >
      <div class="danmaku-gift-row-main" onClick={() => props.onToggleInspect()}>
        <Show when={iconSrc()}>
          {src => (
            <img
              class="danmaku-gift-icon"
              src={src()}
              alt={props.gift.giftName}
              referrerpolicy="no-referrer"
              loading="lazy"
              decoding="async"
              onError={() => setFailedIconUrl(src())}
            />
          )}
        </Show>
        <div class="danmaku-gift-content">
          <div class="danmaku-gift-headline">
            <strong class="danmaku-gift-name">{props.gift.giftName}</strong>
            <span class="danmaku-gift-qty">×{props.gift.quantity}</span>
          </div>
          <div class="danmaku-gift-meta">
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
            <Show when={props.showSender ? props.gift.sender : undefined}>
              {sender => <small class="danmaku-gift-sender" title={sender()}>{sender()}</small>}
            </Show>
            <time datetime={isoTime()}>{formattedTime()}</time>
          </div>
        </div>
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

      <Show when={props.inspected}>
        <div class="danmaku-row-detail" role="region" aria-label="礼物详情" data-testid="danmaku-gift-detail">
          <div class="danmaku-detail-meta">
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
            <GiftCopyButton
              text={copyValue()}
              label="复制记录"
              ariaLabel={`复制礼物记录：${copyValue()}`}
            />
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

  const giftHistory = createMemo(() => (props.filter ? gifts().byRoom[props.filter] : gifts()))
  const items = createMemo(() => giftHistory()?.items ?? [])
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
        <span class="danmaku-section-count" data-testid="danmaku-gifts-count">{total()}</span>
      </div>
      <ol class="danmaku-gifts-list" aria-label="实时礼物" data-testid="danmaku-gifts-list">
        <For
          each={items()}
          keyed={gift => gift.id}
          fallback={(
            <li class="danmaku-section-empty">
              {giftsEmptyText(props.active, props.filter)}
            </li>
          )}
        >
          {gift => {
            const id = untrack(gift).id
            return (
              <GiftListRow
                gift={gift()}
                roomMap={props.roomMap}
                showOrigin={props.showOrigin}
                source={props.source}
                showSender={props.showSender}
                inspected={inspectedId() === id}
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

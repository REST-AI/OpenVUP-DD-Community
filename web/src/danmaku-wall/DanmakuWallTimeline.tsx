import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { createPanelContent } from '../panel-presence.ts'
import { copyText } from '../clipboard.ts'
import { Check, Copy, ExternalLink, MessageSquare, User, X } from '../icons.tsx'
import { commentParts, isRoomHostDanmaku, isStandaloneEmote } from '../live-danmaku.ts'
import { mountEmote } from '../danmaku-emote.ts'
import { danmakuBodyColor } from '../danmaku-body-color.ts'
import { isHighlightedDanmaku, mergeMessages, type DanmakuSetup, type RoomLabel } from '../danmaku-setup.ts'
import { createSolidFeedState } from './feed.ts'
import {
  stabilizeMergedRows,
  timelineClock,
  timelineEmptyText,
  WALL_RENDERER,
  type DanmakuWallTimelineProps,
  type MergedTimelineRow,
} from './types.ts'

function CopyFeedbackButton(props: {
  text: string
  label: string
  copiedLabel?: string
  ariaLabel: string
  class?: string
  onClick?: (event: MouseEvent) => void
}) {
  const [copied, setCopied] = createSignal(false)
  let timer: number | undefined

  async function trigger(event: MouseEvent) {
    event.stopPropagation()
    props.onClick?.(event)
    if (await copyText(props.text)) {
      setCopied(true)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setCopied(false), 1500)
    }
  }

  return (
    <button
      type="button"
      class={[props.class ?? 'danmaku-inline-btn', { 'is-copied': copied() }]}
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

function TimelineRow(props: {
  row: MergedTimelineRow
  roomMap: ReadonlyMap<string, RoomLabel>
  showOrigin: boolean
  source: DanmakuSetup['source']
  showSender: boolean
  showMedal: boolean
  guardColors: boolean
  highlighted: boolean
  allowRoomEmotes: boolean
  inspected: boolean
  retiring: boolean
  onToggleInspect: () => void
  onSelectRoom: (roomId: string) => void
}) {
  const room = createMemo(() => props.roomMap.get(props.row.message.roomId))
  const isHost = createMemo(() => isRoomHostDanmaku(props.row.message, room()?.ownerUid))
  const sendersText = createMemo(() => props.row.senders.join('、'))
  const parts = createMemo(() => {
    const message = props.row.message
    return commentParts(message, props.allowRoomEmotes || isStandaloneEmote(message))
  })
  const bodyColor = createMemo(() => danmakuBodyColor(props.row.message, props.guardColors))
  const isoTime = createMemo(() => new Date(props.row.message.occurredAt).toISOString())
  const formattedTime = createMemo(() => timelineClock.format(props.row.message.occurredAt))
  const senderUid = createMemo(() => props.row.message.senderUid)

  return (
    <li
      class={['danmaku-row', { 'is-inspected': props.inspected }]}
      data-show-origin={props.showOrigin ? 'true' : 'false'}
      data-uid-highlight={props.highlighted ? 'true' : undefined}
      data-testid="danmaku-timeline-row"
    >
      <div class="danmaku-row-main" onClick={() => props.onToggleInspect()}>
        <Show when={props.showOrigin}>
          <button
            class="danmaku-origin dd-room-label"
            aria-label={room()?.name}
            type="button"
            style={{ '--dd-room-color': room()?.color }}
            onClick={event => {
              event.stopPropagation()
              props.onSelectRoom(props.row.message.roomId)
            }}
          >
            <span>{props.source === 'header' ? room()?.name : '●'}</span>
          </button>
        </Show>
        <span class="danmaku-text">
          <Show when={isHost()}>
            <span class="danmaku-host-prefix">主播</span>
          </Show>
          <Show when={props.highlighted}>
            <span class="danmaku-uid-cue" title="已高亮 UID">高亮</span>
          </Show>
          <Show when={props.showSender && props.row.senders.length > 0}>
            <small title={sendersText()}>{sendersText()}：</small>
          </Show>
          <Show when={props.showMedal ? props.row.message.medal : undefined}>
            {medal => (
              <small class="danmaku-flight-medal">{medal().name} {medal().level} </small>
            )}
          </Show>
          <For each={parts()}>
            {part => (
              <Show when={part.url} keyed fallback={<span style={{ color: bodyColor() }} data-body-color={bodyColor() ? 'true' : undefined}>{part.token}</span>}>
                {url => (
                  <span
                    class="danmaku-emote-wrap"
                    style={{ color: bodyColor() }}
                    data-standalone={isStandaloneEmote(props.row.message) ? 'true' : undefined}
                    ref={slot => mountEmote(slot, url, part.token)}
                  />
                )}
              </Show>
            )}
          </For>
          <Show when={props.row.count > 1}>
            <strong class="danmaku-repeat">×{props.row.count}</strong>
          </Show>
        </span>
        <div class="danmaku-row-tail">
          <div class="danmaku-row-actions" data-testid="danmaku-row-actions">
            <CopyFeedbackButton
              text={props.row.message.text}
              label="复制"
              ariaLabel={`复制弹幕：${props.row.message.text}`}
            />
            <button
              type="button"
              class={['danmaku-inline-btn', { 'is-active': props.inspected }]}
              aria-expanded={props.inspected ? 'true' : 'false'}
              aria-label={senderUid() ? `查看发送者 UID ${senderUid()}` : '查看弹幕详情与 UID'}
              onClick={event => {
                event.stopPropagation()
                props.onToggleInspect()
              }}
            >
              <User size={11} aria-hidden="true" />
              <span>{senderUid() ? 'UID' : '详情'}</span>
            </button>
          </div>
          <time datetime={isoTime()}>{formattedTime()}</time>
        </div>
      </div>

      <Show when={props.inspected || props.retiring}>
        <div class="danmaku-row-detail" data-dd-panel={props.retiring ? 'closing' : 'open'}
          inert={props.retiring} role="region" aria-label="弹幕详情" data-testid="danmaku-row-detail">
          <div class="danmaku-detail-meta">
            <Show when={props.row.message.sender}>
              {sender => <span class="danmaku-detail-chip"><strong>{sender()}</strong></span>}
            </Show>
            <Show
              when={senderUid()}
              fallback={<span class="danmaku-detail-chip is-muted">UID 未返回（游客连接下 B 站隐藏）</span>}
            >
              {uid => (
                <>
                  <span class="danmaku-detail-chip is-uid" data-testid="danmaku-detail-uid">UID {uid()}</span>
                  <CopyFeedbackButton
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
            <CopyFeedbackButton
              text={props.row.message.text}
              label="复制弹幕"
              ariaLabel={`复制弹幕正文：${props.row.message.text}`}
            />
            <Show when={props.row.senders.length > 1}>
              <span class="danmaku-detail-chip is-muted">合并发送者：{sendersText()}</span>
            </Show>
          </div>
          <button
            type="button"
            class="icon-button danmaku-detail-close"
            aria-label="收起弹幕详情"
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

export function DanmakuWallTimeline(props: DanmakuWallTimelineProps) {
  const { feed } = createSolidFeedState(() => props.store)
  const [inspectedKey, setInspectedKey] = createSignal<string | undefined>(undefined)
  const detail = createPanelContent(inspectedKey)
  let previousById = new Map<string, MergedTimelineRow>()

  const highlightUidSet = createMemo(() => new Set(props.highlightUids))

  const visible = createMemo<readonly MergedTimelineRow[]>(() => {
    const history = props.filter ? feed().byRoom[props.filter] : feed()
    const merged = mergeMessages(
      (history?.messages ?? []).filter(message => message.amount === undefined),
      props.merge,
      props.guardColors,
      highlightUidSet(),
      props.roomMap,
      props.showMedal,
    )
    const { rows, byId } = stabilizeMergedRows(merged, previousById)
    previousById = byId
    return rows
  })

  const allowRoomEmotes = createMemo(() => Boolean(props.singleRoomId))

  function toggleInspect(key: string) {
    setInspectedKey(prev => (prev === key ? undefined : key))
  }

  return (
    <ol class="danmaku-timeline" aria-label="实时弹幕" data-renderer={WALL_RENDERER}>
      <For
        each={visible()}
        keyed={row => row.message.id}
        fallback={(
          <li class="danmaku-empty">
            <MessageSquare size={30} />
            {timelineEmptyText(props.active, props.filter)}
          </li>
        )}
      >
        {row => {
          const key = `dm:${untrack(row).message.id}`
          return (
            <TimelineRow
              row={row()}
              roomMap={props.roomMap}
              showOrigin={props.showOrigin}
              source={props.source}
              showSender={props.showSender}
              showMedal={props.showMedal}
              guardColors={props.guardColors}
              highlighted={isHighlightedDanmaku(row().message, highlightUidSet())}
              allowRoomEmotes={allowRoomEmotes()}
              inspected={inspectedKey() === key}
              retiring={detail.leaving() && detail.value() === key}
              onToggleInspect={() => toggleInspect(key)}
              onSelectRoom={roomId => props.onSelectRoom(roomId)}
            />
          )
        }}
      </For>
    </ol>
  )
}

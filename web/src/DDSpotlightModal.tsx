import { createDialogSession } from './panel-presence.ts'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import type { DialogFinalFocus } from '@ui-sdk/solid/dialog'
import { copyText } from './clipboard.ts'
import { highlightLimitNotice, maxHighlightUids, setupForRoom, type DanmakuSetup, type RoomLabel } from './danmaku-setup.ts'
import { DanmakuEventBody } from './DanmakuEventBody.tsx'
import {
  ddEventKindLabels,
  formatRmb,
  parseSpotlightQuery,
  shortcutLabels,
  type DDEvent,
  type DDUidFootprint,
} from './dd-events.ts'
import { Check, Copy, Radio, Search, Star, User, Zap } from './icons.tsx'
import { Modal } from './Modal.tsx'
import type { Room } from './RoomTile.tsx'
import { eventAmountLabel } from './studio-inspector-model.ts'
import type { DDSearchResponse } from './use-dd-event-engine.ts'

const clockFormat = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

type SpotlightActionItem =
  | { key: string; kind: 'room'; room: Room; biliId?: string }
  | { key: string; kind: 'uid'; uid: string; footprint?: DDUidFootprint }
  | { key: string; kind: 'event'; event: DDEvent }

const quickPresets = [
  { label: '大额 ≥¥100', query: '¥>=100' },
  { label: '旗舰 ≥¥500', query: '¥>=500' },
  { label: '醒目留言 SC', query: 'SC' },
  { label: '大航海舰队', query: '#舰长' },
]

export function DDSpotlightModal(props: {
  open: boolean
  apple: boolean
  rooms: readonly Room[]
  roomMap: ReadonlyMap<string, RoomLabel>
  setup: DanmakuSetup
  recentHighValue: readonly DDEvent[]
  searchEngine: (params: { q?: string; limit?: number; signal?: AbortSignal }) => Promise<DDSearchResponse>
  loadUidFootprint: (uid: string, signal?: AbortSignal) => Promise<DDUidFootprint | undefined>
  onFocusRoom: (roomId: string) => void
  onOpenStudio: (biliRoomId: string, anchor?: { at: number; seq: number }) => void
  onInspectUid: (uid: string, preferredBiliRoomId?: string) => void
  onToggleHighlightUid: (uid: string) => void
  onDismiss: () => void
  finalFocus?: DialogFinalFocus
}) {
  let inputEl: HTMLInputElement | undefined

  const session = createDialogSession(() => props.open)
  return (
    <Modal
      open={props.open}
      title="全局速查与大海捞针"
      closeLabel="关闭全局速查"
      className="dd-spotlight-dialog"
      initialFocus={() => inputEl}
      finalFocus={props.finalFocus}
      onDismiss={props.onDismiss}
    >
      <Show when={session()} keyed>
        <SpotlightBody
          active={props.open}
          setInputRef={el => { inputEl = el }}
          apple={props.apple}
          rooms={props.rooms}
          roomMap={props.roomMap}
          setup={props.setup}
          recentHighValue={props.recentHighValue}
          searchEngine={props.searchEngine}
          loadUidFootprint={props.loadUidFootprint}
          onFocusRoom={props.onFocusRoom}
          onOpenStudio={props.onOpenStudio}
          onInspectUid={props.onInspectUid}
          onToggleHighlightUid={props.onToggleHighlightUid}
          onDismiss={props.onDismiss}
        />
      </Show>
    </Modal>
  )
}

function SpotlightBody(props: {
  active: boolean
  setInputRef: (el: HTMLInputElement) => void
  apple: boolean
  rooms: readonly Room[]
  roomMap: ReadonlyMap<string, RoomLabel>
  setup: DanmakuSetup
  recentHighValue: readonly DDEvent[]
  searchEngine: (params: { q?: string; limit?: number; signal?: AbortSignal }) => Promise<DDSearchResponse>
  loadUidFootprint: (uid: string, signal?: AbortSignal) => Promise<DDUidFootprint | undefined>
  onFocusRoom: (roomId: string) => void
  onOpenStudio: (biliRoomId: string, anchor?: { at: number; seq: number }) => void
  onInspectUid: (uid: string, preferredBiliRoomId?: string) => void
  onToggleHighlightUid: (uid: string) => void
  onDismiss: () => void
}) {
  const [query, setQuery] = createSignal('')
  const [activeIndex, setActiveIndex] = createSignal(0)
  const [searching, setSearching] = createSignal(false)
  const [searchHits, setSearchHits] = createSignal<DDEvent[]>([])
  const [totalMatched, setTotalMatched] = createSignal(0)
  const [uidPreview, setUidPreview] = createSignal<DDUidFootprint | undefined>(undefined)
  const [copiedUid, setCopiedUid] = createSignal('')

  const keys = createMemo(() => shortcutLabels(props.apple))
  const parsed = createMemo(() => parseSpotlightQuery(query()))

  const matchedRooms = createMemo(() => {
    const raw = query().trim().toLowerCase()
    if (!raw) return props.rooms.slice(0, 6)
    return props.rooms.filter(room =>
      room.name.toLowerCase().includes(raw)
      || (room.bili?.id.includes(raw) ?? false)
      || (room.bili?.title.toLowerCase().includes(raw) ?? false),
    ).slice(0, 6)
  })

  createEffect(
    () => props.active ? query().trim() : undefined,
    q => {
      if (q === undefined) return
      setActiveIndex(0)
      if (!q) {
        setSearchHits([])
        setTotalMatched(0)
        setUidPreview(undefined)
        setSearching(false)
        return
      }
      const controller = new AbortController()
      setSearching(true)
      const currentParsed = parseSpotlightQuery(q)

      const timer = window.setTimeout(() => {
        const tasks: Promise<void>[] = [
          props.searchEngine({ q, limit: 50, signal: controller.signal }).then(res => {
            if (controller.signal.aborted) return
            setSearchHits(res.items)
            setTotalMatched(res.totalMatched)
          }).catch(() => {
            if (!controller.signal.aborted) {
              setSearchHits([])
              setTotalMatched(0)
            }
          }),
        ]
        if (currentParsed.uid) {
          tasks.push(
            props.loadUidFootprint(currentParsed.uid, controller.signal).then(fp => {
              if (!controller.signal.aborted) setUidPreview(fp)
            }).catch(() => {
              if (!controller.signal.aborted) setUidPreview(undefined)
            }),
          )
        } else {
          setUidPreview(undefined)
        }
        void Promise.all(tasks).finally(() => {
          if (!controller.signal.aborted) setSearching(false)
        })
      }, 60)

      return () => {
        window.clearTimeout(timer)
        controller.abort()
      }
    },
  )

  const displayedEvents = createMemo(() =>
    query().trim() ? searchHits() : props.recentHighValue.slice(0, 24),
  )

  const items = createMemo<SpotlightActionItem[]>(() => {
    const out: SpotlightActionItem[] = []
    const uid = parsed().uid
    if (uid) {
      out.push({ key: `uid:${uid}`, kind: 'uid', uid, footprint: uidPreview() })
    }
    for (const room of matchedRooms()) {
      out.push({ key: `room:${room.id}`, kind: 'room', room, biliId: room.bili?.id })
    }
    for (const ev of displayedEvents()) {
      out.push({ key: `ev:${ev.seq}`, kind: 'event', event: ev })
    }
    return out
  })

  function activateItem(item: SpotlightActionItem | undefined, inspectSender = false) {
    if (!item) return
    if (item.kind === 'room') {
      if (inspectSender && item.biliId) {
        props.onOpenStudio(item.biliId)
      } else {
        props.onFocusRoom(item.room.id)
      }
      props.onDismiss()
      return
    }
    if (item.kind === 'uid') {
      const preferredRoom = item.footprint?.rooms[0]?.roomId
      props.onInspectUid(item.uid, preferredRoom)
      props.onDismiss()
      return
    }
    if (inspectSender && item.event.senderUid) {
      props.onInspectUid(item.event.senderUid, item.event.roomId)
      props.onDismiss()
      return
    }
    props.onOpenStudio(item.event.roomId, { at: item.event.occurredAt, seq: item.event.seq })
    props.onDismiss()
  }

  function handleKeyDown(event: KeyboardEvent) {
    const list = items()
    if (!list.length) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(prev => (prev + 1) % list.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(prev => (prev - 1 + list.length) % list.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const current = list[Math.min(activeIndex(), list.length - 1)]
      activateItem(current, event.shiftKey)
    }
  }

  async function copyUidInline(uid: string, event: MouseEvent) {
    event.stopPropagation()
    if (await copyText(uid)) {
      setCopiedUid(uid)
      window.setTimeout(() => setCopiedUid(prev => (prev === uid ? '' : prev)), 1400)
    }
  }

  return (
    <div class="dd-spotlight-body" data-testid="dd-spotlight-body" onKeyDown={handleKeyDown}>
      <div class="dd-spotlight-input-row">
        <Search size={15} aria-hidden="true" />
        <input
          ref={el => props.setInputRef(el)}
          value={query()}
          placeholder="搜弹幕关键词、B站 UID (如 3829104 / uid:xxx)、金额 (¥>=100) 或直播间…"
          aria-label="全局速查输入框"
          data-testid="dd-spotlight-input"
          onInput={event => setQuery(event.currentTarget.value)}
        />
        <kbd class="dd-spotlight-kbd">{keys().spotlight}</kbd>
      </div>

      <div class="dd-spotlight-presets" role="group" aria-label="快捷筛选语法">
        <For each={quickPresets}>
          {preset => (
            <button
              type="button"
              class={['dd-preset-chip', { 'is-active': query().trim() === preset.query }]}
              onClick={() => setQuery(prev => (prev.trim() === preset.query ? '' : preset.query))}
            >
              {preset.label}
            </button>
          )}
        </For>
        <Show when={props.setup.highlightUids.length > 0}>
          <button
            type="button"
            class="dd-preset-chip is-watched"
            onClick={() => setQuery(`uid:${props.setup.highlightUids[0]}`)}
          >
            <Star size={10} filled aria-hidden="true" />盯防 UID ({props.setup.highlightUids.length})
          </button>
        </Show>
      </div>

      <div class="dd-spotlight-results" role="listbox" aria-label="速查匹配结果" data-testid="dd-spotlight-results">
        <Show
          when={items().length > 0}
          fallback={(
            <div class="dd-spotlight-empty" role="status">
              {searching() ? '正在检索会话索引…' : '没有匹配的直播间、UID 或弹幕事件。'}
            </div>
          )}
        >
          <For each={items()}>
            {(item, idx) => {
              const selected = createMemo(() => idx() === activeIndex())
              return (
                <div
                  role="option"
                  aria-selected={selected() ? 'true' : 'false'}
                  class={['dd-spotlight-item', `is-${item.kind}`, { 'is-selected': selected() }]}
                  data-testid={`spotlight-item-${item.kind}`}
                  onMouseEnter={() => setActiveIndex(idx())}
                  onClick={() => activateItem(item, false)}
                >
                  <Show when={item.kind === 'uid' ? item : undefined}>
                    {uidItem => {
                      const watched = () => props.setup.highlightUids.includes(uidItem().uid)
                      const full = () => !watched() && props.setup.highlightUids.length >= maxHighlightUids
                      return (
                        <div class="spotlight-uid-row">
                          <div class="spotlight-uid-main">
                            <span class="dd-tier-pill is-tier-B">
                              <User size={11} aria-hidden="true" />UID 画像
                            </span>
                            <strong>{uidItem().footprint?.names[0] ?? `B站用户 ${uidItem().uid}`}</strong>
                            <code>UID {uidItem().uid}</code>
                            <Show when={uidItem().footprint}>
                              {fp => (
                                <span class="spotlight-uid-stats">
                                  跨 {fp().rooms.length} 房 · {formatRmb(fp().totalAmountRmb)} · 弹幕 {fp().totalDanmakuCount} 条
                                </span>
                              )}
                            </Show>
                          </div>
                          <div class="spotlight-row-actions">
                            <button
                              type="button"
                              class="danmaku-inline-btn"
                              onClick={event => void copyUidInline(uidItem().uid, event)}
                            >
                              <Show when={copiedUid() === uidItem().uid} fallback={<Copy size={10} aria-hidden="true" />}>
                                <Check size={10} aria-hidden="true" />
                              </Show>
                              <span>{copiedUid() === uidItem().uid ? '已复制' : '复制 UID'}</span>
                            </button>
                            <button
                              type="button"
                              class={['danmaku-inline-btn', { 'is-active': watched() }]}
                              disabled={full()}
                              title={full() ? highlightLimitNotice : undefined}
                              onClick={event => {
                                event.stopPropagation()
                                props.onToggleHighlightUid(uidItem().uid)
                              }}
                            >
                              <Star size={10} filled={watched()} aria-hidden="true" />
                              <span>{watched() ? '已盯防' : full() ? '名单已满' : '盯防'}</span>
                            </button>
                          </div>
                        </div>
                      )
                    }}
                  </Show>

                  <Show when={item.kind === 'room' ? item : undefined}>
                    {roomItem => (
                      <div class="spotlight-room-row">
                        <div class="spotlight-room-main">
                          <Radio size={13} aria-hidden="true" />
                          <strong>{roomItem().room.name}</strong>
                          <Show when={roomItem().room.bili?.title}>
                            {title => <span class="spotlight-room-title">{title()}</span>}
                          </Show>
                        </div>
                        <div class="spotlight-row-actions">
                          <span class="spotlight-hint-tag">切焦点 ↵</span>
                          <Show when={roomItem().biliId}>
                            {biliId => (
                              <button
                                type="button"
                                class="danmaku-inline-btn"
                                onClick={event => {
                                  event.stopPropagation()
                                  props.onOpenStudio(biliId())
                                  props.onDismiss()
                                }}
                              >
                                进工坊
                              </button>
                            )}
                          </Show>
                        </div>
                      </div>
                    )}
                  </Show>

                  <Show when={item.kind === 'event' ? item.event : undefined}>
                    {ev => {
                      const room = createMemo(() => props.roomMap.get(ev().roomId))
                      return (
                        <div class={`spotlight-event-row is-tier-${ev().tier}`}>
                          <div class="spotlight-event-main">
                            <span class="spotlight-event-room dd-room-label" style={{ '--dd-room-color': room()?.color }}>
                              {room()?.name ?? `房 ${ev().roomId}`}
                            </span>
                            <span class={`dd-tier-pill is-tier-${ev().tier}`}>
                              {eventAmountLabel(ev()) ?? ddEventKindLabels[ev().kind]}
                            </span>
                            <Show when={ev().sender}>
                              {sender => <strong class="spotlight-event-sender">{sender()}</strong>}
                            </Show>
                            <span class="spotlight-event-text">
                              <DanmakuEventBody event={ev()} settings={setupForRoom(props.setup, ev().roomId)} />
                            </span>
                          </div>
                          <div class="spotlight-row-actions">
                            <Show when={ev().senderUid}>
                              {uid => (
                                <button
                                  type="button"
                                  class="danmaku-inline-btn"
                                  title={`查看 UID ${uid()} 跨房轨迹`}
                                  onClick={event => {
                                    event.stopPropagation()
                                    props.onInspectUid(uid(), ev().roomId)
                                    props.onDismiss()
                                  }}
                                >
                                  UID {uid()}
                                </button>
                              )}
                            </Show>
                            <time datetime={new Date(ev().occurredAt).toISOString()}>
                              {clockFormat.format(ev().occurredAt)}
                            </time>
                            <span class="spotlight-hint-tag">±30s ↵</span>
                          </div>
                        </div>
                      )
                    }}
                  </Show>
                </div>
              )
            }}
          </For>
        </Show>
      </div>

      <div class="dd-spotlight-footer">
        <span>
          {query().trim()
            ? (searching() ? '检索中…' : `共命中 ${totalMatched()} 条会话事件`)
            : `最近跨房高能账本（${props.recentHighValue.length} 条）`}
        </span>
        <span class="dd-spotlight-shortcuts">
          <kbd>↑↓</kbd> 选择 · <kbd>Enter</kbd> 跳转/回溯±30s · <kbd>Shift+Enter</kbd> 查人员画像 · <kbd>Esc</kbd> 关闭
        </span>
      </div>
    </div>
  )
}

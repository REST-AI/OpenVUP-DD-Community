import { createEffect, createMemo, For, Show } from 'solid-js'
import type { RoomLabel } from './danmaku-setup.ts'
import { shortcutLabels, type DDRoomPulse } from './dd-events.ts'
import { ArrowLeft, Bookmark, ExternalLink, Search } from './icons.tsx'
import type { Room } from './RoomTile.tsx'
import type { DvrSourceSession } from './studio-clipper-model.ts'
import { eventAmountLabel } from './studio-inspector-model.ts'

export function StudioInlineRoomStrip(props: {
  apple: boolean
  activeRoom: Room
  rooms: readonly Room[]
  roomMap: ReadonlyMap<string, RoomLabel>
  pulsesByRoom: Readonly<Record<string, DDRoomPulse>>
  dvrSourcesById?: ReadonlyMap<string, DvrSourceSession>
  pendingCountBySource?: Readonly<Record<string, number>>
  onSelectRoom: (roomId: string) => void
}) {
  const keys = createMemo(() => shortcutLabels(props.apple))

  let strip: HTMLDivElement | undefined
  createEffect(() => props.activeRoom.id, () => {
    if (!strip) return
    const list = strip
    const reveal = () => {
      const selected = list.querySelector<HTMLElement>('[aria-selected="true"]')
      if (!selected) return
      selected.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    }
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    reveal()
    return () => observer.disconnect()
  })

  return (
    <div
      class="studio-inline-strip"
      role="region"
      aria-label="单房工坊房间切换"
      data-testid="studio-topbar"
    >
      <div ref={el => { strip = el }} class="studio-room-strip" role="tablist" aria-label="工坊直播间快速切换">
        <For each={props.rooms} keyed={room => room.id}>
          {room => {
            const isCurrent = createMemo(() => room().id === props.activeRoom.id)
            const biliId = createMemo(() => room().bili?.id)
            const label = createMemo(() => (biliId() ? props.roomMap.get(biliId()!) : undefined))
            const pulse = createMemo(() => (biliId() ? props.pulsesByRoom[biliId()!] : undefined))
            const dvrSession = createMemo(() => {
              const map = props.dvrSourcesById
              if (!map) return undefined
              return map.get(room().id)
                ?? (biliId() ? map.get(`bili:${biliId()}`) : map.get(`name:${room().name}`))
            })
            const bufferLabel = createMemo(() => {
              const s = dvrSession()
              if (!s) return ''
              const seconds = Math.floor((s.liveEdgeMs - s.bufferStartMs) / 1000)
              return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm'
            })
            const pendingCount = createMemo(() => {
              const counts = props.pendingCountBySource
              if (!counts) return 0
              return counts[room().id] ?? (biliId() ? counts[`bili:${biliId()}`] : 0) ?? 0
            })
            return (
              <button
                type="button"
                role="tab"
                aria-selected={isCurrent() ? 'true' : 'false'}
                class={[
                  'studio-room-pill',
                  { 'is-active': isCurrent() },
                  pulse() ? `has-pulse-${pulse()!.event.tier}` : '',
                ]}
                data-testid="studio-room-pill"
                onClick={() => props.onSelectRoom(room().id)}
              >
                <i
                  class="studio-room-dot"
                  style={{ background: label()?.color ?? 'var(--accent)' }}
                  aria-hidden="true"
                />
                <span>{room().name}</span>
                <Show when={dvrSession()}>
                  <span class="studio-pill-dvr" title={`DVR 缓冲约 ${bufferLabel()}`}>
                    {bufferLabel()}
                  </span>
                </Show>
                <Show when={pendingCount() > 0}>
                  <span class="studio-pill-cue-badge" title={`${pendingCount()} 条待处理快切焦点`}>
                    {pendingCount()}
                  </span>
                </Show>
                <Show when={pulse()}>
                  {p => (
                    <em class={`studio-pill-alert is-tier-${p().event.tier}`}>
                      {eventAmountLabel(p().event) ?? '★'}
                    </em>
                  )}
                </Show>
              </button>
            )
          }}
        </For>
      </div>
      <span class="studio-switch-hint" aria-hidden="true">
        <kbd>{keys().studioPrev}</kbd>
        <kbd>{keys().studioNext}</kbd>
      </span>
    </div>
  )
}

export function StudioTopBar(props: {
  apple: boolean
  activeRoom: Room
  rooms: readonly Room[]
  roomMap: ReadonlyMap<string, RoomLabel>
  pulsesByRoom: Readonly<Record<string, DDRoomPulse>>
  markerCount: number
  onSelectRoom: (roomId: string) => void
  onCreateMarker: () => void
  onOpenSpotlight: (opener?: HTMLElement | null) => void
  onExitStudio: () => void
  secondaryMachineHref?: string
}) {
  const keys = createMemo(() => shortcutLabels(props.apple))

  return (
    <div class="studio-topbar" role="region" aria-label="单房工坊导航栏" data-testid="studio-topbar">
      <div class="studio-topbar-left">
        <button
          type="button"
          class="quiet-button compact-btn studio-exit-btn"
          data-testid="studio-exit-btn"
          title="退回多画面巡航墙（Esc，播放不中断）"
          onClick={() => props.onExitStudio()}
        >
          <ArrowLeft size={13} aria-hidden="true" />
          <span>观看墙</span>
          <kbd>Esc</kbd>
        </button>

        <span class="studio-mode-tag">单房工坊</span>

        <div class="studio-room-strip" role="tablist" aria-label="工坊直播间快速切换">
          <For each={props.rooms} keyed={room => room.id}>
            {room => {
              const isCurrent = createMemo(() => room().id === props.activeRoom.id)
              const biliId = createMemo(() => room().bili?.id)
              const label = createMemo(() => (biliId() ? props.roomMap.get(biliId()!) : undefined))
              const pulse = createMemo(() => (biliId() ? props.pulsesByRoom[biliId()!] : undefined))
              return (
                <button
                  type="button"
                  role="tab"
                  aria-selected={isCurrent() ? 'true' : 'false'}
                  class={[
                    'studio-room-pill',
                    { 'is-active': isCurrent() },
                    pulse() ? `has-pulse-${pulse()!.event.tier}` : '',
                  ]}
                  data-testid="studio-room-pill"
                  onClick={() => props.onSelectRoom(room().id)}
                >
                  <i
                    class="studio-room-dot"
                    style={{ background: label()?.color ?? 'var(--accent)' }}
                    aria-hidden="true"
                  />
                  <span>{room().name}</span>
                  <Show when={pulse()}>
                    {p => (
                      <em class={`studio-pill-alert is-tier-${p().event.tier}`}>
                        {eventAmountLabel(p().event) ?? '★'}
                      </em>
                    )}
                  </Show>
                </button>
              )
            }}
          </For>
        </div>
      </div>

      <div class="studio-topbar-actions">
        <span class="studio-switch-hint" aria-hidden="true">
          切房 <kbd>{keys().studioPrev}</kbd><kbd>{keys().studioNext}</kbd>
        </span>
        <button
          type="button"
          class="quiet-button compact-btn"
          data-testid="studio-marker-btn"
          title={`在当前直播间记下高光时间锚点（${keys().marker} / ${keys().markerAlt}）`}
          onClick={() => props.onCreateMarker()}
        >
          <Bookmark size={12} filled={props.markerCount > 0} aria-hidden="true" />
          <span>高光打点</span>
          <Show when={props.markerCount > 0}>
            <em class="studio-count-chip">{props.markerCount}</em>
          </Show>
          <kbd>{keys().marker}</kbd>
        </button>
        <button
          type="button"
          class="quiet-button compact-btn"
          onClick={event => props.onOpenSpotlight(event.currentTarget)}
        >
          <Search size={12} aria-hidden="true" />
          <span>大海捞针</span>
          <kbd>{keys().spotlight}</kbd>
        </button>
        <Show when={props.secondaryMachineHref}>
          {href => (
            <a
              class="quiet-button compact-btn studio-subscreen-link"
              href={href()}
              target="_blank"
              rel="noopener"
              title="在新标签页或副屏打开三栏 DD 弹幕事件机"
              data-testid="studio-open-subscreen-link"
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>副屏事件机</span>
            </a>
          )}
        </Show>
      </div>
    </div>
  )
}

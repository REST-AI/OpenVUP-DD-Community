import { createMemo, For, Show } from 'solid-js'
import { Toggle } from '@ui-sdk/solid/toggle'
import { RoomRetry } from '../RoomRetry.tsx'
import { connectionSummary, roomLabel } from '../live-feed-store.ts'
import { createSolidFeedState } from './feed.ts'
import {
  ordinaryMessageCount,
  WALL_RENDERER,
  type DanmakuWallRoomsProps,
  type DanmakuWallStatusProps,
} from './types.ts'

export function DanmakuWallStatus(props: DanmakuWallStatusProps) {
  const { feed, states, reconnecting } = createSolidFeedState(() => props.store)
  const status = createMemo(() => props.active
    ? connectionSummary(props.rooms.map(room => room.id), states())
    : `0 / ${props.rooms.length} 路已连接`)
  const heard = createMemo(() =>
    props.rooms.filter(room => !!feed().counts[room.id]).length,
  )
  const messageCount = createMemo(() => ordinaryMessageCount(feed().counts))

  return (
    <p data-renderer={WALL_RENDERER}>
      {reconnecting() && props.active ? '正在重连 · ' : ''}
      {status()} · {heard()} 路收到弹幕 · {messageCount()} 条
    </p>
  )
}

export function DanmakuWallRooms(props: DanmakuWallRoomsProps) {
  const { feed, states } = createSolidFeedState(() => props.store)

  return (
    <aside
      class="danmaku-rooms"
      aria-label="弹幕来源"
      data-agent-hidden=""
      data-renderer={WALL_RENDERER}
    >
      <h2>来源房间</h2>
      <Show when={props.rooms.length === 0}>
        <p>接入房间后可按来源筛选。</p>
      </Show>
      <ul>
        <For each={props.rooms} keyed={room => room.id}>
          {room => {
            const status = createMemo(() =>
              props.active ? states()[room().id]?.phase ?? 'connecting' : undefined,
            )
            const pressed = createMemo(() => props.filter === room().id)
            const color = createMemo(() => props.roomMap.get(room().id)?.color)
            const title = createMemo(() => states()[room().id]?.reason ?? room().title)
            const count = createMemo(() => feed().counts[room().id] ?? 0)
            return (
              <li>
                <Toggle
                  pressed={pressed()}
                  onPressedChange={nextPressed => props.onFilterChange(nextPressed ? room().id : undefined)}
                  title={title()}
                >
                  <i style={{ background: color() }} />
                  <span>
                    <strong>{room().name}</strong>
                    <small>{status() ? roomLabel(states()[room().id]) : '已停止'}</small>
                  </span>
                  <span class="danmaku-count">{count()}</span>
                </Toggle>
                <RoomRetry state={props.active ? states()[room().id] : undefined} name={room().name} />
              </li>
            )
          }}
        </For>
      </ul>
    </aside>
  )
}

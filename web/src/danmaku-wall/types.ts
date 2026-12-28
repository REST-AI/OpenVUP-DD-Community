import type { LiveFeedStore } from '../live-feed-store.ts'
import type { LiveGift, LiveMessage, LiveRoom } from '../live-danmaku.ts'
import type { DanmakuSetup, RoomLabel } from '../danmaku-setup.ts'

export const WALL_RENDERER = 'solid' as const
export type WallRenderer = typeof WALL_RENDERER

export type MergedTimelineRow = {
  message: LiveMessage
  count: number
  senders: string[]
}

export type TimelineEntry = MergedTimelineRow | LiveGift

export function isTimelineGift(entry: TimelineEntry): entry is LiveGift {
  return 'giftName' in entry
}

export function timelineEntryKey(entry: TimelineEntry): string {
  return isTimelineGift(entry) ? `gift:${entry.id}` : `dm:${entry.message.id}`
}

export type DanmakuWallStatusProps = {
  store: LiveFeedStore
  rooms: LiveRoom[]
  active: boolean
}

export type DanmakuWallTimelineProps = {
  store: LiveFeedStore
  roomMap: ReadonlyMap<string, RoomLabel>
  filter?: string
  active: boolean
  singleRoomId?: string
  showOrigin: boolean
  source: DanmakuSetup['source']
  showSender: boolean
  showMedal: boolean
  guardColors: boolean
  highlightUids: readonly string[]
  merge: boolean
  onSelectRoom: (roomId: string) => void
}

export type DanmakuWallFlowProps = {
  store: LiveFeedStore
  streamVersion: number
  roomMap: ReadonlyMap<string, RoomLabel>
  filter?: string
  paused: boolean
  settings: DanmakuSetup
  skipRequest: number
}

export type DanmakuWallRoomsProps = {
  store: LiveFeedStore
  rooms: LiveRoom[]
  roomMap: ReadonlyMap<string, RoomLabel>
  active: boolean
  filter?: string
  onFilterChange: (roomId: string | undefined) => void
}

export type DanmakuWallGiftsProps = {
  highlightUids: readonly string[]
  store: LiveFeedStore
  roomMap: ReadonlyMap<string, RoomLabel>
  filter?: string
  active: boolean
  showOrigin: boolean
  source: DanmakuSetup['source']
  showSender: boolean
  onSelectRoom: (roomId: string) => void
}

export const timelineClock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

export function ordinaryMessageCount(counts: Readonly<Record<string, number>>): number {
  let total = 0
  for (const count of Object.values(counts)) total += count
  return total
}

export function timelineEmptyText(active: boolean, filter?: string): string {
  if (active) return filter ? '这个房间暂未收到弹幕。' : '等待房间里的新弹幕。'
  return filter ? '这个房间没有已接收的弹幕。' : '接入直播间后，弹幕会汇入这里。'
}

export function giftsEmptyText(active: boolean, filter?: string): string {
  if (active) return filter ? '这个房间暂未收到礼物。' : '等待房间里的礼物动态。'
  return filter ? '这个房间没有已接收的礼物。' : '接入直播间后，礼物会显示在这里。'
}

export function superChatEmptyText(active: boolean, filter?: string, historyCount = 0): string {
  if (historyCount > 0) return '当前没有展示中的醒目留言，可在历史中回看。'
  if (active) return filter ? '这个房间暂未收到醒目留言。' : '等待房间里的醒目留言。'
  return filter ? '这个房间没有已接收的醒目留言。' : '接入直播间后，醒目留言会展示在这里。'
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export function stabilizeMergedRows(
  rows: MergedTimelineRow[],
  previous: ReadonlyMap<string, MergedTimelineRow>,
): { rows: MergedTimelineRow[]; byId: Map<string, MergedTimelineRow> } {
  const byId = new Map<string, MergedTimelineRow>()
  const stabilized = rows.map(row => {
    const existing = previous.get(row.message.id)
    const chosen = existing
      && existing.message === row.message
      && existing.count === row.count
      && sameStringArray(existing.senders, row.senders)
      ? existing
      : row
    byId.set(chosen.message.id, chosen)
    return chosen
  })
  return { rows: stabilized, byId }
}

export function interleaveTimelineEntries(
  danmakuRows: readonly MergedTimelineRow[],
  gifts: readonly LiveGift[],
): readonly TimelineEntry[] {
  if (gifts.length === 0) return danmakuRows
  if (danmakuRows.length === 0) return gifts
  const out: TimelineEntry[] = []
  let i = 0
  let j = 0
  while (i < danmakuRows.length && j < gifts.length) {
    if (gifts[j].occurredAt >= danmakuRows[i].message.occurredAt) {
      out.push(gifts[j++])
    } else {
      out.push(danmakuRows[i++])
    }
  }
  while (i < danmakuRows.length) out.push(danmakuRows[i++])
  while (j < gifts.length) out.push(gifts[j++])
  return out
}

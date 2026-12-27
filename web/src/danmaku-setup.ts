import { danmakuBodyColor } from './danmaku-body-color.ts'
import type { RoomAudioContent } from './focus-audio.ts'
import { biliUidPattern, isRoomHostDanmaku, maxLiveRooms, roomIdPattern, type LiveMessage, type LiveRoom } from './live-danmaku.ts'

export const fonts = {
  sans: 'system-ui, sans-serif',
  rounded: 'ui-rounded, system-ui, sans-serif',
  serif: 'ui-serif, Georgia, serif',
  mono: 'ui-monospace, monospace',
  heiti: '"SimHei", "Heiti SC", "PingFang SC", sans-serif',
  songti: '"SimSun", "Songti SC", "Noto Serif CJK SC", serif',
  nsimsun: '"NSimSun", "SimSun", "Songti SC", serif',
  fangsong: '"FangSong", "STFangsong", "Songti SC", serif',
  yahei: '"Microsoft YaHei", "PingFang SC", sans-serif',
  yaheiLight: '"Microsoft YaHei Light", "Microsoft YaHei", "PingFang SC", sans-serif',
  notoLight: '"Noto Sans SC", "Noto Sans CJK SC", "PingFang SC", sans-serif',
  noto: '"Noto Sans SC", "Noto Sans CJK SC", "PingFang SC", sans-serif',
} as const
export type Font = keyof typeof fonts
export type RoomStyle = { color: string; font: Font }
export const minDanmakuSize = 1
export const maxDanmakuSize = 34
export const areas = [100, 75, 50, 25, 10] as const
export const densities = { normal: '正常', more: '较多', overlap: '重叠' } as const
export const outlines = { ink: '重墨', stroke: '描边', shadow: '45° 投影' } as const

export type DanmakuPresentation = {
  size: number; speed: number; opacity: number; area: typeof areas[number]; density: keyof typeof densities
  scaleWithScreen: boolean; font: Font | 'room'; bold: boolean; outline: keyof typeof outlines
  showSender: boolean; showMedal: boolean; superChatInline: boolean; merge: boolean; skip: number
  guardColors: boolean
}
export type DanmakuSetup = DanmakuPresentation & {
  highlightUids: string[]
  source: 'header' | 'color'; overlay: boolean; crossPane: boolean; rooms: string[]; watched: Record<string, string>
  autoJoin: string[]; autoJoinReviewed: boolean; quickJoinFollowOnly: boolean
  collaborationGroups: string[][]
  roomAudioContent: Record<string, RoomAudioContent>
  styles: Record<string, RoomStyle>; roomOverrides: Record<string, Partial<DanmakuPresentation>>
}
export type RoomLabel = LiveRoom & RoomStyle
export const defaultSetup: DanmakuSetup = {
  highlightUids: [],
  size: 18, speed: 105, opacity: 100, area: 100, density: 'normal', scaleWithScreen: false, font: 'room', bold: false,
  outline: 'stroke', showSender: false, showMedal: false, superChatInline: false, merge: true, skip: 20, guardColors: false,
  source: 'header', overlay: true, crossPane: true, rooms: [], watched: {}, autoJoin: [], autoJoinReviewed: false, quickJoinFollowOnly: false,
  collaborationGroups: [], roomAudioContent: {}, styles: {}, roomOverrides: {},
}
export const roomSwatches = ['#c4acff','#aff1bd','#ffd08a','#98e8f2','#feb1cd','#abc8ff','#ecf8a7','#f4b3ff',
  '#a4ffeb','#ffc3b0','#c0c3ff','#e9db9d','#96d3c4','#f8b8fb','#baf2cd','#ffcba6']
const fontOptions: Font[] = ['sans', 'rounded', 'serif', 'mono']
const rgb = /^#[0-9a-f]{6}$/i

export function roomLabels(rooms: LiveRoom[], styles: DanmakuSetup['styles']) {
  const used = new Set(rooms.flatMap(room => styles[room.id] ? [styles[room.id].color] : []))
  return new Map<string, RoomLabel>(rooms.map((room, index) => {
    const saved = styles[room.id]
    // Keep automatic palettes stable when another room saves a custom color.
    const preferred = roomSwatches[index % roomSwatches.length]
    const color = saved?.color ?? (!used.has(preferred) ? preferred : roomSwatches.find(candidate => !used.has(candidate)) ?? preferred)
    used.add(color)
    return [room.id, { ...room, color, font: saved?.font ?? fontOptions[index % fontOptions.length] }]
  }))
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function parsePresentation(input: Record<string, unknown>): Partial<DanmakuPresentation> {
  const integer = (key: string, minimum: number, maximum: number) => {
    const number = input[key]
    return typeof number === 'number' && Number.isFinite(number) ? Math.max(minimum, Math.min(maximum, Math.round(number))) : undefined
  }
  const boolean = (key: string) => typeof input[key] === 'boolean' ? input[key] : undefined
  function choice<T extends object>(options: T, key: string) {
    const value = input[key]
    return typeof value === 'string' && Object.hasOwn(options, value) ? value as keyof T : undefined
  }
  const area = areas.find(area => area === input.area)
  const fields = {
    size: integer('size', minDanmakuSize, maxDanmakuSize), speed: integer('speed', 45, 200), opacity: integer('opacity', 0, 100), area,
    density: choice(densities, 'density'), outline: choice(outlines, 'outline'),
    font: input.font === 'room' ? 'room' as const : choice(fonts, 'font'),
    showSender: boolean('showSender'), showMedal: boolean('showMedal'), superChatInline: boolean('superChatInline'),
    bold: boolean('bold'), scaleWithScreen: boolean('scaleWithScreen'), merge: boolean('merge'), skip: integer('skip', 1, 100),
    guardColors: boolean('guardColors'),
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

export function setupForRoom(setup: DanmakuSetup, roomId: string | undefined): DanmakuSetup {
  const override = roomId && setup.roomOverrides[roomId]
  return override ? { ...setup, ...override } : setup
}

export type DanmakuIdentitySettings = Pick<DanmakuPresentation, 'showMedal' | 'guardColors'>

export function presentationPatch(
  setup: DanmakuSetup, roomId: string | undefined, patch: Partial<DanmakuPresentation>,
): Partial<DanmakuSetup> {
  if (!roomId) return patch
  return { roomOverrides: {
    ...setup.roomOverrides,
    [roomId]: { ...setup.roomOverrides[roomId], ...patch },
  } }
}

export const maxHighlightUids = 1024
export const highlightLimitNotice = `高亮名单最多同步 ${maxHighlightUids} 人，请减少后再添加。`

// Older versions could save oversized lists. Read them intact and allow
// removing entries, but never grow or silently truncate them on a write.
export function canReplaceHighlightUids(previous: readonly string[], next: readonly string[]) {
  if (next.length <= maxHighlightUids) return true
  if (next.length >= previous.length) return next.join(',') === previous.join(',')
  const existing = new Set(previous)
  return next.every(uid => existing.has(uid))
}

export function normalizeHighlightUids(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const uids: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!biliUidPattern.test(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    uids.push(trimmed)
  }
  return uids
}

export function parseHighlightUidInput(input: string): { uids: string[]; invalid: string[] } {
  const tokens = input.split(/[\s,，;；]+/).filter(Boolean)
  const uids: string[] = []
  const seen = new Set<string>()
  const invalid: string[] = []
  const seenInvalid = new Set<string>()
  for (const token of tokens) {
    if (biliUidPattern.test(token)) {
      if (!seen.has(token)) {
        seen.add(token)
        uids.push(token)
      }
    } else if (!seenInvalid.has(token)) {
      seenInvalid.add(token)
      invalid.push(token)
    }
  }
  return { uids, invalid }
}

export function isHighlightedDanmaku(
  message: Pick<LiveMessage, 'amount' | 'senderUid'>,
  highlightUids?: ReadonlySet<string> | readonly string[],
): boolean {
  if (message.amount !== undefined || !message.senderUid || !highlightUids) return false
  return 'has' in highlightUids ? highlightUids.has(message.senderUid) : highlightUids.includes(message.senderUid)
}

export function parseSetup(value: unknown): DanmakuSetup {
  const input = record(value)
  const ids = (value: unknown, limit: number) => Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === 'string' && roomIdPattern.test(id)))].slice(0, limit) : []
  const rooms = ids(input.rooms, maxLiveRooms)
  const roomAudioContent: DanmakuSetup['roomAudioContent'] = {}
  for (const [id, kind] of Object.entries(record(input.roomAudioContent))) {
    if (Object.keys(roomAudioContent).length >= 64) break
    if (roomIdPattern.test(id) && (kind === 'chat' || kind === 'singing' || kind === 'other')) roomAudioContent[id] = kind
  }
  const collaborationGroups: string[][] = []
  const grouped = new Set<string>()
  if (Array.isArray(input.collaborationGroups)) {
    for (const value of input.collaborationGroups.slice(0, maxLiveRooms)) {
      const members = ids(value, maxLiveRooms).filter(id => !grouped.has(id))
      if (members.length < 2) continue
      collaborationGroups.push(members)
      for (const id of members) grouped.add(id)
    }
  }
  const watched: Record<string, string> = {}
  for (const [id, name] of Object.entries(record(input.watched)).filter(([id]) => roomIdPattern.test(id)).slice(0, maxLiveRooms)) {
    if (typeof name === 'string') watched[id] = name.trim().slice(0, 48) || '关注的主播'
  }
  const styles: Record<string, RoomStyle> = {}
  const savedStyles = record(input.styles)
  const styleIds = new Set([...rooms, ...Object.keys(savedStyles).filter(id => roomIdPattern.test(id))])
  for (const id of styleIds) {
    if (Object.keys(styles).length >= 64) break
    const style = savedStyles[id]
    const { color, font } = record(style)
    if (typeof color === 'string' && rgb.test(color) && typeof font === 'string' && Object.hasOwn(fonts, font)) styles[id] = { color, font: font as Font }
  }
  const roomOverrides: DanmakuSetup['roomOverrides'] = {}
  const savedOverrides = record(input.roomOverrides)
  for (const id of new Set([...rooms, ...Object.keys(savedOverrides).filter(id => roomIdPattern.test(id))])) {
    if (Object.keys(roomOverrides).length >= 64) break
    const appearance = parsePresentation(record(savedOverrides[id]))
    if (Object.keys(appearance).length) roomOverrides[id] = appearance
  }
  return {
    ...defaultSetup, ...parsePresentation(input), source: input.source === 'color' ? 'color' : 'header',
    highlightUids: normalizeHighlightUids(input.highlightUids),
    overlay: input.overlay !== false, crossPane: input.crossPane !== false,
    rooms, watched, styles, roomOverrides, collaborationGroups, roomAudioContent,
    autoJoin: ids(input.autoJoin, 5000), autoJoinReviewed: input.autoJoinReviewed === true,
    quickJoinFollowOnly: input.quickJoinFollowOnly === true,
  }
}

export const perRoomFields = ['roomOverrides', 'styles', 'watched', 'roomAudioContent'] as const
type PerRoomSettings = Pick<DanmakuSetup, typeof perRoomFields[number]>

// A slider produces a complete dictionary from this window's render. Replay
// only its changed leaves onto the latest settings, including explicit resets.
export function mergeRoomEdits(
  latest: DanmakuSetup, previous: PerRoomSettings, next: DanmakuSetup, fields: readonly string[],
): DanmakuSetup {
  const merged = { ...next }
  for (const key of perRoomFields) {
    if (!fields.includes(key)) continue
    const result: Record<string, unknown> = { ...latest[key] }
    for (const id of new Set([...Object.keys(previous[key]), ...Object.keys(next[key])])) {
      const before = previous[key][id]
      const after = next[key][id]
      if (before === after) continue
      if (key === 'roomOverrides' || key === 'styles') {
        const oldValues = record(before)
        const newValues = record(after)
        const changes = { ...record(result[id]) }
        for (const name of new Set([...Object.keys(oldValues), ...Object.keys(newValues)])) {
          if (oldValues[name] === newValues[name]) continue
          if (Object.hasOwn(newValues, name)) changes[name] = newValues[name]
          else delete changes[name]
        }
        if (Object.keys(changes).length) result[id] = changes
        else delete result[id]
      } else if (after === undefined) delete result[id]
      else result[id] = after
    }
    Object.assign(merged, { [key]: result })
  }
  return parseSetup(merged)
}

const mergeInterval = 2500
export const messageKey = (
  message: LiveMessage,
  guardColors = false,
  highlightUids?: ReadonlySet<string>,
  ownerUid?: string,
  showMedal = false,
) => {
  const uid = isHighlightedDanmaku(message, highlightUids) ? message.senderUid : ''
  const role = isRoomHostDanmaku(message, ownerUid) ? 'host' : 'viewer'
  const color = guardColors ? (danmakuBodyColor(message, true) ?? '') : ''
  const medal = showMedal && message.medal ? JSON.stringify([message.medal.name, message.medal.level]) : ''
  return `${message.roomId}\n${role}\n${uid}\n${color}\n${medal}\n${message.text}`
}

export function isWithinMergeWindow(first: LiveMessage, next: LiveMessage) {
  const elapsed = next.occurredAt - first.occurredAt
  return elapsed >= 0 && elapsed < mergeInterval
}

export function mergeMessages(
  messages: LiveMessage[],
  enabled: boolean,
  guardColors = false,
  highlightUids?: ReadonlySet<string>,
  rooms?: ReadonlyMap<string, Pick<LiveRoom, 'ownerUid'>>,
  showMedal = false,
) {
  const starts: number[] = []
  if (enabled) {
    const latest = new Map<string, number>()
    // Assign groups in feed order, the same order used for scrolling.
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      const key = messageKey(message, guardColors, highlightUids, rooms?.get(message.roomId)?.ownerUid, showMedal)
      const start = latest.get(key)
      if (start !== undefined && isWithinMergeWindow(messages[start], message)) {
        starts[index] = start
      } else {
        latest.set(key, index)
        starts[index] = index
      }
    }
  }

  // Keep each group's newest message, row position and sender order.
  const groups = new Map<number, { message: LiveMessage; count: number; senders: string[] }>()
  for (const [index, message] of messages.entries()) {
    const start = enabled ? starts[index] : index
    const group = groups.get(start)
    if (group) {
      group.count++
      if (message.sender && !group.senders.includes(message.sender) && group.senders.length < 6) group.senders.push(message.sender)
    } else {
      groups.set(start, { message, count: 1, senders: message.sender ? [message.sender] : [] })
    }
  }
  return [...groups.values()]
}

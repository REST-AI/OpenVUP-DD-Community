import { emoteUrl, roomIdPattern, type LiveMessage } from './live-danmaku.ts'

export type LibraryScene = 'chat' | 'song'
export type LibrarySource = LibraryScene | 'auto' | 'archive'
export type RoomHistory = Record<string, { messages: readonly LiveMessage[] }>
export type TextBanks = Record<string, string[]>

export const libraryPresets = {
  chat: ['{主播}，晚上好', '今天也辛苦啦'],
  song: ['{主播}唱得真好听', '好喜欢这首《{歌名}》', '{关键词}！', '{应援表情}'],
}

export const libraryTemplates: Record<LibraryScene, string[]> = {
  chat: [
    '{主播}晚上好，准时来报道啦',
    '今天状态真好，{关键词}',
    '哈哈哈哈这段太有意思了',
    '{主播}注意多喝水呀',
  ],
  song: [
    '{主播}唱《{歌名}》太好听啦',
    '{应援表情}',
    '{关键词}！副歌绝了',
    '这首《{歌名}》循环一百遍都不够',
  ],
}

export function buildTxtTemplate(scene: LibraryScene): string {
  return libraryTemplates[scene].join('\r\n') + '\r\n'
}

export function buildArchiveExample(roomId: string, host = '示例主播'): string {
  const safeRoomId = roomIdPattern.test(roomId) ? roomId : '1001'
  return JSON.stringify(
    {
      rooms: [{ id: safeRoomId, name: host }],
      events: [
        { roomId: safeRoomId, type: 'message', text: `${host}开播啦！` },
        { roomId: safeRoomId, type: 'message', text: '前排打卡，今天也准时来听' },
        { roomId: safeRoomId, type: 'message', text: '这首歌太好听啦' },
      ],
    },
    null,
    2,
  ) + '\n'
}

export function parseLibraryText(raw: string) {
  if (raw.includes('\0')) throw Error('请选择 UTF-8 或带 BOM 的 UTF-16 文本。')
  const lines = raw.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean)
  if (!lines.length) throw Error('文件里没有弹幕正文。')
  return lines
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function roomId(value: unknown) {
  const id = String(value)
  if (!roomIdPattern.test(id)) throw Error('存档里缺少有效的直播间号。')
  return id
}

// Review session exports and DD's multi-room replay export have different event envelopes.
export function parseLibraryArchive(value: unknown): TextBanks {
  if (!object(value) || !Array.isArray(value.events)) throw Error('请选择 Review 单场存档或 DD 多房回放 JSON。')
  const sessionId = object(value.session) ? roomId(value.session.roomId) : undefined
  const ids = sessionId ? [sessionId] : Array.isArray(value.rooms)
    ? value.rooms.map(room => roomId(object(room) && room.id)) : []
  if (!ids.length) throw Error('这个 JSON 没有房间信息。')
  const banks: TextBanks = Object.fromEntries(ids.map(id => ['room:' + id, []]))
  let count = 0
  for (const event of value.events) {
    if (!object(event)) continue
    if ((sessionId || event.type !== undefined) && event.type !== 'message') continue
    if (typeof event.text !== 'string' || !event.text.trim()) continue
    const id = roomId(event.roomId ?? sessionId)
    if (!banks['room:' + id] || (sessionId && id !== sessionId)) throw Error('弹幕房号和存档信息不一致。')
    banks['room:' + id].push(event.text)
    count++
  }
  if (!count) throw Error('存档里没有普通弹幕。')
  return banks
}

export function historyLines(messages: readonly LiveMessage[]) {
  return messages.filter(message => message.amount === undefined && message.text.trim()).reverse().map(message => {
    const sticker = message.emotes?.find(item => item.token === message.text)
    const url = sticker && emoteUrl(sticker.url)
    return url ? '[' + url + ']' : message.text
  })
}

export function archiveImage(line: string) {
  if ((line.startsWith('[https://') || line.startsWith('[/api/dd/live/emote-assets/')) && line.endsWith(']')) {
    return emoteUrl(line.slice(1, -1))
  }
}

type Variables = { 主播: string; 关键词: string; 歌名: string; 应援表情?: string }
export function fillTemplate(line: string, variables: Variables) {
  let missing = ''
  const text = line.replace(/\{(主播|关键词|歌名|应援表情)\}/g, (token, key: keyof Variables) => {
    const value = variables[key]?.trim() ?? ''
    if (!value && !missing) missing = key
    return value || token
  })
  return { text, missing }
}

export function resolveWheelLinesFromLibrary(params: {
  lines: readonly string[]
  archive: boolean
  variables: Variables
}): { lines: string[]; missingVars: string[]; skippedMissing: number; skippedImages: number } {
  const lines: string[] = []
  const missingSet = new Set<string>()
  let skippedMissing = 0
  let skippedImages = 0
  for (const raw of params.lines) {
    if (params.archive) {
      if (archiveImage(raw)) {
        skippedImages += 1
        continue
      }
      const trimmed = raw.trim()
      if (trimmed) lines.push(trimmed)
      continue
    }
    const filled = fillTemplate(raw, params.variables)
    if (filled.missing) {
      missingSet.add(filled.missing)
      skippedMissing += 1
      continue
    }
    const trimmed = filled.text.trim()
    if (trimmed) lines.push(trimmed)
  }
  return { lines, missingVars: [...missingSet], skippedMissing, skippedImages }
}

// A room-local cue for choosing a rehearsal list. Require two different remarks in 30 s.
export function recentSongCue(messages: readonly LiveMessage[], now: number) {
  const cues = new Set<string>()
  for (const message of messages) {
    const age = now - message.occurredAt
    if (age < 0 || age > 30_000 || message.amount !== undefined) continue
    const text = message.text.trim()
    if (/唱完了|唱完啦|唱完这首了|开始聊天了/.test(text)) break
    if (/好听|好聽|开唱了|開唱了|唱得真好|唱得好|唱得太好|副歌来了/.test(text)) cues.add(text)
    if (cues.size >= 2) return true
  }
  return false
}

function openLibrary(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('openvup-dd-support-library', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('banks')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function readBank(key: string): Promise<string[] | undefined> {
  const db = await openLibrary()
  try {
    return await new Promise<string[] | undefined>((resolve, reject) => {
      const request = db.transaction('banks').objectStore('banks').get(key)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally { db.close() }
}

export async function saveBanks(banks: TextBanks) {
  const db = await openLibrary()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('banks', 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
      for (const [key, lines] of Object.entries(banks)) tx.objectStore('banks').put(lines, key)
    })
  } finally { db.close() }
}

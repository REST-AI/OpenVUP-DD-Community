import type { IncomingMessage } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canReplaceHighlightUids, defaultSetup, mergeRoomEdits, normalizeHighlightUids, perRoomFields, parseSetup, type DanmakuSetup } from '../src/danmaku-setup.ts'

const accountUrl = 'https://openvup.app/api/account'
export const loginUrl = 'https://openvup.app/login/'
const tokenName = '__Secure-openvup.session_token='

export type Identity = { status: 200; user: { id: string; name: string } } | { status: 401 | 403 | 503 }

export async function session(cookie: string | undefined, request = fetch): Promise<Identity> {
  const token = cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(tokenName))
  if (!token || !/^[A-Za-z0-9%_.+~=/\-]{1,2048}$/.test(token.slice(tokenName.length))) return { status: 401 as const }
  try {
    const identity = await request(accountUrl, { headers: { Cookie: token }, redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (identity.status === 401 || identity.status === 403) return { status: identity.status }
    if (!identity.ok) return { status: 503 as const }
    const result = await identity.json()
    if (result === null) return { status: 401 as const }
    const user = result?.user
    if (typeof user?.id !== 'string' || !user.id || user.id.length > 128) return { status: 503 as const }
    return { status: 200 as const, user: { id: user.id, name: typeof user.name === 'string' ? user.name : '' } }
  } catch { return { status: 503 as const } }
}

const key = (id: string) => createHash('sha256').update(id).digest('hex')

export async function readAccountJson(directory: string, id: string): Promise<unknown> {
  try { return JSON.parse(await readFile(join(directory, key(id) + '.json'), 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function writeAccountJson(directory: string, id: string, value: unknown) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, key(id) + '.json')
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}

export async function readSetup(directory: string, id: string) {
  const value = await readAccountJson(directory, id)
  return value === undefined ? defaultSetup : parseSetup(value)
}

type SetupWrite = DanmakuSetup & { changedFields?: string[]; previousHighlightUids?: string[]; previousRooms?: DanmakuSetup }
export class SetupConflict extends Error {}
const setupWrites = new Map<string, Promise<DanmakuSetup>>()

export async function saveSetup(directory: string, id: string, input: SetupWrite) {
  // Serialize read/merge/rename for each account. A UID-only save must not
  // undo another window's room edits, even when both requests overlap.
  const owner = join(directory, key(id))
  const prior = setupWrites.get(owner)
  const task = (prior?.catch(() => {}) ?? Promise.resolve()).then(async () => {
    const stored = await readSetup(directory, id)
    const fields = input.changedFields
    const patch = fields ? Object.fromEntries(fields.map(field => [field, input[field as keyof DanmakuSetup]])) : input
    const proposed = parseSetup({ ...stored, ...patch })
    const next = fields && input.previousRooms
      ? mergeRoomEdits(stored, input.previousRooms, proposed, fields) : proposed
    if (!canReplaceHighlightUids(stored.highlightUids, next.highlightUids)
      || (input.previousHighlightUids && input.previousHighlightUids.join(',') !== stored.highlightUids.join(',')
        && next.highlightUids.join(',') !== stored.highlightUids.join(','))) {
      throw new SetupConflict('高亮名单已更新或超出上限，请核对后重试。')
    }
    await writeAccountJson(directory, id, next)
    return next
  })
  setupWrites.set(owner, task)
  try { return await task }
  finally { if (setupWrites.get(owner) === task) setupWrites.delete(owner) }
}

export async function incomingJson(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new Error('请求内容过长')
    chunks.push(Buffer.from(chunk))
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求格式无效')
  return value
}

export async function incomingSetup(request: IncomingMessage): Promise<SetupWrite> {
  // Keep room for the full setup (for older servers), the previous UID
  // list from a legacy 128 KiB file, and independently edited room settings.
  // The list limit is enforced against stored data, not the request size.
  const input = await incomingJson(request, 384 * 1024)
  const setup = parseSetup(input)
  // Legacy clients submit a complete setup without a field mask.
  const fields = input.changedFields
  if (fields === undefined) return setup
  if (!Array.isArray(fields) || !fields.length || fields.some(field =>
    typeof field !== 'string' || !Object.hasOwn(defaultSetup, field) || !Object.hasOwn(input, field))) {
    throw new Error('配置字段无效')
  }
  const before = input.previousRooms
  if (before !== undefined && (!before || typeof before !== 'object' || Array.isArray(before)
    || perRoomFields.some(key => fields.includes(key) && !Object.hasOwn(before, key)))) {
    throw new Error('缺少修改前的房间配置')
  }
  const previousRooms = before === undefined ? undefined : parseSetup(before)
  if (!fields.includes('highlightUids')) return { ...setup, changedFields: fields, previousRooms }
  if (!Array.isArray(input.highlightUids) || !Array.isArray(input.previousHighlightUids)) throw new Error('高亮名单无效')
  return { ...setup, changedFields: fields, previousRooms, previousHighlightUids: normalizeHighlightUids(input.previousHighlightUids) }
}

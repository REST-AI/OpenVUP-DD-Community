import type { IncomingMessage } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultSetup, parseSetup, type DanmakuSetup } from '../src/danmaku-setup.ts'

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

export function saveSetup(directory: string, id: string, setup: DanmakuSetup) {
  return writeAccountJson(directory, id, setup)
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

export async function incomingSetup(request: IncomingMessage) {
  return parseSetup(await incomingJson(request, 131_072))
}

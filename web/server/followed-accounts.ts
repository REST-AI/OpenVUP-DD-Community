import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readAccountJson, writeAccountJson } from './dd-account.ts'
import { readAnchor, type Anchor } from '../src/anchor-search.ts'

type Profile = {
  uid: string; name: string; bindingId: string; revision: number; syncedAt: number
  anchors: Anchor[]; autoJoin: string[]; autoJoinReviewed: boolean
}
type Accounts = { activeUid: string | null; profiles: Profile[] }
type Version = Pick<Profile, 'bindingId' | 'revision'>
const uidPattern = /^[1-9]\d{0,19}$/
const maxAnchors = 5000

export class FollowingError extends Error {
  readonly status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

function uidValue(value: unknown) {
  if (typeof value !== 'string' || !uidPattern.test(value)) throw new FollowingError(400, 'B 站账号无效')
  return value
}

function anchorsValue(value: unknown) {
  if (!Array.isArray(value) || value.length > maxAnchors) throw new FollowingError(400, '关注名单格式无效')
  const anchors = new Map<string, Anchor>()
  for (const entry of value) {
    const anchor = readAnchor(entry)
    if (!anchor) throw new FollowingError(400, '关注名单含无效房间')
    anchors.set(anchor.id, anchor)
  }
  return [...anchors.values()]
}

function versionValue(value: Record<string, unknown>): Version {
  const { bindingId, revision } = value
  if (typeof bindingId !== 'string' || !/^[a-f0-9-]{36}$/.test(bindingId)
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
    throw new FollowingError(400, '关注名单版本无效')
  }
  return { bindingId, revision }
}

function view(accounts: Accounts) {
  return {
    activeUid: accounts.activeUid,
    profiles: accounts.profiles.map(({ uid, name, bindingId, revision, syncedAt }) => ({ uid, name, bindingId, revision, syncedAt })),
    active: accounts.profiles.find(profile => profile.uid === accounts.activeUid) ?? null,
  }
}

export function createFollowedAccounts(setupDirectory: string) {
  const directory = join(setupDirectory, 'following-accounts')
  const writing = new Map<string, Promise<unknown>>()
  const recent = new Map<string, Promise<Accounts>>()

  function remember(owner: string, state: Promise<Accounts>) {
    recent.delete(owner)
    recent.set(owner, state)
    if (recent.size > 16) recent.delete(recent.keys().next().value!)
    return state
  }

  function read(owner: string): Promise<Accounts> {
    const cached = recent.get(owner)
    if (cached) return remember(owner, cached)
    const loading = readAccountJson(directory, owner).then(state => {
      if (state === undefined) return { activeUid: null, profiles: [] }
      if (!state || typeof state !== 'object' || !Array.isArray((state as Accounts).profiles)) throw new Error('Invalid following store')
      return state as Accounts
    }).catch(error => {
      if (recent.get(owner) === loading) recent.delete(owner)
      throw error
    })
    return remember(owner, loading)
  }

  async function mutate(owner: string, change: (state: Accounts) => void) {
    const previous = writing.get(owner)
    const task = (previous?.catch(() => {}) ?? Promise.resolve()).then(async () => {
      const accounts = structuredClone(await read(owner))
      change(accounts)
      await writeAccountJson(directory, owner, accounts)
      remember(owner, Promise.resolve(accounts))
      return view(accounts)
    })
    writing.set(owner, task)
    try { return await task }
    finally { if (writing.get(owner) === task) writing.delete(owner) }
  }

  function matching(accounts: Accounts, uid: string, expected: Version) {
    const profile = accounts.profiles.find(value => value.uid === uid)
    if (!profile || profile.bindingId !== expected.bindingId || profile.revision !== expected.revision) {
      throw new FollowingError(409, '关注名单已更新或解绑，请读取最新状态')
    }
    return profile
  }

  return {
    async get(owner: string) { return view(await read(owner)) },
    bind(owner: string, value: Record<string, unknown>) {
      const uid = uidValue(value.uid)
      const name = typeof value.name === 'string' ? value.name.trim().slice(0, 64) : ''
      if (!name) throw new FollowingError(400, 'B 站账号名称无效')
      const anchors = anchorsValue(value.anchors)
      return mutate(owner, accounts => {
        if (accounts.profiles.some(profile => profile.uid === uid)) throw new FollowingError(409, '这个 B 站账号已绑定')
        if (!accounts.profiles.length) accounts.activeUid = uid
        accounts.profiles.push({ uid, name, bindingId: randomUUID(), revision: 1, syncedAt: Date.now(),
          anchors, autoJoin: [], autoJoinReviewed: false })
      })
    },
    select(owner: string, value: Record<string, unknown>) {
      const uid = uidValue(value.uid)
      return mutate(owner, accounts => {
        if (!accounts.profiles.some(profile => profile.uid === uid)) throw new FollowingError(404, '没有这个 B 站绑定')
        accounts.activeUid = uid
      })
    },
    refresh(owner: string, id: string, value: Record<string, unknown>) {
      const uid = uidValue(id)
      const expected = versionValue(value)
      const anchors = anchorsValue(value.anchors)
      const ids = new Set(anchors.map(anchor => anchor.id))
      return mutate(owner, accounts => {
        const profile = matching(accounts, uid, expected)
        profile.anchors = anchors
        profile.autoJoin = profile.autoJoin.filter(id => ids.has(id))
        profile.revision++
        profile.syncedAt = Date.now()
      })
    },
    configureAutoJoin(owner: string, id: string, value: Record<string, unknown>) {
      const uid = uidValue(id)
      const expected = versionValue(value)
      const roomIds = value.roomIds
      if (!Array.isArray(roomIds) || roomIds.length > maxAnchors || roomIds.some(room => typeof room !== 'string')) {
        throw new FollowingError(400, '自动加入名单无效')
      }
      return mutate(owner, accounts => {
        const profile = matching(accounts, uid, expected)
        const ids = new Set(profile.anchors.map(anchor => anchor.id))
        if (roomIds.some(id => !ids.has(id))) throw new FollowingError(400, '自动加入名单只能包含已关注的房间')
        profile.autoJoin = [...new Set<string>(roomIds)]
        profile.autoJoinReviewed = true
        profile.revision++
      })
    },
    unlink(owner: string, id: string, value: Record<string, unknown>) {
      const uid = uidValue(id)
      const expected = versionValue(value)
      return mutate(owner, accounts => {
        matching(accounts, uid, expected)
        accounts.profiles = accounts.profiles.filter(profile => profile.uid !== uid)
        if (accounts.activeUid === uid) accounts.activeUid = null
      })
    },
  }
}

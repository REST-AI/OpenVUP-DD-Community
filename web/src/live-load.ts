import type { Anchor } from './anchor-search.ts'
import { maxLiveRooms, type LiveChannel } from './live-danmaku.ts'

export type QuickJoinFollowStatus =
  | 'loading'
  | 'ready'
  | 'bridge-missing'
  | 'permission'
  | 'signed-out'
  | 'error'

export type QuickJoinFollowings = {
  status: QuickJoinFollowStatus
  anchors: readonly Anchor[]
}

export type QuickJoinOptions = {
  followings: QuickJoinFollowings | undefined
  followOnly: boolean
  limit?: number
  readChannels: (ids?: string[]) => Promise<LiveChannel[]>
  readPublicIds: () => Promise<string[]>
}

export function isLiveChannel(channel: LiveChannel | undefined): channel is LiveChannel {
  if (!channel || !channel.id) return false
  if (channel.live === true) return true
  if (channel.live === false) return false
  return Boolean(channel.playback)
}

// The service can omit failed lookups. Only a positive offline result should
// remove a saved ID. Desktop can still obtain a signed URL for an unknown row.
export function planSavedRooms(ids: readonly string[], channels: readonly LiveChannel[], canProbe: boolean) {
  const byId = new Map(channels.map(channel => [channel.id, channel]))
  const savedIds = ids.filter(id => byId.get(id)?.live !== false)
  const rooms = savedIds.flatMap(id => {
    const channel = byId.get(id)
    return channel && (canProbe || isLiveChannel(channel)) ? [channel] : []
  })
  return { savedIds, rooms }
}

/**
 * Extract all deduplicated followed room IDs (including offline ones) and
 * ordered probe batches of non-offline (`live === true` or `live === null`)
 * followed room IDs, preserving the original followings list order.
 */
export function planFollowCandidateBatches(
  followed: readonly Anchor[],
  batchSize = maxLiveRooms,
): { allFollowIds: Set<string>; batches: string[][] } {
  const size = Math.max(1, Math.floor(batchSize))
  const allFollowIds = new Set<string>()
  const candidates: string[] = []

  for (const anchor of followed) {
    if (!anchor.id || allFollowIds.has(anchor.id)) continue
    allFollowIds.add(anchor.id)
    if (anchor.live !== false) candidates.push(anchor.id)
  }

  const batches: string[][] = []
  for (let i = 0; i < candidates.length; i += size) {
    batches.push(candidates.slice(i, i + size))
  }
  return { allFollowIds, batches }
}

function unavailableFollowOnlyMessage(status: QuickJoinFollowStatus | undefined): string {
  switch (status) {
    case 'signed-out':
      return '请先登录 B 站账号并同步关注列表，再使用仅接入关注。'
    case 'permission':
      return '尚未授权读取关注列表，无法仅接入关注直播间。'
    case 'bridge-missing':
      return '未检测到关注列表同步扩展，无法仅接入关注直播间。'
    case 'error':
      return '关注列表暂不可用，请稍后重试或同步关注列表。'
    default:
      return '当前没有可用的关注列表，无法仅接入关注直播间。'
  }
}

/**
 * Resolve rooms for "接入 16 路直播" (quick join):
 * 1. Never silently fall back to public rooms while followings are still loading.
 * 2. Probe followed anchors (`live === true` or `live === null`) in original followings
 *    order in up-to-`limit` batches, preserving original order even if responses are
 *    out of order, and filtering out offline rows.
 * 3. Only if still short of `limit` and `!followOnly`, fetch public live rooms in
 *    backend directory popularity order and deduplicate against all followed anchors.
 * 4. Return partial usable results on upstream failure when any live rooms were resolved.
 */
export async function resolveQuickJoinChannels(options: QuickJoinOptions): Promise<LiveChannel[]> {
  const limit = Math.max(1, options.limit ?? maxLiveRooms)
  const { followings, followOnly, readChannels } = options

  if (followings?.status === 'loading') {
    throw new Error('关注列表正在加载中，请稍候再试。')
  }

  const anchors = followings?.anchors ?? []
  const hasFollowList = anchors.length > 0

  if (followOnly && !hasFollowList) {
    if (followings?.status === 'ready') {
      throw new Error('关注列表为空，没有可接入的关注直播间。')
    }
    throw new Error(unavailableFollowOnlyMessage(followings?.status))
  }

  if (!hasFollowList) {
    const rooms = (await readChannels()).filter(isLiveChannel).slice(0, limit)
    if (rooms.length === 0) throw new Error('没有查到可接入的直播间。')
    return rooms
  }

  const { allFollowIds, batches } = planFollowCandidateBatches(anchors, limit)
  const selected: LiveChannel[] = []
  const selectedIds = new Set<string>()
  let primaryError: unknown

  async function appendInOrder(ids: string[]) {
    const channels = await readChannels(ids)
    const byId = new Map(channels.map(channel => [channel.id, channel]))
    for (const id of ids) {
      if (selected.length >= limit) break
      const channel = byId.get(id)
      if (!isLiveChannel(channel) || selectedIds.has(channel.id)) continue
      selectedIds.add(channel.id)
      selected.push(channel)
    }
  }

  for (const batchIds of batches) {
    if (selected.length >= limit) break
    try {
      await appendInOrder(batchIds)
    } catch (error) {
      primaryError ??= error
    }
  }

  if (selected.length < limit && !followOnly && !primaryError) {
    try {
      const publicIds = [...new Set(await options.readPublicIds())].filter(id => !allFollowIds.has(id))
      for (let offset = 0; offset < publicIds.length && selected.length < limit;) {
        const batch = publicIds.slice(offset, offset + limit - selected.length)
        offset += batch.length
        await appendInOrder(batch)
      }
    } catch (error) {
      primaryError = error
    }
  }

  if (selected.length > 0) return selected
  if (primaryError instanceof Error) throw primaryError
  if (primaryError) throw new Error('无法读取 B 站直播间，请稍后再试。')
  if (followOnly) throw new Error('关注的直播间当前均未开播。')
  throw new Error('没有查到可接入的直播间。')
}

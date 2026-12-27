import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Anchor } from '../src/anchor-search.ts'
import { defaultSetup, parseSetup } from '../src/danmaku-setup.ts'
import type { LiveChannel } from '../src/live-danmaku.ts'
import {
  planFollowCandidateBatches,
  planSavedRooms,
  resolveQuickJoinChannels,
} from '../src/live-load.ts'

const anchor = (id: string, live: boolean | null): Anchor => ({
  id,
  name: `主播${id}`,
  title: '',
  live,
  popularity: null,
})

const channel = (id: string, live: boolean | null, playback?: string): LiveChannel => ({
  id,
  name: `主播${id}`,
  title: '',
  live,
  playback,
})

test('startup prunes only confirmed offline IDs and preserves saved order across partial responses', () => {
  const ids = ['101', '102', '103', '104', '105']
  const response = [
    channel('105', true), channel('104', null), channel('102', false, 'stale'),
    channel('101', true, 'playing'), channel('999', true, 'extra'),
  ]
  assert.deepEqual(planSavedRooms(ids, response, false), {
    savedIds: ['101', '103', '104', '105'], rooms: [response[3], response[0]],
  })
  assert.deepEqual(planSavedRooms(ids, response, true).rooms, [response[3], response[1], response[0]])
  assert.deepEqual(planSavedRooms(['102'], response, true), { savedIds: [], rooms: [] })
})

test('planFollowCandidateBatches preserves original order of live and unknown-status follows, skips offline, and batches by limit', () => {
  const followed = [
    anchor('101', false),
    anchor('102', null),
    anchor('103', true),
    anchor('102', true),
    anchor('104', null),
    anchor('105', true),
    anchor('106', false),
  ]
  const { allFollowIds, batches } = planFollowCandidateBatches(followed, 2)
  assert.deepEqual([...allFollowIds], ['101', '102', '103', '104', '105', '106'])
  assert.deepEqual(batches, [['102', '103'], ['104', '105']])
})

test('resolveQuickJoinChannels preserves original followings order even when backend responds out of order, probes unknown-status follows, and skips public when full', async () => {
  const followed = [
    anchor('101', false),
    anchor('102', null),
    anchor('103', true),
    anchor('104', null),
    anchor('105', true),
    anchor('106', true),
  ]
  const calls: (string[] | undefined)[] = []
  const result = await resolveQuickJoinChannels({
    followings: { status: 'ready', anchors: followed },
    followOnly: false,
    limit: 3,
    readPublicIds: async () => { assert.fail('public should not be called') },
    readChannels: async ids => {
      calls.push(ids)
      if (!ids) throw new Error('public should not be called')
      if (ids[0] === '102') {
        // Out of order response; 104 is offline
        return [
          channel('104', false),
          channel('103', true, 'https://example.test/103.m3u8'),
          channel('102', true, 'https://example.test/102.m3u8'),
        ]
      }
      // Second batch fills the remaining slot
      return [
        channel('106', true, 'https://example.test/106.m3u8'),
        channel('105', true, 'https://example.test/105.m3u8'),
      ]
    },
  })

  assert.deepEqual(calls, [['102', '103', '104'], ['105', '106']])
  assert.deepEqual(result.map(c => c.id), ['102', '103', '105'])
})

test('resolveQuickJoinChannels fetches public only after follows are short and deduplicates public against all follows including offline', async () => {
  const followed = [
    anchor('101', false),
    anchor('102', true),
    anchor('103', null),
  ]
  const calls: (string[] | undefined)[] = []
  const result = await resolveQuickJoinChannels({
    followings: { status: 'ready', anchors: followed },
    followOnly: false,
    limit: 3,
    readPublicIds: async () => {
      calls.push(undefined)
      return ['101', '103', '201', '202', '202', '203', '204']
    },
    readChannels: async ids => {
      calls.push(ids)
      if (ids?.[0] === '102') return [channel('103', false), channel('102', true)]
      if (ids?.[0] === '201') return [channel('202', true), channel('201', false)]
      return [channel('203', true)]
    },
  })

  assert.deepEqual(calls, [['102', '103'], undefined, ['201', '202'], ['203']])
  assert.deepEqual(result.map(c => c.id), ['102', '202', '203'])
})

test('resolveQuickJoinChannels keeps the direct public path without a follow list', async () => {
  const result = await resolveQuickJoinChannels({
    followings: { status: 'signed-out', anchors: [] },
    followOnly: false,
    limit: 2,
    readPublicIds: async () => { assert.fail('no followed rooms to exclude') },
    readChannels: async ids => {
      assert.equal(ids, undefined)
      return [channel('201', false), channel('202', true), channel('203', true), channel('204', true)]
    },
  })
  assert.deepEqual(result.map(item => item.id), ['202', '203'])
})

test('resolveQuickJoinChannels never silently falls back to public while followings are loading', async () => {
  let called = false
  await assert.rejects(
    resolveQuickJoinChannels({
      followings: { status: 'loading', anchors: [] },
      followOnly: false,
      limit: 16,
      readPublicIds: async () => { assert.fail('public should not be called') },
      readChannels: async () => {
        called = true
        return [channel('201', true)]
      },
    }),
    /加载中/,
  )
  assert.equal(called, false)
})

test('resolveQuickJoinChannels in follow-only mode never fetches public and explains unavailable/empty/no-live states', async () => {
  let publicCalled = false
  const readPublicIds = async () => { publicCalled = true; return ['201'] }
  const readChannels = async (ids?: string[]) => (ids ?? []).map(id => channel(id, false))

  await assert.rejects(
    resolveQuickJoinChannels({
      followings: { status: 'signed-out', anchors: [] },
      followOnly: true,
      readChannels,
      readPublicIds,
    }),
    /登录/,
  )
  await assert.rejects(
    resolveQuickJoinChannels({
      followings: { status: 'permission', anchors: [] },
      followOnly: true,
      readChannels,
      readPublicIds,
    }),
    /授权/,
  )
  await assert.rejects(
    resolveQuickJoinChannels({
      followings: { status: 'ready', anchors: [] },
      followOnly: true,
      readChannels,
      readPublicIds,
    }),
    /为空/,
  )
  await assert.rejects(
    resolveQuickJoinChannels({
      followings: { status: 'ready', anchors: [anchor('101', true)] },
      followOnly: true,
      readChannels,
      readPublicIds,
    }),
    /均未开播/,
  )
  assert.equal(publicCalled, false)
})

test('resolveQuickJoinChannels returns partial usable results when a later batch or public fill fails', async () => {
  const followed = [
    anchor('101', true),
    anchor('102', true),
    anchor('103', true),
    anchor('104', true),
  ]
  const result = await resolveQuickJoinChannels({
    followings: { status: 'ready', anchors: followed },
    followOnly: false,
    limit: 2,
    readPublicIds: async () => { assert.fail('do not fill when follow status is uncertain') },
    readChannels: async ids => {
      if (ids && ids[0] === '101') {
        return [channel('101', true, 'https://example.test/101.m3u8'), channel('102', false)]
      }
      throw new Error('upstream 502')
    },
  })
  assert.deepEqual(result.map(c => c.id), ['101'])
})

test('parseSetup defaults quickJoinFollowOnly to false and persists true without affecting autoJoin', () => {
  assert.equal(defaultSetup.quickJoinFollowOnly, false)
  assert.equal(parseSetup({}).quickJoinFollowOnly, false)
  const parsed = parseSetup({ quickJoinFollowOnly: true, autoJoin: ['9001'] })
  assert.equal(parsed.quickJoinFollowOnly, true)
  assert.deepEqual(parsed.autoJoin, ['9001'])
})

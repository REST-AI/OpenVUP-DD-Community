import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rankAnchors, readAnchor, type Anchor } from '../src/anchor-search.ts'
import { createAnchorSearch, parseBilibiliAnchors } from '../server/anchor-search.ts'
import { createRollingPopularity } from '../server/rolling-popularity.ts'

const anchor = (id: string, name: string, popularity: number | null, live = true): Anchor => ({
  id, name, title: '', live, popularity,
})

test('prioritizes followed matches, ranks similar matches by popularity and deduplicates rooms', () => {
  const followed = [anchor('10', '枝堇 Sumire', null), anchor('11', '不相关', 100_000)]
  const publicResults = [anchor('13', '枝堇二号', 240), anchor('10', '枝堇Sumire', 140), anchor('12', '枝堇一号', 17_000)]
  assert.deepEqual(rankAnchors('枝堇', followed, publicResults).map(({ id, followed, popularity }) => [id, followed, popularity]), [
    ['10', true, 140], ['12', false, 17_000], ['13', false, 240],
  ])
  assert.equal(rankAnchors('Ｓｕｍｉｒｅ', followed, [])[0]?.id, '10')
  assert.equal(rankAnchors('枝Smi', followed, [])[0]?.id, '10')
  assert.equal(rankAnchors('Sumrie', followed, [])[0]?.id, '10')
})

test('keeps offline anchors and uses live room popularity rather than follower count', () => {
  const users = [
    { roomid: 11, uname: '<em class="keyword">枝堇</em>Sumire', live_status: 1, attentions: 999_999 },
    { roomid: 12, uname: '未开播', live_status: 0, attentions: 999_999 },
    { roomid: 0, uname: '普通用户', live_status: 0 },
  ]
  const result = parseBilibiliAnchors(users, [{ roomid: 11, uname: '枝堇Sumire', live_status: 1, title: '聊天 &amp; 直播', online: 88 }])
  assert.deepEqual(result, [
    { id: '11', name: '枝堇Sumire', live: true, title: '聊天 & 直播', popularity: 88 },
    anchor('12', '未开播', null, false),
  ])
})

test('shares in-flight and cached searches by normalized keyword and page', async () => {
  let reads = 0
  let now = 0
  const search = createAnchorSearch(async () => {
    reads++
    return { anchors: [anchor('11', '皮特174', 125)], hasMore: true }
  }, () => now)
  const results = await Promise.all([search('皮特１７４', 1), search('皮特174', 1)])
  assert.equal(reads, 1)
  assert.deepEqual(results[0], results[1])
  assert.equal((await search('皮特174', 1)).anchors[0]?.id, '11')
  await search('皮特174', 2)
  assert.equal(reads, 2)
  now = 120_000
  await search('皮特174', 1)
  assert.equal(reads, 3)
})

test('reports a 10-second rolling popularity peak and does not reuse expired values from a cached search', async () => {
  let now = 0
  const peak = createRollingPopularity(() => now)
  peak.record('101', true, 200)
  now = 5_000
  peak.record('101', true, 80)
  peak.record('101', null, null)
  assert.equal(peak.peak('101'), 200)
  now = 10_000
  assert.equal(peak.peak('101'), 80)
  peak.record('101', false, null)
  assert.equal(peak.peak('101'), null)

  let calls = 0
  const search = createAnchorSearch(async () => {
    calls++
    return { anchors: [anchor('101', '测试主播', 200)], hasMore: false }
  }, () => now)
  assert.equal((await search('测试', 1)).anchors[0].popularity, 200)
  now += 10_000
  assert.equal((await search('测试', 1)).anchors[0].popularity, null)
  assert.equal(calls, 1)
})

test('uses published live listings when guest search has missing matches', async () => {
  let catalogReads = 0
  const search = createAnchorSearch(async () => ({ anchors: [], hasMore: false }), Date.now, async () => {
    catalogReads++
    return { anchors: [anchor('101', '测试主播', null), anchor('102', '无关主播', null)], hasMore: false }
  })
  assert.deepEqual((await search('测试', 1)).anchors.map(value => value.id), ['101'])
  assert.deepEqual((await search('无关', 1)).anchors.map(value => value.id), ['102'])
  assert.deepEqual((await search('测试', 2)).anchors, [])
  assert.equal(catalogReads, 1)
})

test('readAnchor sanitizes Bilibili avatar URLs and omits avatar key when absent or untrusted', () => {
  const valid = readAnchor({
    id: '101',
    name: '枝堇',
    title: '歌回',
    live: true,
    face: 'http://i0.hdslb.com/bfs/face/abc123.jpg',
  })
  assert.equal(valid?.avatar, 'https://i0.hdslb.com/bfs/face/abc123.jpg')

  const untrusted = readAnchor({
    id: '102',
    name: '测试',
    title: '',
    live: false,
    avatar: 'https://evil.example/face.png',
  })
  assert.equal('avatar' in (untrusted ?? {}), false)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DvrScheduler, parsePolicy, validPlayback } from '../server/dvr-scheduler.ts'
import { renewPlayback } from '../server/bilibili.ts'

test('studio, focus and secondary preempt only background seats; failed room releases its seat', () => {
  const s = new DvrScheduler()
  const ids = [
    '1713546334',
    '1713548468',
    '1741667419',
    '1967216004',
    '25034104',
    '27628019',
    '30655190',
    '31368686',
  ]
  const choose = (now = 0) => s.select(ids, () => true, 0, now)
  assert.deepEqual(choose(), ids.slice(0, 4))
  s.policy.priority = [ids[6], ids[2], ids[3], ids[6], '99']
  assert.deepEqual(choose(), [ids[6], ids[2], ids[3], ids[0]])
  for (let n = 0; n < 2; n++) s.report(ids[0], 'failed', 0)
  assert.ok(choose().includes(ids[0]))
  s.report(ids[0], 'failed', 0)
  assert.deepEqual(choose(), [ids[6], ids[2], ids[3], ids[1]])
  assert.ok(!choose(91000).includes(ids[0]))
  s.policy.priority.unshift(ids[0])
  assert.ok(!choose(89000).includes(ids[0]))
  assert.equal(choose(91000)[0], ids[0])
  s.report(ids[0], 'failed')
  s.report(ids[0], 'shared')
  s.report(ids[0], 'failed')
  assert.equal(choose()[0], ids[0])
})

test('budget and capacity are bounded, with fixed inputs reserved', () => {
  const s = new DvrScheduler()
  const ids = Array.from({ length: 32 }, (_, i) => String(i + 1))
  for (const maxSources of [4, 8, 16]) {
    s.policy = parsePolicy({ maxSources, budgetGiB: 16, priority: ['22'] })!
    const active = s.select(ids, (id) => id !== '1', 1)
    assert.equal(active.length, maxSources - 1)
    assert.equal(active[0], '22')
    assert.ok(!active.includes('1'))
  }
  for (const invalid of [
    { maxSources: 32 },
    { budgetGiB: 129 },
    { budgetGiB: 0 },
    { budgetGiB: 3.5 },
    { priority: ['foo'] },
  ]) {
    assert.equal(parsePolicy({ ...s.policy, ...invalid }), undefined)
  }
})

test('refresh uses account reader, rotates CDN and rejects external hosts or wrong rooms', async () => {
  const play = (room_id: number) => ({
    room_id,
    live_status: 1,
    playurl_info: {
      playurl: {
        stream: [
          {
            protocol_name: 'http_hls',
            format: [
              {
                format_name: 'fmp4',
                codec: [
                  {
                    codec_name: 'avc',
                    base_url: '/index.m3u8',
                    current_qn: 10000,
                    url_info: ['a.bilivideo.com', 'bilivideo.com.fake', 'b.bilivideo.com'].map((host) => ({
                      host: 'https://' + host,
                      extra: '?new',
                    })),
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  })
  assert.equal(
    await renewPlayback('42', 'a.bilivideo.com', async () => play(42)),
    'https://b.bilivideo.com/index.m3u8?new',
  )
  assert.equal(await renewPlayback('42', 'a.bilivideo.com', async () => play(43)), undefined)
  assert.ok(!validPlayback('https://evil.com/x'))
  assert.ok(!validPlayback('https://user@a.bilivideo.com/x'))
})

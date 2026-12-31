import assert from 'node:assert/strict'
import test from 'node:test'
import { hostProfile } from '../src/uid-profile.ts'
import { openRooms, readChannel } from '../server/bilibili.ts'

test('channel and directory retain the Bilibili room owner UID', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/getList?')) {
      return Response.json({ code: 0, data: { room_list: [{ list: [
        { roomid: 6, uid: '90071992547409931234', uname: '主播甲', status: true, online: 20 },
        { roomid: 7, uid: 0, uname: '未知归属', status: true, online: 10 },
      ] }] } })
    }
    const qn = new URL(url).searchParams.get('qn')
    return Response.json({ code: 0, data: {
      room_id: 6, live_status: 1, ...(qn === '10000' ? { uid: 123456 } : {}),
    } })
  })

  const directory = await openRooms(16)
  assert.deepEqual(directory.map(room => room.ownerUid), ['90071992547409931234', undefined])
  const channel = await readChannel({ id: '6', name: '主播甲', title: '直播标题' })
  assert.deepEqual(channel, { id: '6', name: '主播甲', title: '直播标题', live: true, ownerUid: '123456', ownerName: '' })
  // The input label had no owner UID. Keep it on the wall without attributing it to the new host.
  assert.equal(hostProfile(channel), undefined)
})

test('only verified distinct public HLS QNs become selectable when the upstream silently downgrades original', async t => {
  const requests: number[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const qn = Number(new URL(url).searchParams.get('qn'))
    requests.push(qn)
    const actual = qn === 400 ? 400 : 250
    return Response.json({ code: 0, data: { room_id: 6, live_status: 1, playurl_info: { playurl: {
      g_qn_desc: [{ qn: 250, desc: '超清' }, { qn: 400, desc: '蓝光' }, { qn: 10000, desc: '原画' }],
      stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{
        codec_name: 'avc', accept_qn: [10000,400,250,150], current_qn: actual, base_url: '/' + actual + '.m3u8',
        url_info: [{ host: 'https://wrong.example', extra: '' },{ host: 'https://cdn.bilivideo.cn', extra: '' }],
      }] }] }],
    } } } })
  })
  const room = { id:'6', name:'当前场', title:'当前标题' }
  const baseline = await readChannel(room)
  assert.deepEqual(requests, [10000])
  assert.equal(baseline.currentQn, 250)
  assert.equal(baseline.hasQualityChoices, true)
  const verified = await readChannel(room, true)
  assert.deepEqual(verified.qualityOptions, [
    { qn:250, label:'超清', url:'https://cdn.bilivideo.cn/250.m3u8' },
    { qn:400, label:'蓝光', url:'https://cdn.bilivideo.cn/400.m3u8' },
  ])
  assert.deepEqual(requests.sort((a,b) => a-b), [150,400,10000,10000])
})

test('original is the first playable quality and discovery still includes the lowest tier', async t => {
  const requests: number[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const qn = Number(new URL(url).searchParams.get('qn'))
    requests.push(qn)
    return Response.json({ code: 0, data: { room_id: 6, live_status: 1, playurl_info: { playurl: {
      qn_desc: [{ qn: 10000, desc: '原画' }, { qn: 150, desc: '高清' }],
      stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [{
        codec_name: 'avc', accept_qn: [10000, 150], current_qn: qn, base_url: '/' + qn + '.m3u8',
        url_info: [{ host: 'https://cdn.bilivideo.cn', extra: '' }],
      }] }] }],
    } } } })
  })
  const room = { id: '6', name: '当前场', title: '当前标题' }
  const channel = await readChannel(room, true)
  assert.deepEqual(requests, [10000, 150])
  assert.equal(channel.currentQn, 10000)
  assert.equal(channel.playback, 'https://cdn.bilivideo.cn/10000.m3u8')
  assert.deepEqual(channel.qualityOptions?.map(({ qn, label }) => [qn, label]), [[150, '高清'], [10000, '原画']])
})

test('prefers fMP4 at the same QN and keeps TS when only it matches the requested QN', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const requested = Number(new URL(url).searchParams.get('qn'))
    const variant = (format: string, qn: number) => ({
      format_name: format, codec: [{
        codec_name: 'avc', current_qn: qn, accept_qn: [10000, 400, 250],
        base_url: `/${format}/${qn}.m3u8`,
        url_info: [{ host: 'https://cdn.bilivideo.cn', extra: '?cdn=verified' }],
      }],
    })
    const format = [
      variant('ts', requested === 10000 ? 10000 : 400),
      variant('fmp4', requested === 10000 ? 10000 : 250),
    ]
    return Response.json({ code: 0, data: { room_id: 6, live_status: 1, playurl_info: { playurl: {
      stream: [{ protocol_name: 'http_hls', format }],
    } } } })
  })

  const channel = await readChannel({ id: '6', name: '当前场', title: '当前标题' }, true)
  assert.equal(channel.currentQn, 10000)
  assert.equal(channel.playback, 'https://cdn.bilivideo.cn/fmp4/10000.m3u8?cdn=verified')
  assert.deepEqual(channel.qualityOptions?.map(({ qn, url }) => [qn, new URL(url).pathname]), [
    [250, '/fmp4/250.m3u8'],
    [400, '/ts/400.m3u8'],
    [10000, '/fmp4/10000.m3u8'],
  ])
})

test('explicit room lookup uses canonical metadata for the streamer and live title', async t => {
  const paths: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const parsed = new URL(url)
    paths.push(parsed.pathname)
    if (parsed.pathname.endsWith('/getRoomBaseInfo')) {
      assert.equal(parsed.searchParams.get('room_ids'), '3')
      return Response.json({ code: 0, data: {
        by_room_ids: { '23058': { uname: '主播名', title: '房间标题' } },
      } })
    }
    return Response.json({ code: 0, data: { room_id: 23058, live_status: 1 } })
  })

  const channel = await readChannel({ id: '3', name: '', title: '' })
  assert.deepEqual(channel, { id: '23058', name: '主播名', title: '房间标题', live: true })
  assert.equal(paths.filter(path => path.endsWith('/getRoomBaseInfo')).length, 1)
  assert.equal(paths.some(path => path.endsWith('/get_anchor_in_room')), false)
})

test('room lookup retains the existing streamer fallback when title metadata is unavailable', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/getRoomBaseInfo')) return Response.json({ code: -1 }, { status: 503 })
    if (url.includes('/get_anchor_in_room')) return Response.json({ code: 0, data: { info: { uname: '保留主播名' } } })
    return Response.json({ code: 0, data: { room_id: 6, live_status: 1 } })
  })

  const channel = await readChannel({ id: '6', name: '', title: '' })
  assert.deepEqual(channel, { id: '6', name: '保留主播名', title: '', live: true })
})

test('recovery rotates only among advertised safe CDNs, using fresh signatures at the same quality', async () => {
  const channel = { id: '6', name: '观众', title: '直播' }
  const urls = ['https://untrusted.example', 'https://a.bilivideo.cn', 'https://b.bilivideo.com']
  const reader = async () => ({ room_id: 6, live_status: 1, playurl_info: { playurl: {
    stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'fmp4', codec: [{
      codec_name: 'avc', current_qn: 10000, base_url: '/live.m3u8',
      url_info: urls.map((host, i) => ({ host, extra: '?signature=' + i })),
    }] }] }],
  } } })
  const first = await readChannel(channel, false, reader)
  const next = await readChannel(channel, false, reader, { avoidHost: 'a.bilivideo.cn' })
  assert.equal(first.playback, 'https://a.bilivideo.cn/live.m3u8?signature=1')
  assert.equal(next.playback, 'https://b.bilivideo.com/live.m3u8?signature=2')
  assert.equal(next.currentQn, first.currentQn)
  urls.pop()
  assert.equal((await readChannel(channel, false, reader, { avoidHost: 'a.bilivideo.cn' })).playback, first.playback)
})

test('refresh requests the selected lower QN directly and keeps its new signed URL', async () => {
  const room = { id: '6', name: '直播间', title: '现场' }
  const result = await readChannel(room, false, async url => {
    const qn = Number(new URL(url).searchParams.get('qn'))
    return { room_id: 6, live_status: 1, playurl_info: { playurl: {
      stream: [{ protocol_name: 'http_hls', format: [{ format_name: 'ts', codec: [{
        codec_name: 'avc', current_qn: qn, base_url: '/' + qn + '.m3u8', accept_qn: [10000, 400],
        url_info: [{ host: 'https://new.bilivideo.com', extra: '?sig=fresh' }],
      }] }] }],
    } } }
  }, { qn: 400 })
  assert.equal(result.playback, 'https://new.bilivideo.com/400.m3u8?sig=fresh')
  assert.equal(result.hasQualityChoices, true)
})

test('at equal QN an alternate CDN may be in another format, but a lower tier cannot displace the requested one', async () => {
  const room = { id: '6', name: '主播甲', title: '现场' }
  const format = (format_name: string, host: string, current_qn = 10000) => ({
    format_name, codec: [{ codec_name: 'avc', current_qn, base_url: '/live.m3u8', url_info: [{ host }] }],
  })
  const stalled = format('fmp4', 'https://a.bilivideo.cn')
  const alternate = format('ts', 'https://b.bilivideo.cn')
  const lower = format('fmp4', 'https://c.bilivideo.cn', 400)
  for (const formats of [[stalled, alternate], [alternate, stalled], [stalled, lower]]) {
    const read = async () => ({ room_id: 6, live_status: 1, playurl_info: { playurl: {
      stream: [{ protocol_name: 'http_hls', format: formats }],
    } } })
    assert.equal((await readChannel(room, false, read)).playback, 'https://a.bilivideo.cn/live.m3u8')
    const next = await readChannel(room, false, read, { avoidHost: 'a.bilivideo.cn' })
    assert.equal(next.playback, formats.includes(lower) ? 'https://a.bilivideo.cn/live.m3u8' : 'https://b.bilivideo.cn/live.m3u8')
  }
})

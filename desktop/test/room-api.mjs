import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createAccountRoomApi } from '../room-api.mjs'
import { createLiveMiddleware } from '../../web/server/live-feed.ts'
import { backendHttp } from '../../web/test/backend-http.ts'
import { frame, subscribeRoom, UpstreamError } from '../../web/server/bilibili.ts'

test('room reads bound concurrency, coalesce URLs, allow individual cancellation and reject late account replies', async () => {
  const sent = []
  const life = new AbortController()
  const api = createAccountRoomApi(request => sent.push(request), 7, life.signal)
  const canceled = new AbortController()
  const first = api.read('room1', canceled.signal)
  const same = api.read('room1')
  const remaining = Array.from({length:15}, (_, i) => api.read('room' + (i+2)))
  await turn()
  const batch = sent[0]
  assert.deepEqual(batch.urls, Array.from({length:8}, (_,i) => 'room' + (i+1)))
  canceled.abort()
  await assert.rejects(first)
  api.accept({...batch, generation:8, results:[]})
  api.accept({...batch, results:batch.urls.map(url => ({data:url}))})
  assert.equal(await same, 'room1')
  await turn()
  api.accept({...sent[1], results:sent[1].urls.map(url => ({data:url}))})
  assert.deepEqual(await Promise.all(remaining), Array.from({length:15}, (_,i) => 'room' + (i+2)))
  const pending = api.read('old')
  await turn()
  const oldBatch = sent.at(-1)
  life.abort()
  await assert.rejects(pending)
  assert.deepEqual(sent.at(-1), {type:'cancel',id:oldBatch.id})
  api.accept({...oldBatch, results:[{data:'old'}]})
})

test('directory, search, activity, online state and room owner queries all use the selected reader', async t => {
  const seen = new Set(), lifetime = new AbortController()
  t.after(() => lifetime.abort())
  let activityReady
  const activity = new Promise(resolve => { activityReady = resolve })
  const result = {roomid:101,uid:'9007199254740993',uname:'测试',title:'测试',status:true,live_status:1}
  const api = async raw => {
    const endpoint = new URL(raw), name = endpoint.pathname.split('/').at(-1)
    seen.add(name)
    switch (name) {
      case 'getList': return {room_list:[{list:[result]}]}
      case 'type':
        assert.ok(!endpoint.searchParams.has('w_rid'))
        return {result:[result],numPages:1}
      case 'get_status_info_by_uids': activityReady(); return {'101':result}
      case 'room_init': return {live_status:1}
      case 'get_anchor_in_room': return {info:{uname:'测试',face:'https://i0.hdslb.com/bfs/face/test.jpg'}}
      case 'getRoomBaseInfo': return {by_room_ids:{'101':result}}
      case 'getRoomPlayInfo': return {room_id:101,uid:result.uid,live_status:0}
      default: throw Error('unexpected endpoint ' + name)
    }
  }
  const local = await backendHttp(t, createLiveMiddleware(undefined,{readApi:api, lifetime:lifetime.signal}))
  const fetchLocal = globalThis.fetch
  const anonymous = []
  t.mock.method(globalThis,'fetch', async url => { anonymous.push(String(url)); throw Error('unexpected guest read') })
  const get = async path => (await fetchLocal(local+path)).json()
  assert.equal((await get('directory')).rooms[0].ownerUid,result.uid)
  assert.equal((await get('channels?rooms=101')).rooms[0].ownerUid,result.uid)
  assert.equal((await get('statuses?rooms=101')).states['101'],true)
  assert.match((await get('avatars?rooms=101')).avatars['101'],/test.jpg$/)
  assert.equal((await get('search?q=测试')).anchors[0].id,'101')
  await Promise.race([activity, new Promise((_,reject) => {
    const timer = setTimeout(() => reject(Error('activity sampler missing')), 2000)
    t.after(() => clearTimeout(timer))
  })])
  assert.deepEqual([...seen].sort(),['getList','getRoomBaseInfo','getRoomPlayInfo','get_anchor_in_room','get_status_info_by_uids','room_init','type'].sort())
  assert.equal(anonymous.length,0)
})

test('after OP8 SC snapshots use the same account and canonical room; a closed socket cannot deliver late data', async t => {
  const guest = []
  t.mock.method(globalThis,'fetch', async url => { guest.push(url); throw Error('unexpected guest read') })
  for (const closeBeforeAnswer of [true,false]) {
    const life = new AbortController(), delivered = [], socket = new EventTarget()
    Object.assign(socket,{readyState:1,send(){},close(){}})
    let provide, signal
    subscribeRoom('123',{state(){},message(){},superChat:sc=>delivered.push(sc)},life.signal,undefined,{
      binding:async () => ({url:'fixture',auth:{roomid:456}}),
      open:() => socket,
      read:(url, ctl) => {
        assert.equal(new URL(url).searchParams.get('room_id'),'456')
        signal = ctl
        return new Promise(resolve => {provide=resolve})
      },
    })
    await turn()
    const data = Uint8Array.from(frame(8, JSON.stringify({code:0}))).buffer
    socket.dispatchEvent(new MessageEvent('message',{data}))
    await turn()
    assert.ok(provide)
    if (closeBeforeAnswer) life.abort()
    provide({list:[{id:1,uid:'9007199254740993',message:'样本',price:30}]})
    await turn()
    assert.equal(delivered.length,closeBeforeAnswer ? 0 : 1)
    if (!closeBeforeAnswer) assert.equal(delivered[0].senderUid,'9007199254740993')
    life.abort()
    assert.equal(signal.aborted,true)
  }
  assert.equal(guest.length,0)
})

test('a joining room snapshot is queued ahead of watch polling', async () => {
  const sent = [], life = new AbortController()
  const reader = createAccountRoomApi(msg => sent.push(msg), 4, life.signal)
  const snapshot = 'https://api.live.bilibili.com/av/v1/SuperChat/getMessageList?room_id=123'
  const all = Promise.allSettled([...Array.from({length:24}, (_,i) => reader.read('watch' + i)), reader.read(snapshot)])
  await turn()
  assert.equal(sent[0].urls[0], snapshot)
  life.abort()
  assert.ok((await all).every(item => item.status === 'rejected'))
})

test('an account SC snapshot retries temporary contention but does not retry a platform refusal', async () => {
  for (const retryable of [true, false]) {
    const life = new AbortController(), socket = new EventTarget()
    Object.assign(socket,{readyState:1,send(){},close(){}})
    let attempts = 0
    const cards = []
    subscribeRoom('123',{state(){},message(){},superChat:sc=>cards.push(sc)},life.signal,undefined,{
      binding:async () => ({url:'fixture',auth:{roomid:123}}),
      open:() => socket,
      read:async () => {
        if (++attempts === 1) throw new UpstreamError('fixture', retryable)
        return {list:[{id:123,uid:42,price:30,message:'样本'}]}
      },
    })
    try {
      await turn()
      socket.dispatchEvent(new MessageEvent('message',{data:Uint8Array.from(frame(8,'{"code":0}')).buffer}))
      await new Promise(resolve=>setTimeout(resolve,1150))
      assert.equal(attempts,retryable ? 2 : 1)
      assert.equal(cards.length,retryable ? 1 : 0)
    } finally { life.abort() }
  }
})

test('16 desktop auto-join rooms share one native batch, including overlapping watch reads', async t => {
  const requests = [], life = new AbortController()
  t.after(() => life.abort())
  const reader = createAccountRoomApi(request => {
    requests.push(request)
    setImmediate(() => reader.accept({...request, results:request.urls.map((_, index) =>
      index === 3 ? {error:'room-denied'} : {data:{live_status:index % 2}})}))
  }, 7, life.signal)
  const local = await backendHttp(t, createLiveMiddleware(undefined, {readApi:reader.read, lifetime:life.signal}))
  const ids = Array.from({length:16}, (_, i) => String(i+1))
  const {states} = await (await fetch(local+'statuses?rooms='+ids.join(','))).json()
  assert.deepEqual(ids.map(id => states[id]), ids.map((_, i) => i === 3 ? null : Boolean(i % 2)))
  const watch = await fetch(local+'watch?rooms=1,2', {signal:AbortSignal.timeout(3000)})
  const stream = watch.body.getReader()
  let events = ''
  while (!events.includes('event: status')) {
    const {done, value} = await stream.read()
    assert.ok(!done)
    events += new TextDecoder().decode(value)
  }
  await stream.cancel()
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].urls.map(raw => new URL(raw).searchParams.get('id')), ids)
})

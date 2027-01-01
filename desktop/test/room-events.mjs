import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { deflateSync } from 'node:zlib'
import { decodeRoomFrame, frame } from '../../web/server/bilibili.ts'
import { createLiveMiddleware } from '../../web/server/live-feed.ts'
import { readGifts } from '../../web/server/live-gifts.ts'
import { createRoomSubscriptions } from '../../web/server/room-subscriptions.ts'
import { createFrameReader } from '../../web/server/room-frame-reader.ts'
import { createDecoder, packFrames } from '../ws-decoder.mjs'

const legacy = { giftName:'花', giftId:2, uname:'观众', num:3, timestamp:1800000000 }
// SendGiftBroadcast: field 2 is the sender, each field 10 is a separate gift item.
const gifts = { pb:Buffer.from([0x12,1,0x41, 0x52,7,8,2,18,1,0x58,24,3, 0x52,7,8,4,18,1,0x59,24,9]).toString('base64') }
test('one V2 event may contain multiple gifts but a truncated envelope is rejected', () => {
  assert.deepEqual(readGifts('SEND_GIFT',legacy),[{giftName:'花',giftId:'2',quantity:3,sender:'观众',occurredAt:1800000000000}])
  assert.deepEqual(readGifts('SEND_GIFT_V2',gifts),[
    {giftName:'X',giftId:'2',quantity:3,sender:'A'},{giftName:'Y',giftId:'4',quantity:9,sender:'A'},
  ])
  const bad=Buffer.concat([Buffer.from(gifts.pb,'base64'),Buffer.from([0x52,20])])
  assert.deepEqual(readGifts('SEND_GIFT_V2',{pb:bad.toString('base64')}),[])
})

test('a bad V2 gift item does not erase the other gifts in a valid envelope', () => {
  const batch = Buffer.from(gifts.pb, 'base64')
  const invalidQuantity = Buffer.from([0x52, 7, 8, 3, 18, 1, 0x5a, 24, 0])
  const malformedItem = Buffer.from([0x52, 1, 0x80])
  const pb = Buffer.concat([batch.subarray(0, 12), invalidQuantity, malformedItem, batch.subarray(12)]).toString('base64')
  assert.deepEqual(readGifts('SEND_GIFT_V2', { pb }), [
    { giftName: 'X', giftId: '2', quantity: 3, sender: 'A' },
    { giftName: 'Y', giftId: '4', quantity: 9, sender: 'A' },
  ])
})

test('gift icons come from each gift snapshot and use the official image host', () => {
  const image = 'https://i0.hdslb.com/bfs/live/original.png'
  const webp = 'https://i0.hdslb.com/bfs/live/original.webp'
  const readLegacy = gift_info => readGifts('SEND_GIFT', { ...legacy, gift_info })[0]
  assert.equal(readLegacy({ webp, img_basic: image }).iconUrl, webp)
  assert.equal(readLegacy({ webp: 'https://img.example.com/other.webp', img_basic: image }).iconUrl, image)
  assert.equal(readLegacy({ img_basic: 'https://i0.hdslb.com.example.com/bfs/live/gift.png' }).iconUrl, undefined)

  // Gift item field 35 contains the snapshot. Image URL is snapshot field 1.
  const url = Buffer.from('//i0.hdslb.com/bfs/live/original.png')
  const snapshot = Buffer.concat([Buffer.from([10, url.length]), url])
  const item = Buffer.concat([Buffer.from([8, 2, 18, 1, 0x58, 24, 3, 0x9a, 2, snapshot.length]), snapshot])
  const plainGift = Buffer.from([82, 7, 8, 4, 18, 1, 0x59, 24, 9])
  const pb = Buffer.concat([Buffer.from([18, 1, 0x41, 82, item.length]), item, plainGift]).toString('base64')
  assert.deepEqual(readGifts('SEND_GIFT_V2', { pb }).map(gift => gift.iconUrl), [image, undefined])
})
const fixture = '{\n "cmd":"INTERACT_WORD_V2","data":{"opaque":18446744073709551615}\n}'
const newCommand = '{\n "cmd":"FUTURE_EVENT:v2","data":{"id":18446744073709551615}\n}'
const data = frame(5, deflateSync(Buffer.concat([fixture,JSON.stringify({cmd:'SEND_GIFT_V2',data:gifts}),
  '{"cmd":"COMMON_NOTICE_DANMAKU"}', newCommand, '{"cmd":"constructor"}', '{"cmd":":empty"}', '{"cmd":7}', '["FUTURE_EVENT"]'].map(s=>frame(5,s,0)))),2)
test('viewer and recording projections select their own events and preserve incoming JSON', async () => {
  const viewer=decodeRoomFrame(data,false),archive=decodeRoomFrame(data,true)
  assert.deepEqual(viewer.map(e=>e[1].cmd),['SEND_GIFT_V2'])
  assert.deepEqual(archive.map(e=>e[1].cmd),['INTERACT_WORD_V2','SEND_GIFT_V2','COMMON_NOTICE_DANMAKU'])
  assert.equal(archive[0][2],fixture)
  const all = decodeRoomFrame(data, 'all')
  assert.deepEqual(all.map(e => e[1].cmd), ['INTERACT_WORD_V2','SEND_GIFT_V2','COMMON_NOTICE_DANMAKU','FUTURE_EVENT:v2','constructor'])
  assert.equal(all[3][2], newCommand)
})
test('Rust and portable decoders agree in viewer, registered and all-event modes',{skip:!process.env.OPENVUP_DD_CORE_EXE},async t=>{
  const core=createDecoder(process.env.OPENVUP_DD_CORE_EXE)
  t.after(()=>core.close())
  const boundary = Buffer.concat([frame(5, '{"cmd":"PREPARING"}'), frame(5, '{"cmd":"LIVE"}')])
  assert.deepEqual(decodeRoomFrame(boundary, false).map(e => e[1].cmd), ['PREPARING', 'LIVE'])
  for (const archive of [true, false, 'all']) {
    for (const sample of [data, boundary]) {
      assert.deepEqual(await core.decode(packFrames([sample]), archive), decodeRoomFrame(sample, archive))
    }
  }
})
test('the room restores its previous decoder mode when an all-event subscriber leaves', () => {
  let connects = 0, upstream, lifetime
  const subscribe = createRoomSubscriptions((room, sink, signal) => {
    connects++
    upstream = sink
    lifetime = signal
  })
  const viewer = new AbortController(), registered = new AbortController(), all = new AbortController()
  const regularEvents = [], allEvents = []
  const empty = { state() {}, message() {}, superChat() {} }
  subscribe('101', empty, viewer.signal)
  assert.equal(upstream.wantsEvents(), false)
  subscribe('101', { ...empty, event: e => regularEvents.push(e.cmd) }, registered.signal)
  assert.equal(upstream.wantsEvents(), true)
  subscribe('101', { ...empty, includeUnknown: true, event: e => allEvents.push(e.cmd) }, all.signal)
  assert.equal(upstream.wantsEvents(), 'all')
  const unknown = { cmd: 'FUTURE_EVENT', kind: 'unknown', payload: {} }
  const known = { cmd: 'LIVE', kind: 'lifecycle', payload: {} }
  upstream.event(unknown)
  upstream.event(known)
  all.abort()
  assert.equal(upstream.wantsEvents(), true)
  upstream.event(unknown) // An all-event batch may still be in flight.
  registered.abort()
  assert.equal(upstream.wantsEvents(), false)
  assert.deepEqual(regularEvents, ['LIVE'])
  assert.deepEqual(allEvents, ['FUTURE_EVENT','LIVE'])
  assert.equal(connects, 1)
  assert.equal(lifetime.aborted, false)
  viewer.abort()
  assert.equal(lifetime.aborted, true)
})
test('worker failure replays the queued frames locally in arrival order before disconnect',async()=>{
  let rejectWorker, release
  const done=new Promise(r=>release=r)
  const output=[]
  const reader=createFrameReader({native:()=>new Promise((_,rej)=>{rejectWorker=rej}),
    decodeLocal:buf=>[[5,buf[0]]],active:()=>true,archive:()=>false,
    consume:rows=>output.push(...rows.map(row=>row[1])),overflow:()=>assert.fail('unexpected overflow')})
  reader.push(Buffer.from([1]));reader.push(Buffer.from([2]));reader.end(()=>{output.push('closed');release()})
  rejectWorker(Error('test'));await new Promise(r=>setImmediate(r));rejectWorker(Error('test'))
  await done;assert.deepEqual(output,[1,2,'closed'])
})
test('recording SSE keeps large numbers and multiline payloads and drains a compressed-frame burst',async t=>{
  const middleware=createLiveMiddleware((room,sink)=>{
    const raw=decodeRoomFrame(data,true)[0]
    for (let i=0;i<2048;i++) sink.event({cmd:raw[1].cmd,kind:'interaction',payload:raw[1],wireJSON:raw[2]})
    sink.state({roomId:room,phase:'joined'})
  })
  const server=createServer((req,res)=>middleware(req,res,()=>res.writeHead(404).end()))
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const controller=new AbortController();t.after(()=>controller.abort())
  const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/dd/live/events?rooms=101',{signal:controller.signal})
  assert.equal(r.status,200)
  const decoder=new TextDecoder();let text=''
  for await (const chunk of r.body) {text+=decoder.decode(chunk,{stream:true});if(text.includes('event: room\n')) break}
  const rows=text.split('\n\n').filter(x=>x.startsWith('event: room-event\n'))
  assert.equal(rows.length,2048)
  for (const [i,line] of rows.entries()){
    const json=line.split('\n').slice(1).map(l=>l.slice(6)).join('\n')
    assert.ok(json.includes('18446744073709551615'))
    assert.ok(JSON.parse(json).id.endsWith(':'+String(i+1)))
  }
})

test('the bundled Pulse worker and portable fallback preserve OP8 status and invalid types', {skip:!process.env.OPENVUP_DD_CORE_EXE},async t=>{
  const core = createDecoder(process.env.OPENVUP_DD_CORE_EXE)
  t.after(()=>core.close())
  for (const mode of [false, true, 'all']) {
    for (const body of ['{"code":0}','{"code":-101}','{}','{"code":"0"}','{"code":null}','{"code":false}','{"code":0.5}','{']) {
      const packet = frame(8,body)
      const results = []
      let replays = 0
      const reader = createFrameReader({
        native:(frames,archive)=>core.decode(packFrames(frames),archive),
        decodeLocal(frame,archive) { replays++; return decodeRoomFrame(frame,archive) },
        consume:events=>results.push(...events),active:()=>true,archive:()=>mode,overflow:()=>assert.fail(),
      })
      reader.push(packet)
      await new Promise(done=>reader.end(done))
      assert.deepEqual(results,decodeRoomFrame(packet,mode))
      assert.equal(results.length,1)
      assert.equal(replays,Number(!Number.isSafeInteger(results[0][1])))
    }
  }
})

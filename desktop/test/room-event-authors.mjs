import test from 'node:test'
import assert from 'node:assert/strict'
import { createDDEventEngine } from '../../web/server/dd-event-engine.ts'
import { createRoomSubscriptions } from '../../web/server/room-subscriptions.ts'
import { readSuperChat } from '../../web/server/bilibili-events.ts'
import { readGifts } from '../../web/server/live-gifts.ts'

test('SC identity arriving after a snapshot updates the same card, accounting, index and reconnect replay',()=>{
  const engine=createDDEventEngine()
  engine.addHighlightUids(['505'])
  const room='123', now=Date.now(), t=Math.floor(now/1000)
  const payload=uid=>({cmd:'SUPER_CHAT_MESSAGE',data:{id:'9007199254740995',uid,price:30,message:'样本',start_time:t,end_time:t+90}})
  const anonymous=readSuperChat(payload(0)), full={...readSuperChat(payload('505')),sender:'样本作者'}
  const [first]=engine.upsertSuperChat(room,anonymous)
  const cursor=engine.getInitialSnapshot([room],new Set()).latestSeq
  const [enriched]=engine.upsertSuperChat(room,full)
  assert.equal(enriched.seq,first.seq)
  assert.equal(enriched.senderUid,'505')
  assert.equal(engine.getUidFootprint('505').totalAmountRmb,30)
  assert.equal(engine.getReplaySince(cursor,[room],new Set(['505'])).events[0].senderUid,'505')
  assert.deepEqual(engine.upsertSuperChat(room,{...full,senderUid:'909',sender:'冲突值'}),[])
  assert.deepEqual(engine.upsertSuperChat(room,full),[])
  const stats=engine.getRoomStats(room)
  assert.equal(stats.paidTotalRmb,30);assert.equal(stats.totalEvents,1);assert.equal(stats.topPaid[0].uid,'505')
  const lifetime=new AbortController(),forwarded=[]
  let upstream
  createRoomSubscriptions((id,sink)=>{upstream=sink})(room,{state(){},message(){},superChat:c=>forwarded.push(c)},lifetime.signal)
  upstream.superChat(anonymous,'snapshot');upstream.superChat(full);upstream.superChat(full)
  assert.deepEqual(forwarded.map(x=>x.senderUid),[undefined,'505'])
  lifetime.abort()
})
test('V2 gifts use the nested sender, preserve batch items and omit masked identity',()=>{
  const item=[8,2,18,1,88,24,1], base=[10,1,65]
  const gift=masked=>{
    const sender=[8,42,18,base.length,...base,...(masked?[74,2,40,1]:[])]
    return {pb:Buffer.from([8,0,82,item.length,...item,82,item.length,...item,122,sender.length,...sender]).toString('base64')}
  }
  const events=readGifts('SEND_GIFT_V2',gift(false))
  assert.deepEqual(events.map(x=>[x.senderUid,x.sender]),[['42','A'],['42','A']])
  assert.equal(createDDEventEngine().ingestCommand('123',{cmd:'SEND_GIFT_V2',data:gift(false)})[0].senderUid,'42')
  const mixed = {...gift(true),uid:42,uname:'fallback',face:'https://i0.hdslb.com/fixture.jpg'}
  assert.ok(readGifts('SEND_GIFT_V2',mixed).every(x=>!x.senderUid && !x.sender && !x.avatar))
  assert.ok(createDDEventEngine().ingestCommand('123',{cmd:'SEND_GIFT_V2',data:mixed})
    .every(x=>!x.senderUid && !x.sender && !x.senderAvatar))
})

test('SC retraction advances the replay cursor and preserves one original event', () => {
  const engine = createDDEventEngine()
  const room = '123'
  const [original] = engine.upsertSuperChat(room, { upstreamId:'abc', amount:30, text:'fixture' })
  const cursor = engine.getInitialSnapshot([room], new Set()).latestSeq
  const deletion = { cmd:'SUPER_CHAT_MESSAGE_DELETE', data:{ ids:['abc'] } }
  assert.equal(engine.ingestCommand(room, deletion).length, 1)
  assert.deepEqual(engine.getReplaySince(cursor, [room], new Set()).events.map(e => [e.seq,e.retracted]), [[original.seq,true]])
  assert.deepEqual(engine.ingestCommand(room, deletion), [])
})

test('optional malformed V2 gift metadata preserves the batch and fails closed on sender privacy', () => {
  const item = [82,7,8,2,18,1,88,24,1]
  const read = suffix => readGifts('SEND_GIFT_V2', {
    pb:Buffer.from([8,42,...item,...item,...suffix]).toString('base64'), uname:'fallback',
  })
  assert.deepEqual(read([66,1,255]).map(g => g.senderUid), ['42','42'])
  const hidden = read([122,1,255])
  assert.equal(hidden.length, 2)
  assert.ok(hidden.every(g => !g.senderUid && !g.sender))
})

test('V2 entry uses a nested-only sender for the workshop and honors its anonymous flag', () => {
  const make = masked => {
    const user = [8,42,...(masked ? [74,2,40,1] : [])]
    return { cmd:'INTERACT_WORD_V2', data:{ pb:Buffer.from([8,0,18,1,65,40,1,178,1,user.length,...user]).toString('base64') } }
  }
  const engine = createDDEventEngine()
  const [event] = engine.ingestCommand('123', make(false))
  assert.equal(event.senderUid, '42')
  assert.equal(event.sender, 'A')
  assert.ok(engine.getUidFootprint('42'))
  assert.deepEqual(engine.ingestCommand('123', make(true)), [])
})

test('explicit JSON privacy flags suppress all fallback author identity in workshop events', () => {
  const user = { uid:42, base:{ name:'sample', face:'https://i0.hdslb.com/sample.jpg' }, anon:{ masked:true } }
  const meta = []; meta[15] = { user }
  const item = [82,7,8,2,18,1,88,24,1]
  const engine = createDDEventEngine()
  const cases = [
    { cmd:'DANMU_MSG', info:[meta,'text',[42,'fallback']] },
    { cmd:'SUPER_CHAT_MESSAGE', data:{ id:'123',price:30,message:'text',uid:42,uinfo:user } },
    { cmd:'SEND_GIFT', data:{ giftName:'gift', num:1, uname:'fallback', uid:42, sender_uinfo:user } },
    { cmd:'SEND_GIFT_V2', data:{ pb:Buffer.from([8,42,...item]).toString('base64'), uid:42, uinfo:user } },
  ]
  for (const payload of cases) {
    const [event] = engine.ingestCommand('123', payload)
    assert.ok(event, payload.cmd)
    assert.ok(!event.senderUid && !event.sender && !event.senderAvatar, payload.cmd)
  }
  assert.deepEqual(engine.ingestCommand('123', { cmd:'ENTRY_EFFECT', data:{ uid:42, uinfo:user } }), [])
  assert.ok(!engine.getUidFootprint('42'))
})

test('masked guard settlements retain the payment without attributing it to a hidden UID', () => {
  const engine = createDDEventEngine()
  const data = { uid:42,username:'hidden',guard_level:3,price:198000,num:1,
    sender_uinfo:{ uid:42,anon:{ masked:true } },toast_msg:'hidden',payflow_id:'fixture-1' }
  const send = (cmd, payload) => engine.ingestCommand('123', { cmd, data:payload })
  assert.deepEqual(send('GUARD_BUY', data), [])
  const [first] = send('USER_TOAST_MSG_V2', data)
  assert.equal(first.amountRmb, 198)
  assert.ok(!first.senderUid && !first.sender && !first.senderAvatar && !first.text.includes('hidden'))
  assert.deepEqual(send('USER_TOAST_MSG', data), [])
  for (let i = 0; i < 2; i++) assert.equal(send('USER_TOAST_MSG', { ...data, payflow_id:undefined }).length, 1)
  assert.equal(engine.getRoomStats('123').paidTotalRmb, 594)
  assert.ok(!engine.getUidFootprint('42'))
})

test('one guard order pairs a public and a masked projection in either order of visibility', t => {
  t.mock.timers.enable({ apis:['setTimeout'] })
  for (const buyIsMasked of [true, false]) {
    const engine = createDDEventEngine()
    const data = { uid:42,username:'hidden',guard_level:3,price:198000,payflow_id:'order-123' }
    const user = { sender_uinfo:{ anon:{ masked:true }, uid:42 } }
    const send = (cmd, masked) => engine.ingestCommand('123', { cmd, data:{ ...data,...(masked ? user : {}) } })
    assert.deepEqual(send('GUARD_BUY', buyIsMasked), [])
    const [event] = send('USER_TOAST_MSG', !buyIsMasked)
    assert.ok(!event.senderUid && !event.sender)
    assert.equal(event.amountRmb, 198)
    t.mock.timers.tick(8001)
    assert.equal(engine.getRoomStats('123').totalEvents, 1)
    assert.ok(!engine.getUidFootprint('42'))
  }
})

test('a public guard purchase still pairs when only one half contains an order ID', t => {
  t.mock.timers.enable({ apis:['setTimeout'] })
  for (const buyHasOrder of [true, false]) {
    const engine = createDDEventEngine()
    const buy = { uid:42,username:'visible',guard_level:3,price:198000 }
    const send = (cmd, withOrder) => engine.ingestCommand('123', { cmd,data:{ ...buy,...(withOrder ? {payflow_id:'order-456'} : {}) } })
    assert.deepEqual(send('GUARD_BUY', buyHasOrder), [])
    const [settled] = send('USER_TOAST_MSG', !buyHasOrder)
    assert.equal(settled.senderUid, '42')
    assert.equal(settled.amountRmb, 198)
    t.mock.timers.tick(8001)
    assert.equal(engine.getRoomStats('123').totalEvents, 1)
  }
})

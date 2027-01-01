import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createTicketBroker, createAccountSubscriptions, createRoomCooldown } from '../room-event-source.mjs'
import { createAccountRoomApi } from '../room-api.mjs'
import { frame } from '../../web/server/bilibili.ts'
import { createViewerSubscriptions } from '../../web/server/dd-viewer-subscriptions.ts'

class Socket extends EventTarget {
  readyState = 1
  closed = false
  send(buf) {
    if (buf.readUInt32BE(8) === 7) this.auth = JSON.parse(buf.subarray(16))
  }
  close() { this.closed = true }
  receive(op, value) {
    const data = Uint8Array.from(frame(op, JSON.stringify(value))).buffer
    this.dispatchEvent(new MessageEvent('message', {data}))
  }
  join(code = 0) { this.receive(8, {code}) }
  comment() { this.receive(5, {cmd:'DANMU_MSG', info:[[],'private-message',[42,'test']]}) }
}

function setup(t, generation = 1) {
  const life = new AbortController(), commands = [], sockets = [], trace = []
  const cooldown = createRoomCooldown()
  const send = m => commands.push(m)
  const broker = createTicketBroker(send, cooldown, life.signal)
  const api = createAccountRoomApi(send, generation, life.signal, cooldown)
  const subscribe = createAccountSubscriptions({
    generation, broker, lifetime:life.signal, read:async () => ({list:[]}), observe:e => trace.push(e),
    open() { const s = new Socket(); sockets.push(s); return s },
  })
  const binds = () => commands.filter(m => m.type === 'bind')
  const active = () => sockets.filter(s => !s.closed).length
  async function reply(fields = {}, job = binds().at(-1)) {
    broker.accept({...job, ...fields})
    await turn()
  }
  async function issue(room = binds().at(-1).room) {
    await reply({ticket:{ua:'OpenVUP-DD/test',url:'wss://test.chat.bilibili.com:443/sub',expiresAt:Date.now()+60_000,
      auth:{uid:42,roomid:Number(room),key:'private-ticket',buvid:'private-device',platform:'web',type:2,protover:3}}})
    const s = sockets.at(-1)
    s?.dispatchEvent(new Event('open'))
    return s
  }
  function viewer(id = '123') {
    const states = [], events = [], messages = [], controller = new AbortController()
    const sink = {state:u=>states.push(u), event:e=>events.push(e.cmd), message:m=>messages.push(m.text), superChat(){}}
    const add = (signal = controller.signal) => subscribe(id, sink, signal)
    add()
    return {add, states, last:()=>states.at(-1), messages, events, stop:()=>controller.abort()}
  }
  const tick = async ms => { t.mock.timers.tick(ms); await turn() }
  t.after(() => life.abort())
  return {life, commands, binds, active, sockets, trace, broker, api, subscribe, reply, issue, viewer, tick}
}

function clock(t) {
  t.mock.timers.enable({apis:['setTimeout','setInterval','Date'], now:1_800_000_000_000})
}

test('first ticket limited: a late viewer joins the same retry, both receive each event once', async t => {
  clock(t)
  const f = setup(t), a = f.viewer()
  await f.reply({error:'limited', retryAfterMs:62_000})
  const b = f.viewer()
  a.add(); b.add()
  assert.deepEqual(a.last(), b.last())
  assert.equal(a.last().limited, true)
  await f.tick(61_999)
  assert.equal(f.binds().length,1)
  assert.equal(f.active(),0)
  await f.tick(1)
  assert.equal(f.binds().length,2)
  const s = await f.issue()
  s.comment()
  assert.equal(a.messages.length,0)
  s.join(); s.comment()
  for (const v of [a,b]) {
    assert.equal(v.last().phase,'joined')
    assert.deepEqual(v.events,['DANMU_MSG'])
    assert.deepEqual(v.messages,['private-message'])
  }
  assert.equal(f.active(),1)
  assert.doesNotMatch(JSON.stringify(f.trace), /private-|cookie/i)
  assert.equal(f.trace.find(e => e.event === 'join').id, f.binds()[1].id)
})

test('OP8 rejection then limited renewal: new classic wall shares recovery with both event taps and feed', async t => {
  clock(t)
  const f = setup(t)
  const taps = createViewerSubscriptions(()=>{},()=>{},()=>{})
  function engine() {
    const life = new AbortController(), states = []
    taps.subscribeViewer(['123','123'],new Set(),f.subscribe,{
      onRoomState:s=>states.push(s.phase),onEvents(){},onEnergy(){},onMarker(){},
    },life.signal)
    return {states,stop:()=>life.abort()}
  }
  const main = engine(), feed = f.viewer()
  assert.deepEqual(main.states,['connecting'])
  const first = await f.issue()
  first.join(-101)
  await f.tick(2000)
  await f.reply({error:'limited'})
  const secondary = engine(), classic = f.viewer()
  assert.equal(f.binds().length,2)
  assert.equal(f.active(),0)
  await f.tick(30_000)
  assert.equal(f.binds().length,3)
  const next = await f.issue()
  next.join()
  first.join(); first.comment(); next.comment()
  assert.equal(f.active(),1)
  for (const v of [classic, feed]) {
    assert.equal(v.last().phase,'joined')
    assert.equal(v.messages.length,1)
    v.stop()
  }
  for (const v of [main,secondary]) {
    assert.equal(v.states.at(-1),'joined')
    v.stop(); v.stop()
  }
  await f.tick(11_999)
  const back = engine()
  assert.deepEqual(back.states,['joined'])
  await f.tick(1)
  assert.equal(f.active(),1)
  back.stop()
  await f.tick(12_000)
  assert.equal(f.active(),0)
  assert.equal(taps.hasTap('123'),false)
  assert.equal(f.trace.at(-1).rooms,0)
  await f.tick(90_000)
  assert.equal(f.binds().length,3)
})

for (const order of ['ABBA','ABAB','BAAB','BABA']) {
  test(order + ': only last release closes the socket, a stale release cannot close its replacement',async t=>{
    clock(t)
    const f = setup(t), viewers = {}
    for (const id of order.slice(0,2)) viewers[id] = f.viewer()
    const socket = await f.issue()
    socket.join()
    const first = viewers[order[2]], last = viewers[order[3]]
    first.stop(); first.stop()
    socket.comment()
    assert.equal(f.active(),1)
    assert.equal(first.messages.length,0)
    assert.equal(last.messages.length,1)
    last.stop()
    assert.equal(f.active(),0)
    const replacement = f.viewer()
    last.stop()
    const next = await f.issue()
    next.join(); next.comment()
    assert.equal(replacement.messages.length,1)
    assert.equal(f.binds().length,2)
    assert.equal(f.active(),1)
  })
}

test('rebind, cancel during discovery, crossed and late replies, generation change',async t=>{
  clock(t)
  const f = setup(t), v = f.viewer(), old = f.binds()[0]
  const owner = new AbortController()
  v.add(owner.signal); v.stop()
  assert.equal(f.commands.length,1)
  owner.abort()
  assert.equal(f.commands.at(-1).type,'cancel')
  const fresh = f.viewer()
  await f.reply({error:'expired'},old)
  assert.equal(fresh.last().phase,'connecting')
  f.viewer('456')
  f.life.abort()
  await f.reply({error:'limited'})
  await f.tick(120_000)
  assert.equal(f.binds().length,2)
  assert.equal(f.active(),0)
  const other = setup(t, 2)
  const current = other.viewer()
  await other.reply({error:'expired'},old)
  const socket = await other.issue()
  socket.join()
  assert.equal(current.last().phase,'joined')
  other.life.abort()
  socket.comment()
  assert.equal(current.messages.length,0)
  assert.equal(other.active(),0)
})

test('short IDs converge with a pending canonical room and retain the requested label', async t => {
  clock(t)
  const f = setup(t), a = f.viewer('1'), b = f.viewer()
  const socket = await f.issue('123')
  socket.join(); socket.comment()
  assert.equal(f.active(),1)
  assert.equal(a.last().roomId,'1')
  assert.equal(f.binds().length,1)
  assert.equal(b.last().roomId,'123')
  assert.equal(b.last().phase,'joined')
  assert.equal(b.messages.length,1)
  a.stop()
  assert.equal(f.active(),1)
  socket.dispatchEvent(Object.assign(new Event('close'), {code:1006}))
  assert.equal(f.trace.find(e=>e.event==='close').code,1006)
  await f.tick(2000)
  assert.equal(f.binds().at(-1).room,'123')
  const next = await f.issue()
  next.join()
  b.stop()
  assert.equal(f.active(),0)
})

test('failed ticket after room_init joins an already active canonical socket', async t=>{
  clock(t)
  const f = setup(t), canonical = f.viewer()
  const s = await f.issue()
  s.join()
  const short = f.viewer('1')
  await f.reply({error:'unavailable',canonical:'123'})
  assert.equal(short.last().phase,'joined')
  s.comment()
  for(const v of [canonical,short]) assert.equal(v.messages.length,1)
  await f.tick(5000)
  assert.equal(f.binds().length,2)
  assert.equal(f.active(),1)
})

test('temporary failures exhaust five retries, then one manual action per attempt', async t=>{
  clock(t)
  const f = setup(t), a = f.viewer()
  for (let i=0;i<6;i++) {
    await f.reply({error:'unavailable'})
    await f.tick(60_000)
  }
  assert.equal(a.last().phase,'unavailable')
  assert.equal(f.binds().length,6)
  const token = a.last().retryId
  assert.equal(f.subscribe.retry('123', token),true)
  assert.equal(f.subscribe.retry('123', token),false)
  assert.equal(f.binds().length,7)
  const socket = await f.issue()
  socket.join()
  assert.equal(f.subscribe.retry('123', token),false)
  assert.equal(a.last().phase,'joined')
})

test('explicit challenge, permission and expired never auto-retry',async t=>{
  clock(t)
  for (const error of ['challenge','denied','expired']) {
    const f = setup(t), a = f.viewer()
    await f.reply({error})
    await f.tick(180_000)
    assert.equal(a.last().phase,'unavailable')
    assert.equal(!!a.last().retryId,error!=='expired')
    assert.equal(f.binds().length,1)
    assert.equal(f.active(),0)
  }
})

test('missing, invalid and absent OP8 never join or count as an explicit denial',async t=>{
  clock(t)
  for (const [value,detail] of [[{},'missing'],[{code:null},'null'],[{code:'0'},'invalid-type'],[{code:false},'invalid-type'],[{code:0.5},'invalid-type'],[{code:'private-token'},'invalid-type'],[null,'no-ack']]) {
    const f = setup(t), a = f.viewer()
    const s = await f.issue()
    if (value) s.receive(8,value)
    else await f.tick(10_000)
    assert.equal(a.last().phase,'retrying')
    assert.equal(f.trace.find(e=>e.event==='unknown').detail,detail)
    assert.equal(f.trace.some(e=>e.event==='join'),false)
    assert.doesNotMatch(JSON.stringify(f.trace),/private-token/)
    f.life.abort()
  }
})

test('identity throttling coordinates queued tickets and metadata without bypass on manual retry',async t=>{
  clock(t)
  const f = setup(t), a = f.viewer()
  f.viewer('456')
  await f.reply({error:'limited',scope:'identity',retryAfterMs:30_000})
  assert.equal(f.subscribe.retry('123',a.last().retryId),true)
  await assert.rejects(f.api.read('https://api.live.bilibili.com/room/v1/Room/room_init?id=123'), e=>e.limited)
  await f.tick(29_999)
  assert.equal(f.commands.length,1)
  await f.tick(1)
  assert.equal(f.binds().at(-1).room,'456')
  await f.issue()
  assert.equal(f.binds().at(-1).room,'123')
})

for (const n of [1,4,16]) {
  test(n+' rooms: isolate the last failure, recover all windows and release all sockets',async t=>{
    clock(t)
    const f = setup(t)
    const ids = Array.from({length:n},(_,i)=>String(i+1))
    const views = ids.map(id=>[f.viewer(id),f.viewer(id)])
    const joined = () => views.filter(pair=>pair.every(v=>v.last().phase==='joined')).length
    for(let i=1;i<n;i++) (await f.issue()).join()
    await f.reply({error:'limited'})
    assert.equal(joined(),n-1)
    assert.equal(f.active(),n-1)
    await f.tick(15_000)
    const last = await f.issue()
    last.join()
    assert.equal(joined(),n)
    assert.equal(f.active(),n)
    assert.equal(f.binds().length,n+1)
    for(const s of f.sockets) s.comment()
    for(const v of views.flat()) {
      assert.equal(v.messages.length,1)
      v.stop()
    }
    assert.equal(f.active(),0)
    await f.tick(120_000)
    assert.equal(f.binds().length,n+1)
    t.diagnostic(`joined ${n-1}/${n} -> ${n}/${n}, binds=${n+1}, sockets=${n}->0, deliveries=${n*2}`)
  })
}

test('identity challenges block queued admission and metadata until manual intervention', async t => {
  clock(t)
  for (const error of ['challenge', 'expired', 'denied']) {
    const f = setup(t), a = f.viewer(), b = f.viewer('456')
    await f.reply({ error, scope:'identity' })
    await f.tick(120_000)
    assert.equal(f.binds().length,1)
    assert.equal(b.last().phase,'unavailable')
    await assert.rejects(f.api.read('https://api.live.bilibili.com/room/v1/Room/room_init?id=123'))
    assert.equal(f.commands.length,1)
    if (error !== 'expired') {
      assert.ok(f.subscribe.retry('123', a.last().retryId))
      assert.equal(f.binds().length,2)
    }
    f.life.abort()
  }
})

test('the most recent sink binding wins even if the old alias resolves first', async t => {
  clock(t)
  const f = setup(t), old = new AbortController(), current = new AbortController()
  const messages = [], sink = {state(){},message:m=>messages.push(m.text),superChat(){}}
  f.subscribe('123',sink,old.signal)
  f.subscribe('1',sink,current.signal)
  const s = await f.issue('123')
  s.join()
  await f.issue('123')
  old.abort()
  assert.equal(f.active(),1)
  s.comment()
  assert.equal(messages.length,1)
  current.abort()
  assert.equal(f.active(),0)
})

test('an exhausted provisional or previously joined room can recover from a fresh alias ticket', async t => {
  clock(t)
  const f = setup(t), a = f.viewer()
  const old = await f.issue()
  old.join()
  old.dispatchEvent(Object.assign(new Event('close'),{code:1006}))
  await f.tick(2_000)
  for (let i=0;i<5;i++) {
    await f.reply({error:'unavailable'})
    await f.tick(60_000)
  }
  assert.equal(a.last().phase,'unavailable')
  const b = f.viewer('1')
  const s = await f.issue('123')
  s.join()
  assert.equal(f.active(),1)
  for (const v of [a,b]) assert.equal(v.last().phase,'joined')
})

test('duplicate engine registration and two aliases ingest one event with one history row', async t=>{
  clock(t)
  const { createDDEventEngine } = await import('../../web/server/dd-event-engine.ts')
  const f = setup(t), engine = createDDEventEngine()
  const controller = new AbortController()
  const events = [], states = [], short = []
  const handlers = {onRoomState:s=>states.push(s),onEvents:e=>events.push(...e),onEnergy(){},onMarker(){}}
  for(let i=0;i<2;i++) engine.subscribeViewer(['1','123'],new Set(),f.subscribe,handlers,controller.signal)
  engine.subscribeViewer(['1'],new Set(),f.subscribe,{...handlers,onRoomState(){},onEvents:e=>short.push(...e)},controller.signal)
  const s = await f.issue('123')
  s.join(); s.comment()
  assert.equal(events.length,1)
  assert.equal(events[0].roomId,'123')
  assert.equal(short.length,1)
  assert.equal(short[0].roomId,'1')
  assert.equal(short[0].id,events[0].id)
  assert.equal(states.filter(s=>s.phase==='joined').length,2)
  const combined = engine.getInitialSnapshot(['1','123'],new Set())
  assert.equal(combined.latestSeq,1)
  assert.deepEqual(Object.keys(combined.recentByRoom),['123'])
  const alias = engine.getInitialSnapshot(['1'],new Set())
  assert.equal(alias.countsByRoom['1'],1)
  assert.equal(alias.recentByRoom['1'][0].roomId,'1')
  assert.deepEqual(engine.getReplaySince(0,['1'],new Set()).events,short)
  assert.deepEqual(engine.getReplaySince(0,['1','123'],new Set()).events,events)
  controller.abort()
  await f.tick(12_001)
  assert.equal(f.active(),0)
  const afterGrace = engine.getInitialSnapshot(['1'],new Set())
  assert.deepEqual(afterGrace.states,{})
  assert.deepEqual(afterGrace.recentByRoom['1'],short)
  assert.deepEqual(engine.getReplaySince(0,['1'],new Set()).events,short)
})

test('synchronous viewer cancellation releases the tap and suppresses late state', async t=>{
  clock(t)
  const taps = createViewerSubscriptions(()=>{},()=>{},()=>{})
  const life = new AbortController(), states = []
  let source
  taps.subscribeViewer(['123'],new Set(),(id,sink,signal)=>{
    source = signal
    sink.state({roomId:id,phase:'connecting'})
    sink.state({roomId:id,phase:'joined'})
  }, {onRoomState:s=>{states.push(s.phase);life.abort()},onEvents(){},onEnergy(){},onMarker(){}},life.signal)
  assert.deepEqual(states,['connecting'])
  assert.equal(taps.subscribers.size,0)
  t.mock.timers.tick(12_000)
  assert.ok(source.aborted)
})

test('a delayed close belongs to the original attempt and a limited ack cools other tickets', async t => {
  clock(t)
  const f = setup(t), a = f.viewer()
  const first = await f.issue()
  first.join(-412)
  assert.equal(a.last().limited, true)
  f.viewer('456')
  await f.tick(14_999)
  assert.equal(f.binds().length, 1)
  await f.tick(1)
  assert.equal(f.binds().length, 2)
  await f.issue()
  const close = new Event('close')
  Object.defineProperty(close, 'code', {value:1006})
  first.dispatchEvent(close)
  const record = f.trace.find(e => e.event === 'close')
  assert.equal(record.id, f.binds()[0].id)
  assert.equal(record.code, 1006)
  assert.equal(f.active(), 1)
})

test('revoking the engine lifetime cancels delayed rooms, live taps and grace timers immediately', async t => {
  clock(t)
  const f = setup(t), viewer = new AbortController()
  const taps = createViewerSubscriptions(()=>{},()=>{},()=>{},f.life.signal)
  taps.subscribeViewer(['1','2','3','4','5'],new Set(),f.subscribe,
    {onRoomState(){},onEvents(){},onEnergy(){},onMarker(){}},viewer.signal)
  ;(await f.issue()).join()
  assert.equal(f.active(),1)
  f.life.abort()
  assert.equal(f.active(),0)
  assert.equal(taps.subscribers.size,0)
  assert.equal(taps.hasTap('1'),false)
  await f.tick(70_000)
  assert.equal(f.binds().length,2)
  assert.equal(taps.hasTap('5'),false)
})

test('a resolved denial stops a queued long ID before it can request a second ticket', async t => {
  clock(t)
  const f = setup(t), short = f.viewer('1'), long = f.viewer('123')
  await f.reply({error:'denied',canonical:'123'})
  await f.tick(90_000)
  assert.equal(f.binds().length,1)
  assert.equal(short.last().phase,'unavailable')
  assert.equal(long.last().retryId,short.last().retryId)
  assert.equal(f.subscribe.retry('123',long.last().retryId),true)
  assert.equal(f.binds().length,2)
  assert.equal(f.binds()[1].room,'123')
  const socket = await f.issue()
  socket.join()
  for (const view of [short,long]) assert.equal(view.last().phase,'joined')
})

test('an explicit denial on a resolved alias supersedes backoff on the canonical room', async t => {
  clock(t)
  for (const [error, delay] of [['denied',0], ['challenge',0], ['denied',2500], ['challenge',2500]]) {
    const f = setup(t), long = f.viewer('123')
    await f.reply({error:'unavailable',canonical:'123'})
    assert.equal(long.last().phase,'retrying')
    const short = f.viewer('1')
    if (delay) {
      await f.tick(delay)
      assert.equal(long.last().phase,'connecting')
    }
    await f.reply({error,scope:'ticket',canonical:'123'})
    await f.tick(61_000)
    assert.equal(f.binds().length,2)
    assert.equal(long.last().phase,'unavailable')
    assert.equal(short.last().retryId,long.last().retryId)
    assert.equal(f.subscribe.retry('123',long.last().retryId),true)
    assert.equal(f.binds().length,3)
    const socket = await f.issue()
    socket.join()
    for (const view of [short,long]) assert.equal(view.last().phase,'joined')
    f.life.abort()
  }
})

test('a new alias ticket replaces a queued canonical renewal without another bind', async t => {
  clock(t)
  const f = setup(t), long = f.viewer()
  await f.reply({error:'unavailable',canonical:'123'})
  const short = f.viewer('1')
  await f.tick(2500)
  assert.equal(long.last().phase,'connecting')
  const socket = await f.issue('123')
  socket.join()
  assert.equal(f.binds().length,2)
  assert.equal(f.active(),1)
  for (const view of [short,long]) assert.equal(view.last().phase,'joined')
})

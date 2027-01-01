import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createTicketBroker,createAccountSubscriptions,workbenchSession } from '../room-event-source.mjs'
import { frame } from '../../web/server/bilibili.ts'

function ticket(room,uid=42) {
  return {ua:'OpenVUP-DD/test',url:'wss://test.chat.bilibili.com:443/sub',expiresAt:Date.now()+60_000,
    auth:{uid,roomid:Number(room),key:'fixture',buvid:'device',platform:'web',type:2,protover:3}}
}
test('the private feed requires exactly one matching workbench cookie',()=>{
  const key='a'.repeat(32)
  assert.equal(workbenchSession({headers:{}},key),'public')
  for(const cookie of ['dd_workbench=1','dd_workbench='+key+'; dd_workbench='+key]) {
    assert.equal(workbenchSession({headers:{cookie}},key),'invalid')
  }
  assert.equal(workbenchSession({headers:{cookie:'dd_workbench='+key}},undefined),'invalid')
  assert.equal(workbenchSession({headers:{cookie:'other=x; dd_workbench='+key}},key),'verified')
})
test('16 rooms serialize ticket issuance, discard crossed replies and cancel in flight', async()=>{
  const out=[],broker=createTicketBroker(m=>out.push(m)), controller=new AbortController()
  const jobs=Array.from({length:16},(_,i)=>broker.request(String(i+1),2,controller.signal))
  assert.equal(out.length,1)
  broker.accept({...out[0],generation:1,ticket:ticket('1')})
  assert.equal(out.length,1)
  for(let i=0;i<16;i++) {
    assert.equal(out.length,i+1)
    const job=out[i]; broker.accept({...job,ticket:ticket(job.room)})
  }
  assert.deepEqual((await Promise.all(jobs)).map(t=>t.auth.roomid),Array.from({length:16},(_,i)=>i+1))
  const old=broker.request('77',2,controller.signal)
  controller.abort()
  await assert.rejects(old)
  broker.accept({...out.at(-2),ticket:ticket('77')})
  assert.equal(out.at(-1).type,'cancel')
})
test('canonical and short room subscribers use one authenticated socket and discard stale frames', async t=>{
  const sockets=[],requests=[],stored=[]
  let sent
  class Socket extends EventTarget {
    readyState=1
    send(buf){if(buf.readUInt32BE(8)===7)sent=JSON.parse(buf.subarray(16))}
    close(){this.closed=true}
    receive(op,value){const buffer=Uint8Array.from(frame(op,JSON.stringify(value))).buffer;this.dispatchEvent(new MessageEvent('message',{data:buffer}))}
  }
  t.mock.method(globalThis,'fetch',async()=>Response.json({code:0,data:{list:[]}}))
  const life=new AbortController(), viewers=new AbortController()
  const subscribe=createAccountSubscriptions({read:async () => ({list:[]}),lifetime:life.signal,generation:7,
    broker:{async request(id){requests.push(id);return ticket('123')}},open(){const s=new Socket();sockets.push(s);return s}})
  const sink={state:u=>stored.push(u),message:m=>stored.push(m),superChat(){}}
  subscribe('1',sink,viewers.signal);subscribe('1',sink,viewers.signal)
  await turn()
  subscribe('123',sink,viewers.signal);await turn()
  assert.deepEqual(requests,['1']);assert.equal(sockets.length,1)
  const s=sockets[0];s.dispatchEvent(new Event('open'));s.receive(8,{code:0})
  assert.equal(sent.uid,42);assert.equal(sent.roomid,123)
  assert.equal(stored.at(-1).authMode,'authenticated')
  const before=stored.length
  life.abort()
  s.receive(5,{cmd:'DANMU_MSG',info:[[],'old',[42,'fixture']]})
  assert.equal(stored.length,before);assert.equal(s.closed,true)
  viewers.abort()
})

test('a rejected join renews its ticket once and a second login notice stops the socket', async t => {
  const rooms = [], sockets = [], states = []
  class Socket extends EventTarget {
    readyState = 1
    send() {}
    close() { this.closed = true }
    receive(op, value) {
      const data = Uint8Array.from(frame(op, JSON.stringify(value))).buffer
      this.dispatchEvent(new MessageEvent('message', { data }))
    }
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code:0, data:{ list:[] } }))
  const life = new AbortController()
  t.after(() => life.abort())
  const subscribe = createAccountSubscriptions({read:async () => ({list:[]}),
    lifetime:life.signal, generation:7,
    broker:{ async request(id) { rooms.push(id); return ticket('123') } },
    open() { const s = new Socket(); sockets.push(s); return s },
  })
  const sink = { state:u => states.push(u), message(){}, superChat(){} }
  subscribe('1', sink, life.signal)
  subscribe('123', sink, life.signal)
  await turn()
  assert.equal(sockets.length, 1)
  sockets[0].receive(8, { code:-101 })
  await new Promise(resolve => setTimeout(resolve, 2100))
  assert.equal(sockets.length, 2)
  assert.deepEqual(rooms, ['1', '123', '123'])
  sockets[1].receive(8, { code:0 })
  sockets[1].receive(5, { cmd:'LOG_IN_NOTICE' })
  await turn()
  assert.equal(states.at(-1).phase, 'unavailable')
  assert.equal(sockets[1].closed, true)
})

test('nav preserves the upstream code and only projects explicit sign-out', async () => {
  const {readFile} = await import('node:fs/promises')
  const {runInNewContext} = await import('node:vm')
  const source = await readFile(new URL('../src-tauri/src/account-probe.js', import.meta.url), 'utf8')
  const nav = (code, data) => {
    const result = runInNewContext(source + '("fixture","nav")', {
      location:{href:'fixture'}, document:{querySelector:() => ({textContent:JSON.stringify({code,data})})},
    })
    return JSON.parse(JSON.stringify(result))
  }
  assert.deepEqual(nav(undefined,{}), {code:null,rawCode:null,detail:'missing'})
  assert.deepEqual(nav('0',{}), {code:null,rawCode:'0',detail:'invalid-type'})
  assert.deepEqual(nav('private-ticket',{secret:'discard'}), {code:null,rawCode:null,detail:'invalid-type'})
  assert.deepEqual(nav(0,{isLogin:true,mid:'bad',uname:'test'}), {code:null,rawCode:0,isLogin:true,detail:'invalid-identity'})
  assert.deepEqual(nav(0,{isLogin:false}), {code:-101,rawCode:0,isLogin:false})
  assert.deepEqual(nav(-101,{}), {code:-101,rawCode:-101,isLogin:null})
  assert.deepEqual(nav(-352,{}), {code:-352,rawCode:-352,isLogin:null})
  for (const data of [undefined, {}, {isLogin:0}, {isLogin:'false'}]) {
    assert.deepEqual(nav(0,data), {code:null,rawCode:0,isLogin:null})
  }
  assert.deepEqual(nav(0,{isLogin:true,mid:42,uname:'样本',secret:'discard'}), {
    code:0,rawCode:0,isLogin:true,account:{uid:'42',name:'样本'},
  })
})

test('followings preserve exact host UIDs with their own name and avatar, never a rounded number', async () => {
  const {readFile} = await import('node:fs/promises')
  const {runInNewContext} = await import('node:vm')
  const source = await readFile(new URL('../src-tauri/src/account-probe.js', import.meta.url), 'utf8')
  const uid = '91234567891234567890'
  const list = [
    {roomid:101,uid,uname:'同名',face:'//i0.hdslb.com/bfs/face/a.jpg?noise=1'},
    {roomid:102,uid:Number(uid),uname:'同名',face:'https://invalid.example/bfs/not-a-face'},
    {roomid:103,uname:'无编号'},
  ]
  const data = {totalPage:1,list}
  const {rows} = runInNewContext(source + '("fixture","following")', {
    location:{href:'fixture'}, URL, document:{querySelector:() => ({textContent:JSON.stringify({code:0,data})})},
  })
  assert.equal(rows[0].ownerUid,uid)
  assert.equal(rows[0].avatar,'https://i0.hdslb.com/bfs/face/a.jpg')
  assert.equal(rows[1].ownerUid,undefined)
  assert.equal(rows[1].avatar,undefined)
  assert.equal(rows[2].ownerUid,undefined)
})

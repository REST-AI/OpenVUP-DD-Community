import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createDDEventEngine } from '../server/dd-event-engine.ts'
import { createHandoff } from '../server/dd-handoff.ts'

test('loopback handoff isolates source generations, one-time claims, target sessions and receipts', async t => {
  const engine = createDDEventEngine()
  const life = new AbortController()
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  const host = 'http://127.0.0.1:' + addr.port
  const route = createHandoff(engine, life.signal, addr.port)
  const prefix = '/api/dd/live/handoff/'
  server.on('request', (req, res) => { void route(req, res, req.url!.slice(prefix.length)) })
  const workbench = { origin: host }
  const peer = { 'x-openvup-handoff': '1' }
  const post = async (op: string, body: object, headers: Record<string, string>, status = 200) => {
    const res = await fetch(host + prefix + op, {
      method:'POST', headers:{...headers, 'Content-Type':'application/json'}, body:JSON.stringify(body),
    })
    assert.equal(res.status, status)
    return res.json() as Promise<Record<string,unknown>>
  }
  const roomId = '1042'
  const [event] = engine.ingestCommand(roomId, {
    cmd:'SEND_GIFT', data:{ uid:30001, giftName:'虚构礼物', num:1, coin_type:'gold', price:1000, total_coin:1000, tid:'gift' },
  }, Date.now())
  const target = {roomId, at:event.occurredAt, seq:event.seq, roomSessionId:event.roomSessionId}
  await post('create',target,peer,403)
  await post('create',{...target, roomId:'1043'},workbench,400)
  await post('create',{...target, text:'不应携带正文'},workbench,400)
  const key = await post('create',target,workbench)
  assert.match(String(key.ticket), /^[a-f0-9]{32}$/)
  await post('claim',key,{...peer,...workbench},403)
  await post('claim',key,{...peer,referer:host},403)
  await post('ack',{...key,status:'exact'},peer,409)
  const snapshot = await post('claim',key,peer)
  assert.equal(snapshot.targetSeq,event.seq)
  const [gift] = snapshot.items as Array<Record<string,unknown>>
  assert.equal(gift.giftName,'虚构礼物')
  assert.equal(gift.senderAvatar, undefined)
  await post('claim',key,peer,409)
  await post('ack',{...key,status:'empty'},peer,409)
  await post('ack',{...key,status:'exact'},peer)
  await post('ack',{...key,status:'exact'},peer,409)
  assert.deepEqual(await post('status',key,workbench),{status:'exact'})
  const nearby = await post('create',{...target,at:event.occurredAt + 1},workbench)
  assert.equal((await post('claim',nearby,peer)).targetSeq,null)
  await post('ack',{...nearby,status:'nearby'},peer)
  const missing = await post('create',{...target,roomSessionId:'1042:s2'},workbench)
  assert.deepEqual((await post('claim',missing,peer)).items,[])
  await post('ack',{...missing,status:'empty'},peer)
  const pending = await post('create',{roomId,at:Date.now()},workbench)
  life.abort()
  await post('claim',pending,peer,403)
})

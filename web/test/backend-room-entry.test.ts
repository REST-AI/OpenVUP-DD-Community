import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { readRoomEntry } from '../server/room-entry.ts'
import { backendHttp } from './backend-http.ts'

const wire = (bytes: number[]) => ({ pb: Buffer.from(bytes).toString('base64') })

test('normalizes entry interactions with exact UID matching and skips other actions', () => {
  const uid = '9007199254740993'
  const v2 = [8, 129, 128, 128, 128, 128, 128, 128, 16, 18, 1, 65, 40, 1]
  assert.deepEqual(readRoomEntry('INTERACT_WORD_V2', wire(v2)), { uid, sender: 'A' })
  assert.equal(readRoomEntry('INTERACT_WORD_V2', wire(v2.slice(0, -2))), undefined)
  assert.equal(readRoomEntry('INTERACT_WORD_V2', wire([...v2.slice(0, -1), 2])), undefined)
  assert.equal(readRoomEntry('INTERACT_WORD_V2', wire([...v2, 128])), undefined)
  assert.equal(readRoomEntry('INTERACT_WORD', { uid, uname: '甲', msg_type: 3 }), undefined)
  assert.deepEqual(readRoomEntry('INTERACT_WORD', { uid, uname: '甲', msg_type: 1 }), { uid, sender: '甲' })
  assert.deepEqual(readRoomEntry('ENTRY_EFFECT', { uid }), { uid })
  assert.equal(readRoomEntry('ENTRY_EFFECT', { uid: 0 }), undefined)
})

test('focused entry feed filters UIDs and suppresses the effect for an already reported arrival', async t => {
  const upstream: string[] = []
  const url = await backendHttp(t, createLiveMiddleware((roomId, sink) => {
    upstream.push(roomId)
    assert.equal(sink.wantsEvents?.(), true)
    for (const [cmd, data] of [
      ['INTERACT_WORD', { uid: 1234, msg_type: 2 }],
      ['INTERACT_WORD', { uid: 9999, msg_type: 1 }],
      ['INTERACT_WORD', { uid: 1234, uname: '主播甲', msg_type: 1 }],
      ['ENTRY_EFFECT', { uid: 1234 }],
      ['INTERACT_WORD_V2', wire([8, 4, 18, 1, 66, 40, 1])],
    ] as const) {
      sink.event?.({ cmd, kind: cmd === 'ENTRY_EFFECT' ? 'entry' : 'interaction', payload: { data } })
    }
  }))

  const invalid = await fetch(`${url}entries?rooms=101,102&uids=1234`)
  assert.equal(invalid.status, 400)
  const ctl = new AbortController()
  t.after(() => ctl.abort())
  const response = await fetch(`${url}entries?rooms=101&uids=1234,4`, {
    signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(3000)]),
  })
  assert.equal(response.status, 200)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let events = ''
  try {
    while (!events.includes('"uid":"4"')) {
      const part = await reader.read()
      assert(!part.done, 'entry stream closed before the expected event')
      events += part.value
    }
    assert.deepEqual([...events.matchAll(/^event: room-entry\ndata: (.+)$/gm)].map(match => JSON.parse(match[1])), [
      { roomId: '101', uid: '1234', sender: '主播甲' },
      { roomId: '101', uid: '4', sender: 'B' },
    ])
    assert.deepEqual(upstream, ['101'])
  } finally {
    await reader.cancel()
  }
})

import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createLiveMiddleware } from '../server/live-feed.ts'
import { danmakuBridgeChannel, sendDanmaku } from '../src/danmaku-send.ts'
import { backendHttp } from './backend-http.ts'

const payload = { roomId: '101', text: '测试' }

type BridgeMessage = { channel?: string; requestId?: string; type?: string; payload?: Record<string, unknown> }

function installMockBridge(
  t: TestContext,
  onSend: (
    message: BridgeMessage,
    emit: (reply: Record<string, unknown>) => void,
  ) => void,
) {
  const origin = 'http://127.0.0.1:4173'
  const listeners = new Set<(event: MessageEvent) => void>()
  const mockWindow = {
    setTimeout,
    clearTimeout,
    addEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') listeners.add(fn)
    },
    removeEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') listeners.delete(fn)
    },
    postMessage(data: BridgeMessage) {
      if (data?.channel !== danmakuBridgeChannel || data.type !== 'send') return
      onSend(data, reply => {
        queueMicrotask(() => {
          const packet = { channel: data.channel, requestId: data.requestId, ...reply }
          for (const fn of [...listeners]) {
            fn({ data: packet, source: mockWindow, origin } as unknown as MessageEvent)
          }
        })
      })
    },
  }
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: mockWindow })
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin } })
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation)
    else Reflect.deleteProperty(globalThis, 'location')
  })
}

test('the local production middleware reports unavailable without accepting a write', async t => {
  const endpoint = await backendHttp(t, createLiveMiddleware())
  const response = await fetch(endpoint + 'danmaku', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  assert.equal(response.status, 501)
  const receipt = await response.json()
  assert.equal(receipt.ok, false)
  assert.equal(receipt.code, 'unavailable')
})

test('a cancelled send stops before dispatch to the extension bridge or HTTP', async t => {
  let bridgeCalls = 0
  installMockBridge(t, () => { bridgeCalls++ })
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('unexpected request'))
  const result = await sendDanmaku(payload, { signal: AbortSignal.abort() })
  assert.equal(result.ok, false)
  assert.equal(result.delivery, undefined)
  assert.equal(bridgeCalls, 0)
  assert.equal(request.mock.callCount(), 0)
})

test('stopping during bridge discovery returns cancelled without HTTP fallback', async t => {
  const controller = new AbortController()
  installMockBridge(t, () => { queueMicrotask(() => controller.abort()) })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const result = await sendDanmaku(payload, { signal: controller.signal })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.code, 'unavailable')
    assert.equal(result.delivery, undefined)
  }
  assert.equal(request.mock.callCount(), 0)
})

test('missing extension handshake returns a clear extension/permission error without posting to the server', async t => {
  installMockBridge(t, () => { /* extension absent or not authorized on this origin */ })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const result = await sendDanmaku(payload, { handshakeMs: 10 })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.code, 'unavailable')
    assert.equal(result.delivery, undefined)
    assert.match(result.error, /浏览器扩展/)
    assert.match(result.error, /授权/)
  }

  Reflect.deleteProperty(globalThis, 'window')
  const noWindowResult = await sendDanmaku(payload)
  assert.equal(noWindowResult.ok, false)
  if (!noWindowResult.ok) {
    assert.equal(noWindowResult.code, 'unavailable')
    assert.equal(noWindowResult.delivery, undefined)
    assert.match(noWindowResult.error, /浏览器扩展/)
  }
  assert.equal(request.mock.callCount(), 0)
})

test('a rate-limited bridge reply preserves retryAfterMs without calling fetch', async t => {
  const delays = [15_000, 0, 8000, -1, undefined] as const
  let index = 0
  installMockBridge(t, (_message, emit) => {
    const retryAfterMs = delays[index++]
    emit({ type: 'ready' })
    emit({ type: 'result', ok: false, code: 'rate-limited', retryAfterMs })
  })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  for (const expected of [15_000, 0, 8000, undefined, undefined]) {
    const result = await sendDanmaku(payload)
    assert.ok(!result.ok)
    assert.equal(result.code, 'rate-limited')
    assert.equal(result.delivery, undefined)
    assert.equal(result.retryAfterMs, expected)
  }
  assert.equal(request.mock.callCount(), 0)
})

test('a bridge acknowledgement without a definitive receipt has an unknown delivery outcome', async t => {
  const controller = new AbortController()
  const replies: Array<Record<string, unknown> | 'abort-after-ready'> = [
    'abort-after-ready',
    { type: 'result', queued: true },
    { type: 'result', ok: true, delivery: 'unknown' },
    { type: 'result', ok: false, code: 'rate-limited', delivery: 'unknown' },
    { type: 'result', ok: false, code: 'unavailable' },
    { type: 'result', ok: false, error: '转发服务中断' },
  ]
  installMockBridge(t, (_message, emit) => {
    const next = replies.shift()!
    emit({ type: 'ready' })
    if (next === 'abort-after-ready') {
      queueMicrotask(() => queueMicrotask(() => controller.abort()))
      return
    }
    emit(next)
  })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const total = replies.length
  for (let i = 0; i < total; i++) {
    const receipt = await sendDanmaku(payload, i === 0 ? { signal: controller.signal } : {})
    assert.ok(!receipt.ok)
    if (i === 0) assert.equal(receipt.code, 'unavailable')
    assert.equal(receipt.delivery, 'unknown')
    if (i === total - 1) assert.match(receipt.error, /转发服务中断/)
  }
  assert.equal(request.mock.callCount(), 0)
})

test('long upstream delays survive parsing from bridge results', async t => {
  const delay = 3_000_000_000
  const replies = [
    { type: 'result', ok: false, code: 'rate-limited', retryAfterMs: delay },
    { type: 'result', ok: true, cooldownMs: delay, messageId: '1730' },
  ]
  installMockBridge(t, (_message, emit) => {
    emit({ type: 'ready' })
    emit(replies.shift()!)
  })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const limited = await sendDanmaku(payload)
  const accepted = await sendDanmaku(payload)
  assert.ok(!limited.ok && accepted.ok)
  assert.equal(limited.retryAfterMs, delay)
  assert.equal(accepted.cooldownMs, delay)
  assert.equal(accepted.transport, 'extension')
  assert.equal(accepted.messageId, '1730')
  assert.equal(request.mock.callCount(), 0)
})

test('a muted room bridge response maps to muted without falling back to unknown delivery', async t => {
  installMockBridge(t, (_message, emit) => {
    emit({ type: 'ready' })
    emit({ type: 'result', ok: false, code: 'muted', error: '当前账号在该直播间已被禁言' })
  })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const result = await sendDanmaku(payload)
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.code, 'muted')
    assert.equal(result.delivery, undefined)
    assert.match(result.error, /禁言/)
  }
  assert.equal(request.mock.callCount(), 0)
})

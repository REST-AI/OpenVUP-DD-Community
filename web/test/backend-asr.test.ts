import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { createAsrGateway } from '../server/asr/gateway.ts'
import { dashscopeProvider, deepseekProvider, qwenAsrProvider, type AsrProvider } from '../server/asr/providers.ts'

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

async function serve(t: TestContext, providers: AsrProvider[], maxStreams = 8) {
  const gateway = createAsrGateway(providers, { maxStreams })
  const server = createServer((request, response) => gateway.middleware(request, response, () => response.writeHead(404).end()))
  const detach = gateway.attach(server)
  t.after(async () => {
    detach()
    server.close()
    await once(server, 'close')
  })
  return listen(server)
}

function client(t: TestContext, origin: string, provider: string, keep = false) {
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/api/dd/asr/stream?provider=' + provider + '&fillers=' + (keep ? 'keep' : 'clean'), { origin })
  t.after(() => ws.terminate())
  const messages: unknown[] = []
  ws.on('message', raw => messages.push(JSON.parse(raw.toString())))
  return { ws, messages }
}

test('only configured providers are published and a cross-origin WebSocket cannot allocate a stream', { timeout: 5000 }, async t => {
  const origin = await serve(t, [])
  const catalog = await fetch(origin + '/api/dd/asr/providers')
  assert.equal(catalog.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await catalog.json(), { providers: [], defaultProvider: null, maxStreams: 8 })
  const blocked = new WebSocket(origin.replace('http:', 'ws:') + '/api/dd/asr/stream?provider=dashscope', { origin: 'https://other.example' })
  const [error] = await once(blocked, 'error')
  assert.match(error.message, /403/)
  const { ws, messages } = client(t, origin, 'dashscope')
  await once(ws, 'close')
  assert.deepEqual(messages.map(message => (message as { code: string }).code), ['provider_unavailable'])
})

test('DashScope sends PCM and normalizes partials and finals without mixing independent sessions', { timeout: 6000 }, async t => {
  const server = createServer()
  const upstream = new WebSocketServer({ server })
  const started = new Map<string, boolean>()
  const ended = new Set<string>()
  const seenWait = () => once(upstream, 'test-finish')
  let handshakes = 0
  upstream.on('connection', (ws, request) => {
    assert.equal(request.headers.authorization, 'Bearer fake-test-key')
    handshakes++
    let taskId = ''
    function event(name: string, sentence?: object) {
      ws.send(JSON.stringify({ header: { task_id: taskId, event: name }, payload: { output: { sentence } } }))
    }
    ws.on('message', (raw, binary) => {
      if (binary) {
        const pcm = Buffer.from(raw as Buffer)
        assert.equal(pcm.length, 6400)
        const word = pcm[0] === 1 ? '第一间' : '第二间'
        event('result-generated', { heartbeat: true, text: 'ignore' })
        event('result-generated', { sentence_id: 1, begin_time: 20, end_time: null, text: word.slice(0, 2) })
        event('result-generated', { sentence_id: 1, begin_time: 20, end_time: 180, text: word, sentence_end: true })
      } else {
        const data = JSON.parse(raw.toString())
        if (data.header.action === 'run-task') {
          taskId = data.header.task_id
          assert.equal(data.payload.parameters.sample_rate, 16000)
          assert.equal(data.payload.parameters.format, 'pcm')
          assert.equal(data.payload.parameters.max_sentence_silence, 650)
          assert.equal(data.payload.model, 'fun-asr-realtime')
          started.set(taskId, data.payload.parameters.disfluency_removal_enabled)
          event('task-started')
        } else {
          assert.equal(data.header.action, 'finish-task')
          assert.equal(data.header.task_id, taskId)
          ended.add(taskId)
          upstream.emit('test-finish')
        }
      }
    })
  })
  const url = await listen(server)
  t.after(() => { for (const ws of upstream.clients) ws.terminate(); upstream.close(); server.close() })
  const origin = await serve(t, [dashscopeProvider('fake-test-key', url.replace('http:', 'ws:'))], 2)
  const first = client(t, origin, 'dashscope')
  const second = client(t, origin, 'dashscope', true)
  await Promise.all([once(first.ws, 'message'), once(second.ws, 'message')])
  const overflow = client(t, origin, 'dashscope')
  await once(overflow.ws, 'close')
  assert.equal((overflow.messages[0] as { code: string }).code, 'gateway_busy')
  assert.equal(handshakes, 2)
  assert.deepEqual([...started.values()].sort(), [false, true])
  for (const [room, byte, expected] of [[first, 1, '第一间'], [second, 2, '第二间']] as const) {
    const complete = new Promise<void>(resolve => {
      function received() {
        if (room.messages.length < 3) return
        room.ws.off('message', received)
        resolve()
      }
      room.ws.on('message', received)
    })
    room.ws.send(Buffer.alloc(6400, byte))
    await complete
    assert.deepEqual(room.messages, [
      { type: 'ready' },
      { type: 'caption', id: '1', text: expected.slice(0, 2), final: false, startMs: 20, endMs: 200 },
      { type: 'caption', id: '1', text: expected, final: true, startMs: 20, endMs: 180 },
    ])
  }
  const endedSignal = seenWait()
  first.ws.close()
  await endedSignal
  assert.equal(ended.size, 1)
  const next = client(t, origin, 'dashscope')
  await once(next.ws, 'message')
  next.ws.send('this is not PCM')
  await once(next.ws, 'close')
  assert.equal((next.messages.at(-1) as { code: string }).code, 'audio_invalid')
})

test('DeepSeek sends short WAV files with correct timestamps and skips fully quiet spans', { timeout: 5000 }, async () => {
  const responses: unknown[] = []
  const posted: Buffer[] = []
  const provider = deepseekProvider('test-key', 'https://fixture.example/asr', async (url, init) => {
    assert.equal(url, 'https://fixture.example/asr')
    assert.deepEqual(init?.headers, { Authorization: 'Bearer test-key' })
    const file = (init?.body as FormData).get('file') as File
    assert.equal(file.name, 'segment.wav')
    assert.equal(file.type, 'audio/wav')
    posted.push(Buffer.from(await file.arrayBuffer()))
    return Response.json({ text: '分段识别' })
  })
  let onReady!: () => void
  let onComplete!: () => void
  let onFailure!: (error: unknown) => void
  const ready = new Promise<void>(resolve => { onReady = resolve })
  const complete = new Promise<void>((resolve, reject) => { onComplete = resolve; onFailure = reject })
  const stream = provider.open(false, {
    ready: onReady,
    caption(caption) { responses.push(caption); onComplete() },
    fail: onFailure,
  })
  await ready
  for (let frame = 0; frame < 10; frame++) stream.push(Buffer.alloc(6400))
  for (let frame = 0; frame < 6; frame++) stream.push(Buffer.alloc(6400, 8))
  for (let frame = 0; frame < 4; frame++) stream.push(Buffer.alloc(6400))
  await complete
  stream.close()
  assert.equal(posted.length, 1)
  assert.equal(posted[0].subarray(0, 4).toString(), 'RIFF')
  assert.equal(posted[0].readUInt16LE(22), 1)
  assert.equal(posted[0].readUInt32LE(24), 16_000)
  assert.equal(posted[0].readUInt32LE(40), 64_000)
  assert.deepEqual(responses, [{ id: '2000', text: '分段识别', final: true, startMs: 2000, endMs: 4000 }])
})

test('DeepSeek retains one follow-on segment while a slow request completes in order', { timeout: 5000 }, async () => {
  let releaseFirst!: (response: Response) => void
  const firstResponse = new Promise<Response>(resolve => { releaseFirst = resolve })
  let requests = 0
  const starts: number[] = []
  let finish!: () => void
  let fail!: (problem: unknown) => void
  const done = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject })
  const provider = deepseekProvider('test-key', 'https://fixture.example/asr', async () => {
    if (++requests === 1) return firstResponse
    return Response.json({ text: '第二段' })
  })
  const stream = provider.open(true, {
    ready() {},
    caption(caption) {
      starts.push(caption.startMs)
      if (starts.length === 2) finish()
    },
    fail,
  })
  for (let segment = 0; segment < 2; segment++) {
    for (let frame = 0; frame < 7; frame++) stream.push(Buffer.alloc(6400, 8))
    for (let frame = 0; frame < 3; frame++) stream.push(Buffer.alloc(6400))
  }
  assert.equal(requests, 1)
  releaseFirst(Response.json({ text: '第一段' }))
  await done
  stream.close()
  assert.equal(requests, 2)
  assert.deepEqual(starts, [0, 2000])
})

test('Qwen realtime consolidates confirmed and draft text on one ID, and finishes cleanly', { timeout: 5000 }, async t => {
  const server = createServer()
  const upstream = new WebSocketServer({ server })
  let onFinished!: () => void
  const finished = new Promise<void>(resolve => { onFinished = resolve })
  const audio = Buffer.alloc(6400, 9)
  upstream.on('connection', (socket, request) => {
    assert.equal(request.url, '/api-ws/v1/realtime?model=qwen3-asr-flash-realtime')
    assert.equal(request.headers.authorization, 'Bearer qwen-test-key')
    assert.equal(request.headers['x-dashscope-workspace'], 'test-workspace')
    const send = (type: string, fields = {}) => socket.send(JSON.stringify({ type, ...fields }))
    send('session.created')
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString())
      assert.equal(typeof message.event_id, 'string')
      switch (message.type) {
        case 'session.update':
          assert.deepEqual(message.session, {
            modalities: ['text'], input_audio_format: 'pcm', sample_rate: 16000,
            turn_detection: { type: 'server_vad', threshold: 0.2, silence_duration_ms: 400 },
          })
          send('session.updated')
          break
        case 'input_audio_buffer.append':
          assert.deepEqual(Buffer.from(message.audio, 'base64'), audio)
          send('input_audio_buffer.speech_started', { item_id: 'sentence', audio_start_ms: 50 })
          send('conversation.item.input_audio_transcription.text', { item_id: 'sentence', text: '确认', stash: '草稿' })
          send('input_audio_buffer.speech_stopped', { item_id: 'sentence', audio_end_ms: 180 })
          send('conversation.item.input_audio_transcription.completed', { item_id: 'sentence', transcript: '确认结果。' })
          break
        case 'session.finish':
          onFinished()
          send('session.finished')
          break
      }
    })
  })
  const url = await listen(server)
  t.after(() => { for (const socket of upstream.clients) socket.terminate(); upstream.close(); server.close() })
  const origin = await serve(t, [qwenAsrProvider('qwen-test-key', url.replace('http:', 'ws:'), 'test-workspace')])
  const { ws, messages } = client(t, origin, 'qwen-asr')
  await once(ws, 'message')
  const captions = new Promise<void>(resolve => {
    ws.on('message', () => { if (messages.length === 3) resolve() })
  })
  ws.send(audio)
  await captions
  assert.deepEqual(messages, [
    { type: 'ready' },
    { type: 'caption', id: 'sentence', text: '确认草稿', final: false, startMs: 50, endMs: 200 },
    { type: 'caption', id: 'sentence', text: '确认结果。', final: true, startMs: 50, endMs: 180 },
  ])
  ws.close()
  await finished
})

test('Omni realtime requests input transcription without generating a model reply', { timeout: 5000 }, async t => {
  const server = createServer()
  const upstream = new WebSocketServer({ server })
  const actions: string[] = []
  let onClosed!: () => void
  const closed = new Promise<void>(resolve => { onClosed = resolve })
  upstream.on('connection', (socket, request) => {
    assert.equal(request.url, '/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime')
    socket.once('close', onClosed)
    const send = (type: string, fields = {}) => socket.send(JSON.stringify({ type, ...fields }))
    send('session.created')
    socket.on('message', raw => {
      const { type, session } = JSON.parse(raw.toString())
      actions.push(type)
      if (type === 'session.update') {
        assert.deepEqual(session, {
          modalities: ['text'],
          audio: { input: { format: { type: 'pcm', sample_rate: 16000 } } },
          input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
          turn_detection: { type: 'server_vad', threshold: 0.2, silence_duration_ms: 400, create_response: false },
        })
        send('session.updated')
      } else if (type === 'input_audio_buffer.append') {
        send('conversation.item.input_audio_transcription.delta', { item_id: 'one', text: '', stash: '暂定' })
        send('response.text.delta', { delta: '忽略生成的回复' })
        send('conversation.item.input_audio_transcription.completed', { item_id: 'one', transcript: '最终。' })
      }
    })
  })
  const url = await listen(server)
  t.after(() => { for (const socket of upstream.clients) socket.terminate(); upstream.close(); server.close() })
  const origin = await serve(t, [qwenAsrProvider('test-key', url.replace('http:', 'ws:'), undefined, 'qwen-omni')])
  const { ws, messages } = client(t, origin, 'qwen-omni')
  await once(ws, 'message')
  const captions = new Promise<void>(resolve => {
    ws.on('message', () => { if (messages.length === 3) resolve() })
  })
  ws.send(Buffer.alloc(6400))
  await captions
  ws.close()
  await closed
  assert.deepEqual(messages, [
    { type: 'ready' },
    { type: 'caption', id: 'one', text: '暂定', final: false, startMs: 0, endMs: 200 },
    { type: 'caption', id: 'one', text: '最终。', final: true, startMs: 0, endMs: 200 },
  ])
  assert.deepEqual(actions, ['session.update', 'input_audio_buffer.append'])
})

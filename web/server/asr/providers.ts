import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'

export const sampleRate = 16_000
export const pcmBytesPerSecond = sampleRate * 2

export type Caption = { id: string; text: string; final: boolean; startMs: number; endMs: number }
export type Problem = { code: string; message: string; retryable: boolean }
type Sink = { ready(): void; caption(caption: Caption): void; fail(problem: Problem): void }
type Stream = { push(pcm: Buffer): void; close(): void }
type ProviderInfo = { id: 'dashscope' | 'qwen-asr' | 'qwen-omni' | 'deepseek'; label: string; streaming: boolean; fillers: boolean }
export type AsrProvider = { info: ProviderInfo; open(keepFillers: boolean, sink: Sink): Stream }

export const unavailable: Problem = { code: 'upstream_unavailable', message: '语音识别服务暂不可用。', retryable: true }
export const overloaded: Problem = { code: 'upstream_busy', message: '语音识别服务繁忙。', retryable: true }
const unauthorized: Problem = { code: 'upstream_auth', message: '语音识别服务鉴权失败，请检查服务端配置。', retryable: false }
const rejected: Problem = { code: 'upstream_rejected', message: '语音识别服务拒绝了请求，请检查模型与地域。', retryable: false }

function serviceProblem(code: unknown) {
  const name = String(code ?? '')
  if (/auth|access|permission|key|unauthor/i.test(name)) return unauthorized
  if (/quota|throttl|rate|limit|busy/i.test(name)) return overloaded
  if (/client|invalid|parameter|not.?found/i.test(name)) return rejected
  return unavailable
}

function httpProblem(status?: number) {
  if (status === 401 || status === 403) return unauthorized
  if (status === 429) return overloaded
  if (status && status >= 400 && status < 500) return rejected
  return unavailable
}

export function dashscopeProvider(key: string, endpoint: string, model = 'fun-asr-realtime', workspace?: string, pauseMs = 650): AsrProvider {
  return {
    info: { id: 'dashscope', label: '百炼 Fun-ASR', streaming: true, fillers: true },
    open(keepFillers, sink) {
      const id = randomUUID()
      const socket = new WebSocket(endpoint, {
        headers: { Authorization: 'Bearer ' + key, ...(workspace ? { 'X-DashScope-WorkSpace': workspace } : {}) },
        handshakeTimeout: 7000,
        maxPayload: 256 * 1024,
        perMessageDeflate: false,
      })
      let closed = false
      let audioBytes = 0
      const header = (action: string) => ({ action, task_id: id, streaming: 'duplex' })
      socket.once('open', () => {
        socket.send(JSON.stringify({
          header: header('run-task'),
          payload: {
            task_group: 'audio', task: 'asr', function: 'recognition', model,
            parameters: { format: 'pcm', sample_rate: sampleRate, disfluency_removal_enabled: !keepFillers,
              max_sentence_silence: pauseMs },
            input: {},
          },
        }))
      })
      socket.on('message', raw => {
        if (closed) return
        let event
        try { event = JSON.parse(raw.toString()) } catch { sink.fail(unavailable); return }
        if (event?.header?.task_id !== id) return
        switch (event.header.event) {
          case 'task-started':
            sink.ready()
            return
          case 'task-failed':
            sink.fail(serviceProblem(event.header.error_code))
            return
          case 'task-finished':
            sink.fail(unavailable)
            return
          case 'result-generated': {
            const sentence = event.payload?.output?.sentence
            if (!sentence || sentence.heartbeat || typeof sentence.text !== 'string') return
            const audioMs = audioBytes * 1000 / pcmBytesPerSecond
            const startMs = timestamp(sentence.begin_time, 0)
            const endMs = Math.max(startMs, timestamp(sentence.end_time, audioMs))
            const text = sentence.text.trim()
            if (text) sink.caption({ id: String(sentence.sentence_id ?? startMs), text,
              final: sentence.sentence_end === true, startMs, endMs })
          }
        }
      })
      socket.once('unexpected-response', (request, response) => {
        response.resume()
        if (!closed) sink.fail(httpProblem(response.statusCode))
        request.destroy()
      })
      socket.on('error', () => { if (!closed) sink.fail(unavailable) })
      socket.once('close', () => { if (!closed) sink.fail(unavailable) })
      return {
        push(pcm) {
          if (socket.readyState !== WebSocket.OPEN) { sink.fail(unavailable); return }
          if (socket.bufferedAmount > pcmBytesPerSecond * 2) { sink.fail(overloaded); return }
          audioBytes += pcm.length
          socket.send(pcm, { binary: true })
        },
        close() {
          closed = true
          if (socket.readyState !== WebSocket.OPEN) { socket.terminate(); return }
          socket.send(JSON.stringify({ header: header('finish-task'), payload: { input: {} } }))
          socket.close(1000)
          const timeout = setTimeout(() => socket.terminate(), 1000)
          timeout.unref()
          socket.once('close', () => clearTimeout(timeout))
        },
      }
    },
  }
}

export function qwenAsrProvider(key: string, endpoint: string, workspace?: string,
  variant: 'qwen-asr' | 'qwen-omni' = 'qwen-asr'): AsrProvider {
  const omni = variant === 'qwen-omni'
  const url = new URL(endpoint)
  url.pathname = '/api-ws/v1/realtime'
  url.searchParams.set('model', omni ? 'qwen3.8-omni-flash-realtime' : 'qwen3-asr-flash-realtime')
  return {
    info: { id: variant, label: omni ? '百炼 Qwen3.8 Omni' : '百炼 Qwen3-ASR Flash', streaming: true, fillers: false },
    open(_keepFillers, sink) {
      const socket = new WebSocket(url, {
        headers: { Authorization: 'Bearer ' + key, ...(workspace ? { 'X-DashScope-WorkSpace': workspace } : {}) },
        handshakeTimeout: 7000, maxPayload: 256 * 1024, perMessageDeflate: false,
      })
      let closing = false
      let audioBytes = 0
      const ranges = new Map<string, { startMs?: number; endMs?: number }>()
      const send = (type: string, payload: object = {}) => socket.send(JSON.stringify({ event_id: randomUUID(), type, ...payload }))
      socket.on('message', raw => {
        let event
        try { event = JSON.parse(raw.toString()) } catch { if (!closing) sink.fail(unavailable); return }
        const type = event?.type
        if (type === 'session.finished') {
          if (closing) socket.close(1000)
          else sink.fail(unavailable)
          return
        }
        if (closing) return
        if (type === 'error') { sink.fail(serviceProblem(event.error?.code)); return }
        if (type === 'session.created') {
          const turnDetection = { type: 'server_vad', threshold: 0.2, silence_duration_ms: 400 }
          const session = omni ? {
            modalities: ['text'], audio: { input: { format: { type: 'pcm', sample_rate: sampleRate } } },
            input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
            turn_detection: { ...turnDetection, create_response: false },
          } : {
            modalities: ['text'], input_audio_format: 'pcm', sample_rate: sampleRate, turn_detection: turnDetection,
          }
          send('session.update', { session })
          return
        }
        if (type === 'session.updated') { sink.ready(); return }

        const id = event?.item_id
        if (typeof id !== 'string' || !id) return
        const audioMs = audioBytes * 1000 / pcmBytesPerSecond
        const range = ranges.get(id) ?? {}
        if (type === 'input_audio_buffer.speech_started' || type === 'input_audio_buffer.speech_stopped') {
          if (type === 'input_audio_buffer.speech_started') range.startMs = timestamp(event.audio_start_ms, audioMs)
          else range.endMs = timestamp(event.audio_end_ms, audioMs)
          ranges.set(id, range)
          if (ranges.size > 32) ranges.delete(ranges.keys().next().value!)
          return
        }
        const partial = type === (omni ? 'conversation.item.input_audio_transcription.delta'
          : 'conversation.item.input_audio_transcription.text')
        const completed = type === 'conversation.item.input_audio_transcription.completed'
        const failed = type === 'conversation.item.input_audio_transcription.failed'
        if (!partial && !completed && !failed) return
        const readText = (field: unknown) => typeof field === 'string' ? field : ''
        const text = partial ? readText(event.text) + readText(event.stash) : readText(event.transcript)
        const startMs = range.startMs ?? 0
        if (!partial) ranges.delete(id)
        if (text.trim() || !partial) {
          sink.caption({ id, text: text.trim(), final: !partial, startMs, endMs: Math.max(startMs, range.endMs ?? audioMs) })
        }
      })
      socket.once('unexpected-response', (request, response) => {
        response.resume()
        if (!closing) sink.fail(httpProblem(response.statusCode))
        request.destroy()
      })
      socket.on('error', () => { if (!closing) sink.fail(unavailable) })
      socket.once('close', () => { if (!closing) sink.fail(unavailable) })
      return {
        push(pcm) {
          if (socket.readyState !== WebSocket.OPEN) { sink.fail(unavailable); return }
          if (socket.bufferedAmount > pcmBytesPerSecond * 3) { sink.fail(overloaded); return }
          audioBytes += pcm.length
          send('input_audio_buffer.append', { audio: pcm.toString('base64') })
        },
        close() {
          closing = true
          ranges.clear()
          if (socket.readyState !== WebSocket.OPEN) { socket.terminate(); return }
          if (omni) { socket.close(1000); return }
          send('session.finish')
          const timeout = setTimeout(() => socket.terminate(), 1000)
          timeout.unref()
          socket.once('close', () => clearTimeout(timeout))
        },
      }
    },
  }
}

function timestamp(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : Math.round(fallback)
}

function asWave(chunks: Buffer[], length: number) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)  // PCM
  header.writeUInt16LE(1, 22)  // Mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(pcmBytesPerSecond, 28)
  header.writeUInt16LE(2, 32)  // Bytes per sample
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(length, 40)
  return Buffer.concat([header, ...chunks], length + header.length)
}

// This checks for a quiet tail when choosing a cut. It intentionally keeps
// quiet frames inside each segment and preserves the session time base.
function quiet(pcm: Buffer) {
  let square = 0
  let count = 0
  for (let offset = 0; offset < pcm.length; offset += 8) {
    square += pcm.readInt16LE(offset) ** 2
    count++
  }
  return square < count * 164 ** 2
}

export function deepseekProvider(key: string, endpoint = 'https://api.deepseek.com/v1/tools/asr', request = fetch): AsrProvider {
  return {
    info: { id: 'deepseek', label: 'DeepSeek ASR', streaming: false, fillers: false },
    open(_keepFillers, sink) {
      const stop = new AbortController()
      let chunks: Buffer[] = []
      let length = 0
      let timeBytes = 0
      let anyVoice = false
      let trailingQuiet = 0
      let inFlight = false
      let pending: { wave: Buffer; startMs: number; endMs: number } | undefined

      async function transcribe({ wave, startMs, endMs }: NonNullable<typeof pending>) {
        inFlight = true
        try {
          const form = new FormData()
          form.set('file', new Blob([new Uint8Array(wave)], { type: 'audio/wav' }), 'segment.wav')
          const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)])
          const response = await request(endpoint, { method: 'POST', headers: { Authorization: 'Bearer ' + key },
            body: form, redirect: 'error', signal })
          if (stop.signal.aborted) return
          if (!response.ok) {
            void response.body?.cancel().catch(() => {})
            sink.fail(httpProblem(response.status))
            return
          }
          const result = await response.json()
          if (typeof result?.text !== 'string') { sink.fail(unavailable); return }
          const text = result.text.trim()
          if (!stop.signal.aborted && text) sink.caption({ id: String(startMs), text, final: true, startMs, endMs })
        } catch {
          if (!stop.signal.aborted) sink.fail(unavailable)
        } finally {
          inFlight = false
          const next = pending
          pending = undefined
          if (next && !stop.signal.aborted) void transcribe(next)
        }
      }

      // Keep open() synchronous so the gateway owns the stream before sending ready.
      queueMicrotask(() => { if (!stop.signal.aborted) sink.ready() })
      return {
        push(pcm) {
          chunks.push(pcm)
          length += pcm.length
          if (quiet(pcm)) trailingQuiet += pcm.length
          else { anyVoice = true; trailingQuiet = 0 }
          if (length < pcmBytesPerSecond * 5 && (length < pcmBytesPerSecond * 2 || trailingQuiet < pcmBytesPerSecond * .4)) return
          const startMs = Math.round(timeBytes * 1000 / pcmBytesPerSecond)
          timeBytes += length
          const endMs = Math.round(timeBytes * 1000 / pcmBytesPerSecond)
          if (anyVoice) {
            if (pending) { sink.fail(overloaded); return }
            const segment = { wave: asWave(chunks, length), startMs, endMs }
            if (inFlight) pending = segment
            else void transcribe(segment)
          }
          chunks = []
          length = 0
          anyVoice = false
          trailingQuiet = 0
        },
        close() {
          stop.abort()
          chunks = []
          pending = undefined
        },
      }
    },
  }
}

export function configuredProviders(env: NodeJS.ProcessEnv) {
  const providers: AsrProvider[] = []
  const dashscopeKey = env.DASHSCOPE_API_KEY?.trim()
  if (dashscopeKey) {
    const international = env.DD_ASR_DASHSCOPE_REGION === 'singapore'
    const host = international ? 'dashscope-intl.aliyuncs.com' : 'dashscope.aliyuncs.com'
    const endpoint = env.DD_ASR_DASHSCOPE_URL?.trim() || 'wss://' + host + '/api-ws/v1/inference'
    if (!/^wss:\/\/(?:dashscope(?:-intl)?\.aliyuncs\.com|[a-z0-9.-]+\.maas\.aliyuncs\.com)\/api-ws\/v1\/inference$/i.test(endpoint)) {
      console.warn('DD ASR: DD_ASR_DASHSCOPE_URL must be a Model Studio WebSocket endpoint')
    } else {
      const workspace = env.DD_ASR_DASHSCOPE_WORKSPACE?.trim()
      const pause = Number(env.DD_ASR_DASHSCOPE_PAUSE_MS)
      const pauseMs = Number.isInteger(pause) && pause >= 200 && pause <= 6000 ? pause : undefined
      providers.push(dashscopeProvider(dashscopeKey, endpoint, env.DD_ASR_DASHSCOPE_MODEL?.trim() || undefined,
        workspace, pauseMs))
      providers.push(qwenAsrProvider(dashscopeKey, endpoint, workspace))
      providers.push(qwenAsrProvider(dashscopeKey, endpoint, workspace, 'qwen-omni'))
    }
  }
  const deepseekKey = env.DEEPSEEK_API_KEY?.trim()
  if (deepseekKey) providers.push(deepseekProvider(deepseekKey))
  return providers
}

// A single Rust worker handles all subscribed rooms. Requests and replies are length-prefixed.
import { spawn } from 'node:child_process'

export const maxBatch = 2 * 1024 * 1024 + 4
export function packFrames(frames) {
  const length = frames.reduce((n, frame) => n + 4 + frame.length, 0)
  if (!length || length > maxBatch) throw Error('decoder batch limit')
  const result = Buffer.allocUnsafe(length)
  let offset = 0
  for (const frame of frames) {
    result.writeUInt32BE(frame.length, offset)
    frame.copy(result, offset + 4)
    offset += 4 + frame.length
  }
  return result
}
const unsafeIntHint = /[1-9]\d{15}/
const positiveUnsafeIntToken = /^[1-9]\d{15,19}$/
function parseBiliJson(text) {
  if (!unsafeIntHint.test(text)) return JSON.parse(text)
  return JSON.parse(text, (_key, value, context) => (
    typeof value === 'number'
    && !Number.isSafeInteger(value)
    && typeof context?.source === 'string'
    && positiveUnsafeIntToken.test(context.source)
  ) ? context.source : value)
}

function recordingRows(buffer) {
  if (buffer[0] !== 1) throw Error('invalid recording batch')
  const rows = []
  for (let offset = 1; offset < buffer.length;) {
    const op = buffer[offset]
    const length = buffer.readUInt32BE(offset + 1)
    offset += 5
    if (length > buffer.length - offset) throw Error('invalid recording record')
    const json = buffer.toString('utf8', offset, offset + length)
    const value = parseBiliJson(json)
    rows.push(op === 5 ? [op, value, json] : [op, value])
    offset += length
  }
  return rows
}

export function createDecoder(executable) {
  let child, timer, expected
  let pending = [], queuedBytes = 0
  function reset() {
    clearTimeout(timer)
    const old = child
    child = undefined
    old?.kill()
    const waiting = pending
    pending = []
    expected = undefined
    queuedBytes = 0
    for (const item of waiting) item.reject(Error('decoder stopped'))
  }
  function deadline() {
    clearTimeout(timer)
    if (pending.length) timer = setTimeout(reset, 10_000).unref()
  }
  function start() {
    const worker = spawn(executable, ['--dd-decode-ws'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    child = worker
    const failed = () => { if (child === worker) reset() }
    worker.once('error', failed)
    worker.once('close', failed)
    worker.stdin.on('error', failed)
    worker.stdout.on('error', failed)
    worker.stdout.on('readable', () => {
      if (child !== worker) return
      while (pending.length) {
        if (expected === undefined) {
          const header = worker.stdout.read(4)
          if (!header) return
          expected = header.readUInt32BE()
          if (!expected || expected > 4 * 1024 * 1024) return failed()
        }
        const payload = worker.stdout.read(expected)
        if (!payload) return
        expected = undefined
        const item = pending.shift()
        queuedBytes -= item.size
        try {
          const events = item.archive ? recordingRows(payload) : parseBiliJson(payload.toString('utf8'))
          if (!Array.isArray(events)) throw Error('invalid batch')
          item.resolve(events)
        } catch { item.reject(Error('invalid batch')) }
        deadline()
      }
    })
    return worker
  }
  function decode(batch, archive = false) {
    if (!batch.length || batch.length > maxBatch || pending.length >= 32 || queuedBytes + batch.length > 8 * 1024 * 1024) {
      return Promise.reject(Error('decoder capacity'))
    }
    return new Promise((resolve, reject) => {
      const worker = child ?? start()
      pending.push({ size: batch.length, archive, resolve, reject })
      queuedBytes += batch.length
      if (pending.length === 1) deadline()
      const header = Buffer.allocUnsafe(4)
      const format = archive === 'all' ? 0xc0000000 : archive ? 0x80000000 : 0
      header.writeUInt32BE(batch.length + format)
      worker.stdin.cork()
      worker.stdin.write(header)
      worker.stdin.write(batch)
      worker.stdin.uncork()
    })
  }
  function prepare() {
    if (child) return
    // If the OS cannot start a process yet, the normal decode/fallback path handles the frame.
    try { start() } catch { /* Retry on first use. */ }
  }
  return { prepare, decode, close: reset }
}

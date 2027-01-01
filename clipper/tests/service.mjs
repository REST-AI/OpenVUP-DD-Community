// Local media only. Exercise the real gateway, worker and FFmpeg binaries.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createClipper } from '../../web/server/clipper.ts'

const binary =
  process.env.DD_CLIPPER_BIN ||
  resolve(import.meta.dirname, '../target/debug/dd-clipper' + (process.platform === 'win32' ? '.exe' : ''))
const output = mkdtempSync(join(tmpdir(), 'dd clip test-'))
const key = 'a'.repeat(64)
const sources = ['a', 'b', 'silent'].map((sourceId) => ({
  sourceId,
  name: sourceId,
  roomId: sourceId,
  sourceType: 'local',
  url: join(output, sourceId === 'silent' ? 'silent.ts' : 'source.ts'),
}))
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { timeout: 60000 })
let child, exit, origin, selection
const control = (payload) => child.stdin.write(JSON.stringify(payload) + '\n')
async function api(path, body, status = 200, method = body ? 'POST' : 'GET') {
  const response = await fetch(origin + path, {
    method,
    headers: { 'x-dd-clipper': key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  })
  assert.equal(response.status, status, path + ' returned ' + response.status)
  return response
}
async function until(check) {
  for (let n = 0; n < 900; n++) {
    const result = await check()
    if (result) return result
    await sleep(100)
  }
  assert.fail('timeout waiting for worker')
}
async function submit(body) {
  return (await (await api('/api/dd/clips/export', body, 202)).json()).job
}
const request = (clientRequestId, extra = {}) => ({
  ...selection,
  clientRequestId,
  title: '测试 / 切片',
  mode: 'single',
  container: 'mp4',
  remuxOnly: true,
  sidecarAss: false,
  ...extra,
})
const getSources = async () => (await (await api('/api/dd/dvr/sources')).json()).sources
const jobs = async () => (await (await api('/api/dd/clips/jobs')).json()).jobs
const angle = ({ sourceId, sessionId }, i) => ({ sourceId, sessionId, role: i ? 'angle' : 'primary' })
before(async () => {
  ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    '12',
    '-c:v',
    'libx264',
    '-g',
    '60',
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    sources[0].url,
  )
  ffmpeg('-i', sources[0].url, '-an', '-c', 'copy', sources[2].url)
  child = spawn(binary, [], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env,
      TMPDIR: output, TMP: output, TEMP: output,
      DD_CLIP_TOKEN: key,
      DD_CLIP_OUTPUT: output,
      DD_CLIP_LIBRARY: output,
    },
  })
  exit = once(child, 'exit')
  const [port] = await once(createInterface({ input: child.stdout }), 'line', {
    signal: AbortSignal.timeout(15000),
  })
  origin = 'http://127.0.0.1:' + port
  control({
    type: 'sources',
    sources: [...sources, { ...sources[0], sourceId: 'bad', url: join(output, 'missing') }],
  })
  const ready = await until(async () => {
    const items = await getSources()
    return items.length === 3 && items
  })
  assert.ok(ready.every((s) => s.liveEdgeMs <= Date.now() + 50 && s.liveEdgeMs - s.bufferStartMs > 11000))
  const inMs = Math.max(...ready.map((s) => s.bufferStartMs)) + 1234
  selection = { sources: [angle(ready[0], 0)], inMs, outMs: inMs + 4111 }
  control({
    type: 'comments',
    comments: [inMs - 10, inMs + 100, inMs + 5000].map((at) => ({ roomId: 'a', at, text: '{test}你好' })),
  })
})
after(async () => {
  if (child) {
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 5000)
    const [code] = await exit
    clearTimeout(timer)
    assert.equal(code, 0)
  }
  rmSync(output, { recursive: true, force: true })
})

test('private worker, closed segments, actual audio peaks and silent video', async () => {
  assert.equal((await fetch(origin + '/api/dd/dvr/sources')).status, 403)
  const items = await getSources()
  assert.ok(!JSON.stringify(items).includes(output))
  const playlist = await (await api(items[0].playableUrl)).text()
  assert.match(playlist, /#EXT-X-ENDLIST/)
  const segment = new URL(
    playlist.split('\n').find((line) => line.endsWith('.ts')),
    origin + items[0].playableUrl,
  )
  assert.equal(new Uint8Array(await (await api(segment.pathname)).arrayBuffer())[0], 0x47)
  for (const s of items) {
    const q = new URLSearchParams({
      sourceId: s.sourceId,
      sessionId: s.sessionId,
      startMs: selection.inMs,
      endMs: selection.outMs,
      buckets: 64,
    })
    const { audioPeaks: peaks, sprites } = await (await api('/api/dd/dvr/preview?' + q)).json()
    if (s.sourceId === 'a') {
      const image = await api(sprites[0].url)
      assert.equal(image.headers.get('content-type'), 'image/jpeg')
      assert.equal(Buffer.from(await image.arrayBuffer()).readUInt16BE(), 0xffd8)
    }
    assert.equal(peaks.length, 64)
    assert.equal(Math.max(...peaks) > 0, s.hasAudio)
    q.set('buckets', '1000000')
    await api('/api/dd/dvr/preview?' + q, undefined, 400)
  }
})
test('reject URLs, stale sessions, reversed and expired ranges', async () => {
  for (const [extra, status] of [
    [{ url: sources[0].url }, 422],
    [{ inMs: selection.outMs }, 400],
    [{ inMs: selection.inMs - 10000 }, 409],
    [{ sources: [{ ...selection.sources[0], sessionId: 'old' }] }, 404],
  ]) {
    await api('/api/dd/clips/export', request('reject', extra), status)
  }
  assert.equal((await jobs()).length, 0)
})
test('remux, SSE, idempotency, ASS, scoped downloads and persistent files after DELETE', async () => {
  const stream = await api('/api/dd/clips/jobs/stream')
  const req = request('mp4', { sidecarAss: true })
  const job = await submit(req)
  assert.equal((await submit(req)).jobId, job.jobId)
  await api('/api/dd/clips/export', { ...req, title: 'changed' }, 409)
  let data = ''
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    data += chunk
    if (data.includes('"completed"') || data.includes('"failed"')) break
  }
  assert.match(data, /event: job-update[\s\S]*queued[\s\S]*running[\s\S]*completed/)
  const [file] = (await jobs())[0].outputs
  const ass = await (await api(file.sidecarAssUrl)).text()
  assert.equal(ass.match(/^Dialogue:/gm)?.length, 1)
  assert.match(ass, /你好/)
  assert.ok(!ass.includes('{'))
  const dest = join(
    output,
    readdirSync(output).find((d) => d.endsWith(job.jobId.slice(0, 12))),
    file.filename,
  )
  const bytes = Buffer.from(await (await api(file.downloadUrl)).arrayBuffer())
  assert.equal(bytes.length, file.sizeBytes)
  assert.deepEqual(bytes, readFileSync(dest))
  inspect(dest, true)
  await api(file.downloadUrl.replace('.mp4', '.mov'), undefined, 404)
  for (let n = 0; n < 2; n++) await api('/api/dd/clips/jobs/' + job.jobId, undefined, 204, 'DELETE')
  await api(file.downloadUrl, undefined, 404)
  assert.deepEqual(readFileSync(dest), bytes)
})
test('desktop snapshots the chosen folder on enqueue and journals only published files', async () => {
  const folder = mkdtempSync(join(output, '自选目录-'))
  const prefs = join(output, 'clip-folder.json')
  const history = () => JSON.parse(readFileSync(join(output, 'clip-history.json'), 'utf8'))
  writeFileSync(prefs, JSON.stringify(folder))
  const job = await submit(request('library-folder'))
  rmSync(prefs)
  const done = await until(async () => (await jobs()).find(j => j.jobId === job.jobId && j.status === 'completed'))
  const saved = history().find(h => h.jobId === job.jobId)
  assert.equal(saved.directory, join(folder, done.title + '-' + job.jobId.slice(0, 12)))
  const file = join(saved.directory, saved.files[0])
  assert.equal(done.outputs[0].path, file)
  inspect(file, true)
  await api('/api/dd/clips/jobs/' + job.jobId, undefined, 204, 'DELETE')
  assert.ok(history().some(h => h.jobId === job.jobId))
  writeFileSync(prefs, JSON.stringify(sources[0].url))
  try {
    const failed = await submit(request('library-unwritable'))
    await until(async () => (await jobs()).find(j => j.jobId === failed.jobId && j.status === 'failed'))
    assert.ok(!history().some(h => h.jobId === failed.jobId))
  } finally { rmSync(prefs) }
})

function inspect(dest, audio) {
  const { streams } = JSON.parse(
    execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,start_time,duration,width',
      '-of',
      'json',
      dest,
    ]),
  )
  assert.deepEqual(
    streams.map((s) => s.codec_type),
    audio ? ['video', 'audio'] : ['video'],
  )
  for (const track of streams) {
    assert.ok(Math.abs(Number(track.start_time)) < 0.15)
    assert.ok(Math.abs(Number(track.duration) + Number(track.start_time) - 4.111) < 0.25)
  }
  ffmpeg('-xerror', '-i', dest, '-f', 'null', '-')
  return streams[0].width
}
for (const mode of ['single', 'sync-multi-files', 'side-by-side', 'silent']) {
  test('decode exported tracks for ' + mode, async () => {
    const all = await getSources()
    const selected = mode === 'silent' ? all.slice(2) : all.slice(0, mode === 'single' ? 1 : 2)
    const job = await submit(
      request(mode, {
        mode: mode === 'silent' ? 'single' : mode,
        sources: selected.map(angle),
        container: mode === 'single' ? 'mov' : 'mp4',
        remuxOnly: mode === 'sync-multi-files' || mode === 'silent',
      }),
    )
    const result = await until(async () => {
      const item = (await jobs()).find((j) => j.jobId === job.jobId)
      return ['completed', 'failed'].includes(item.status) && item
    })
    assert.equal(result.status, 'completed')
    assert.equal(result.outputs.length, mode === 'sync-multi-files' ? 2 : 1)
    for (const file of result.outputs) {
      const dest = join(
        output,
        readdirSync(output).find((d) => d.endsWith(job.jobId.slice(0, 12))),
        file.filename,
      )
      assert.equal(inspect(dest, mode !== 'silent'), mode === 'side-by-side' ? 2560 : 320)
    }
  })
}
const dialogue = {
  burnIn: true,
  cues: [
    { startMs: 300, endMs: 900, text: 'Hello 你好', style: 'quote' },
    { startMs: 2100, endMs: 2850, text: 'Again!', style: 'emphasis' },
  ],
}
const finished = (job) =>
  until(async () => {
    const item = (await jobs()).find((j) => j.jobId === job.jobId)
    return item && ['completed', 'failed'].includes(item.status) && item
  })
const movie = (job) =>
  join(
    output,
    readdirSync(output).find((d) => d.endsWith(job.jobId.slice(0, 12))),
    job.outputs[0].filename,
  )

// Compare the subtitle region to the same transcode without subtitles, including
// gaps on both sides. The selection starts between two keyframes.
function checkBurn(clean, burned) {
  function pixels(file) {
    return ffmpeg(
      '-i',
      file,
      '-vf',
      'fps=10,scale=320:180,crop=320:42:0:138',
      '-pix_fmt',
      'gray',
      '-f',
      'rawvideo',
      '-',
    )
  }
  const a = pixels(clean),
    b = pixels(burned)
  const differences = [0, 5, 14, 23, 32].map((frame) => {
    const start = frame * 320 * 42
    const line = a.subarray(start, start + 320 * 42)
    return line.reduce((sum, v, i) => sum + (Math.abs(v - b[start + i]) > 60 ? 1 : 0), 0)
  })
  assert.deepEqual(
    differences.map((n) => n > 60),
    [false, true, false, true, false],
    String(differences),
  )
}

test('validate dialogue, refuse paths and incompatible export modes', async () => {
  const args = { dialogue, remuxOnly: false }
  for (const [extra, status, code] of [
    [{ dialogue }, 400, 'INVALID_DIALOGUE_MODE'],
    [{ ...args, dialogue: { ...dialogue, cues: [] } }, 400, 'INVALID_DIALOGUE'],
    [{ ...args, dialogue: { ...dialogue, cues: dialogue.cues.toReversed() } }, 400, 'INVALID_DIALOGUE'],
    [{ ...args, dialogue: { ...dialogue, cues: [{ startMs: 0, endMs: 5000, text: 'x' }] } }, 400, 'INVALID_DIALOGUE'],
    [{ ...args, dialogue: { ...dialogue, filename: 'movie.ass' } }, 422],
    [{ ...args, fromOutput: { jobId: 'a', index: 0 } }, 400, 'INVALID_RECUT'],
    [{ ...args, sources: [], fromOutput: { jobId: 'a', index: 0, path: '/file' } }, 422],
    [{ ...args, sources: [], fromOutput: { jobId: 'a', index: 0 } }, 404],
  ]) {
    const res = await api('/api/dd/clips/export', request('bad-cue', extra), status)
    if (code) assert.equal((await res.json()).code, code)
  }
})
test('separate dialogue files on remux and real burn-in on a non-keyframe DVR selection', async (t) => {
  const { capabilities } = await (await api('/api/dd/dvr/sources')).json()
  const side = await finished(
    await submit(request('speech', { sidecarAss: true, dialogue: { ...dialogue, burnIn: false } })),
  )
  assert.equal(side.status, 'completed')
  const file = side.outputs[0]
  assert.ok(!(await (await api(file.sidecarAssUrl)).text()).includes('Hello'))
  const ass = await (await api(file.dialogueAssUrl)).text()
  assert.match(ass, /0:00:00.30,0:00:00.90,Quote/)
  assert.ok(!ass.includes('test'))
  assert.match(await (await api(file.dialogueSrtUrl)).text(), /00:00:00,300 --> 00:00:00,900\nHello 你好/)
  assert.equal(file.burnedIn, false)
  const body = request('burn', { remuxOnly: false, dialogue, title: "测'试,[]: 你好" })
  if (!capabilities.supportsBurnIn) {
    const response = await api('/api/dd/clips/export', body, 422)
    assert.equal((await response.json()).code, 'BURN_IN_UNAVAILABLE')
    t.diagnostic('No ass filter; verified explicit rejection')
    return
  }
  const clean = await finished(await submit(request('clean', { remuxOnly: false })))
  const burned = await finished(await submit(body))
  assert.equal(burned.status, 'completed')
  assert.equal(burned.outputs[0].burnedIn, true)
  await api('/api/dd/clips/export', { ...body, dialogue: { ...dialogue, burnIn: false } }, 409)
  assert.ok(!JSON.stringify(burned).includes('Hello'))
  checkBurn(movie(clean), movie(burned))
})

test('offline edit can be replayed on the same local original without a running worker', async () => {
  const src = join(output, 'take.mp4')
  ffmpeg('-i', sources[2].url, '-c', 'copy', src)
  const edit = { title: 'offline', inMs: 470, outMs: 4581, dialogue: { ...dialogue, burnIn: false } }
  const json = join(output, 'local-edit.json')
  writeFileSync(json, JSON.stringify(edit))
  const run = (path) =>
    execFileSync(binary, ['finish', src, path], {
      env: { ...process.env, DD_CLIP_OUTPUT: output },
      timeout: 30000,
      stdio: 'pipe',
    })
      .toString()
      .trim()
  const file = run(json)
  inspect(file, false)
  const saved = join(file, '..', 'edit.json')
  assert.deepEqual(JSON.parse(readFileSync(saved)), edit)
  const second = run(saved)
  assert.notEqual(file, second)
  inspect(second, false)
  writeFileSync(json, JSON.stringify({ ...edit, outMs: 99999 }))
  assert.throws(() => run(json), /INVALID_RANGE/)
  assert.ok(!readdirSync(output).some((name) => name.startsWith('.partial-')))
})
test('export payload limit permits longer edits and rejects oversized bodies', async () => {
  const cues = Array.from({ length: 350 }, (_, i) => ({ startMs: i * 11, endMs: i * 11 + 10, text: '字幕'.repeat(20) }))
  const job = await finished(await submit(request('long', { dialogue: { burnIn: false, cues } })))
  assert.equal(job.status, 'completed')
  await api('/api/dd/clips/export', request('large', { title: 'x'.repeat(262145) }), 413)
})

test('bounded queue, cancellation and source removal', async () => {
  const angles = (await getSources()).slice(0, 2).map(angle)
  const make = (i) => request('busy' + i, { mode: 'side-by-side', sources: angles, remuxOnly: false })
  const batch = await Promise.all([0, 1, 2, 3].map((i) => submit(make(i))))
  await api('/api/dd/clips/export', make(4), 503)
  for (const job of batch) await api('/api/dd/clips/jobs/' + job.jobId, undefined, 204, 'DELETE')
  control({ type: 'sources', sources: [] })
  await until(async () => !(await getSources()).length)
  await until(() => !readdirSync(output).some((name) => name.startsWith('.partial-')))
  assert.ok(!(await jobs()).some((j) => j.clientRequestId.startsWith('busy')))
})
test('recut saved MP4 after source eviction without consulting DVR or losing the original', async () => {
  control({ type: 'sources', sources: sources.slice(0, 1) })
  const source = await until(async () => (await getSources()).find((s) => s.sourceId === 'a'))
  const parent = await finished(
    await submit(
      request('original', {
        sources: [angle(source, 0)],
        inMs: source.bufferStartMs + 810,
        outMs: source.bufferStartMs + 4921,
      }),
    ),
  )
  assert.equal(parent.status, 'completed')
  control({ type: 'sources', sources: [] })
  await until(async () => !(await getSources()).length)
  const before = readFileSync(movie(parent))
  const fromOutput = { jobId: parent.jobId, index: 0 }
  const body = request('recut', { fromOutput, sources: undefined, remuxOnly: false, inMs: 734, outMs: 3834 })
  await api('/api/dd/clips/export', { ...body, outMs: 4500 }, 400)
  await api('/api/dd/clips/export', { ...body, fromOutput: { ...fromOutput, index: 1 } }, 404)
  const clean = await finished(await submit(body))
  assert.equal(clean.status, 'completed')
  const { capabilities } = await (await api('/api/dd/dvr/sources')).json()
  const withText = {
    ...body,
    clientRequestId: 'recut-subs',
    dialogue: { ...dialogue, burnIn: capabilities.supportsBurnIn },
  }
  const job = await submit(withText)
  await api('/api/dd/clips/jobs/' + parent.jobId, undefined, 204, 'DELETE')
  const final = await finished(job)
  assert.equal(final.status, 'completed')
  assert.equal((await submit(withText)).jobId, job.jobId)
  assert.equal(final.outputs[0].hasAudio, true)
  assert.ok(Math.abs(final.outputs[0].durationMs - 3100) < 70)
  if (capabilities.supportsBurnIn) {
    checkBurn(movie(clean), movie(final))
    const repeated = { ...withText, clientRequestId: 'double', fromOutput: {jobId:final.jobId,index:0}, inMs:0,outMs:3050 }
    const result = await api('/api/dd/clips/export', repeated, 400)
    assert.equal((await result.json()).code, 'ALREADY_SUBTITLED')
  }
  rmSync(movie(clean))
  const missing = await finished(await submit({ ...body, clientRequestId: 'moved',
    fromOutput: { jobId: clean.jobId, index: 0 }, inMs: 0, outMs: 2000 }))
  assert.equal(missing.status, 'failed')
  assert.equal(missing.error.code, 'CLIP_MISSING')
  assert.ok(!readdirSync(output).some((name) => name.startsWith('.partial-')))
  assert.deepEqual(readFileSync(movie(parent)), before)
  await api('/api/dd/clips/export', { ...body, clientRequestId: 'lost' }, 404)
})

test('loopback Node gateway enforces origin and passes through a real export', async (t) => {
  const config = join(output, 'input.json')
  writeFileSync(config, JSON.stringify(sources.slice(0, 1)))
  Object.assign(process.env, {
    DD_CLIPPER_BIN: binary,
    DD_CLIP_OUTPUT: output,
    DD_CLIP_SOURCES: config,
    DD_REQUIRE_LOGIN: '0',
    DD_CLIPPER: '1',
  })
  const gateway = createClipper()
  const server = createServer((req, res) => gateway.proxy(req, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    gateway.close()
    server.close()
  })
  const host = 'http://127.0.0.1:' + server.address().port
  const url = host + '/api/dd/dvr/sources'
  assert.equal((await fetch(url, { headers: { origin: 'https://other.invalid' } })).status, 403)
  assert.equal((await fetch(host + '/api/dd/clips/export', { method: 'POST', body: '{}' })).status, 415)
  const item = await until(async () => (await (await fetch(url)).json()).sources[0])
  const body = request('gateway', {
    sources: [angle(item, 0)],
    inMs: item.bufferStartMs + 1500,
    outMs: item.bufferStartMs + 5611,
  })
  const accepted = await fetch(host + '/api/dd/clips/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: host },
    body: JSON.stringify(body),
  })
  assert.equal(accepted.status, 202)
  const result = await until(async () => {
    const [job] = (await (await fetch(host + '/api/dd/clips/jobs')).json()).jobs
    return job && ['completed', 'failed'].includes(job.status) && job
  })
  assert.equal(result.status, 'completed')
  const file = result.outputs[0]
  const bytes = Buffer.from(await (await fetch(host + file.downloadUrl)).arrayBuffer())
  assert.equal(bytes.length, file.sizeBytes)
  const review = host + file.previewUrl
  const head = await fetch(review, { method: 'HEAD' })
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.equal(head.headers.get('content-disposition'), null)
  assert.equal(Number(head.headers.get('content-length')), bytes.length)
  for (const [range, start, end] of [
    ['bytes=0-1', 0, 2],
    ['bytes=-8', bytes.length - 8, bytes.length],
    ['bytes=42-', 42, bytes.length],
  ]) {
    const res = await fetch(review, { headers: { range } })
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end - 1}/${bytes.length}`)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(start, end))
  }
  const invalid = await fetch(review, { headers: { range: 'bytes=' + bytes.length + '-' } })
  assert.equal(invalid.status, 416)
  assert.equal(invalid.headers.get('content-range'), 'bytes */' + bytes.length)
  assert.equal((await fetch(review.replace('.mp4', '.ass'))).status, 404)
  assert.equal((await fetch(review, { headers: { origin: 'https://other.invalid' } })).status, 403)
})

test('renewed source survives a failed reconnect until the first new segment', async (t) => {
  const fixture = createServer((req, res) => {
    if (req.url !== '/stream.flv?new') return res.writeHead(410).end()
    res.setHeader('content-type', 'video/mp2t')
    res.end(readFileSync(sources[0].url))
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  t.after(() => fixture.close())
  const select = (url) => control({ type: 'sources', sources: [{ ...sources[0], sourceType: 'bilibili', url }] })
  select(sources[0].url)
  const first = await until(async () => (await getSources())[0])
  const base = 'http://127.0.0.1:' + fixture.address().port + '/stream.flv?'
  select(base + 'expired')
  await sleep(3000)
  assert.equal((await getSources())[0]?.sessionId, first.sessionId)
  select(base + 'new')
  await until(async () => {
    const [current] = await getSources()
    assert.ok(current)
    return current.sessionId !== first.sessionId
  })
  await api(first.playableUrl, undefined, 404)
  control({ type: 'sources', sources: [] })
})

test('waveform starts at the first picture after an audio-only preroll', async () => {
  const url = join(output, 'preroll.ts')
  ffmpeg('-itsoffset', '1', '-i', sources[0].url, '-i', sources[0].url,
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-af', 'adelay=1000:all=1', '-c:a', 'aac', '-t', '5', url)
  control({ type: 'sources', sources: [{ ...sources[0], sourceId: 'offset', url }] })
  const s = await until(async () => (await getSources()).find(item => item.sourceId === 'offset'))
  const q = new URLSearchParams({
    sourceId: s.sourceId,
    sessionId: s.sessionId,
    startMs: s.bufferStartMs,
    endMs: s.bufferStartMs + 500,
    buckets: 5,
  })
  const { audioPeaks } = await (await api('/api/dd/dvr/preview?' + q)).json()
  assert.ok(Math.max(...audioPeaks) > 0.05)
})

for (const format of ['mpegts', 'fmp4']) {
  test('shared playback ' + format + ' exports real audio/video with zero recorder GETs', async t => {
    let pulls = 0
    const upstream = createServer((_req, res) => {
      pulls++
      res.end(readFileSync(sources[0].url))
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    t.after(() => { control({ type: 'sources', sources: [] }); upstream.close() })
    const id = format === 'mpegts' ? '41' : '42'
    const url = 'http://127.0.0.1:' + upstream.address().port + '/stream.ts'
    control({ type: 'sources', sources: [{ ...sources[0], sourceId: 'bili-' + id, roomId: id, sourceType: 'bilibili', url }],
      preferRelay: true, budgetGiB: 1, maxSources: 16 })
    const fragment = (room, seq, body) => fetch(origin + '/api/dd/dvr/fragment/' + room + '/' + 'a'.repeat(32) + '/' + seq, {
      method: 'POST', headers: { 'x-dd-clipper': key, 'content-type': 'application/octet-stream' }, body,
    })
    const path = join(output, format + '.mp4')
    if (format === 'fmp4') ffmpeg('-i', sources[0].url, '-c:v', 'copy', '-c:a', 'aac',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', path)
    const body = readFileSync(format === 'mpegts' ? sources[0].url : path)
    assert.equal((await fragment('777', 0, body)).status, 404)
    assert.equal((await fragment(id, 0, Buffer.from('#EXTM3U'))).status, 400)
    const cut = Math.floor(body.length / 2)
    assert.equal((await fragment(id, 0, body.subarray(0, cut))).status, 204)
    assert.equal((await fragment(id, 2, body.subarray(cut))).status, 409)
    assert.equal((await fragment(id, 1, body.subarray(cut))).status, 204)
    const item = await until(async () => {
      assert.equal(pulls, 0)
      return (await getSources()).find(s => s.roomId === id && s.liveEdgeMs - s.bufferStartMs > 6000)
    })
    assert.equal(item.hasAudio, true)
    const inMs = item.bufferStartMs + 800
    const job = await submit(request('shared-' + format, { sources: [angle(item, 0)], inMs, outMs: inMs + 4111 }))
    const result = await until(async () => (await jobs()).find(j => j.jobId === job.jobId && ['completed','failed'].includes(j.status)))
    assert.equal(result.status, 'completed')
    const dest = join(output, 'shared-' + format + '.mp4')
    writeFileSync(dest, Buffer.from(await (await api(result.outputs[0].downloadUrl)).arrayBuffer()))
    inspect(dest, true)
    assert.equal(pulls, 0)
    if (format === 'mpegts') {
      // Pause the player; the same admission must fall back to the original URL.
      await until(async () => pulls > 0 && (await getSources()).some(s => s.roomId === id && s.sessionId !== item.sessionId))
    }
  })
}

test('shared capture replacement reaps FFmpeg before removing its incomplete cache', async t => {
  const dirs = () => readdirSync(output).filter(name => name.startsWith('dd-dvr-'))
  control({ type: 'sources', sources: [] })
  await until(() => dirs().length === 0)
  const id = '171'
  const source = { ...sources[0], sourceId: 'bili-' + id, roomId: id, sourceType: 'bilibili' }
  control({ type: 'sources', sources: [source], preferRelay: true })
  t.after(() => control({ type: 'sources', sources: [] }))
  // Leave stdin open between replacements so FFmpeg is still writing.
  const body = readFileSync(source.url)
  let previous
  for (const name of ['a', 'b', 'c', 'd']) {
    const response = await fetch(origin + '/api/dd/dvr/fragment/' + id + '/' + name.repeat(32) + '/0', {
      method: 'POST', headers: { 'x-dd-clipper': key, 'content-type': 'application/octet-stream' }, body,
    })
    assert.equal(response.status, 204)
    previous = await until(() => {
      const current = dirs()
      return current.length === 1 && current[0] !== previous &&
        readdirSync(join(output, current[0])).some(f => f.endsWith('.ts')) && current[0]
    })
  }
  control({ type: 'sources', sources: [] })
  await until(() => dirs().length === 0)
})

test('worker expands to 16 real inputs, then shrinks without resetting retained sessions', async () => {
  const inputs = Array.from({length:17}, (_,i) => ({...sources[0],sourceId:'lane-'+i}))
  const apply = maxSources => control({type:'sources', sources:inputs, maxSources, budgetGiB:1})
  apply(16)
  const full = await until(async () => {
    const current = await getSources()
    return current.length===16 && current
  })
  assert.ok(!full.some(s=>s.sourceId==='lane-16'))
  for (const limit of [8,4]) {
    apply(limit)
    const next = await until(async () => {
      const current = await getSources()
      return current.length===limit && current
    })
    assert.ok(next.every(s=>full.some(old=>s.sessionId===old.sessionId)))
  }
  control({type:'sources',sources:[]})
})

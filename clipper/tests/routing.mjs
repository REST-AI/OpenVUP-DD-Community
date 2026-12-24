// Isolated fault injection. The FFmpeg shim redirects only the synthetic Bili
// inputs to this process's HTTP fixture. Rust, Node and FFmpeg run unmodified.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createClipper } from '../../web/server/clipper.ts'

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

test(
  'gateway handles stale 403, persistent 404, backfill, relay and focus preemption',
  {
    skip: process.platform === 'win32',
    timeout: 65000,
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dd-routing-'))
    const media = join(dir, 'input.ts')
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x90:rate=10',
      '-t',
      '60',
      '-c:v',
      'libx264',
      '-g',
      '20',
      media,
    ])
    const ts = readFileSync(media)
    const pulls = []
    const fixture = createServer((req, res) => {
      pulls.push(req.url)
      if (req.url.startsWith('/1/')) return res.writeHead(404).end()
      if (req.url === '/2/old') return res.writeHead(403).end()
      res.setHeader('content-type', 'video/mp2t')
      // Keep timestamps advancing instead of provoking the recorder's stall timeout.
      const step = Math.ceil(ts.length / 60 / 188) * 188
      let offset = step * 10
      res.write(ts.subarray(0, offset))
      const timer = setInterval(() => {
        res.write(ts.subarray(offset, offset + step))
        offset += step
      }, 1000)
      res.on('close', () => clearInterval(timer))
    })
    const upstream = await listen(fixture)
    const shim = join(dir, 'test-ffmpeg')
    writeFileSync(
      shim,
      `#!/usr/bin/env node
const args = process.argv.slice(2)
const i = args.indexOf('-i')
if (i >= 0 && args[i+1] !== 'pipe:0') {
  const url = new URL(args[i+1])
  if (url.hostname !== 'fixture.bilivideo.com') process.exit(9)
  args[i+1] = '${upstream}' + url.pathname
  args.splice(args.indexOf('-referer'),4)
}
const proc = require('node:child_process').spawn('ffmpeg',args,{stdio:'inherit'})
process.on('SIGTERM',()=>proc.kill())
proc.on('exit',code=>process.exit(code || 0))
`,
      { mode: 0o755 },
    )
    delete process.env.DD_CLIP_SOURCES
    Object.assign(process.env, {
      DD_CLIPPER_BIN: process.env.DD_CLIPPER_BIN || resolve(import.meta.dirname, '../target/debug/dd-clipper'),
      DD_FFMPEG: shim,
      DD_CLIP_OUTPUT: dir,
      DD_REQUIRE_LOGIN: '0',
      DD_CLIPPER: '1',
    })
    const gateway = createClipper()
    const server = createServer((req, res) => gateway.proxy(req, res))
    const host = await listen(server)
    t.after(() => {
      gateway.close()
      fixture.closeAllConnections()
      server.closeAllConnections()
      fixture.close()
      server.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const api = (path, body, mime = 'application/json') =>
      fetch(host + '/api/dd/dvr/' + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': mime },
        body,
      })
    const policy = async (priority = [], maxSources = 4) => {
      const res = await api('policy', JSON.stringify({ priority, maxSources, budgetGiB: 8 }))
      assert.equal(res.status, 200)
      return res.json()
    }
    assert.equal((await api('policy', '{}')).status, 400)
    const renewals = []
    const address = (id) => 'https://fixture.bilivideo.com/' + id + '/'
    gateway.onRenew(async (id) => {
      renewals.push(id)
      return address(id) + 'new'
    })
    const ids = ['1', '2', '3', '4', '5', '6', '7', '8']
    await policy(['7'])
    gateway.channels(ids.map((id) => ({ id, name: id, live: true, playback: address(id) + 'old' })))
    gateway.watch(ids, new AbortController().signal)
    assert.deepEqual((await policy(['7'])).selected, ['7', '1', '2', '3'])
    const path = (id, seq = 0) => 'fragment/' + id + '/' + 'a'.repeat(32) + '/' + seq
    assert.equal((await api(path('8'), ts, 'application/octet-stream')).status, 404)
    const start = Date.now()
    let lastPush = 0,
      seq = 0
    let snapshot
    while (Date.now() - start < 46000) {
      if (Date.now() - lastPush > 8000) {
        const step = Math.ceil(ts.length / 6 / 188) * 188
        const block = ts.subarray(seq * step, (seq + 1) * step)
        assert.equal((await api(path('7', seq++), block, 'application/octet-stream')).status, 204)
        lastPush = Date.now()
      }
      snapshot = await policy(['7'])
      if (snapshot.cooling.includes('1') && snapshot.health['4'] === 'direct' && snapshot.health['7'] === 'shared')
        break
      await sleep(300)
    }
    assert.ok(renewals.includes('2'))
    assert.ok(pulls.includes('/2/new'))
    assert.equal(snapshot.health['2'], 'direct', JSON.stringify({ snapshot, pulls }))
    assert.ok(pulls.filter((x) => x.startsWith('/1/')).length >= 3)
    assert.deepEqual(snapshot.cooling, ['1'])
    assert.deepEqual(snapshot.selected, ['7', '2', '3', '4'])
    assert.equal(snapshot.health['4'], 'direct')
    assert.equal(snapshot.health['7'], 'shared')
    assert.ok(!pulls.some((x) => x.startsWith('/7/')))
    assert.deepEqual((await policy(['8', '7', '6'])).selected, ['8', '7', '6', '2'])
    assert.equal((await policy(['8'], 8)).selected.length, 7)
  },
)

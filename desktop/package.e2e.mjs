import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { request } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

const payload = resolve(process.env.OPENVUP_DD_PAYLOAD || join(import.meta.dirname, 'src-tauri', 'payload'))
const node = join(payload, process.platform === 'win32' ? 'node.exe' : 'node')
const liveApi = '/api/dd/live/'

function getReady(child) {
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  return (async () => {
    try {
      for await (const line of output) {
        if (!line.startsWith('OPENVUP_DD_READY')) continue
        const match = /^OPENVUP_DD_READY (http:\/\/127\.0\.0\.1:([1-9]\d{0,4}))$/.exec(line)
        assert.ok(match && Number(match[2]) <= 65535, 'ready marker must contain only its loopback origin')
        return match[1]
      }
      assert.fail('packaged service closed before announcing readiness')
    } finally {
      output.close()
    }
  })()
}

function exchange(origin, path, { method = 'GET', headers } = {}) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(origin)
    const req = request({ hostname, port, path, method, headers, agent: false }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.setTimeout(5000, () => req.destroy(new Error('packaged service request timed out')))
    req.on('error', reject)
    req.end()
  })
}

async function startup(child, exited) {
  const timeout = AbortSignal.timeout(10_000)
  const timeoutError = once(timeout, 'abort').then(() => assert.fail('packaged service did not announce readiness'))
  const earlyExit = exited.then(() => assert.fail('packaged service exited before announcing readiness'))
  return Promise.race([getReady(child), earlyExit, timeoutError])
}

test('starts the packaged DD loopback service and releases its port on host EOF', { timeout: 25_000 }, async t => {
  const child = spawn(node, [join(payload, 'service.mjs'), '--ephemeral-port'], {
    cwd: payload,
    env: { ...process.env, NODE_OPTIONS: '', DD_REQUIRE_LOGIN: '1', DD_SETUP_DIR: '' },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  child.stdin.on('error', () => {})
  const exited = once(child, 'exit')
  t.after(async () => {
    if (!child.stdin.writableEnded) child.stdin.end()
    const deadline = setTimeout(() => {
      if (child.exitCode === null && !child.signalCode && child.pid) child.kill('SIGKILL')
    }, 1000).unref()
    try { await exited.catch(() => {}) } finally { clearTimeout(deadline) }
  })
  const origin = await startup(child, exited)

  await t.test('serves the built index and linked assets with same-origin protection', async () => {
    const index = await exchange(origin, '/')
    assert.equal(index.status, 200)
    assert.match(index.headers['content-type'], /^text\/html/)
    assert.equal(index.headers['x-content-type-options'], 'nosniff')
    assert.equal(index.headers['cross-origin-resource-policy'], 'same-origin')
    assert.match(index.headers['content-security-policy'], /(?:^|;)\s*frame-ancestors 'none'(?:;|$)/)
    const head = await exchange(origin, '/index.html', { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(Number(head.headers['content-length']), index.body.length)
    assert.equal(head.body.length, 0)
    const html = index.body.toString('utf8')
    const linked = [...html.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)].map(match => new URL(match[1], origin))
      .filter(asset => asset.origin === origin && /\.(?:css|js)$/.test(asset.pathname))
    assert.ok(linked.some(asset => asset.pathname.endsWith('.js')), 'built page must link its JS')
    assert.ok(linked.some(asset => asset.pathname.endsWith('.css')), 'built page must link its CSS')
    for (const asset of new Set(linked.map(url => url.pathname))) {
      const response = await exchange(origin, asset)
      assert.equal(response.status, 200, asset)
      assert.match(response.headers['content-type'], asset.endsWith('.css') ? /^text\/css/ : /javascript/)
      assert.ok(response.body.length > 0, asset)
    }
  })

  await t.test('accepts only the bound host and same-origin page requests', async () => {
    assert.equal((await exchange(origin, liveApi + 'setup', {
      headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
    })).status, 200)
    for (const headers of [
      { Host: 'dd.invalid' },
      { Origin: 'http://dd.invalid' },
      { Origin: 'null' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      for (const path of ['/', liveApi + 'setup']) assert.equal((await exchange(origin, path, { headers })).status, 403)
    }
    assert.equal((await exchange(origin, liveApi + 'setup', { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403)
  })

  await t.test('serves local setup and keeps its source and account routes private', async () => {
    const setup = await exchange(origin, liveApi + 'setup')
    assert.equal(setup.status, 200)
    assert.deepEqual(JSON.parse(setup.body), { mode: 'local' })
    for (const path of ['/service.mjs', '/server/live-feed.ts', '/src-tauri/src/account.rs', '/api/account']) {
      assert.equal((await exchange(origin, path)).status, 404, path)
    }
    assert.equal((await exchange(origin, liveApi + 'followings')).status, 401)
    assert.equal((await exchange(origin, liveApi + 'search?scope=following&q=fictional')).status, 401)
    assert.equal((await exchange(origin, liveApi + 'emotes?room=990012')).status, 401)
    assert.equal((await exchange(origin, liveApi + 'danmaku', { method: 'POST' })).status, 501)
  })

  await t.test('limits DVR and exports to the active workbench', async () => {
    const key = 'a'.repeat(32)
    const headers = { Cookie: 'dd_workbench=' + key }
    child.stdin.write(JSON.stringify({type:'workbench', key}) + '\n')
    for (const path of ['/api/dd/dvr/sources','/api/dd/clips/jobs','/api/dd/clips/jobs/stream']) {
      assert.equal((await exchange(origin,path)).status,403)
      assert.equal((await exchange(origin,path,{headers:{ Cookie:'dd_workbench=invalid' }})).status,403)
      assert.equal((await exchange(origin,path,{headers})).status,503)
    }
    if (process.env.DD_CLIPPER_BIN) {
      child.stdin.write(JSON.stringify({type:'source',generation:1,mode:'guest'}) + '\n')
      const jobs = await exchange(origin,'/api/dd/clips/jobs',{headers})
      assert.equal(jobs.status,200)
      assert.deepEqual(JSON.parse(jobs.body),{jobs:[]})
      child.stdin.write(JSON.stringify({type:'source',generation:2,mode:'expired'}) + '\n')
      assert.equal((await exchange(origin,'/api/dd/clips/jobs',{headers})).status,503)
    }
  })

  child.stdin.end()
  assert.deepEqual(await exited, [0, null])
  await assert.rejects(exchange(origin, '/'), { code: 'ECONNREFUSED' })
})

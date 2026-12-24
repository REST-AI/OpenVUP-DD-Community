import { choose } from './choice.ts'
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'

type MockProvider = {
  id: string
  label: string
  streaming: boolean
  fillers: boolean
}

type MockCatalog = {
  providers: MockProvider[]
  defaultProvider: string
  maxStreams: number
}

type StreamConn = {
  id: number
  ws: WebSocketRoute
  url: URL
  provider: string
  fillers: string
  readySent: boolean
  closed: boolean
  preReadyBinaryFrames: number
  binaryFrames: number
  nonzeroFrames: number
  lastByteLength: number
  lastRms: number
  lastHz: number
  inferredRoom?: '录音室' | '舞台现场' | '游戏实况'
  sendReady: () => void
  sendCaption: (payload: { id: string; text: string; final: boolean; startMs?: number; endMs?: number }) => void
  sendError: (payload: { code: string; message: string; retryable: boolean }) => void
}

function analyzeInt16Pcm(buf: Buffer) {
  const samples = Math.floor(buf.byteLength / 2)
  let sumSq = 0
  let zeroCrossings = 0
  let prev = 0
  for (let i = 0; i < samples; i++) {
    const val = buf.readInt16LE(i * 2) / 32768
    sumSq += val * val
    if (i > 0 && ((prev < 0 && val >= 0) || (prev >= 0 && val < 0))) zeroCrossings++
    prev = val
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples))
  const hz = (zeroCrossings / 2) * (16_000 / Math.max(1, samples))
  return { samples, rms, hz }
}

/**
 * Local HLS samples in Scripts/make-hls-fixtures.py encode distinct tones:
 * stage=330 Hz, studio=440 Hz, arcade=550 Hz.
 */
function inferSampleRoom(hz: number, rms: number): '录音室' | '舞台现场' | '游戏实况' | undefined {
  if (rms < 0.01) return undefined
  if (hz >= 260 && hz < 385) return '舞台现场'
  if (hz >= 385 && hz < 495) return '录音室'
  if (hz >= 495 && hz <= 660) return '游戏实况'
  return undefined
}

async function setupAsrMocks(
  page: Page,
  options: {
    getCatalog: () => { status?: number; body: MockCatalog | { error: string } }
    autoReadyDelayMs?: number
    onConnection?: (conn: StreamConn) => void
  },
) {
  let seq = 0
  const connections: StreamConn[] = []
  const autoReadyDelayMs = options.autoReadyDelayMs ?? 90

  await page.route('**/api/dd/asr/providers', route => {
    const res = options.getCatalog()
    return route.fulfill({ status: res.status ?? 200, json: res.body })
  })

  await page.routeWebSocket(/\/api\/dd\/asr\/stream(?:\?.*)?$/, ws => {
    const url = new URL(ws.url())
    const conn: StreamConn = {
      id: ++seq,
      ws,
      url,
      provider: url.searchParams.get('provider') ?? '',
      fillers: url.searchParams.get('fillers') ?? '',
      readySent: false,
      closed: false,
      preReadyBinaryFrames: 0,
      binaryFrames: 0,
      nonzeroFrames: 0,
      lastByteLength: 0,
      lastRms: 0,
      lastHz: 0,
      sendReady() {
        if (conn.closed || conn.readySent) return
        conn.readySent = true
        ws.send(JSON.stringify({ type: 'ready' }))
      },
      sendCaption({ id, text, final, startMs = 0, endMs = 400 }) {
        if (conn.closed) return
        ws.send(JSON.stringify({ type: 'caption', id, text, final, startMs, endMs }))
      },
      sendError({ code, message, retryable }) {
        if (conn.closed) return
        ws.send(JSON.stringify({ type: 'error', code, message, retryable }))
      },
    }

    connections.push(conn)

    ws.onMessage(message => {
      if (!Buffer.isBuffer(message)) return
      if (!conn.readySent) {
        conn.preReadyBinaryFrames++
        return
      }
      conn.binaryFrames++
      conn.lastByteLength = message.byteLength
      const metrics = analyzeInt16Pcm(message)
      conn.lastRms = metrics.rms
      conn.lastHz = metrics.hz
      if (metrics.rms > 0.01) {
        conn.nonzeroFrames++
        const room = inferSampleRoom(metrics.hz, metrics.rms)
        if (room) conn.inferredRoom = room
      }
    })

    ws.onClose(() => {
      conn.closed = true
    })

    options.onConnection?.(conn)
    if (autoReadyDelayMs >= 0) {
      setTimeout(() => conn.sendReady(), autoReadyDelayMs)
    }
  })

  return {
    connections,
    openConnections: () => connections.filter(c => !c.closed),
    findOpenByRoom: (room: '录音室' | '舞台现场' | '游戏实况') =>
      connections.find(c => !c.closed && c.inferredRoom === room),
  }
}

async function waitRoomPlaying(page: Page, name: string) {
  const tile = page.getByRole('article', { name, exact: true })
  await expect(tile).toHaveAttribute('data-state', 'playing', { timeout: 15_000 })
  await expect.poll(() =>
    tile.locator('video').evaluate(video => (video as HTMLVideoElement).currentTime),
  ).toBeGreaterThan(0.15)
  return tile
}

const defaultProviders: MockProvider[] = [
  { id: 'dashscope', label: '阿里云实时', streaming: true, fillers: true },
  { id: 'deepseek', label: 'DeepSeek', streaming: false, fillers: false },
]

test('captures nonzero decoded PCM under global and tile mute, respects maxStreams in all mode, cleans stale focus captions, and releases resources on off', async ({ page }) => {
  const mock = await setupAsrMocks(page, {
    getCatalog: () => ({
      body: { providers: defaultProviders, defaultProvider: 'dashscope', maxStreams: 2 },
    }),
  })

  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-audio').click()
  const studio = await waitRoomPlaying(page, '录音室')
  const stage = await waitRoomPlaying(page, '舞台现场')
  await waitRoomPlaying(page, '游戏实况')

  // 1) Captions default OFF; no ASR sockets opened before user action.
  const toggleBtn = page.getByTestId('captions-toggle')
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
  await expect(toggleBtn).toContainText('开启字幕')
  expect(mock.connections).toHaveLength(0)

  // Global listening audio is OFF and individual tile is also muted.
  await expect(page.getByTestId('sidebar-audio-section').getByRole('button', { name: '开启声音' })).toBeVisible()
  await page.getByRole('button', { name: '静音 录音室' }).click()
  await expect(studio.locator('video')).toHaveAttribute('data-gain', '0.000')

  // 2) User-initiated enable unlocks AudioContext and streams real decoded 440 Hz studio PCM while muted.
  await toggleBtn.click()
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => mock.findOpenByRoom('录音室')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(1)

  const studioConn = mock.findOpenByRoom('录音室')!
  expect(studioConn.preReadyBinaryFrames).toBe(0)
  expect(studioConn.lastByteLength).toBe(6400)
  expect(studioConn.provider).toBe('dashscope')
  expect(studioConn.fillers).toBe('clean')
  // Playback audio remains completely muted.
  await expect(page.getByTestId('sidebar-audio-section').getByRole('button', { name: '开启声音' })).toBeVisible()
  await expect(studio.locator('video')).toHaveAttribute('data-gain', '0.000')
  await expect(page.getByTestId('audio-meter')).toHaveAttribute('data-level', '0')

  // Partial replacement by ID + finalization on focused room.
  studioConn.sendCaption({ id: 'u1', text: '录音室部分字幕', final: false, startMs: 0, endMs: 200 })
  await expect(studio.getByTestId('caption-text')).toContainText('录音室部分字幕')
  studioConn.sendCaption({ id: 'u1', text: '录音室完整字幕', final: true, startMs: 0, endMs: 600 })
  await expect(studio.getByTestId('caption-text')).toContainText('录音室完整字幕')
  await expect(studio.getByTestId('caption-text').locator('[data-caption-id="u1"]')).toHaveCount(1)

  // 3) Focus switch closes previous room WS, clears stale cross-room captions, and opens stage WS with 330 Hz PCM.
  await page.getByTestId('sidebar-tab-sources').click()
  await page.getByRole('button', { name: '聚焦来源 舞台现场' }).click()
  await page.getByTestId('sidebar-tab-audio').click()
  await expect.poll(() => studioConn.closed).toBe(true)
  await expect(studio.getByTestId('caption-overlay')).toHaveCount(0)
  await expect.poll(() => mock.findOpenByRoom('舞台现场')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(1)

  const stageConn = mock.findOpenByRoom('舞台现场')!
  expect(stageConn.preReadyBinaryFrames).toBe(0)
  expect(stageConn.lastByteLength).toBe(6400)
  stageConn.sendCaption({ id: 's1', text: '舞台现场实时字幕', final: true, startMs: 0, endMs: 400 })
  await expect(stage.getByTestId('caption-text')).toContainText('舞台现场实时字幕')

  // 4) Switch to `all` mode: strictly capped at maxStreams=2 with independent room WebSockets and limit badge.
  await page.getByRole('radio', { name: '全部画面' }).click()
  await expect(page.getByTestId('captions-limit-badge')).toContainText('并发上限 2 路')
  await expect.poll(() => mock.openConnections().length, { timeout: 10_000 }).toBe(2)
  await expect.poll(() => mock.findOpenByRoom('录音室')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(1)
  expect(mock.openConnections().length).toBe(2)

  const concurrentStudio = mock.findOpenByRoom('录音室')!
  const concurrentStage = mock.findOpenByRoom('舞台现场')!
  expect(concurrentStudio.id).not.toBe(concurrentStage.id)
  concurrentStudio.sendCaption({ id: 'c-studio', text: '双路并发：录音室', final: true })
  concurrentStage.sendCaption({ id: 'c-stage', text: '双路并发：舞台现场', final: true })
  await expect(studio.getByTestId('caption-text')).toContainText('双路并发：录音室')
  await expect(stage.getByTestId('caption-text')).toContainText('双路并发：舞台现场')

  // 5) Feature-off resource cleanup: closes all sockets, clears overlays, stops PCM without unmuting playback.
  await toggleBtn.click()
  await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => mock.openConnections().length).toBe(0)
  await expect(page.getByTestId('caption-overlay')).toHaveCount(0)
  await expect(page.getByTestId('sidebar-audio-section').getByRole('button', { name: '开启声音' })).toBeVisible()
  await expect(studio.locator('video')).toHaveAttribute('data-gain', '0.000')
})

test('smart mode follows the active speaking room under mute with hysteresis and cleans stale captions', async ({ page }) => {
  const mock = await setupAsrMocks(page, {
    getCatalog: () => ({
      body: { providers: defaultProviders, defaultProvider: 'dashscope', maxStreams: 3 },
    }),
  })

  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-audio').click()
  const studio = await waitRoomPlaying(page, '录音室')
  const stage = await waitRoomPlaying(page, '舞台现场')
  await waitRoomPlaying(page, '游戏实况')

  // Pause stage and arcade initially so studio is the sole speaking room under mute.
  await page.getByRole('button', { name: '暂停 舞台现场' }).click()
  await page.getByRole('button', { name: '暂停 游戏实况' }).click()

  await page.getByTestId('captions-toggle').click()
  await page.getByRole('radio', { name: '智能发言' }).click()

  await expect.poll(() => mock.findOpenByRoom('录音室')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(1)
  const initialStudio = mock.findOpenByRoom('录音室')!
  initialStudio.sendCaption({ id: 'smart-1', text: '录音室正在发言', final: true })
  await expect(studio.getByTestId('caption-text')).toContainText('录音室正在发言')

  // Resume stage and pause studio -> smart selector should switch smoothly to stage (under mute) and clear studio stale caption.
  await page.getByRole('button', { name: '播放 舞台现场' }).click()
  await waitRoomPlaying(page, '舞台现场')
  await page.getByRole('button', { name: '暂停 录音室' }).click()
  await expect.poll(() => initialStudio.closed, { timeout: 10_000 }).toBe(true)
  await expect(studio.getByTestId('caption-overlay')).toHaveCount(0)
  await expect(page.getByTestId('captions-summary')).toContainText('智能跟随：舞台现场')
  await expect.poll(() => mock.findOpenByRoom('舞台现场')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(1)

  const activeStage = mock.findOpenByRoom('舞台现场')!
  activeStage.sendCaption({ id: 'smart-2', text: '舞台现场接管发言', final: true })
  await expect(stage.getByTestId('caption-text')).toContainText('舞台现场接管发言')

  // Time-based stale caption cleanup after ~8 s of silence.
  await expect(stage.getByTestId('caption-text')).toHaveCount(0, { timeout: 12_000 })
})

test('persists appearance, provider, filler fallback and speech-band settings while resetting enabled to off on reload', async ({ page }) => {
  const mock = await setupAsrMocks(page, {
    getCatalog: () => ({
      body: { providers: defaultProviders, defaultProvider: 'dashscope', maxStreams: 2 },
    }),
  })

  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-audio').click()
  const studio = await waitRoomPlaying(page, '录音室')

  await page.getByTestId('captions-toggle').click()
  await expect.poll(() => mock.findOpenByRoom('录音室')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(1)

  // Verify sensible defaults.
  mock.findOpenByRoom('录音室')!.sendCaption({ id: 'def1', text: '默认样式测试', final: true })
  const overlay = studio.getByTestId('caption-overlay')
  await expect(overlay).toHaveAttribute('data-caption-max-lines', '2')
  await expect(overlay).toHaveAttribute('data-caption-font', 'sans')
  await expect(overlay).toHaveAttribute('data-caption-wrap', 'balanced')
  await expect(overlay).toHaveAttribute('data-caption-size', '16')
  await expect(overlay).toHaveAttribute('data-caption-bg-opacity', '82')

  // Switch to non-streaming provider without native filler control; verify honest fallback notice & cleaning.
  await choose(page.getByLabel('字幕识别服务'), 'deepseek')
  await expect(page.getByTestId('captions-filler-note')).toContainText('不支持原生清理')
  await expect.poll(() =>
    mock.openConnections().find(c => c.provider === 'deepseek' && c.fillers === 'clean')?.nonzeroFrames ?? 0,
  { timeout: 12_000 }).toBeGreaterThan(0)

  const deepseekClean = mock.openConnections().find(c => c.provider === 'deepseek' && c.fillers === 'clean')!
  deepseekClean.sendCaption({ id: 'f1', text: '嗯，那个，口语词过滤测试', final: true })
  await expect(studio.getByTestId('caption-text')).toContainText('口语词过滤测试')
  await expect(studio.getByTestId('caption-text')).not.toContainText('嗯，那个')

  // Switch fillers to keep -> raw text preserved.
  await page.getByRole('radio', { name: '保留原话' }).click()
  await expect.poll(() =>
    mock.openConnections().find(c => c.provider === 'deepseek' && c.fillers === 'keep')?.nonzeroFrames ?? 0,
  { timeout: 12_000 }).toBeGreaterThan(0)
  const deepseekKeep = mock.openConnections().find(c => c.provider === 'deepseek' && c.fillers === 'keep')!
  deepseekKeep.sendCaption({ id: 'f2', text: '嗯，那个，原样保留', final: true })
  await expect(studio.getByTestId('caption-text')).toContainText('嗯，那个，原样保留')

  // Adjust manual appearance settings and optional speech-band filter.
  await page.getByRole('button', { name: '字幕外观与音频' }).click()
  await choose(page.getByLabel('字幕最大行数'), '3')
  await choose(page.getByLabel('字幕字体'), 'mono')
  await choose(page.getByLabel('字幕换行方式'), 'compact')
  await page.getByLabel('字幕字号').fill('20')
  await page.getByLabel('字幕字号').dispatchEvent('input')
  await page.getByLabel('字幕背景不透明度').fill('40')
  await page.getByLabel('字幕背景不透明度').dispatchEvent('input')
  await page.getByRole('checkbox', { name: '人声频段预处理' }).click()

  await expect(overlay).toHaveAttribute('data-caption-max-lines', '3')
  await expect(overlay).toHaveAttribute('data-caption-font', 'mono')
  await expect(overlay).toHaveAttribute('data-caption-wrap', 'compact')
  await expect(overlay).toHaveAttribute('data-caption-size', '20')
  await expect(overlay).toHaveAttribute('data-caption-bg-opacity', '40')

  // Ensure PCM keeps arriving after enabling speech-band preprocessing.
  const beforeFrames = deepseekKeep.nonzeroFrames
  await expect.poll(() => deepseekKeep.nonzeroFrames, { timeout: 8_000 }).toBeGreaterThan(beforeFrames + 1)

  // Reload: enabled resets to OFF, while manual appearance & provider choices persist.
  await page.reload()
  await page.getByTestId('sidebar-tab-audio').click()
  await waitRoomPlaying(page, '录音室')
  await expect(page.getByTestId('captions-toggle')).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('button', { name: '字幕外观与音频' }).click()
  await expect(page.getByLabel('字幕最大行数')).toHaveAttribute('data-value', '3')
  await expect(page.getByLabel('字幕字体')).toHaveAttribute('data-value', 'mono')
  await expect(page.getByLabel('字幕换行方式')).toHaveAttribute('data-value', 'compact')
  await expect(page.getByLabel('字幕字号')).toHaveValue('20')
  await expect(page.getByLabel('字幕背景不透明度')).toHaveValue('40')
  await expect(page.getByRole('checkbox', { name: '人声频段预处理' })).toHaveAttribute('aria-checked', 'true')
})

test('exposes catalog and provider failures without silently switching providers and lets operator retry', async ({ page }) => {
  let catalogAvailable = false
  const mock = await setupAsrMocks(page, {
    getCatalog: () => (catalogAvailable
      ? { body: { providers: defaultProviders, defaultProvider: 'dashscope', maxStreams: 2 } }
      : { status: 503, body: { error: 'service unavailable' } }),
  })

  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-audio').click()
  const studio = await waitRoomPlaying(page, '录音室')

  // 1) Catalog unavailable -> clear alert + manual retry, zero sockets.
  await page.getByTestId('captions-toggle').click()
  await expect(page.locator('.caption-controls .inline-alert')).toContainText('503')
  expect(mock.connections).toHaveLength(0)

  // Recover catalog on operator retry.
  catalogAvailable = true
  await page.locator('.caption-controls .inline-alert').getByRole('button', { name: '重试' }).click()
  await expect.poll(() => mock.findOpenByRoom('录音室')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(0)

  // 2) Non-retryable provider error -> surfaces error & retry button, NEVER silently switches to deepseek.
  const firstConn = mock.findOpenByRoom('录音室')!
  firstConn.sendError({ code: 'quota_exceeded', message: '识别额度不足', retryable: false })
  await expect(studio.getByTestId('caption-status')).toContainText('识别额度不足')
  await expect.poll(() => firstConn.closed).toBe(true)
  expect(mock.connections.some(c => c.provider === 'deepseek')).toBe(false)

  // 3) Operator clicks retry on the tile -> reconnects to dashscope and recovers captions.
  await studio.getByRole('button', { name: '重试 录音室 字幕' }).click()
  await expect.poll(() => {
    const conn = mock.openConnections().find(c => c.id > firstConn.id && c.provider === 'dashscope')
    return conn?.nonzeroFrames ?? 0
  }, { timeout: 12_000 }).toBeGreaterThan(0)

  const recovered = mock.openConnections().find(c => c.id > firstConn.id && c.provider === 'dashscope')!
  recovered.sendCaption({ id: 'rec1', text: '重试后字幕恢复', final: true })
  await expect(studio.getByTestId('caption-text')).toContainText('重试后字幕恢复')
})

async function setupMockYamnetWorker(
  page: Page,
  initialScores: { music: number; singing: number; speech: number },
) {
  await page.route('**/audio/song-audio.worker.js', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript; charset=utf-8',
      body: `
        let current = ${JSON.stringify(initialScores)};
        const ch = new BroadcastChannel('dd-test-yamnet');
        ch.onmessage = (e) => { if (e.data) current = e.data; };
        self.onmessage = ({ data }) => {
          if (data && data.assets) {
            self.postMessage({ ready: true });
            return;
          }
          const scores = { music: current.music, singing: current.singing, speech: current.speech };
          self.postMessage(data && data.id !== undefined ? { id: data.id, scores } : { scores });
        };
      `,
    }),
  )

  return {
    setScores: async (scores: { music: number; singing: number; speech: number }) => {
      await page.evaluate(next => {
        const ch = new BroadcastChannel('dd-test-yamnet')
        ch.postMessage(next)
        ch.close()
      }, scores)
    },
  }
}

test('layers BGM and singing separately from speech under mute, supports music-only suppression/restore and hide toggle, and clears scene on pause', async ({ page }) => {
  const yamnet = await setupMockYamnetWorker(page, { music: 0.78, singing: 0.01, speech: 0.45 })
  const mock = await setupAsrMocks(page, {
    getCatalog: () => ({
      body: { providers: defaultProviders, defaultProvider: 'dashscope', maxStreams: 2 },
    }),
  })

  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-audio').click()
  const studio = await waitRoomPlaying(page, '录音室')

  // Keep global audio OFF and tile muted: pre-gain YAMNet + ASR must both work under mute.
  await page.getByRole('button', { name: '静音 录音室' }).click()
  await page.getByTestId('captions-toggle').click()
  await expect.poll(() => mock.findOpenByRoom('录音室')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(1)
  const conn = mock.findOpenByRoom('录音室')!

  // 1) Simultaneous real speech + BGM: secondary music lane AND primary speech box both display without mixing BGM into words.
  const musicLane = studio.getByTestId('caption-music-lane')
  await expect(musicLane).toBeVisible({ timeout: 10_000 })
  await expect(musicLane).toHaveAttribute('data-caption-scene', 'music')
  await expect(musicLane).toContainText('背景音乐')
  await expect(musicLane).not.toContainText('歌声')

  conn.sendCaption({ id: 'sp-1', text: '伴奏声中正常说话', final: true, startMs: 0, endMs: 400 })
  await expect(studio.getByTestId('caption-text')).toContainText('伴奏声中正常说话')
  await expect(studio.getByTestId('caption-text')).not.toContainText('背景音乐')

  // 2) Singing evidence upgrades secondary lane with neutral wording.
  await yamnet.setScores({ music: 0.68, singing: 0.14, speech: 0.02 })
  await expect(musicLane).toHaveAttribute('data-caption-scene', 'singing', { timeout: 10_000 })
  await expect(musicLane).toContainText('检测到歌声')

  // 3) Returning to instrumental music keeps raw transcript intact on the speech lane.
  await yamnet.setScores({ music: 0.92, singing: 0.005, speech: 0.01 })
  await expect(musicLane).toHaveAttribute('data-caption-scene', 'music', { timeout: 12_000 })
  conn.sendCaption({ id: 'bgm-speech', text: '伴奏中的原话', final: true, startMs: 500, endMs: 900 })
  await expect(studio.getByTestId('caption-text')).toContainText('伴奏中的原话')

  // 4) Hide music layer setting hides the secondary lane while keeping speech visible.
  await page.getByRole('button', { name: '字幕外观与音频' }).click()
  await page.getByRole('checkbox', { name: '显示背景音乐层' }).click()
  await expect(musicLane).toHaveCount(0)
  await expect(studio.getByTestId('caption-text')).toContainText('伴奏中的原话')
  await page.getByRole('checkbox', { name: '显示背景音乐层' }).click()
  await expect(musicLane).toBeVisible({ timeout: 10_000 })

  // 5) Pausing the room clears room-local music scene cleanly.
  await page.getByRole('button', { name: '暂停 录音室' }).click()
  await expect(studio.getByTestId('caption-music-lane')).toHaveCount(0, { timeout: 6_000 })
  await expect(studio.getByTestId('caption-text')).toHaveCount(0)
})

test('provides calibration preview, manual display offset ordering/clearing, 0% legible opacity, generic qwen-asr catalog, and grapheme final-revision transitions with reduced-motion support', async ({ page }) => {
  const providersWithQwen: MockProvider[] = [
    ...defaultProviders,
    { id: 'qwen-asr', label: 'Qwen3-ASR 实时', streaming: true, fillers: false },
  ]
  const mock = await setupAsrMocks(page, {
    getCatalog: () => ({
      body: { providers: providersWithQwen, defaultProvider: 'dashscope', maxStreams: 2 },
    }),
  })

  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-audio').click()
  const studio = await waitRoomPlaying(page, '录音室')

  // 1) Controlled local calibration preview works without opening any cloud/ASR WebSocket.
  await page.getByRole('button', { name: /字幕校准与延迟/ }).click()
  await expect(page.getByTestId('caption-calibration-note')).toContainText('无法加速云端识别')
  await page.getByTestId('caption-calibration-demo-btn').click()
  await expect(page.getByTestId('caption-calibration-preview').getByTestId('caption-text')).toContainText('今天这首歌的前奏很', { timeout: 6_000 })
  expect(mock.connections).toHaveLength(0)
  await page.getByTestId('caption-calibration-demo-btn').click()

  // 2) Enable captions and select extra generic provider `qwen-asr` without hardcoded UI.
  await page.getByTestId('captions-toggle').click()
  await expect.poll(() => mock.findOpenByRoom('录音室')?.nonzeroFrames ?? 0, { timeout: 12_000 }).toBeGreaterThan(0)
  await choose(page.getByLabel('字幕识别服务'), 'qwen-asr')
  await expect.poll(() =>
    mock.openConnections().find(c => c.provider === 'qwen-asr')?.nonzeroFrames ?? 0,
  { timeout: 12_000 }).toBeGreaterThan(1)
  const qwenConn = mock.openConnections().find(c => c.provider === 'qwen-asr')!

  // 3) Grapheme-level final revision transition:
  // Plain new final -> zero revised spans.
  qwenConn.sendCaption({ id: 'plain-1', text: '全新终稿无动画', final: true, startMs: 0, endMs: 200 })
  await expect(studio.getByTestId('caption-text')).toContainText('全新终稿无动画')
  await expect(studio.locator('[data-caption-id="plain-1"] [data-caption-revised="true"]')).toHaveCount(0)

  // Unchanged final -> zero revised spans.
  qwenConn.sendCaption({ id: 'same-1', text: '完全未改动', final: false, startMs: 200, endMs: 300 })
  await expect(studio.getByTestId('caption-text')).toContainText('完全未改动')
  qwenConn.sendCaption({ id: 'same-1', text: '完全未改动', final: true, startMs: 200, endMs: 400 })
  await expect(studio.locator('[data-caption-id="same-1"]')).toHaveAttribute('data-caption-final', 'true')
  await expect(studio.locator('[data-caption-id="same-1"] [data-caption-revised="true"]')).toHaveCount(0)

  // Changed final -> ONLY changed grapheme range gets revised span, unchanged glyphs preserved, and transient self-cleans!
  qwenConn.sendCaption({ id: 'rev-1', text: '今天去公园玩', final: false, startMs: 400, endMs: 500 })
  await expect(studio.getByTestId('caption-text')).toContainText('今天去公园玩')
  qwenConn.sendCaption({ id: 'rev-1', text: '今天去海边玩', final: true, startMs: 400, endMs: 650 })
  const revRun = studio.locator('[data-caption-id="rev-1"] [data-caption-revised="true"]')
  await expect(revRun).toHaveText('海边')
  await expect(studio.locator('[data-caption-id="rev-1"]')).toHaveText('今天去海边玩')
  // Transient cleans itself up automatically after brief animation.
  await expect(revRun).toHaveCount(0, { timeout: 2_500 })
  await expect(studio.locator('[data-caption-id="rev-1"]')).toHaveText('今天去海边玩')

  // Reduced-motion mode disables revision glyph CSS animation while still cleaning up cleanly.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  qwenConn.sendCaption({ id: 'rev-rm', text: '欢迎来到直波间', final: false, startMs: 700, endMs: 800 })
  await expect(studio.getByTestId('caption-text')).toContainText('欢迎来到直波间')
  qwenConn.sendCaption({ id: 'rev-rm', text: '欢迎来到直播间', final: true, startMs: 700, endMs: 900 })
  const rmGlyph = studio.locator('[data-caption-id="rev-rm"] .caption-revised-glyph').first()
  await expect(rmGlyph).toBeVisible()
  const animName = await rmGlyph.evaluate(el => getComputedStyle(el).animationName)
  expect(animName).toBe('none')
  await expect(studio.locator('[data-caption-id="rev-rm"] [data-caption-revised="true"]')).toHaveCount(0, { timeout: 2_000 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })

  // 4) Manual display offset (500 ms) delays partial/final in order, shows honest diagnostics, and clears on disable.
  await page.getByRole('button', { name: '+500 ms' }).click()
  await expect(page.getByTestId('caption-offset-value')).toHaveText('500 ms')
  qwenConn.sendCaption({ id: 'delay-1', text: '延迟测试部分', final: false, startMs: 900, endMs: 950 })
  qwenConn.sendCaption({ id: 'delay-1', text: '延迟测试终稿', final: true, startMs: 900, endMs: 1000 })
  await expect(studio.getByTestId('caption-text')).not.toContainText('延迟测试终稿')
  await expect(studio.getByTestId('caption-text')).toContainText('延迟测试终稿', { timeout: 3_000 })
  await expect(page.getByTestId('caption-latency-diagnostics')).toContainText('到达→显示')
  await expect(page.getByTestId('caption-latency-diagnostics')).toContainText('音频轴差')

  // 5) Opacity 0% keeps legible text-shadow and persists across reload alongside displayOffsetMs.
  await page.getByRole('button', { name: '字幕外观与音频' }).click()
  await page.getByLabel('字幕背景不透明度').fill('0')
  await page.getByLabel('字幕背景不透明度').dispatchEvent('input')
  const overlay = studio.getByTestId('caption-overlay')
  await expect(overlay).toHaveAttribute('data-caption-bg-opacity', '0')
  await expect(overlay).toHaveAttribute('data-caption-low-bg', 'true')
  const boxBg = await studio.getByTestId('caption-text').evaluate(el => getComputedStyle(el).backgroundColor)
  expect(boxBg).toMatch(/rgba\(10,\s*11,\s*16,\s*0\)|transparent/)

  // Enqueue a delayed caption then disable immediately -> delayed buffer clears and never leaks.
  qwenConn.sendCaption({ id: 'ghost-1', text: '关闭后不应出现的延迟句', final: true, startMs: 1100, endMs: 1200 })
  await page.getByTestId('captions-toggle').click()
  await page.waitForTimeout(700)
  await expect(page.getByTestId('caption-overlay')).toHaveCount(0)

  // Reload confirms 0% opacity and 500 ms offset persist while enabled resets OFF.
  await page.reload()
  await page.getByTestId('sidebar-tab-audio').click()
  await waitRoomPlaying(page, '录音室')
  await expect(page.getByTestId('captions-toggle')).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('button', { name: '字幕外观与音频' }).click()
  await expect(page.getByLabel('字幕背景不透明度')).toHaveValue('0')
  await page.getByRole('button', { name: /字幕校准与延迟/ }).click()
  await expect(page.getByTestId('caption-offset-value')).toHaveText('500 ms')
})

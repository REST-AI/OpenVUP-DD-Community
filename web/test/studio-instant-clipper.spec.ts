import { createServer } from 'node:http'
import { choose } from './choice.ts'
import { expect, test, type Page } from '@playwright/test'

const room = (page: Page, name: string) => page.getByRole('article', { name, exact: true })

async function mockBasicRoutes(page: Page) {
  await page.route('**/api/dd/live/setup', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      mode: 'local',
      setup: {
        overlay: true, source: 'header', size: 22, opacity: 88, speed: 100, area: 75,
        density: 'normal', font: 'room', bold: false, outline: 'shadow', scaleWithScreen: true,
        showSender: false, showMedal: false, superChatInline: true, guardColors: true,
        merge: true, skip: 8, rooms: [], styles: {}, roomOverrides: {}, watched: {},
        highlightUids: [], autoJoin: [], autoJoinReviewed: true, quickJoinFollowOnly: false,
        collaborationGroups: [], roomAudioContent: {},
      },
    }),
  }))
  await page.route('**/api/dd/live/followings', route => route.fulfill({ status: 200, json: { anchors: [] } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.route('**/api/dd/live/engine/stream?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
}

test('Dual-State Studio instant clipper: Wall C blind capture, zero-remount LIVE PiP, multi-source angle sync, MOV export, and hierarchical Esc', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 960 })
  await mockBasicRoutes(page)

  // Under concurrent decoding the workbench may offer a quality reduction
  // over the scrubber. Dismiss it as a viewer would and keep the original quality.
  const performancePrompt = page.getByRole('region', { name: '播放性能建议' })
  await page.addLocatorHandler(performancePrompt, async () => {
    await performancePrompt.getByRole('button', { name: '保持当前画质' }).click()
  })

  // The default HLS fixtures contain 40 seconds of video. Offset the second
  // angle by 5s to exercise alignment on the wall clock, not equal media times.
  const now = Date.now()
  const exportPayloads: Record<string, unknown>[] = []
  let activeJob: Record<string, unknown> | undefined

  await page.route('**/api/dd/dvr/sources', route => route.fulfill({
    status: 200,
    json: {
      capabilities: {
        containers: ['mp4', 'mov'],
        supportsRemux: true,
        supportsSideBySide: true,
        supportsSidecarAss: true,
      },
      sources: [
        {
          sourceId: 'studio',
          name: '录音室',
          sourceType: 'hls',
          sessionId: 'sess-studio-1',
          bufferStartMs: now - 40_000,
          liveEdgeMs: now,
          playableUrl: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
          canRemux: true,
          qualityLabel: '360p',
          hasAudio: true,
        },
        {
          sourceId: 'stage',
          name: '舞台现场',
          sourceType: 'hls',
          sessionId: 'sess-stage-1',
          bufferStartMs: now - 35_000,
          liveEdgeMs: now,
          playableUrl: 'http://127.0.0.1:8765/stage/360p/index.m3u8',
          canRemux: true,
          qualityLabel: '360p',
          hasAudio: true,
        },
      ],
    },
  }))

  await page.route('**/api/dd/dvr/preview?*', route => {
    const params = new URL(route.request().url()).searchParams
    return route.fulfill({
      status: 200,
      json: {
        sourceId: params.get('sourceId'),
        startMs: Number(params.get('startMs')),
        endMs: Number(params.get('endMs')),
        audioPeaks: Array.from({ length: 64 }, (_, i) => Number((0.2 + ((i * 19) % 75) / 100).toFixed(2))),
      },
    })
  })

  await page.route('**/api/dd/clips/jobs', route => route.fulfill({
    status: 200,
    json: { jobs: activeJob ? [activeJob] : [] },
  }))

  let finishJob!: () => void
  const completion = new Promise<void>(resolve => { finishJob = resolve })
  await page.route('**/api/dd/clips/jobs/stream', async route => {
    await completion
    await route.fulfill({
      contentType: 'text/event-stream',
      body: `event: job-update\ndata: ${JSON.stringify(activeJob)}\n\n`,
    })
  })
  await page.route('**/api/dd/clips/jobs/job-e2e-1', route => route.fulfill({ status: 503 }))

  await page.route('**/api/dd/clips/export', async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>
    exportPayloads.push(body)
    activeJob = {
      jobId: 'job-e2e-1',
      status: 'queued',
      progress: 0,
      title: body.title,
      container: body.container,
      mode: body.mode,
      durationMs: Number(body.outMs) - Number(body.inMs),
      createdAt: Date.now(),
      outputs: [],
    }
    await route.fulfill({ status: 202, json: { job: activeJob } })
  })

  await page.goto('/?samples=3')
  await expect(room(page, '录音室')).toBeVisible({ timeout: 15_000 })

  // Resolve the accessible name (including aria-labelledby) before marking the node.
  const liveVideo = room(page, '录音室').locator('video')
  await expect(room(page, '录音室')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 })
  await liveVideo.evaluate(video => video.setAttribute('data-clip-sentinel', 'live-studio-node'))
  await expect(liveVideo).toHaveAttribute('data-clip-sentinel', 'live-studio-node')

  // 1) Wall mode blind capture via C stays in Wall mode and shows jump toast
  await room(page, '录音室').click()
  await page.keyboard.press('c')
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'wall')
  await expect(page.getByTestId('dd-capture-toast')).toBeVisible()
  await expect(page.getByTestId('dd-capture-toast')).toContainText('录音室')

  // 2) Enter Studio Watch mode first (clean default)
  await page.getByTestId('topbar-studio-btn').click()
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expect(page.locator('.wall')).toHaveAttribute('data-studio-submode', 'watch')
  await expect(page.getByTestId('studio-clip-toggle')).toBeEnabled()
  await expect(page.getByTestId('studio-clip-pending-badge')).toContainText('1')

  // 3) Press C inside Studio to morph in-place into Clip sub-mode without remounting live <video>
  await page.keyboard.press('c')
  await expect(page.locator('.wall')).toHaveAttribute('data-studio-submode', 'clip')
  await expect(page.getByTestId('studio-clip-scrubber')).toBeVisible()
  await expect(page.getByTestId('studio-replay-stage')).toBeVisible()
  await expect(page.getByTestId('studio-live-pip')).toBeVisible()
  await expect(page.getByTestId('studio-tab-clip')).toHaveAttribute('aria-selected', 'true')

  await expect(page.locator('[data-studio-active] video')).toHaveAttribute('data-clip-sentinel', 'live-studio-node')
  const replay = page.getByTestId('studio-replay-stage').locator('video')
  await expect.poll(() => replay.evaluate((video: HTMLVideoElement) =>
    video.readyState >= 2 && video.videoWidth > 0 && !video.paused ? video.currentTime : 0,
  ), { timeout: 15_000 }).toBeGreaterThan(10.2)

  expect(await replay.evaluate((video: HTMLVideoElement) => video.volume)).toBeCloseTo(0.8)
  await page.getByTestId('clip-title-input').fill('未完成的草稿')
  await page.getByTestId('clip-back-live-btn').click()
  await expect(page.locator('.wall')).toHaveAttribute('data-studio-submode', 'watch')
  await page.keyboard.press('c')
  await expect(page.getByTestId('clip-title-input')).toHaveValue('未完成的草稿')

  // Toggle Live PiP collapsed & restored via inspector switch
  await page.getByTestId('clip-live-pip-toggle').click()
  await expect(page.locator('.video-wall-stage')).toHaveAttribute('data-studio-live-pip', 'collapsed')
  await page.getByTestId('studio-live-pip').click()
  await expect(page.locator('.video-wall-stage')).toHaveAttribute('data-studio-live-pip', 'expanded')

  // 4) Presets & loop toggle
  await page.getByTestId('clip-preset-60').click()
  // The 60s preset must clamp to the available 40s. Both sources cover the last 30s.
  await expect(page.getByTestId('clip-duration-pill')).toHaveText('40.0s')
  await page.getByTestId('clip-preset-30').click()
  await expect(page.getByTestId('clip-duration-pill')).toHaveText('30.0s')
  await page.getByTestId('clip-loop-toggle').click()
  await expect(page.getByTestId('clip-loop-toggle')).toHaveAttribute('aria-pressed', 'true')

  // 5) Multi-source synced angle switch & dual compare
  await expect(page.getByTestId('studio-angle-strip')).toBeVisible()
  await page.getByTestId('clip-angle-stage').click()
  await expect(page.getByTestId('clip-dvr-clock-pill')).toContainText('舞台现场')
  await page.getByTestId('clip-dual-compare-btn').click()
  await expect(replay).toHaveCount(2)
  await expect.poll(() => replay.evaluateAll(nodes => {
    const [primary, secondary] = nodes as HTMLVideoElement[]
    return [primary, secondary].every(v => v.readyState >= 2 && v.videoWidth > 0 && !v.paused)
      && primary.currentTime > 5 && Math.abs(secondary.currentTime - primary.currentTime - 5) < 0.6
  }), { timeout: 15_000 }).toBe(true)

  // 6) Edit title, choose .mov + multi-source sync export, submit and verify API contract + queue
  await page.getByTestId('clip-title-input').fill('双机位清唱名场面')
  await expect(page.getByTestId('clip-fmt-mp4')).toHaveAttribute('aria-checked', 'true')
  await page.getByTestId('clip-fmt-mov').click()
  await page.getByTestId('clip-mode-sync-multi-files').click()
  await page.getByTestId('studio-clip-export-btn').click()

  await expect(page.getByTestId('clip-job-card')).toHaveCount(1)
  await expect(page.getByTestId('clip-job-card')).toContainText('双机位清唱名场面.mov')
  expect(exportPayloads).toHaveLength(1)
  expect(exportPayloads[0]).toMatchObject({
    title: '双机位清唱名场面',
    container: 'mov',
    remuxOnly: false,
    mode: 'sync-multi-files',
    inMs: now - 30_000,
    outMs: now,
    sources: [
      { sourceId: 'stage', sessionId: 'sess-stage-1', role: 'primary' },
      { sourceId: 'studio', sessionId: 'sess-studio-1', role: 'angle' },
    ],
  })

  const card = page.getByTestId('clip-job-card')
  await expect(card).toContainText('0%')
  const retiring = await replay.first().elementHandle()
  await page.getByTestId('clip-title-input').focus()
  await page.keyboard.press('Alt+KeyS')
  if (await page.evaluate(() => /Mac|iPhone|iPad|iPod/i.test(navigator.platform))) {
    // Option+S belongs to the text field on Apple platforms. Exercise the
    // global shortcut after moving focus to a non-editable control.
    await expect(page.getByTestId('clip-title-input')).toBeFocused()
    await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'studio')
    await page.getByRole('button', { name: '观看墙', exact: true }).focus()
    await page.keyboard.press('Alt+KeyS')
  }
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'wall')
  await expect(page.getByTestId('studio-replay-stage')).toHaveCount(0)
  await expect(page.locator('[data-studio-hold], [data-studio-motion]')).toHaveCount(0)
  // A detached video can still receive the last events queued by its decoder.
  await retiring.evaluate(el => {
    if (el.isConnected) throw new Error('Expected the old replay to be detached')
    for (const type of ['timeupdate', 'loadedmetadata', 'error']) el.dispatchEvent(new Event(type))
  })
  await retiring.dispose()
  await page.keyboard.press('Alt+KeyS')
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await page.getByTestId('studio-clip-toggle').click()
  await expect(card).toContainText('0%')
  activeJob = {
    ...activeJob, status: 'completed', progress: 100,
    outputs: [
      { sourceId: 'stage', filename: 'stage.mov', durationMs: 30_000, downloadUrl: '/stage.mov' },
      { sourceId: 'studio', filename: 'studio.mov', durationMs: 30_000, path: '/tmp/studio.mov' },
    ],
  }
  finishJob()
  await expect(card).toContainText('已完成')
  await expect(card.getByRole('link', { name: 'stage.mov' })).toHaveAttribute('download', 'stage.mov')
  await expect(card).toContainText('studio.mov')
  await card.getByRole('button', { name: /移除任务/ }).click()
  await expect(page.getByTestId('studio-export-queue').getByRole('alert')).toContainText('移除任务失败')
  await expect(card).toBeVisible()

  // 7) Hierarchical Esc: 1st Esc returns to Studio Watch mode, 2nd Esc returns to Wall mode
  await page.keyboard.press('Escape')
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expect(page.locator('.wall')).toHaveAttribute('data-studio-submode', 'watch')
  await expect(page.getByTestId('studio-timeline-bar')).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'wall')
  await expect(liveVideo).toHaveAttribute('data-clip-sentinel', 'live-studio-node')
  expect(pageErrors).toEqual([])
})

test('Dual-State Studio degrades cleanly when DVR backend API returns 404', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await mockBasicRoutes(page)
  await page.route('**/api/dd/dvr/sources', route => route.fulfill({ status: 404, json: { error: 'not implemented' } }))

  const unavailable = page.waitForResponse(response => response.url().endsWith('/api/dd/dvr/sources') && response.status() === 404)
  await page.goto('/?samples=3')
  await unavailable
  await expect(room(page, '录音室')).toBeVisible({ timeout: 15_000 })
  await page.getByTestId('topbar-studio-btn').click()
  await expect(page.getByTestId('studio-timeline-bar')).toBeVisible()
  await expect(page.getByTestId('studio-clip-toggle')).toBeDisabled()
  await page.keyboard.press('c')
  await expect(page.locator('.wall')).toHaveAttribute('data-studio-submode', 'watch')
  await expect(page.getByTestId('studio-replay-stage')).toHaveCount(0)
})

test('DVR prioritizes Studio, forwards real HLS bytes, changes limits and distinguishes time markers', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  await mockBasicRoutes(page)
  const channels = ['9002', '9003'].map((id, i) => ({
    id, name: '缓冲台' + i, title: 'HLS', live: true,
    playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
  }))
  let policy: { maxSources: number; budgetGiB: number; priority: string[] } | undefined
  const fragments: number[] = []
  await page.route('**/api/dd/live/directory*', route => route.fulfill({ json: { rooms: channels } }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({ json: { rooms: channels } }))
  await page.route('**/api/dd/live/avatars?*', route => route.fulfill({ json: { avatars: {} } }))
  await page.route('**/api/dd/live/statuses?*', route => route.fulfill({ json: { states: {} } }))
  await page.route('**/api/dd/dvr/sources', route => route.fulfill({ json: { sources: [] } }))
  await page.route('**/api/dd/dvr/policy', route => {
    policy = route.request().postDataJSON()
    return route.fulfill({ json: { selected: ['9003'], cooling: ['9002'], health: {} } })
  })
  // WebKit exposes no postDataBuffer for Blob uploads. Measure the bytes
  // received over loopback instead of trusting a declared content length.
  let receiver: string | undefined
  if (browserName === 'webkit') {
    const server = createServer((req, res) => {
      let bytes = 0
      req.on('data', chunk => { bytes += chunk.length })
      req.on('end', () => {
        if (req.method === 'POST') fragments.push(bytes)
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
        }).end()
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    page.once('close', () => server.close())
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No local fragment receiver')
    receiver = 'http://127.0.0.1:' + address.port
  }
  await page.route('**/api/dd/dvr/fragment/**', route => {
    const req = route.request()
    expect(req.url()).toContain('/fragment/9003/')
    if (receiver) return route.continue({ url: receiver + new URL(req.url()).pathname })
    fragments.push(req.postDataBuffer()?.length ?? 0)
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/dd/clips/jobs*', route => route.fulfill({ json: { jobs: [] } }))
  await page.route('**/api/dd/clips/jobs/stream', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.goto('/')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  await expect(room(page, '缓冲台1')).toHaveAttribute('data-state', 'playing', { timeout: 15000 })
  await expect.poll(() => fragments.some(bytes => bytes > 1000), { timeout: 15000 }).toBe(true)
  await room(page, '缓冲台0').click()
  await page.keyboard.press('c')
  await expect(page.getByTestId('dd-capture-toast')).toContainText('仅保存时间标记')
  await page.getByTestId('dd-capture-toast-jump').click()
  await page.getByTestId('studio-tab-clip').click()
  await expect.poll(() => policy?.priority[0]).toBe('9002')
  await expect(page.getByTestId('studio-clip-inspector-tab')).toContainText('重连失败')
  await expect(page.getByTestId('clip-inspector-enter-btn')).toBeDisabled()
  await choose(page.getByLabel('DVR 缓冲路数'), '16')
  const budget = page.getByLabel('DVR 磁盘预算 GiB')
  await budget.fill('24')
  await budget.blur()
  await expect.poll(() => [policy?.maxSources, policy?.budgetGiB]).toEqual([16, 24])
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '工坊检视 缓冲台1' }).click()
  await expect.poll(() => policy?.priority[0]).toBe('9003')
})

test('wall export library uses native destination, history and bounded open operations', async ({ page }) => {
  await mockBasicRoutes(page)
  await page.addInitScript(() => {
    const defaultDirectory = 'E:\\OpenVUP DD\\Clips'
    let directory = defaultDirectory
    Object.defineProperty(window, 'openvupDDClips', { value: async (op: string, id?: string, index?: number) => {
      if (op === 'choose') directory = 'D:\\我的切片'
      if (op === 'reset') directory = defaultDirectory
      if (op === 'open' || op === 'folder' || op === 'legacy') {
        document.body.dataset.lastClipAction = JSON.stringify([op, id, index])
        return null
      }
      return { directory, defaultDirectory, hasLegacy: true, history: [
        { jobId: 'test-id', directory: 'D:\\前次输出', files: ['一.mp4', '二.mp4'], createdAt: 1234 },
      ] }
    } })
  })
  await page.goto('/?samples=3')
  await page.getByTestId('clip-library-open').click()
  const dialog = page.getByRole('dialog', { name: '导出任务' })
  await expect(dialog).toContainText('E:\\OpenVUP DD\\Clips')
  await dialog.getByText('选择目录').click()
  await expect(dialog).toContainText('D:\\我的切片')
  await dialog.getByText('打开 二.mp4').click()
  await expect(page.locator('body')).toHaveAttribute('data-last-clip-action', '["open","test-id",1]')
  await dialog.getByText('打开所在文件夹').click()
  await expect(page.locator('body')).toHaveAttribute('data-last-clip-action', '["folder","test-id",null]')
  await dialog.getByText('恢复默认').click()
  await expect(dialog).toContainText('E:\\OpenVUP DD\\Clips')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('clip-library-open')).toBeFocused()
})

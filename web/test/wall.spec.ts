import { expect, test, type Locator, type Page } from '@playwright/test'

class WallPage {
  constructor(readonly page: Page) {}

  room(name: string) {
    return this.page.getByRole('article', { name, exact: true })
  }

  layout(count: number) {
    return this.page.getByRole('radio', { name: count + ' 格布局' }).click()
  }

  async playing(name: string, quality?: string) {
    await expect(this.room(name)).toHaveAttribute('data-state', 'playing', { timeout: 15_000 })
    await expect.poll(() => this.room(name).locator('video').evaluate(video =>
      (video as HTMLVideoElement).currentTime)).toBeGreaterThan(0.15)
    if (quality) await expect(this.room(name)).toHaveAttribute('data-quality', quality, { timeout: 15_000 })
  }

  async startPaneDrag(handle: Locator, target: Locator) {
    await handle.hover()
    await this.page.mouse.down()
    await this.movePointerTo(target)
  }

  async movePointerTo(target: Locator) {
    const rect = await target.boundingBox()
    if (!rect) throw new Error('Pointer destination is not visible')
    await this.page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2, { steps: 6 })
  }
}

test('plays, mixes independent audio, switches real HLS levels and holds the highest when resized', async ({ page }, info) => {
  const wall = new WallPage(page)
  const mediaRequests: string[] = []
  page.on('response', response => {
    if (response.ok() && response.url().includes('segment-')) mediaRequests.push(response.url())
  })

  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-quality').click()
  await page.getByRole('radio', { name: '自适应', exact: true }).click()
  await wall.playing('录音室', '360p')
  await wall.playing('舞台现场', '360p')
  await page.getByTestId('sidebar-tab-audio').click()
  await page.getByRole('slider', { name: '背景人声音量' }).press('Home')
  await page.getByTestId('topbar-audio-btn').click()
  await expect.poll(async () =>
    +(await page.getByTestId('audio-meter').getAttribute('data-level') ?? 0),
  ).toBeGreaterThan(0.01)
  await expect(wall.room('录音室').locator('video')).not.toHaveAttribute('data-gain', '0.000')
  await expect(wall.room('舞台现场').locator('video')).toHaveAttribute('data-gain', '0.000')
  await page.getByTestId('sidebar-tab-sources').click()
  await page.getByRole('button', { name: '聚焦来源 舞台现场' }).click()
  await expect(wall.room('录音室').locator('video')).toHaveAttribute('data-gain', '0.000')
  await expect(wall.room('舞台现场').locator('video')).not.toHaveAttribute('data-gain', '0.000')
  await expect.poll(async () =>
    +(await page.getByTestId('audio-meter').getAttribute('data-level') ?? 0),
  ).toBeGreaterThan(0.01)

  await wall.layout(1)
  await wall.playing('舞台现场', '720p')
  expect(mediaRequests.some(url => url.includes('/stage/720p/segment-'))).toBe(true)
  await page.getByTestId('sidebar-tab-quality').click()
  await page.getByRole('radio', { name: '原画优先', exact: true }).click()
  await wall.playing('舞台现场', '1080p')
  await wall.layout(4)
  await wall.playing('录音室', '1080p')
  await expect(wall.room('舞台现场')).toHaveAttribute('data-quality', '1080p')
  expect(mediaRequests.some(url => url.includes('/studio/1080p/segment-'))).toBe(true)
  await page.getByRole('radio', { name: '自适应' }).click()
  await wall.playing('舞台现场', '360p')
  const screenshot = await page.screenshot()
  await info.attach('headed workbench', { body: screenshot, contentType: 'image/png' })
  if (process.env.DD_WEB_SCREENSHOT) await page.screenshot({ path: process.env.DD_WEB_SCREENSHOT })
})

test('imports a direct playlist and exposes an actionable failed-source state', async ({ page }) => {
  // A restricted WebView can expose randomUUID yet deny calls to it.
  await page.addInitScript(() => {
    Object.defineProperty(globalThis.crypto, 'randomUUID', {
      value: () => { throw new DOMException('Restricted', 'SecurityError') },
    })
  })
  const wall = new WallPage(page)
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  await dialog.getByLabel('名称').fill('外部来源')
  await dialog.getByLabel('直播源地址').fill('http://127.0.0.1:8765/studio/360p/index.m3u8')
  await dialog.getByRole('button', { name: '添加', exact: true }).click()
  await wall.playing('外部来源')
  await page.getByRole('button', { name: '移除 外部来源' }).click()

  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  await dialog.getByLabel('名称').fill('失效来源')
  await dialog.getByLabel('直播源地址').fill('http://127.0.0.1:8765/missing/master.m3u8')
  await dialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(wall.room('失效来源')).toHaveAttribute('data-state', 'error', { timeout: 15_000 })
  await expect(wall.room('失效来源').getByRole('button', { name: '重试' })).toBeVisible()
})

test('imports a pasted Bilibili URL by room ID and appends its canonical channel only once', async ({ page }) => {
  const room = {
    id: '1727076670', name: '枝堇Sumire', title: '', live: true,
    playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
  }
  const requested: string[] = []
  await page.route('**/api/dd/live/channels?*', route => {
    const query = new URL(route.request().url()).searchParams
    requested.push(query.toString())
    return route.fulfill({ json: { rooms: [room] } })
  })
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  await page.goto('/?samples=3')
  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  const add = async (source: string) => {
    await page.getByRole('button', { name: '添加直播源', exact: true }).click()
    await dialog.getByRole('combobox', { name: '直播源地址' }).fill(source)
    await expect(dialog.getByText('已识别 B 站直播间')).toBeVisible()
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
    await expect(dialog).toHaveCount(0)
  }
  await add('https://live.bilibili.com/1727076670?live_from=85002&spm_id_from=333.1365.list.card_live.click')
  await new WallPage(page).playing(room.name)
  await expect(page.getByTestId('room')).toHaveCount(4)
  await add('https://live.bilibili.com/4455?from=share')
  await expect(page.getByRole('article', { name: room.name, exact: true })).toHaveCount(1)
  await expect(page.getByTestId('room')).toHaveCount(4)
  expect(requested).toEqual(['rooms=1727076670', 'rooms=4455'])
})

test('imports authorized follows on sign-in and returns a fuzzy follow before public results', async ({ page }) => {
  const followed = { id: '1727076670', name: '枝堇Sumire', title: '', live: false, popularity: null }
  const localMatches = Array.from({ length: 5 }, (_, index) => ({ ...followed, id: String(300 + index), name: `测试关注主播 ${index}` }))
  await page.addInitScript(anchors => {
    window.addEventListener('message', event => {
      const request = event.data
      if (request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
    })
  }, [followed, ...localMatches])
  await page.route('**/api/dd/live/setup', route => route.fulfill({ json: {
    mode: 'account', user: { id: 'alice', name: '测试账户' }, setup: { autoJoinReviewed: true },
  } }))
  const searches: string[] = []
  await page.route('**/api/dd/live/search?*', route => {
    searches.push(new URL(route.request().url()).searchParams.get('q')!)
    return route.fulfill({ json: { hasMore: false, anchors: [
      { id: '222', name: 'Sumrie', title: '', live: true, popularity: 500_000 },
    ] } })
  })
  await page.route('**/api/dd/live/channels?*', route => route.fulfill({ json: { rooms: [followed] } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  await expect(dialog.getByText('已同步 6 位关注主播')).toBeVisible()
  const search = dialog.getByRole('combobox', { name: '直播源地址' })
  await search.fill('测试关注主播')
  await expect(dialog.getByRole('option')).toHaveCount(5)
  await expect(dialog.getByRole('button', { name: '更多结果' })).toBeVisible()
  expect(searches).toEqual([])
  await dialog.getByRole('button', { name: '更多结果' }).click()
  await expect(dialog.getByRole('option')).toHaveCount(6)
  expect(searches).toEqual(['测试关注主播'])
  await search.fill('Sumrie')
  await expect(dialog.getByRole('option')).toHaveCount(2)
  expect(searches).toEqual(['测试关注主播', 'Sumrie'])
  await expect(dialog.getByRole('option').first()).toContainText('已关注')
  await dialog.getByRole('option', { name: /枝堇Sumire/ }).click()
  await dialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(new WallPage(page).room(followed.name)).toBeVisible()
})

test('only joins checked follows, rotates an auto room at capacity, and frees its slot when it stops', async ({ page }) => {
  const anchors = [
    { id: '601', name: '自动主播甲', title: '', live: true, popularity: null },
    { id: '602', name: '自动主播乙', title: '', live: false, popularity: null },
    { id: '603', name: '未勾选主播', title: '', live: true, popularity: null },
  ]
  await page.addInitScript(followed => {
    window.addEventListener('message', event => {
      const data = event.data
      if (data?.channel === 'openvup-dd:followings' && data.type === 'read') {
        window.postMessage({ ...data, type: 'result', status: 'ready', anchors: followed }, location.origin)
      }
    })
  }, anchors)
  const states: Record<string, boolean> = { '601': true, '602': false, '603': true }
  const polls: string[] = []
  await page.route('**/api/dd/live/statuses?*', route => {
    const ids = new URL(route.request().url()).searchParams.get('rooms')!.split(',')
    polls.push(ids.join(','))
    return route.fulfill({ json: { states: Object.fromEntries(ids.map(id => [id, states[id]])) } })
  })
  await page.route('**/api/dd/live/channels?*', route => {
    const ids = new URL(route.request().url()).searchParams.get('rooms')!.split(',')
    return route.fulfill({ json: { rooms: anchors.filter(anchor => ids.includes(anchor.id)).map(anchor => ({
      ...anchor, live: states[anchor.id], playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8',
    })) } })
  })
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' }))
  await page.goto('/?samples=3')
  const wall = new WallPage(page)
  const review = page.getByRole('dialog', { name: '开播自动加入' })
  await expect(review.locator('input[type="checkbox"]:checked')).toHaveCount(0)
  expect(polls).toHaveLength(0)
  await review.getByRole('checkbox', { name: anchors[0].name }).check()
  await review.getByRole('checkbox', { name: anchors[1].name }).check()
  await review.getByRole('button', { name: '确认自动加入名单' }).click()
  await wall.layout(4)
  await expect(wall.room(anchors[0].name)).toBeVisible()
  await expect(wall.room(anchors[2].name)).toHaveCount(0)
  expect(polls.every(value => value === '601,602')).toBe(true)

  const refresh = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
  states['602'] = true
  await refresh()
  await expect(wall.room(anchors[1].name)).toBeVisible()
  await expect(wall.room(anchors[0].name)).toHaveCount(0)
  await expect(wall.room('录音室')).toBeVisible()
  states['602'] = false
  await refresh()
  await expect(wall.room(anchors[1].name)).toHaveCount(0)
  await expect(wall.room(anchors[0].name)).toHaveCount(0)
  await page.getByText('指定频道与开播提醒', { exact: true }).click()
  await page.getByRole('button', { name: '配置开播自动加入' }).click()
  await review.getByRole('checkbox', { name: anchors[1].name }).uncheck()
  await review.getByRole('button', { name: '确认自动加入名单' }).click()
  await expect.poll(() => polls.at(-1)).toBe('601')
})

test('refreshes only a failed Bilibili stream on foreground return and preserves the viewing state', async ({ page }) => {
  const rooms = [
    { id: '1001', name: '地址过期', playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8?token=old' },
    { id: '1002', name: '手动暂停', playback: 'http://127.0.0.1:8765/stage/360p/index.m3u8' },
    { id: '1003', name: '正常播放', playback: 'http://127.0.0.1:8765/arcade/360p/index.m3u8' },
  ].map(room => ({ ...room, title: '', live: true }))
  const renewed = { ...rooms[0], playback: rooms[0].playback.replace('token=old', 'token=new') }
  const refreshed: string[] = []
  const mediaRequests: string[] = []
  page.on('request', request => {
    const url = request.url()
    if (url.includes('token=new')) mediaRequests.push(url)
  })
  await page.route('**/api/dd/live/channels*', route => {
    const ids = new URL(route.request().url()).searchParams.get('rooms')
    if (ids) refreshed.push(ids)
    return route.fulfill({ json: { rooms: ids ? [renewed] : rooms } })
  })
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n',
  }))
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const wall = new WallPage(page)
  await wall.playing('地址过期')
  await wall.playing('手动暂停')
  await wall.playing('正常播放')
  await wall.room('地址过期').getByRole('button', { name: '放大 地址过期' }).click()
  await wall.room('地址过期').getByRole('button', { name: '静音 地址过期' }).click()
  await wall.room('手动暂停').getByRole('button', { name: '暂停 手动暂停' }).click()
  await wall.room('正常播放').locator('video').evaluate(video => { video.dataset.probe = 'same-node' })
  await wall.room('地址过期').locator('video').evaluate(video => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 2 } })
    video.dispatchEvent(new Event('error'))
  })
  await expect(wall.room('地址过期')).toHaveAttribute('data-state', 'error')
  expect(refreshed).toEqual([])
  await page.evaluate(() => {
    const now = Date.now
    Date.now = () => now() + 60_000
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await wall.playing('地址过期')
  expect(mediaRequests).toContain(renewed.playback)
  expect(refreshed).toEqual(['1001'])
  await expect(wall.room('地址过期').getByRole('button', { name: '还原 地址过期' })).toBeVisible()
  await expect(wall.room('地址过期').getByRole('button', { name: '取消静音 地址过期' })).toBeVisible()
  await expect(wall.room('手动暂停')).toHaveAttribute('data-state', 'paused')
  await expect(wall.room('正常播放').locator('video')).toHaveAttribute('data-probe', 'same-node')
})

test('mixes selected HLS tones on the same output with per-source volume and mute', async ({ page }) => {
  await page.addInitScript(() => {
    const createCompressor = AudioContext.prototype.createDynamicsCompressor
    AudioContext.prototype.createDynamicsCompressor = function () {
      const compressor = createCompressor.call(this)
      const analyser = this.createAnalyser()
      analyser.fftSize = 8192
      analyser.smoothingTimeConstant = 0
      compressor.connect(analyser)
      Object.assign(window, { ddMixedOutput: analyser })
      return compressor
    }
  })
  const wall = new WallPage(page)
  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-audio').click()
  await Promise.all(['录音室', '舞台现场', '游戏实况'].map(name => wall.playing(name)))

  const checkOutput = (studio: boolean, stage: boolean, arcade: boolean) => expect.poll(() => page.evaluate(() => {
    const analyser = (window as Window & { ddMixedOutput?: AnalyserNode }).ddMixedOutput
    if (!analyser) return null
    const bins = new Float32Array(analyser.frequencyBinCount)
    analyser.getFloatFrequencyData(bins)
    return [440, 330, 550].map(hz => {
      const bin = Math.round(hz * analyser.fftSize / analyser.context.sampleRate)
      return Math.max(...bins.subarray(bin - 1, bin + 2)) > -55
    })
  })).toEqual([studio, stage, arcade])

  await page.getByRole('radio', { name: '多路混音' }).click()
  await page.getByRole('checkbox', { name: '混入 舞台现场' }).check()
  await page.getByTestId('sidebar-audio-section').getByRole('button', { name: '开启声音' }).click()
  await checkOutput(true, true, false)

  const stageVolume = page.getByRole('slider', { name: '舞台现场 音量' })
  await stageVolume.press('Home')
  await checkOutput(true, false, false)
  await stageVolume.press('End')
  await checkOutput(true, true, false)

  await wall.room('录音室').getByRole('button', { name: '静音 录音室' }).click()
  await checkOutput(false, true, false)
  await page.getByTestId('sidebar-tab-sources').click()
  await page.getByRole('button', { name: '聚焦来源 游戏实况' }).click()
  await page.getByTestId('sidebar-tab-audio').click()
  await checkOutput(false, true, false)
  await page.getByRole('radio', { name: '跟随焦点' }).click()
  await page.getByRole('slider', { name: '背景人声音量' }).press('Home')
  await checkOutput(false, false, true)
})

test('hover previews a room above fixed audio focus and manual mix, then restores the previous mix', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-audio').click()
  await expect(page.getByRole('switch', { name: '悬停预听' })).toBeChecked()
  await page.getByRole('slider', { name: '背景人声音量' }).press('Home')
  await page.getByTestId('sidebar-audio-section').getByRole('button', { name: '开启声音' }).click()
  const first = wall.room('录音室')
  const second = wall.room('舞台现场')
  const firstAudio = first.locator('video')
  const secondAudio = second.locator('video')
  const neutralControl = page.getByTestId('sidebar-tab-audio')
  await wall.playing('录音室')
  await expect(firstAudio).not.toHaveAttribute('data-gain', '0.000')
  await second.hover()
  await expect(secondAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(firstAudio).toHaveAttribute('data-gain', '0.000')
  await neutralControl.hover()
  await expect(firstAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(secondAudio).toHaveAttribute('data-gain', '0.000')

  await first.getByRole('button', { name: '放大 录音室' }).click()
  await second.hover()
  await expect(secondAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(firstAudio).toHaveAttribute('data-gain', '0.000')
  await expect(first.getByRole('button', { name: '还原 录音室' })).toBeVisible()
  await neutralControl.hover()
  await expect(firstAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(secondAudio).toHaveAttribute('data-gain', '0.000')

  await second.getByRole('button', { name: '加入主焦点 舞台现场' }).click()
  await first.getByRole('button', { name: '选择 录音室' }).click()
  await second.hover()
  await expect(secondAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(firstAudio).toHaveAttribute('data-gain', '0.000')
  await neutralControl.hover()
  await expect(firstAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(secondAudio).not.toHaveAttribute('data-gain', '0.000')

  await page.getByRole('radio', { name: '多路混音' }).click()
  await page.getByRole('radio', { name: '录音室 声道 左' }).click()
  await expect(firstAudio).toHaveAttribute('data-pan', '-1')
  await expect(secondAudio).toHaveAttribute('data-gain', '0.000')
  await second.hover()
  await expect(secondAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(secondAudio).toHaveAttribute('data-pan', '0')
  await expect(firstAudio).toHaveAttribute('data-gain', '0.000')
  await neutralControl.hover()
  await expect(firstAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(firstAudio).toHaveAttribute('data-pan', '-1')
  await expect(secondAudio).toHaveAttribute('data-gain', '0.000')

  await second.getByRole('button', { name: '静音 舞台现场' }).click()
  await second.hover()
  await expect(firstAudio).not.toHaveAttribute('data-gain', '0.000')
  await expect(secondAudio).toHaveAttribute('data-gain', '0.000')
})

test('starts 16 distinct browser players from the local fixture server', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('sidebar-tab-quality').click()
  await page.getByRole('radio', { name: '自适应', exact: true }).click()
  await expect(page.getByTestId('room')).toHaveCount(16)
  const board = page.getByTestId('pane-board')
  await expect(board.getByText('播放中', { exact: true })).toHaveCount(0)
  await expect(board.getByText('360p', { exact: true })).toHaveCount(0)
  await expect(page.locator('article[data-state="playing"][data-quality="360p"]')).toHaveCount(16, { timeout: 24_000 })
  await expect.poll(() => page.locator('video').evaluateAll(videos =>
    videos.filter(video => (video as HTMLVideoElement).currentTime > .15).length),
    { timeout: 12_000 }).toBe(16)
})

test('switches 16 playing originals to adaptive quality without replacing players', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('sidebar-tab-quality').click()
  const videos = page.getByTestId('room').locator('video')
  // Make the slow path deterministic: every player has already buffered
  // original-quality media before the wall-wide change is requested.
  await expect.poll(() => videos.evaluateAll(nodes => nodes.filter(node => {
    const v = node as HTMLVideoElement
    return v.videoHeight === 1080 && v.currentTime > .15 && !v.paused
  }).length), { timeout: 15_000 }).toBe(16)
  const players = await page.evaluateHandle(() =>
    Array.from(document.querySelectorAll<HTMLVideoElement>('[data-testid="room"] video'),
      video => ({ video, source: video.currentSrc, time: video.currentTime })))
  try {
    await page.getByRole('radio', { name: '自适应', exact: true }).click()
    await expect.poll(() => players.evaluate(rows => rows.filter(({ video, source, time }) =>
      video.isConnected && video.currentSrc === source && video.currentTime > time + .15
      && !video.paused && video.videoHeight === 360
      && video.closest('article[data-state="playing"][data-quality="360p"]'),
    ).length), { timeout: 24_000 }).toBe(16)
  } finally {
    await players.dispose()
  }
})

test('keeps four pane controls visible on a wide desktop and centers the enlarged video', async ({ page }) => {
  await page.setViewportSize({ width: 1840, height: 1000 })
  const wall = new WallPage(page)
  await page.goto('/?samples=3')
  await wall.playing('游戏实况')
  await expect(wall.room('游戏实况').getByRole('button', { name: '放大 游戏实况' })).toBeInViewport()
  await wall.room('游戏实况').getByRole('button', { name: '放大 游戏实况' }).click()
  await expect.poll(() => wall.room('游戏实况').evaluate(tile => {
    const pane = tile.getBoundingClientRect()
    const video = tile.querySelector('video')!.getBoundingClientRect()
    return Math.abs(pane.x + pane.width / 2 - video.x - video.width / 2)
  })).toBeLessThan(2)
  await expect(page.getByTestId('room')).toHaveCount(3)
})

test('previews on hover, pins a room or group, and keeps all 16 video elements', async ({ page }, info) => {
  const wall = new WallPage(page)
  await page.goto('/')
  const one = wall.room('录音室 1')
  const two = wall.room('舞台现场 2')
  const board = page.getByTestId('pane-board')
  await wall.playing('录音室 1')
  const videos = await page.locator('video').elementHandles()
  expect(videos).toHaveLength(16)
  const geometry = async (tile: Locator) => {
    const box = await tile.boundingBox()
    if (!box) throw new Error('Expected a visible pane')
    return box
  }
  const before = await geometry(one)
  const boardBox = await geometry(board)
  expect((await geometry(two)).width).toBeCloseTo(before.width, 0)
  await expect(page.getByRole('separator')).toHaveCount(0)

  await one.hover()
  await expect(board.locator('[data-preview="true"]').getByRole('article', { name: '录音室 1' })).toBeVisible()
  await expect.poll(async () => (await geometry(one)).width / before.width).toBeCloseTo(1.035, 2)
  await expect.poll(async () => (await geometry(two)).width).toBeCloseTo(before.width, 0)
  await page.getByRole('radio', { name: '自动布局' }).hover()
  await expect(board.locator('[data-preview="true"]')).toHaveCount(0)
  await expect.poll(async () => Math.abs((await geometry(one)).width - before.width)).toBeLessThan(1)

  await one.dblclick()
  await expect(board.locator('[data-pinned="true"]').getByRole('article', { name: '录音室 1' })).toBeVisible()
  await expect.poll(async () => {
    const box = await geometry(one)
    return box.width * box.height / (boardBox.width * boardBox.height)
  }).toBeGreaterThanOrEqual(.25)
  await expect(page.getByTestId('room')).toHaveCount(16)
  await page.keyboard.press('Escape')
  await expect(board.locator('[data-pinned="true"]')).toHaveCount(0)
  await expect.poll(async () => Math.abs((await geometry(one)).width - before.width)).toBeLessThan(1)

  await one.getByRole('button', { name: '选择 录音室 1' }).click({ modifiers: ['Meta'] })
  await two.getByRole('button', { name: '选择 舞台现场 2' }).click({ modifiers: ['Control'] })
  await expect(one).toHaveAttribute('data-selected', 'true')
  await expect(two).toHaveAttribute('data-selected', 'true')
  await two.dblclick()
  const main = board.locator('[data-pinned="true"]')
  await expect(main).toHaveCount(2)
  await expect(main.getByRole('article', { name: '录音室 1' })).toBeVisible()
  await expect(main.getByRole('article', { name: '舞台现场 2' })).toBeVisible()
  for (const focused of [one, two]) {
    await expect.poll(async () => {
      const { width, height } = await geometry(focused)
      return width * height / (before.width * before.height)
    }).toBeGreaterThan(1.7)
  }
  await expect(page.getByTestId('room')).toHaveCount(16)
  expect(await Promise.all(videos.map(video => video.evaluate(element => element.isConnected))))
    .toEqual(Array.from({ length: 16 }, () => true))
  await info.attach('two focused rooms', { body: await page.screenshot(), contentType: 'image/png' })
  if (process.env.DD_WEB_SCREENSHOT) await page.screenshot({ path: process.env.DD_WEB_SCREENSHOT })
  await page.keyboard.press('Escape')
  await expect(main).toHaveCount(0)
  await expect(page.locator('article[data-selected]')).toHaveCount(0)
})

test('arrow keys preview adjacent rooms and Enter pins while Escape restores', async ({ page }) => {
  await page.goto('/?samples=3')
  const board = page.getByTestId('pane-board')
  await expect(page.getByTestId('room')).toHaveCount(3)
  await page.getByRole('link', { name: 'OpenVUP DD 首页' }).hover()
  await page.keyboard.press('ArrowRight')
  await expect(board.locator('[data-preview="true"]').getByRole('article', { name: '录音室', exact: true })).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(board.locator('[data-preview="true"]').getByRole('article', { name: '舞台现场', exact: true })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(board.locator('[data-pinned="true"]').getByRole('article', { name: '舞台现场', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(board.locator('[data-pinned="true"]')).toHaveCount(0)
  await expect(board.locator('[data-preview="true"]')).toHaveCount(0)
})

for (const roomCount of [2, 3]) {
  test(`all ${roomCount} visible rooms can share the stage and leave individually`, async ({ page }) => {
    const wall = new WallPage(page)
    const names = ['录音室', '舞台现场', '游戏实况'].slice(0, roomCount)
    await page.goto('/?samples=3')
    if (roomCount === 2) await page.getByRole('button', { name: '移除 游戏实况' }).click()
    await wall.playing('录音室')
    const board = page.getByTestId('pane-board')
    const primary = board.locator('[data-pinned="true"]').getByRole('article')
    for (const [index, name] of names.entries()) {
      await wall.room(name).locator('[data-pane-handle="video"]').dblclick()
      await expect(primary).toHaveCount(index + 1)
    }
    await expect(board.locator('[data-rail="true"]')).toHaveCount(0)
    await expect(primary.locator('video')).toHaveCount(roomCount)
    for (const video of await primary.locator('video').all()) await expect(video).toHaveCSS('object-fit', 'contain')
    await expect.poll(() => board.evaluate(element => {
      const wall = element.getBoundingClientRect()
      const mainArea = Array.from(element.querySelectorAll('[data-pinned="true"] article')).reduce((area, tile) => {
        const box = tile.getBoundingClientRect()
        return area + box.width * box.height
      }, 0)
      return mainArea / (wall.width * wall.height)
    })).toBeGreaterThan(.85)
    await wall.room('舞台现场').locator('[data-pane-handle="video"]').dblclick()
    await expect(primary).toHaveCount(roomCount - 1)
    for (const [index, name] of names.filter(name => name !== '舞台现场').entries()) {
      await expect(primary.nth(index)).toHaveAccessibleName(name)
    }
    await page.keyboard.press('Escape')
    await expect(primary).toHaveCount(0)
    await expect(board.locator('video')).toHaveCount(roomCount)
    for (const name of names) {
      await wall.room(name).getByRole('button', { name: '选择 ' + name }).click({ modifiers: ['Control'] })
    }
    if (roomCount === 2) await page.getByRole('button', { name: '同屏聚焦 (2)' }).click()
    else await wall.room(names[0]).locator('[data-pane-handle="video"]').dblclick()
    await expect(primary).toHaveCount(roomCount)
    await expect(board.locator('[data-rail="true"]')).toHaveCount(0)
    await expect(page.getByTestId('topbar-dual-focus')).toHaveCount(roomCount === 2 ? 1 : 0)
    await expect(page.getByTestId('topbar-multi-focus')).toHaveCount(roomCount === 3 ? 1 : 0)
    await expect(page.getByTestId('multi-focus-island')).toHaveCount(0)
  })
}

test('two primary rooms share the stage, physically exchange seats, and unpin separately', async ({ page }) => {
  await page.setViewportSize({ width: 1840, height: 1000 })
  const wall = new WallPage(page)
  await page.goto('/?samples=16')
  const first = wall.room('录音室 1')
  const second = wall.room('舞台现场 2')
  const board = page.getByTestId('pane-board')
  const main = board.locator('[data-pinned="true"]')
  const secondary = board.locator('[data-rail="true"] article')
  await wall.playing('舞台现场 2')
  const videos = await board.locator('video').elementHandles()
  expect(videos).toHaveLength(16)
  await first.getByRole('button', { name: '放大 录音室 1' }).click()
  await second.getByRole('button', { name: '加入主焦点 舞台现场 2' }).click()
  await expect(main).toHaveCount(2)
  await expect(secondary).toHaveCount(14)
  const widths = () => Promise.all([first, second].map(async tile => (await tile.boundingBox())!.width))
  await expect.poll(async () => {
    const [a, b] = await widths()
    const widestSub = await secondary.evaluateAll(tiles => Math.max(...tiles.map(tile => tile.getBoundingClientRect().width)))
    return Math.min(a, b) / widestSub
  }).toBeGreaterThan(1.5)
  const firstSlot = main.filter({ has: first })
  const secondSlot = main.filter({ has: second })
  const left = (await firstSlot.boundingBox())!
  const right = (await secondSlot.boundingBox())!
  expect(right.x).toBeGreaterThanOrEqual(left.x + left.width - 1)
  expect(Math.abs(left.y - right.y)).toBeLessThan(2)
  expect(Math.abs(left.width - right.width)).toBeLessThan(2)

  await wall.startPaneDrag(first.getByRole('button', { name: '选择 录音室 1' }), secondSlot)
  await expect(secondSlot).toHaveAttribute('data-drop-target', 'true')
  await page.mouse.up()
  for (const [room, destination] of [[first, right], [second, left]] as const) {
    await expect.poll(async () => {
      const box = (await room.boundingBox())!
      return Math.hypot(box.x + box.width / 2 - destination.x - destination.width / 2,
        box.y + box.height / 2 - destination.y - destination.height / 2)
    }).toBeLessThan(2)
  }
  await expect(main).toHaveCount(2)
  const controls = page.getByRole('region', { name: '多焦点控制栏' })
  await controls.getByRole('radio', { name: '上下叠放' }).click()
  await expect(board).toHaveAttribute('data-dual-orientation', 'rows')
  await expect.poll(async () => (await first.boundingBox())!.y - (await second.boundingBox())!.y).toBeGreaterThan(50)
  await controls.getByRole('button', { name: '互换', exact: true }).click()
  await expect.poll(async () => (await second.boundingBox())!.y - (await first.boundingBox())!.y).toBeGreaterThan(50)
  await controls.getByRole('button', { name: '双焦点更多操作' }).click()
  await controls.getByRole('menuitem', { name: '移出主焦点 录音室 1' }).click()
  await expect(main).toHaveCount(1)
  await expect(main.getByRole('article')).toHaveAccessibleName('舞台现场 2')
  await expect(secondary).toHaveCount(15)
  await second.getByRole('button', { name: '还原 舞台现场 2' }).click()
  await expect(main).toHaveCount(0)
  const retained = await Promise.all(videos.map(video => video.evaluate(element =>
    element instanceof HTMLVideoElement && element.isConnected && element.closest('article')?.querySelector('video') === element)))
  expect(retained).toEqual(Array(16).fill(true))
})

test('compact tiles can join focus directly and keep the chosen order when the wall narrows', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.goto('/?samples=16')
  const wall = new WallPage(page)
  const first = wall.room('游戏实况 6')
  const second = wall.room('舞台现场 2')
  const board = page.getByTestId('pane-board')
  await first.getByRole('button', { name: '放大 游戏实况 6' }).click()
  const join = second.getByRole('button', { name: '加入主焦点 舞台现场 2' })
  await expect(join).toBeVisible()
  await join.click()
  await expect(board.locator('[data-pinned="true"]')).toHaveCount(2)
  const chips = page.getByRole('list', { name: '当前主焦点' }).getByRole('listitem')
  await expect(chips.nth(0)).toContainText(/主1\s*游戏实况 6/)
  await expect(chips.nth(1)).toContainText(/主2\s*舞台现场 2/)

  for (const viewport of [{ width: 900, height: 1100 }]) {
    await page.setViewportSize(viewport)
    await expect.poll(async () => {
      const a = (await first.boundingBox())!
      const b = (await second.boundingBox())!
      return a.y + a.height <= b.y + 2 || (Math.abs(a.y - b.y) < 2 && a.x + a.width <= b.x + 2)
    }).toBe(true)
    for (const tile of [first, second]) {
      await tile.evaluate(element => element.scrollIntoView({ block: 'center' }))
      await expect.poll(() => tile.evaluate(element => {
        const video = element.querySelector('video')!.getBoundingClientRect()
        // Probe the middle and the side where a desktop inspector would become a drawer.
        return [.5, .8].every(x => element.contains(document.elementFromPoint(
          video.x + video.width * x, video.y + video.height * .65)))
      })).toBe(true)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  }
})

test('does not trigger hover or keyboard zoom preview when only one room is visible in auto layout', async ({ page }) => {
  await page.goto('/?samples=3')
  const board = page.getByTestId('pane-board')
  await expect(page.getByTestId('room')).toHaveCount(3)
  await page.getByRole('button', { name: '移除 舞台现场' }).click()
  await page.getByRole('button', { name: '移除 游戏实况' }).click()
  await expect(page.getByTestId('room')).toHaveCount(1)

  const onlyRoom = page.getByRole('article', { name: '录音室', exact: true })
  await expect(board.locator('[data-slot-id]')).toHaveCount(1)
  await expect.poll(() => onlyRoom.evaluate(room => {
    const article = room as HTMLElement
    const slot = room.closest<HTMLElement>('[data-slot-id]')
    return slot?.style.getPropertyValue('--pane-width') === '100%'
      && Math.abs(article.offsetWidth - article.getBoundingClientRect().width) < 1
  })).toBe(true)
  await onlyRoom.hover({ trial: true })
  const before = await onlyRoom.boundingBox()
  expect(before).not.toBeNull()

  await page.clock.install()
  await onlyRoom.hover()
  await page.clock.runFor(220)
  await expect(board.locator('[data-preview="true"]')).toHaveCount(0)
  await page.keyboard.press('ArrowRight')
  await expect(board.locator('[data-preview="true"]')).toHaveCount(0)
  const after = await onlyRoom.boundingBox()
  expect(Math.abs((after?.width ?? 0) - before!.width)).toBeLessThan(1)
})

test('shows playback diagnostics only when requested in development', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/?samples=3&diagnostics=1')
  await page.getByTestId('sidebar-tab-quality').click()
  await page.getByRole('radio', { name: '自适应', exact: true }).click()
  await wall.playing('录音室', '360p')
  await expect(wall.room('录音室').getByText('播放中', { exact: true })).toBeVisible()
  await expect(wall.room('录音室').getByText('360p', { exact: true })).toBeVisible()
})

test('dwell previews a room without grabbing it and a left press cancels a pending preview', async ({ page }) => {
  const clockStart = Date.now()
  await page.clock.install({ time: clockStart })
  await page.goto('/?samples=3')
  const wall = new WallPage(page)
  const board = page.getByTestId('pane-board')
  const preview = board.locator('[data-preview="true"]').getByRole('article')
  const held = board.locator('[data-held="true"]').getByRole('article')
  const first = wall.room('录音室').locator('[data-pane-handle="video"]')
  const second = wall.room('舞台现场').locator('[data-pane-handle="video"]')
  await expect(second).toBeVisible()
  await page.clock.pauseAt(clockStart + 60_000)

  await wall.movePointerTo(first)
  await page.clock.runFor(60)
  await expect(preview).toHaveCount(0)
  await wall.movePointerTo(second)
  await page.clock.runFor(80)
  await expect(preview).toHaveCount(0)
  await page.clock.runFor(60)
  await expect(preview).toHaveAccessibleName('舞台现场')
  await expect(held).toHaveCount(0)
  await expect(second).toHaveCSS('cursor', 'pointer')
  await expect(board.getByText('松手换位')).toHaveCount(0)

  await page.mouse.down()
  await expect(held).toHaveAccessibleName('舞台现场')
  await expect(preview).toHaveCount(0)
  await expect(second).toHaveCSS('cursor', 'grabbing')
  await page.mouse.up()
  await expect(held).toHaveCount(0)

  await page.getByRole('radio', { name: '自动布局' }).hover()
  await wall.movePointerTo(first)
  await page.mouse.down()
  await page.clock.runFor(160)
  await expect(held).toHaveAccessibleName('录音室')
  await expect(preview).toHaveCount(0)
  await page.mouse.up()
  await expect(preview).toHaveCount(0)
})

test('dragging an occupied tile swaps its position and keeps both original media elements', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/')
  const first = wall.room('录音室 1')
  const last = wall.room('录音室 16')
  await wall.playing('录音室 1')
  await wall.playing('录音室 16')
  const firstVideo = await first.locator('video').elementHandle()
  const lastVideo = await last.locator('video').elementHandle()
  const box = (await first.boundingBox())!
  await wall.startPaneDrag(first.getByRole('button', { name: '选择 录音室 1' }), last)
  await page.mouse.up()
  await expect.poll(async () => Math.abs((await last.boundingBox())!.x - box.x)).toBeLessThan(2)
  await expect.poll(async () => Math.abs((await last.boundingBox())!.y - box.y)).toBeLessThan(2)
  expect(await firstVideo!.evaluate(element => element.isConnected)).toBe(true)
  expect(await lastVideo!.evaluate(element => element.isConnected)).toBe(true)
  await wall.playing('录音室 1')
  await wall.playing('录音室 16')
})

for (const motion of ['no-preference', 'reduce'] as const) {
  test(`the grab point follows the pointer across tiles and back with motion ${motion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: motion })
    const wall = new WallPage(page)
    await page.goto('/?samples=3')
    const room = wall.room('录音室')
    const board = page.getByTestId('pane-board')
    await wall.playing('录音室')
    const originalVideo = await room.locator('video').elementHandle()
    const original = (await room.boundingBox())!
    const order = () => board.getByRole('article').evaluateAll(tiles => tiles.map(tile => tile.getAttribute('aria-label')))
    const originalOrder = await order()

    // Sample the touched point on the painted rectangle, even if hover has begun scaling it.
    await room.evaluate(tile => {
      tile.addEventListener('pointerdown', event => {
        if (!(event instanceof PointerEvent)) return
        const rect = tile.getBoundingClientRect()
        tile.dataset.grabFractionX = String((event.clientX - rect.x) / rect.width)
        tile.dataset.grabFractionY = String((event.clientY - rect.y) / rect.height)
      }, { once: true, capture: true })
    })
    const handle = (await room.locator('[data-pane-handle="video"]').boundingBox())!
    const grab = { x: Math.round(handle.x + handle.width * .28), y: Math.round(handle.y + handle.height * .4) }
    await page.mouse.move(grab.x, grab.y)
    await page.mouse.down()
    const anchor = await room.evaluate(tile => ({
      x: Number(tile.dataset.grabFractionX), y: Number(tile.dataset.grabFractionY),
    }))
    const second = (await wall.room('舞台现场').boundingBox())!
    for (const pointer of [
      { x: grab.x + 120, y: grab.y + 48 },
      { x: second.x + second.width / 2, y: second.y + second.height / 2 },
      { x: grab.x + 75, y: grab.y + 17 },
    ]) {
      await page.mouse.move(pointer.x, pointer.y, { steps: 3 })
      await expect.poll(async () => {
        const rect = (await room.boundingBox())!
        return Math.hypot(rect.x + rect.width * anchor.x - pointer.x, rect.y + rect.height * anchor.y - pointer.y)
      }).toBeLessThan(2.5)
    }
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await page.getByRole('radio', { name: '自动布局' }).hover()
    await expect(board).not.toHaveAttribute('data-drag-active', 'true')
    await expect.poll(async () => {
      const restored = (await room.boundingBox())!
      return Math.hypot(restored.x - original.x, restored.y - original.y)
    }).toBeLessThan(2)
    expect(await order()).toEqual(originalOrder)
    expect(await room.locator('video').evaluate((video, original) => video === original, originalVideo)).toBe(true)
    if (motion === 'reduce') {
      const destination = wall.room('舞台现场')
      const slot = (await destination.boundingBox())!
      await wall.startPaneDrag(room.getByRole('button', { name: '选择 录音室' }), destination)
      await page.mouse.up()
      const settled = await room.evaluate(tile => {
        const rect = tile.getBoundingClientRect()
        const motionSurface = tile.closest('[data-slot-id]')!
        const moving = motionSurface.getAnimations({ subtree: true }).some(animation => {
          const effect = animation.effect
          return animation.playState !== 'finished' && effect instanceof KeyframeEffect &&
            effect.getKeyframes().some(frame => 'transform' in frame || 'translate' in frame)
        })
        return { x: rect.x, y: rect.y, moving }
      })
      expect(Math.hypot(settled.x - slot.x, settled.y - slot.y)).toBeLessThan(2)
      expect(settled.moving).toBe(false)
    }
  })
}

test('regrabbing a large pane on its way to a smaller slot preserves its painted size and the point under the mouse', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/?samples=3')
  const room = wall.room('录音室')
  const target = wall.room('舞台现场')
  const video = room.locator('video')
  const originalVideo = await video.elementHandle()
  await room.getByRole('button', { name: '放大 录音室' }).click()
  const board = page.getByTestId('pane-board')
  const slot = board.locator('[data-sortable="true"]').filter({ has: room })
  await expect(slot).toHaveAttribute('data-pinned', 'true')
  await expect.poll(() => slot.evaluate(element => element.firstElementChild!.getAnimations().length)).toBe(0)
  await wall.startPaneDrag(room.locator('[data-pane-handle="video"]'), target)

  // Slow the real settling animation before its next paint so the second press is reproducible on busy displays.
  await slot.evaluate(element => {
    const observer = new MutationObserver(() => {
      if (element.getAttribute('data-settling') !== 'true') return
      const animation = element.firstElementChild!.getAnimations()[0]
      if (!animation?.effect) return
      animation.playbackRate = .001
      animation.currentTime = Number(animation.effect.getTiming().duration) * .2
      observer.disconnect()
    })
    observer.observe(element, { attributes: true, attributeFilter: ['data-settling'] })
  })
  await page.mouse.up()
  await expect(slot).toHaveAttribute('data-rail', 'true')
  const destination = (await slot.boundingBox())!
  const before = (await room.boundingBox())!
  expect(before.width).toBeGreaterThan(destination.width * 1.3)
  expect(before.height).toBeGreaterThan(destination.height * 1.15)
  const point = { x: Math.round(before.x + before.width * .48), y: Math.round(before.y + before.height * .55) }
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  await expect(slot).toHaveAttribute('data-held', 'true')
  const held = (await room.boundingBox())!
  expect(Math.abs(held.width - before.width)).toBeLessThan(2.5)
  expect(Math.abs(held.height - before.height)).toBeLessThan(2.5)
  const anchor = { x: (point.x - before.x) / before.width, y: (point.y - before.y) / before.height }
  const move = { x: point.x - 75, y: point.y + 32 }
  await page.mouse.move(move.x, move.y)
  await expect.poll(async () => {
    const rect = (await room.boundingBox())!
    return Math.hypot(rect.x + rect.width * anchor.x - move.x, rect.y + rect.height * anchor.y - move.y)
  }).toBeLessThan(2.5)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  expect(await video.evaluate((element, original) => element === original, originalVideo)).toBe(true)
  await expect(slot).toHaveAttribute('data-rail', 'true')
})

test('in a partial grid, title drags swap occupied panes and release cleanly over an empty cell or outside the board', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/?samples=3')
  const board = page.getByTestId('pane-board')
  const held = board.locator('[data-held="true"]')
  const activeSource = board.locator('[data-dragging="true"]').getByRole('article')
  const activeTarget = board.locator('[data-drop-target="true"]').getByRole('article')
  const first = wall.room('录音室')
  const third = wall.room('游戏实况')
  const handle = third.getByText('游戏实况', { exact: true })
  const empty = page.getByRole('button', { name: '添加一个来源' })
  const outside = page.getByRole('radio', { name: '自动布局' })
  const order = () => board.getByRole('article').evaluateAll(rooms => rooms.map(room => room.getAttribute('aria-label')))
  await first.getByRole('button', { name: '选择 录音室' }).click()
  const original = await order()

  await page.evaluate(() => {
    document.addEventListener('dragstart', () => { document.body.dataset.nativePaneDrag = 'true' }, { capture: true, once: true })
  })
  await handle.hover()
  await page.mouse.down()
  await expect(held.getByRole('article')).toHaveAccessibleName('游戏实况')
  await expect(activeSource).toHaveCount(0)
  await expect.poll(() => held.evaluate(pane =>
    pane.querySelector('.pane-content')!.getBoundingClientRect().width / pane.getBoundingClientRect().width,
  )).toBeGreaterThan(1.05)
  await expect(held.locator('.pane-content')).toHaveCSS('opacity', '1')
  await wall.movePointerTo(first)
  await expect(activeSource).toHaveAccessibleName('游戏实况')
  await expect(activeTarget).toHaveAccessibleName('录音室')
  const cue = board.getByTestId('drag-swap-cue')
  await expect(cue).toBeVisible()
  await expect(cue).toContainText(/松手换位\s*录音室/)
  await expect.poll(() => board.locator('[data-drop-target="true"]').evaluate(pane =>
    pane.querySelector('.pane-content')!.getBoundingClientRect().width / pane.getBoundingClientRect().width,
  )).toBeLessThan(.99)
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('')
  await expect(page.locator('body')).not.toHaveAttribute('data-native-pane-drag', 'true')

  await wall.movePointerTo(empty)
  await expect(activeTarget).toHaveCount(0)
  await expect(cue).toHaveCount(0)
  await page.mouse.up()
  await expect(activeSource).toHaveCount(0)
  await expect(held).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await order()).toEqual(original)

  // The next gesture starts on the returned title. Regrabbing a moving pane is exercised separately.
  await expect(board.locator('[data-settling="true"]')).toHaveCount(0)
  await wall.startPaneDrag(handle, first)
  await expect(activeTarget).toHaveAccessibleName('录音室')
  await wall.movePointerTo(outside)
  await expect(activeTarget).toHaveCount(0)
  await expect(cue).toHaveCount(0)
  await page.mouse.up()
  await expect(activeSource).toHaveCount(0)
  expect(await order()).toEqual(original)

  await expect(board.locator('[data-settling="true"]')).toHaveCount(0)
  await wall.startPaneDrag(handle, first)
  await expect(activeTarget).toHaveAccessibleName('录音室')
  await page.mouse.up()
  await expect(activeSource).toHaveCount(0)
  await expect.poll(order).toEqual(['游戏实况', '舞台现场', '录音室'])
  await expect(first.getByRole('button', { name: '选择 录音室' })).toHaveAttribute('aria-pressed', 'true')
  await expect(third.getByRole('button', { name: '选择 游戏实况' })).toHaveAttribute('aria-pressed', 'false')
})

test('drags and drops with the primary mouse button while an auxiliary button is held', async ({ page }) => {
  await page.goto('/?samples=3')
  const wall = new WallPage(page)
  const board = page.getByTestId('pane-board')
  const firstVideo = wall.room('录音室').locator('[data-pane-handle="video"]')
  const target = wall.room('舞台现场')
  const order = () => board.getByRole('article').evaluateAll(rooms => rooms.map(room => room.getAttribute('aria-label')))
  await firstVideo.hover()
  await page.mouse.down({ button: 'middle' })
  try {
    await page.mouse.down({ button: 'left' })
    await wall.movePointerTo(target)
    await expect(board.locator('[data-drop-target="true"]').getByRole('article')).toHaveAccessibleName('舞台现场')
    await page.mouse.up({ button: 'left' })
    await expect.poll(order).toEqual(['舞台现场', '录音室', '游戏实况'])
    await expect(board).not.toHaveAttribute('data-drag-active', 'true')
  } finally { await page.mouse.up({ button: 'middle' }) }
})

test('swaps from the pane edge using fixed drop slots while a tile is moving', async ({ page }) => {
  await page.goto('/?samples=3')
  const board = page.getByTestId('pane-board')
  const panes = board.locator('.pane-slot').filter({ has: page.getByRole('article') })
  const first = panes.filter({ has: page.getByRole('article', { name: '录音室', exact: true }) })
  const second = panes.filter({ has: page.getByRole('article', { name: '舞台现场', exact: true }) })
  const from = (await first.boundingBox())!
  const to = (await second.boundingBox())!
  await page.mouse.move(from.x + 2, from.y + 2)
  await page.mouse.down()
  await page.mouse.move(from.x + 35, from.y + 35)
  await expect(first).toHaveAttribute('data-dragging', 'true')

  // A still-moving pane can cover the destination during a quick second drag.
  await first.evaluate((pane, dx) => {
    pane.style.zIndex = '7'
    pane.firstElementChild!.animate([{ transform: 'none' }, { transform: `translateX(${dx}px)` }],
      { duration: 1, fill: 'forwards' }).finish()
  }, to.x - from.x)
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2)
  await expect(second).toHaveAttribute('data-drop-target', 'true')
  await page.mouse.up()
  await expect(board.getByRole('article')).toHaveCount(3)
  await expect.poll(() => board.getByRole('article').evaluateAll(rooms => rooms.map(room => room.getAttribute('aria-label'))))
    .toEqual(['舞台现场', '录音室', '游戏实况'])
})

test('single focus is over three quarters, rail scrolls, and the same drag can swap a room into the stage', async ({ page }, info) => {
  const wall = new WallPage(page)
  await page.goto('/')
  const first = wall.room('录音室 1')
  const second = wall.room('舞台现场 2')
  const board = page.getByTestId('pane-board')
  await wall.playing('录音室 1')
  await first.dblclick()
  await expect.poll(async () => {
    const panel = (await first.boundingBox())!
    const wall = (await board.boundingBox())!
    return panel.width / wall.width
  }).toBeGreaterThanOrEqual(.75)
  const before = (await first.boundingBox())!
  expect(before.height / (await board.boundingBox())!.height).toBeGreaterThan(.95)
  await expect(board.locator('[data-rail="true"]')).toHaveCount(15)
  await board.evaluate(element => { element.scrollTop = 360 })
  await expect.poll(() => board.evaluate(element => element.scrollTop)).toBeGreaterThan(200)
  await expect.poll(async () => Math.abs((await first.boundingBox())!.y - before.y)).toBeLessThan(2)
  await board.evaluate(element => { element.scrollTop = 0 })
  const videoHandle = second.locator('[data-pane-handle="video"]')
  await wall.startPaneDrag(videoHandle, first)
  await expect(board.locator('[data-drop-target="true"]').getByRole('article')).toHaveAccessibleName('录音室 1')
  await page.keyboard.press('Escape')
  await expect(board.locator('[data-dragging="true"]')).toHaveCount(0)
  await page.mouse.up()
  await expect(board.locator('[data-pinned="true"]').getByRole('article', { name: '录音室 1' })).toBeVisible()
  await expect(board.locator('[data-settling="true"]')).toHaveCount(0)
  await wall.startPaneDrag(videoHandle, first)
  await page.mouse.up()
  await expect(board.locator('[data-pinned="true"]').getByRole('article', { name: '舞台现场 2' })).toBeVisible()
  await expect(board.locator('[data-rail="true"]').getByRole('article', { name: '录音室 1', exact: true })).toBeVisible()
  const divider = page.getByRole('separator', { name: '主画面宽度' })
  for (const _ of [1, 2, 3, 4]) await divider.press('ArrowLeft')
  await expect(divider).toHaveAttribute('aria-valuenow', '68')
  await expect.poll(async () => (await second.boundingBox())!.width / (await board.boundingBox())!.width).toBeLessThan(.69)
  for (const _ of [1, 2, 3, 4]) await divider.press('ArrowRight')
  await expect.poll(async () => (await second.boundingBox())!.width / (await board.boundingBox())!.width).toBeGreaterThanOrEqual(.75)
  if (process.env.DD_STAGE_SCREENSHOT) await page.screenshot({ path: process.env.DD_STAGE_SCREENSHOT })
  await info.attach('fixed main room and scrolling rail', { body: await page.screenshot(), contentType: 'image/png' })
})

test('scrolling under a stationary drag keeps the grab point and lets the last rail room receive the drop', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/?samples=16')
  await wall.room('录音室 1').getByRole('button', { name: '放大 录音室 1' }).click()
  const board = page.getByTestId('pane-board')
  const source = wall.room('舞台现场 2')
  const sourceSlot = board.locator('[data-rail="true"]').filter({ has: source })
  const rooms = () => board.getByRole('article').evaluateAll(tiles => tiles.map(tile => tile.getAttribute('aria-label')))
  const originalOrder = await rooms()
  const handle = source.getByRole('button', { name: '选择 舞台现场 2' })
  await handle.hover()
  const title = (await handle.boundingBox())!
  const origin = (await source.boundingBox())!
  const grab = { x: Math.round(title.x + title.width / 2), y: Math.round(title.y + title.height / 2) }
  const anchor = { x: (grab.x - origin.x) / origin.width, y: (grab.y - origin.y) / origin.height }
  const paintedError = async (point: { x: number; y: number }) => {
    const rect = (await source.boundingBox())!
    return Math.hypot(rect.x + rect.width * anchor.x - point.x, rect.y + rect.height * anchor.y - point.y)
  }
  const underPointer = (point: { x: number; y: number }) => board.evaluate((element, p) => {
    const slots = element.querySelectorAll('[data-rail="true"]:not([data-dragging="true"])')
    for (const slot of slots) {
      const rect = slot.getBoundingClientRect()
      if (p.x >= rect.left && p.x < rect.right && p.y >= rect.top && p.y < rect.bottom) {
        return slot.querySelector('article')?.getAttribute('aria-label') ?? null
      }
    }
    return null
  }, point)
  const marked = board.locator('[data-drop-target="true"]').getByRole('article')
  const boardBox = (await board.boundingBox())!
  const railEnd = await board.evaluate(element => element.scrollHeight - element.clientHeight)
  const railBox = (await sourceSlot.boundingBox())!
  const middle = { x: Math.round(railBox.x + railBox.width / 2), y: Math.round(boardBox.y + boardBox.height / 2) }
  await page.mouse.move(grab.x, grab.y)
  await page.mouse.down()
  await page.mouse.move(middle.x, middle.y, { steps: 4 })
  const oldTarget = await underPointer(middle)
  expect(oldTarget).toBeTruthy()
  const scrollBefore = await board.evaluate(element => element.scrollTop)
  await page.mouse.wheel(0, 240)
  await expect.poll(() => board.evaluate(element => element.scrollTop)).toBeGreaterThan(scrollBefore + 180)
  const wheelTarget = await underPointer(middle)
  expect(wheelTarget).toBeTruthy()
  expect(wheelTarget).not.toBe(oldTarget)
  await expect(marked).toHaveAccessibleName(wheelTarget!)
  await expect.poll(() => paintedError(middle)).toBeLessThan(2.5)

  const edge = { x: middle.x, y: Math.floor(boardBox.y + boardBox.height - 12) }
  await page.mouse.move(edge.x, edge.y)
  // Holding the pointer still should scroll the remaining rooms into reach.
  await expect.poll(() => board.evaluate((element, end) => Math.abs(end - element.scrollTop), railEnd),
    { timeout: 15_000 }).toBeLessThan(2)
  const finalTarget = originalOrder.at(-1)!
  await expect.poll(() => underPointer(edge)).toBe(finalTarget)
  await expect(marked).toHaveAccessibleName(finalTarget)
  await expect.poll(() => paintedError(edge)).toBeLessThan(2.5)
  await page.mouse.up()
  const swapped = originalOrder.map(name => name === '舞台现场 2' ? finalTarget : name === finalTarget ? '舞台现场 2' : name)
  await expect.poll(rooms).toEqual(swapped)
})

test('auto arrangement fits six live panes and two main panes can resize independently', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/?samples=3')
  for (const name of ['第四路', '第五路', '第六路']) {
    await page.getByRole('button', { name: '添加直播源', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('名称').fill(name)
    await dialog.getByLabel('直播源地址').fill('http://127.0.0.1:8765/studio/360p/index.m3u8')
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
  }
  const board = page.getByTestId('pane-board')
  await expect(board).toHaveAttribute('data-layout', 'auto')
  await expect(page.getByTestId('room')).toHaveCount(6)
  const first = wall.room('录音室')
  const fourth = wall.room('第四路')
  await expect.poll(async () => Math.abs((await first.boundingBox())!.x - (await fourth.boundingBox())!.x)).toBeLessThan(2)
  expect((await fourth.boundingBox())!.y).toBeGreaterThan((await first.boundingBox())!.y)
  await first.getByRole('button', { name: '选择 录音室' }).click({ modifiers: ['Meta'] })
  await fourth.getByRole('button', { name: '选择 第四路' }).click({ modifiers: ['Meta'] })
  await fourth.dblclick()
  await expect(board.locator('[data-pinned="true"]')).toHaveCount(2)
  const divider = page.getByRole('separator', { name: /两个主画面/ })
  await divider.hover()
  await board.evaluate(async element => {
    const finite = element.getAnimations({ subtree: true }).filter(animation =>
      animation.effect?.getTiming().iterations !== Infinity)
    await Promise.allSettled(finite.map(animation => animation.finished))
  })
  const vertical = await divider.getAttribute('aria-orientation') === 'vertical'
  const span = (rect: { width: number; height: number }) => vertical ? rect.width : rect.height
  const sizes = async () => Promise.all([first, fourth].map(async room => span((await room.boundingBox())!)))
  const [firstBefore, fourthBefore] = await sizes()
  const shareBefore = Number(await divider.getAttribute('aria-valuenow'))
  const handle = (await divider.boundingBox())!
  const delta = (firstBefore + fourthBefore) * .12
  await page.mouse.down()
  const targetX = handle.x + handle.width / 2 + (vertical ? delta : 0)
  const targetY = handle.y + handle.height / 2 + (vertical ? 0 : delta)
  await page.mouse.move(targetX, targetY)
  await page.mouse.up()
  await expect.poll(async () => Number(await divider.getAttribute('aria-valuenow'))).toBeGreaterThan(shareBefore + 5)
  await expect.poll(async () => (await sizes())[0] - firstBefore).toBeGreaterThan(delta * .7)
  await expect.poll(async () => fourthBefore - (await sizes())[1]).toBeGreaterThan(delta * .7)
})

test('resizes a local pair within one row without shifting other rows and resets on Escape', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/')
  const r1 = wall.room('录音室 1')
  const r2 = wall.room('舞台现场 2')
  const r5 = wall.room('舞台现场 5')
  await wall.playing('录音室 1')
  const w1Before = (await r1.boundingBox())!.width
  const w2Before = (await r2.boundingBox())!.width
  const w5Before = (await r5.boundingBox())!.width
  const firstResizer = page.locator('[data-pane-resize="true"]').first()
  await firstResizer.focus()
  await firstResizer.press('ArrowRight')
  await firstResizer.press('ArrowRight')
  await expect.poll(async () => (await r1.boundingBox())!.width).toBeGreaterThan(w1Before + 25)
  await expect.poll(async () => (await r2.boundingBox())!.width).toBeLessThan(w2Before - 25)
  // Row 2 tile stays completely unaffected
  expect(Math.abs((await r5.boundingBox())!.width - w5Before)).toBeLessThan(2)
  // Reset restores equal widths
  await page.getByRole('button', { name: '恢复等大' }).click()
  await expect.poll(async () => Math.abs((await r1.boundingBox())!.width - w1Before)).toBeLessThan(2)
})

test('supports manual stereo channel routing, toggleable diagnostics, and modal focus restoration', async ({ page }) => {
  const wall = new WallPage(page)
  await page.goto('/?samples=3')
  await wall.playing('录音室')
  await wall.playing('舞台现场')

  // Diagnostics off by default, toggleable from panel
  await page.getByTestId('sidebar-tab-quality').click()
  await expect(page.getByTestId('render-diagnostics')).toHaveCount(0)
  await page.getByRole('switch', { name: '播放诊断' }).check()
  await expect(page.getByTestId('render-diagnostics')).toBeVisible()
  await expect(wall.room('录音室').getByText('播放中', { exact: true })).toBeVisible()
  await page.getByRole('switch', { name: '播放诊断' }).uncheck()
  await expect(page.getByTestId('render-diagnostics')).toHaveCount(0)

  // Manual stereo pan routing in multi-mix mode
  await page.getByTestId('sidebar-tab-audio').click()
  await page.getByRole('radio', { name: '多路混音' }).click()
  await page.getByRole('checkbox', { name: '混入 舞台现场' }).check()
  await page.getByTestId('topbar-audio-btn').click()
  await page.getByRole('radio', { name: '舞台现场 声道 左' }).click()
  await expect(wall.room('舞台现场').locator('video')).toHaveAttribute('data-pan', '-1')
  await page.getByRole('radio', { name: '舞台现场 声道 右' }).click()
  await expect(wall.room('舞台现场').locator('video')).toHaveAttribute('data-pan', '1')

  // Modal closes and restores focus to trigger button
  const addTrigger = page.getByRole('button', { name: '添加直播源', exact: true })
  await addTrigger.focus()
  await addTrigger.click()
  await expect(page.getByRole('dialog', { name: '添加直播源' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: '添加直播源' })).toHaveCount(0)
  await expect(addTrigger).toBeFocused()
})

test('adapts cleanly to portrait and 4K viewports without horizontal overflow and supports 32-room grid', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 1600 })
  await page.goto('/?samples=3')
  await expect(page.getByRole('navigation', { name: '快捷控制' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  await page.setViewportSize({ width: 3840, height: 2160 })
  await page.goto('/?samples=32')
  await expect(page.getByTestId('room')).toHaveCount(32)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(await page.getByTestId('pane-board').evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(3200)
})

test('output meter stays legible while muted and reflects real audio across sidebar tabs', async ({ page }, info) => {
  await page.goto('/?samples=3')
  const wall = new WallPage(page)
  await wall.playing('录音室')
  const output = page.getByRole('group', { name: '总输出', exact: true })
  const meter = output.getByTestId('audio-meter')
  const toggle = page.getByTestId('topbar-audio-btn')
  for (const theme of ['浅色', '深色']) {
    await page.getByTestId('sidebar-tab-quality').click()
    await page.getByRole('radio', { name: theme, exact: true }).click()
    await page.getByTestId('sidebar-tab-danmaku').click()
    await expect(output.getByText('已静音')).toBeVisible()
    await expect(meter).toBeInViewport({ ratio: 1 })
    await expect(meter).toHaveAttribute('data-level', '0')
    const track = await meter.boundingBox()
    expect(track!.height).toBeGreaterThanOrEqual(8)
    expect(track!.width).toBeGreaterThanOrEqual(170)
    await info.attach(theme + '静音', { body: await output.screenshot(), contentType: 'image/png' })
    await toggle.click()
    await expect(output.getByText('主音量 80%')).toBeVisible()
    await expect.poll(async () => Number(await meter.getAttribute('data-level'))).toBeGreaterThan(.01)
    await info.attach(theme + '有声', { body: await output.screenshot(), contentType: 'image/png' })
    await page.getByTestId('sidebar-tab-audio').click()
    if (theme === '深色') {
      const master = page.getByRole('slider', { name: '主音量', exact: true })
      await master.press('Home')
      await expect(output.getByText('主音量 0%')).toBeVisible()
      await master.press('End')
      await expect(output.getByText('主音量 100%')).toBeVisible()
    }
    await toggle.click()
    await expect(meter).toHaveAttribute('data-level', '0')
  }
})

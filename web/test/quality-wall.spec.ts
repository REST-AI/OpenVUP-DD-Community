import { choose } from './choice.ts'
import { expect, test } from '@playwright/test'

test('a manual rendition changes one real HLS player, survives original-first, and the machine observations persist', async ({ page }) => {
  test.setTimeout(80_000)
  const fragments: string[] = []
  page.on('response', response => {
    if (response.ok() && response.url().includes('segment-')) fragments.push(response.url())
  })
  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-quality').click()
  await page.getByRole('radio', { name: '自适应', exact: true }).click()
  const studio = page.getByRole('article', { name: '录音室', exact: true })
  const stage = page.getByRole('article', { name: '舞台现场', exact: true })
  const arcade = page.getByRole('article', { name: '游戏实况', exact: true })
  for (const tile of [studio, stage, arcade]) await expect(tile).toHaveAttribute('data-quality', '360p', { timeout: 15_000 })
  const original = await studio.locator('video').elementHandle()
  await expect(page.getByTestId('quality-rooms-hero')).toBeVisible()
  const selector = page.getByRole('combobox', { name: /录音室.*画质|画质.*录音室/ })
  await choose(selector, { label: '720p' })
  await expect(studio).toHaveAttribute('data-quality', '720p', { timeout: 18_000 })
  expect(fragments.some(url => url.includes('/studio/720p/segment-'))).toBe(true)
  await expect(stage).toHaveAttribute('data-quality', '360p')
  await expect(arcade).toHaveAttribute('data-quality', '360p')
  await page.getByRole('radio', { name: '原画优先', exact: true }).click()
  for (const tile of [stage, arcade]) await expect(tile).toHaveAttribute('data-quality', '1080p', { timeout: 22_000 })
  await expect(studio).toHaveAttribute('data-quality', '720p')
  await page.getByRole('radio', { name: '自适应', exact: true }).click()
  await expect(studio).toHaveAttribute('data-quality', '720p', { timeout: 18_000 })
  await expect(stage).toHaveAttribute('data-quality', '360p', { timeout: 18_000 })
  expect(await studio.locator('video').evaluate((v, initial) => v === initial, original)).toBe(true)
  const profile = () => page.evaluate(() => JSON.parse(localStorage.getItem('openvup-dd:quality-profile:v1') ?? '[]')
    .find((row: { rooms: number }) => row.rooms === 3))
  await expect.poll(async () => (await profile())?.throughputMbps, { timeout: 16_000 }).toBeGreaterThan(0)
  const measuredAt = (await profile()).measuredAt
  await page.reload()
  expect((await profile()).measuredAt).toBeGreaterThanOrEqual(measuredAt)
})

test('the wall adapts to shared bandwidth and observes any independent decoder or compositor pressure after release', async ({ page }) => {
  test.setTimeout(95_000)
  await page.goto('/?samples=3')
  await page.getByTestId('sidebar-tab-quality').click()
  await page.getByRole('radio', { name: '自适应', exact: true }).click()
  const room = page.getByRole('article', { name: '录音室', exact: true })
  await room.getByRole('button', { name: '放大 录音室' }).click()
  await expect(room).toHaveAttribute('data-quality', '720p', { timeout: 18_000 })
  const session = await page.context().newCDPSession(page)
  await session.send('Network.enable')
  await session.send('Network.setCacheDisabled', { cacheDisabled: true })
  const network = (bytes: number) => session.send('Network.emulateNetworkConditions', {
    offline: false, latency: 5, downloadThroughput: bytes, uploadThroughput: -1,
  })
  try {
    // Cap the entire tab's real incoming bytes, including competing secondary HLS fragments.
    await network(180_000)
    await expect(room).toHaveAttribute('data-quality', '360p', { timeout: 42_000 })
    const releasedAt = Date.now()
    await network(-1)
    await expect(page.getByTestId('quality-rooms-hero')).toBeVisible()
    const row = page.getByRole('list', { name: /房间画质列表/ }).getByRole('listitem').filter({ hasText: '录音室' })
    let heldSince = 0
    await expect.poll(async () => {
      const active = await room.getAttribute('data-quality')
      if (active === '720p') {
        heldSince ||= Date.now()
        return Date.now() - heldSince >= 6000 ? 'restored' : 'waiting'
      }
      heldSince = 0
      const observed = await page.evaluate(() => {
        const rows = JSON.parse(localStorage.getItem('openvup-dd:quality-profile:v1') ?? '[]')
        return rows.find((r: { rooms: number }) => r.rooms === 3)
      })
      if (active !== '360p' || !observed || observed.measuredAt < releasedAt + 8000) return 'waiting'
      const text = await row.innerText()
      if (observed.pressure === 'decode' && observed.decodeDropPct >= 3 && text.includes('解码降档')) return 'decoder pressure measured'
      if (observed.pressure === 'render' && (observed.renderJankPct >= 10 || observed.renderFrameMs > 50) && text.includes('渲染降档')) return 'render pressure measured'
      return 'waiting'
    }, { timeout: 48_000 }).toMatch(/restored|pressure measured/)
    await expect.poll(() => room.locator('video').evaluate(v => (v as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2)
  } finally {
    await network(-1)
    await session.detach()
  }
})

test('real HLS fragments switch down and back up when bandwidth alone changes across three players', async ({ page }) => {
  test.setTimeout(95_000)
  const segments: string[] = []
  page.on('response', r => { if (r.ok() && r.url().includes('/studio/') && r.url().includes('segment-')) segments.push(r.url()) })
  await page.goto('/test/quality-network.html')
  const primary = page.locator('#studio')
  await expect(primary).toHaveAttribute('data-quality', '720p', { timeout: 15_000 })
  const session = await page.context().newCDPSession(page)
  await session.send('Network.enable')
  await session.send('Network.setCacheDisabled', { cacheDisabled: true })
  const network = (bytes: number) => session.send('Network.emulateNetworkConditions', {
    offline: false, latency: 5, downloadThroughput: bytes, uploadThroughput: -1,
  })
  try {
    await network(150_000)
    await expect(primary).toHaveAttribute('data-quality', '360p', { timeout: 38_000 })
    expect(segments.some(url => url.includes('/360p/'))).toBe(true)
    segments.length = 0
    await network(-1)
    await expect(primary).toHaveAttribute('data-quality', '720p', { timeout: 38_000 })
    expect(segments.some(url => url.includes('/720p/'))).toBe(true)
    // Watch four scheduling windows, including actual decoded frame progress, after recovering.
    const stable = await primary.evaluate(async element => {
      const video = element as HTMLVideoElement
      const before = video.getVideoPlaybackQuality().totalVideoFrames
      const observed = new Set<string | undefined>([video.dataset.quality])
      const record = () => observed.add(video.dataset.quality)
      video.addEventListener('timeupdate', record)
      await new Promise(resolve => setTimeout(resolve, 10_000))
      video.removeEventListener('timeupdate', record)
      return { levels: [...observed], frames: video.getVideoPlaybackQuality().totalVideoFrames - before }
    })
    expect(stable.levels).toEqual(['720p'])
    expect(stable.frames).toBeGreaterThan(24)
  } finally {
    await network(-1)
    await session.detach()
  }
})

test('verified Bilibili tiers return to the latest original window on the same video element', async ({ page }) => {
  const low = 'http://127.0.0.1:8765/studio/360p/index.m3u8'
  const high = 'http://127.0.0.1:8765/studio/720p/index.m3u8'
  const original = 'http://127.0.0.1:8765/studio/1080p/live.m3u8'
  const room = { id:'990012', name:'分档直播间', title:'', live:true, playback:original, currentQn:10000 }
  const options = [{ qn:10000, label:'原画', url:original }, { qn:250, label:'超清', url:low }, { qn:400, label:'蓝光', url:high }]
  let discoveries = 0
  let liveHead = 0
  const originalFragments: number[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.searchParams.get('test-original') !== '1') return
    const match = /^\/studio\/1080p\/segment-(\d+)\.ts$/.exec(url.pathname)
    if (match) originalFragments.push(Number(match[1]))
  })
  await page.route(original, route => route.fulfill({
    headers: { 'content-type': 'application/vnd.apple.mpegurl', 'access-control-allow-origin': '*' },
    body: [
      '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-MEDIA-SEQUENCE:' + liveHead, '#EXT-X-START:TIME-OFFSET=0',
      ...Array.from({ length: 6 }, (_, index) => {
        const segment = String(liveHead + index).padStart(3, '0')
        return '#EXTINF:2,\nsegment-' + segment + '.ts?test-original=1'
      }),
      '',
    ].join('\n'),
  }))
  await page.route('**/api/dd/live/channels?*', route => {
    const verified = new URL(route.request().url()).searchParams.get('quality') === 'all'
    if (verified) discoveries++
    return route.fulfill({ json: { rooms: [{ ...room, hasQualityChoices: !verified, qualityOptions: verified ? options : options.slice(0,1) }] } })
  })
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType:'text/event-stream', body:'retry: 60000\n\n' }))
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '添加直播源', exact: true }).click()
  const dialog = page.getByRole('dialog', { name:'添加直播源' })
  await dialog.getByRole('combobox', { name:'直播源地址' }).fill('https://live.bilibili.com/990012')
  await dialog.getByRole('button', { name:'添加', exact:true }).click()
  const tile = page.getByRole('article', { name:room.name, exact:true })
  const video = tile.locator('video')
  await page.getByTestId('sidebar-tab-quality').click()
  await expect(page.getByRole('radio', { name: '原画优先', exact: true })).toBeChecked()
  await expect(tile).toHaveAttribute('data-quality-qn', '10000', { timeout:16_000 })
  await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).videoHeight)).toBe(1080)
  expect(originalFragments[0]).toBe(4)
  const handle = await video.elementHandle()
  await expect(page.getByTestId('quality-rooms-hero')).toBeVisible()
  const selector = page.getByRole('combobox', { name:/画质.*分档直播间|分档直播间.*画质/ })
  await expect(selector).toBeEnabled()
  await choose(selector, { label:'蓝光' })
  await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).videoHeight), { timeout:15_000 }).toBe(720)
  await choose(selector, { label:'超清' })
  await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).videoHeight), { timeout:15_000 }).toBe(360)
  liveHead = 8
  await choose(selector, { label:'跟随原画优先' })
  await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).videoHeight), { timeout:15_000 }).toBe(1080)
  expect(originalFragments.find(sequence => sequence >= liveHead)).toBe(liveHead + 4)
  expect(await video.evaluate((v, previous) => v === previous, handle)).toBe(true)
  expect(discoveries).toBe(1)
})


test('original playback prompts before reducing the affected stream', async ({ page }) => {
  const roomId = '991000'
  const origin = 'http://127.0.0.1:8765/studio/'
  const qualityOptions = [
    { qn: 250, label: '超清', url: origin + '360p/index.m3u8' },
    { qn: 10000, label: '原画', url: origin + '1080p/index.m3u8' },
  ]
  const room = { id: roomId, name: '解码测试间', title: '', live: true, playback: qualityOptions[1].url, currentQn: 10000, qualityOptions }
  await page.route('**/api/dd/live/channels?*', route => route.fulfill({ json: { rooms: [room] } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({ contentType:'text/event-stream', body:'retry: 60000\n\n' }))
  await page.goto('/?samples=3')
  await page.getByRole('button', { name:'添加直播源', exact:true }).click()
  const dialog = page.getByRole('dialog', { name:'添加直播源' })
  await dialog.getByRole('combobox', { name:'直播源地址' }).fill('https://live.bilibili.com/' + roomId)
  await dialog.getByRole('button', { name:'添加', exact:true }).click()
  const tile = page.getByRole('article', { name:room.name, exact:true })
  const video = tile.locator('video')
  await expect(tile).toHaveAttribute('data-quality-qn', '10000')
  await video.evaluate(node => {
    const element = node as HTMLVideoElement
    const real = element.getVideoPlaybackQuality.bind(element)
    element.getVideoPlaybackQuality = () => {
      const quality = real()
      return { ...quality, totalVideoFrames: quality.totalVideoFrames, droppedVideoFrames: Math.floor(quality.totalVideoFrames / 5) }
    }
  })
  const prompt = page.getByRole('region', { name: '播放性能建议' })
  await expect(prompt.getByText('解码测试间 · 解码 · 原画 → 超清')).toBeVisible({ timeout:20_000 })
  await expect(tile).toHaveAttribute('data-quality-qn', '10000')
  await prompt.getByRole('button', { name:'确认降质' }).click()
  await expect(tile).toHaveAttribute('data-quality-qn', '250', { timeout: 15_000 })
  await expect.poll(() => video.evaluate(el => (el as HTMLVideoElement).videoHeight), { timeout: 15_000 }).toBe(360)
})

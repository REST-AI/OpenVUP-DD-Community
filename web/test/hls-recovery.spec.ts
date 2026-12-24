import { expect, test, type ElementHandle, type Locator } from '@playwright/test'
import { recoveryFixture, rooms } from './hls-recovery-fixture.ts'

async function sample(video: Locator) {
  return video.evaluate(node => {
    const media = node as HTMLVideoElement
    const quality = media.getVideoPlaybackQuality()
    return { time: media.currentTime, frames: quality.totalVideoFrames - quality.droppedVideoFrames,
      width: media.videoWidth, src: media.currentSrc }
  })
}

async function monitor(video: ElementHandle<HTMLVideoElement>) {
  return video.evaluateHandle(media => {
    const state = { callbacks: 0, mediaTime: 0, last: 0, longestGapMs: 0, reloaded: false }
    const frame: VideoFrameRequestCallback = (now, metadata) => {
      state.mediaTime = metadata.mediaTime
      if (state.last) state.longestGapMs = Math.max(state.longestGapMs, now - state.last)
      state.last = now
      state.callbacks++
      media.requestVideoFrameCallback(frame)
    }
    media.requestVideoFrameCallback(frame)
    media.addEventListener('emptied', () => { state.reloaded = true })
    return state
  })
}

test('keeps a healthy room presenting while a slow room starts and a discontinuous stream reconnects', async ({ page, baseURL }, info) => {
  test.setTimeout(70_000)
  const fixture = await recoveryFixture(baseURL!)
  try {
    await page.addInitScript(ids => {
      localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ rooms: ids, autoJoinReviewed: true }))
    }, Object.values(rooms).map(room => room.id))
    await page.goto(fixture.origin + '/?samples=3')
    const video = (name: string) => page.getByRole('article', { name, exact: true }).locator('video')
    const slow = video(rooms.slow.name)
    const reset = video(rooms.reset.name)
    const healthy = video(rooms.healthy.name)
    const takeVideo = async (locator: Locator) => (await locator.elementHandle()) as ElementHandle<HTMLVideoElement>
    const same = (locator: Locator, node: ElementHandle<HTMLVideoElement>) => locator.evaluate((current, prior) => current === prior, node)

    await expect.poll(() => fixture.requests).toContain('/slow/first.ts')
    await expect.poll(async () => (await sample(healthy)).frames).toBeGreaterThan(5)
    const neighbor = await takeVideo(healthy)
    const progress = await monitor(neighbor)
    const healthyStart = await sample(healthy)
    const old = await takeVideo(reset)
    const firstGeneration = await monitor(old)
    fixture.resetFirst.open()
    await expect.poll(() => firstGeneration.evaluate(s => s.callbacks)).toBeGreaterThan(8)
    await expect.poll(() => progress.evaluate(s => s.callbacks)).toBeGreaterThan(12)
    expect(await firstGeneration.evaluate(s => s.mediaTime)).toBeLessThan(2)
    fixture.discontinuity.open()
    expect((await sample(slow)).frames).toBe(0)
    fixture.slow.open()
    await expect.poll(async () => (await sample(slow)).frames).toBeGreaterThan(12)

    // Two seconds of decoded media precede the timestamp reset. Seeing
    // presentation timestamps past 3s proves playback crossed the discontinuity.
    await expect.poll(() => firstGeneration.evaluate(s => s.mediaTime)).toBeGreaterThan(3)
    await expect.poll(() => fixture.requests).toContain('/reset/tail.ts')
    const beforeStall = await sample(reset)
    await expect(page.getByText('正在恢复播放', { exact: true })).toBeVisible({ timeout: 11_000 })
    expect(await same(reset, old)).toBe(true)
    await expect.poll(() => same(reset, old), { timeout: 9_000 }).toBe(false)
    const replacement = await takeVideo(reset)
    const recovered = await monitor(replacement)
    await expect.poll(() => recovered.evaluate(s => s.callbacks)).toBeGreaterThan(5)
    const newStart = await sample(reset)
    expect(newStart.time).toBeLessThan(beforeStall.time)
    await expect.poll(fixture.tailWasCancelled).toBe(true)
    fixture.tail.open()
    await expect.poll(() => recovered.evaluate(s => s.callbacks)).toBeGreaterThan(30)
    // Faster recovery gives the neighbour less time to accumulate callbacks.
    // Keep the same frame count and 3s gap bound on low-cadence WSLg displays.
    await expect.poll(() => progress.evaluate(s => s.callbacks), { timeout: 12_000 }).toBeGreaterThan(120)
    await expect.poll(async () => (await sample(healthy)).time - healthyStart.time).toBeGreaterThan(10)
    await expect.poll(async () => (await sample(slow)).time).toBeGreaterThan(10)

    const final = { healthy: await sample(healthy), slow: await sample(slow), renewed: await sample(reset) }
    const continuous = await progress.evaluate(s => ({
      callbacks: s.callbacks, longestGapMs: Math.max(s.longestGapMs, performance.now() - s.last), reloaded: s.reloaded,
    }))
    expect(await same(healthy, neighbor)).toBe(true)
    expect(final.healthy.src).toBe(healthyStart.src)
    expect(continuous.reloaded).toBe(false)
    expect(continuous.longestGapMs).toBeLessThan(3_000)
    expect(final.healthy.time - healthyStart.time).toBeGreaterThan(10)
    expect(continuous.callbacks).toBeGreaterThan(120)
    expect(final.slow.time).toBeGreaterThan(10)
    expect(await same(reset, replacement)).toBe(true)
    expect(final.renewed.frames - newStart.frames).toBeGreaterThan(15)
    expect(final.renewed.time - newStart.time).toBeGreaterThan(.5)
    expect(fixture.lookups).toEqual([...Object.values(rooms).map(room => room.id), rooms.reset.id])
    await info.attach('three-room-playback', { contentType: 'application/json',
      body: JSON.stringify({ healthyStart, beforeStall, newStart, final, continuous, lookups: fixture.lookups,
        lateRequestCancelled: fixture.tailWasCancelled() }, null, 2) })
  } finally { await fixture.close() }
})

test('a paused room stays paused across manual refresh and confirmed offline stops recovery', async ({ page, baseURL }) => {
  test.setTimeout(55_000)
  const fixture = await recoveryFixture(baseURL!)
  try {
    const { id, name } = rooms.healthy
    await page.addInitScript(id => {
      localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ rooms: [id], autoJoinReviewed: true }))
    }, id)
    await page.goto(fixture.origin + '/?samples=3')
    const room = page.getByRole('article', { name, exact: true })
    const video = room.locator('video')
    const refresh = room.getByRole('button', { name: '刷新直播流 ' + name })
    await expect.poll(async () => (await sample(video)).frames).toBeGreaterThan(5)
    await room.getByRole('button', { name: '暂停 ' + name }).click()
    await expect(room).toHaveAttribute('data-state', 'paused')
    await page.waitForTimeout(10_000)
    expect(fixture.lookups).toEqual([id])
    const prior = await video.elementHandle()
    await refresh.click()
    await expect.poll(() => video.evaluate((v, p) => v === p, prior)).toBe(false)
    await expect.poll(() => video.evaluate(v => (v as HTMLVideoElement).paused)).toBe(true)
    await room.getByRole('button', { name: '播放 ' + name }).click()
    await expect.poll(async () => (await sample(video)).frames).toBeGreaterThan(5)
    fixture.offline.add(id)
    await refresh.click()
    await expect(room.getByText('未开播', { exact: true })).toBeVisible()
    await expect(refresh).toHaveCount(0)
    await page.waitForTimeout(10_000)
    expect(fixture.lookups).toEqual([id, id, id])
  } finally {
    await fixture.close()
  }
})

test('unfocused playback keeps its source when presentation stops but media time advances', async ({ page, baseURL }) => {
  test.setTimeout(45_000)
  const fixture = await recoveryFixture(baseURL!)
  try {
    const { id, name } = rooms.healthy
    await page.addInitScript(id => {
      localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ rooms: [id], autoJoinReviewed: true }))
    }, id)
    await page.goto(fixture.origin + '/?samples=3')
    const room = page.getByRole('article', { name, exact: true })
    await expect(room).toHaveClass(/tile-selected/)
    const video = room.locator('video')
    await expect.poll(async () => (await sample(video)).frames).toBeGreaterThan(5)
    const original = await video.elementHandle()
    const start = await video.evaluate(node => {
      const media = node as HTMLVideoElement
      // Simulate an unfocused, still visible WebView. Decode and media time remain real.
      Object.defineProperty(document, 'hasFocus', { value: () => false })
      const counters = media.getVideoPlaybackQuality()
      Object.defineProperty(media, 'getVideoPlaybackQuality', { value: () => counters })
      return { hidden: document.hidden, time: media.currentTime }
    })
    expect(start.hidden).toBe(false)
    await page.waitForTimeout(11_000)
    expect(fixture.lookups).toEqual([id])
    expect(await video.evaluate((node, prior) => node === prior, original)).toBe(true)
    expect((await sample(video)).time - start.time).toBeGreaterThan(9)
  } finally { await fixture.close() }
})

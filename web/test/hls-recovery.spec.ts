import { expect, test, type ElementHandle, type Locator, type Page } from '@playwright/test'
import { gate, recoveryFixture, rooms } from './hls-recovery-fixture.ts'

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
  // Force the two stalled requests to get the first two startup slots.
  // Otherwise a fast manifest can hide head-of-line blocking in the queue.
  let releaseHealthy!: () => void
  const healthyReady = new Promise<void>(resolve => { releaseHealthy = resolve })
  try {
    await page.route('**/arcade/360p/index.m3u8', async route => {
      await healthyReady
      await route.continue()
    })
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
    await expect.poll(() => fixture.requests).toContain('/reset/first.ts')
    releaseHealthy()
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
  } finally {
    releaseHealthy()
    await fixture.close()
  }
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

class RecoveryRoom {
  readonly room: Locator
  readonly video: Locator

  constructor(page: Page, name: string) {
    this.room = page.getByRole('article', { name, exact: true })
    this.video = this.room.locator('video')
  }

  static async open(page: Page, origin: string, channel: { id: string; name: string }) {
    await page.addInitScript(id => {
      localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ rooms: [id], autoJoinReviewed: true }))
    }, channel.id)
    await page.goto(origin + '/?samples=3')
    return new RecoveryRoom(page, channel.name)
  }

  async failNetwork() {
    await this.video.evaluate(node => {
      Object.defineProperty(node, 'error', { configurable: true, value: { code: 2 } })
      node.dispatchEvent(new Event('error'))
    })
  }
}

test('weak network: a slow fragment can finish on the original player without a second download', async ({ page, baseURL }) => {
  const fixture = await recoveryFixture(baseURL!)
  try {
    fixture.resetFirst.open()
    fixture.discontinuity.open()
    const { room, video } = await RecoveryRoom.open(page, fixture.origin, rooms.reset)
    await expect.poll(() => fixture.requests).toContain('/reset/tail.ts')
    const original = await video.elementHandle()
    await expect(room.getByText('正在恢复播放', { exact: true })).toBeVisible({ timeout: 14_000 })
    fixture.tail.open()
    await expect.poll(async () => (await sample(video)).time).toBeGreaterThan(4.4)
    expect(fixture.requests.filter(path => path === '/reset/tail.ts')).toHaveLength(1)
    expect(fixture.lookups).toEqual([rooms.reset.id])
    expect(await video.evaluate((node, prior) => node === prior, original)).toBe(true)
  } finally { await fixture.close() }
})

test('weak network: a late renewal cannot replace a stream that just resumed', async ({ page, baseURL }) => {
  const fixture = await recoveryFixture(baseURL!)
  try {
    fixture.resetFirst.open()
    fixture.discontinuity.open()
    const { room, video } = await RecoveryRoom.open(page, fixture.origin, rooms.reset)
    await expect.poll(() => fixture.requests).toContain('/reset/tail.ts')
    const original = await video.elementHandle()
    // Keep the new URL in flight until the old fragment has actually decoded.
    const response = gate()
    await page.route('**/api/dd/live/channels?*', async route => {
      await response.wait
      await route.continue()
    })
    await expect(room.getByText('正在重新连接直播')).toBeVisible({ timeout: 18_000 })
    fixture.tail.open()
    await expect.poll(async () => (await sample(video)).time).toBeGreaterThan(4.3)
    response.open()
    await expect(room.getByText('正在重新连接直播')).toHaveCount(0)
    expect(await video.evaluate((node, prior) => node === prior, original)).toBe(true)
    await expect.poll(async () => (await sample(video)).time).toBeGreaterThan(5)
    expect(fixture.lookups).toEqual([rooms.reset.id])
  } finally { await fixture.close() }
})

test('weak network: a slow failed lookup still gets the full retry delay', async ({ page, baseURL }) => {
  const fixture = await recoveryFixture(baseURL!)
  try {
    await page.clock.install()
    const player = await RecoveryRoom.open(page, fixture.origin, rooms.healthy)
    const { room, video } = player
    await expect.poll(async () => (await sample(video)).frames).toBeGreaterThan(5)
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 500))
    let requests = 0
    const response = gate()
    await page.route('**/api/dd/live/channels?*', async route => {
      requests++
      if (requests === 1) await response.wait
      await route.fulfill({ status: 503, json: {} })
    })
    await player.failNetwork()
    await page.clock.runFor(1_000)
    await expect.poll(() => requests).toBe(1)
    await page.clock.runFor(7_000)
    response.open()
    await expect(room.getByText('暂时无法获取新的直播地址。')).toBeVisible()
    await page.clock.runFor(5_000)
    expect(requests).toBe(1)
    await page.clock.runFor(2_000)
    await expect.poll(() => requests).toBe(2)
  } finally { await fixture.close() }
})

for (const interruptedBy of ['offline', 'hidden']) {
  test(`weak network: ${interruptedBy} cancels an automatic lookup and repeated wakeups respect backoff`, async ({ page, baseURL }) => {
    const fixture = await recoveryFixture(baseURL!)
    const response = gate()
    try {
      await page.clock.install()
      const player = await RecoveryRoom.open(page, fixture.origin, rooms.healthy)
      await expect.poll(async () => (await sample(player.video)).frames).toBeGreaterThan(5)
      const original = await player.video.elementHandle()
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 500))
      let requests = 0
      await page.route('**/api/dd/live/channels?*', async route => {
        if (++requests === 1) await response.wait
        await route.continue()
      })
      await player.failNetwork()
      await page.clock.runFor(1_000)
      await expect.poll(() => requests).toBe(1)
      await page.evaluate(reason => {
        if (reason === 'hidden') {
          Object.defineProperty(document, 'hidden', { configurable: true, value: true })
          document.dispatchEvent(new Event('visibilitychange'))
        } else {
          Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
          window.dispatchEvent(new Event('offline'))
        }
      }, interruptedBy)
      await expect(player.room.getByText('正在重新连接直播')).toHaveCount(0)
      response.open()
      await page.clock.runFor(2_000)
      await page.evaluate(() => {
        Reflect.deleteProperty(document, 'hidden')
        Reflect.deleteProperty(navigator, 'onLine')
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('online'))
        window.dispatchEvent(new Event('online'))
      })
      await page.clock.runFor(3_000)
      expect(requests).toBe(1)
      expect(await player.video.evaluate((node, prior) => node === prior, original)).toBe(true)
      await page.clock.runFor(2_000)
      await expect.poll(() => requests).toBe(2)
      await expect.poll(() => player.video.evaluate((node, prior) => node === prior, original)).toBe(false)
      expect(fixture.lookups).toEqual([rooms.healthy.id, rooms.healthy.id])
    } finally {
      response.open()
      await fixture.close()
    }
  })
}

test('weak network: manual refresh takes over the queued third room without a duplicate lookup', async ({ page, baseURL }) => {
  const fixture = await recoveryFixture(baseURL!)
  const response = gate()
  try {
    fixture.slow.open()
    fixture.resetFirst.open()
    fixture.discontinuity.open()
    const channels = Object.values(rooms)
    await page.addInitScript(ids => {
      localStorage.setItem('openvup-dd:danmaku-setup', JSON.stringify({ rooms: ids, autoJoinReviewed: true }))
    }, channels.map(room => room.id))
    await page.goto(fixture.origin + '/?samples=3')
    const players = channels.map(({ name }) => new RecoveryRoom(page, name))
    await Promise.all(players.map(player => expect.poll(async () => (await sample(player.video)).frames).toBeGreaterThan(5)))
    const requests: string[] = []
    await page.route('**/api/dd/live/channels?*', async route => {
      requests.push(new URL(route.request().url()).searchParams.get('rooms')!)
      if (requests.length <= 2) {
        await response.wait
        await route.fulfill({ status: 503, json: {} })
      } else await route.continue()
    })
    await Promise.all(players.map(player => player.failNetwork()))
    await expect.poll(() => requests.length).toBe(2)
    const queued = channels.findIndex(({ id }) => !requests.includes(id))
    const { room, video } = players[queued]
    const original = await video.elementHandle()
    const refresh = room.getByRole('button', { name: '刷新直播流 ' + channels[queued].name })
    await expect(refresh).toBeEnabled()
    await refresh.click()
    await expect(refresh).toBeDisabled()
    expect(requests).toHaveLength(2)
    response.open()
    await expect.poll(() => video.evaluate((node, prior) => node === prior, original)).toBe(false)
    await expect.poll(async () => (await sample(video)).frames).toBeGreaterThan(5)
    expect([...requests].sort()).toEqual(channels.map(({ id }) => id).sort())
  } finally {
    response.open()
    await fixture.close()
  }
})

test('weak network: frames returning without a playing event supersede a late lookup', async ({ page, baseURL }) => {
  const fixture = await recoveryFixture(baseURL!)
  const response = gate()
  try {
    const { room, video } = await RecoveryRoom.open(page, fixture.origin, rooms.healthy)
    await expect.poll(async () => (await sample(video)).frames).toBeGreaterThan(5)
    const original = await video.elementHandle()
    await page.route('**/api/dd/live/channels?*', async route => {
      await response.wait
      await route.continue()
    })
    await video.evaluate(node => {
      Object.defineProperty(document, 'hasFocus', { value: () => true })
      const media = node as HTMLVideoElement
      const counters = media.getVideoPlaybackQuality()
      Object.defineProperty(media, 'getVideoPlaybackQuality', { configurable: true, value: () => counters })
    })
    await expect(room.getByText('正在重新连接直播')).toBeVisible({ timeout: 14_000 })
    const before = await video.evaluate(node => {
      Reflect.deleteProperty(node, 'getVideoPlaybackQuality')
      const quality = (node as HTMLVideoElement).getVideoPlaybackQuality()
      return quality.totalVideoFrames - quality.droppedVideoFrames
    })
    expect((await sample(video)).time).toBeLessThan(20)
    await expect.poll(async () => (await sample(video)).frames - before).toBeGreaterThan(5)
    response.open()
    await expect(room.getByText('正在重新连接直播')).toHaveCount(0)
    expect(await video.evaluate((node, prior) => node === prior, original)).toBe(true)
  } finally {
    response.open()
    await fixture.close()
  }
})

test('weak network: late recovery of both media time and frames cancels a slow lookup', async ({ page, baseURL }) => {
  const fixture = await recoveryFixture(baseURL!)
  const response = gate()
  try {
    await page.clock.install()
    const { room, video } = await RecoveryRoom.open(page, fixture.origin, rooms.healthy)
    await expect.poll(async () => (await sample(video)).frames).toBeGreaterThan(5)
    const original = await video.elementHandle()
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 500))
    let requests = 0
    await page.route('**/api/dd/live/channels?*', async route => {
      requests++
      await response.wait
      await route.continue()
    })
    // Stop both clocks without a pause/waiting event. Real decoding resumes
    // late in the directory read, before the next two healthy samples.
    const events = await video.evaluateHandle(node => {
      const media = node as HTMLVideoElement
      const events = { playing: 0 }
      media.addEventListener('playing', () => { events.playing++ })
      media.playbackRate = 0
      return events
    })
    await page.clock.runFor(10_000)
    await expect.poll(() => requests).toBe(1)
    await page.clock.runFor(4_000)
    const frozen = await sample(video)
    await video.evaluate(node => { (node as HTMLVideoElement).playbackRate = 1 })
    await expect.poll(async () => (await sample(video)).time - frozen.time).toBeGreaterThan(.8)
    expect((await sample(video)).frames - frozen.frames).toBeGreaterThan(5)
    expect(await events.evaluate(value => value.playing)).toBe(0)
    response.open()
    await expect(room.getByText('正在重新连接直播')).toHaveCount(0)
    expect(await video.evaluate((node, prior) => node === prior, original)).toBe(true)
    await expect.poll(async () => (await sample(video)).time - frozen.time).toBeGreaterThan(1)
  } finally {
    response.open()
    await fixture.close()
  }
})

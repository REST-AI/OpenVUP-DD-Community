import { test, expect, type Page } from '@playwright/test'

async function loadWall(page: Page, count = 3) {
  await page.goto('/?samples=' + count)
  await expect(page.locator('.pane-slot video')).toHaveCount(count)
  await expect.poll(() => page.locator('.pane-slot video').first().evaluate((video: HTMLVideoElement) => video.currentTime),
    { timeout: 15_000 }).toBeGreaterThan(0.1)
}

async function settled(page: Page, mode: 'wall' | 'studio') {
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', mode)
  await expect(page.locator('[data-studio-motion], [data-studio-hold], [data-studio-lead]')).toHaveCount(0)
  await expect(page.locator('.studio-inspector')).toHaveCount(mode === 'studio' ? 1 : 0)
  await expect(page.getByTestId('studio-topbar')).toHaveCount(mode === 'studio' ? 1 : 0)
  await expect(page.locator('.wall .studio-topbar')).toHaveCount(0)
}

async function trace(page: Page, enter: boolean) {
  const result = await page.evaluate(async () => {
    const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve))
    const wall = document.querySelector<HTMLElement>('.wall')!
    const videos = [...wall.querySelectorAll<HTMLVideoElement>('.pane-slot video')]
    const baseline = []
    let last = await tick()
    for (let i = 0; i < 16; i++) {
      const now = await tick()
      baseline.push(now - last)
      last = now
    }
    baseline.sort((a, b) => a - b)
    const read = (element: Element) => {
      const { left, top, width, height } = element.getBoundingClientRect()
      return [left, top, width, height]
    }
    const start = await tick()
    const positions = new Map(videos.map(v => [v, read(v.closest('.pane-motion')!)]))
    const times = new Map(videos.map(v => [v, [v.currentTime, v.getVideoPlaybackQuality().droppedVideoFrames]]))
    const click = performance.now()
    document.querySelector<HTMLButtonElement>('[data-testid=topbar-studio-btn]')!.click()
    const commitMs = performance.now() - click
    const phase = wall.dataset.studioMotion
    const lead = wall.querySelector<HTMLElement>('[data-studio-lead] .pane-motion')!
    const video = lead.querySelector('video')!
    const sibling = wall.querySelector<HTMLElement>('.pane-slot[data-studio-hold] .pane-motion')
    const siblingBefore = sibling && positions.get(sibling.querySelector('video')!)
    const siblingAfter = sibling && read(sibling)
    const frames = []
    for (let t = start; t - start < 1300; t = await tick()) {
      frames.push({
        t: t - start, rect: read(lead),
        other: sibling && [sibling.getBoundingClientRect().width, Number(getComputedStyle(sibling).opacity)],
      })
      if (!wall.dataset.studioMotion) break
    }
    const [time, lost] = times.get(video)!
    return {
      baseline, commitMs, siblingBefore, siblingAfter, phase, frames, original: positions.get(video)!, final: read(lead),
      same: videos.every(v => wall.contains(v)), seconds: video.currentTime - time,
      dropped: video.getVideoPlaybackQuality().droppedVideoFrames - lost,
    }
  })
  const { frames, original, final } = result
  const intervals = frames.slice(1).map((frame, i) => frame.t - frames[i].t).sort((a, b) => a - b)
  const distance = (a: number[], b: number[]) => Math.max(...a.map((x, i) => Math.abs(x - b[i])))
  const size = distance(original, final)
  const remaining = frames.map(frame => distance(frame.rect, final))
  const stats = { mode: result.phase, baselineMedian: result.baseline[8], commitMs: result.commitMs, frames: intervals.length, duration: frames.at(-1)!.t,
    median: intervals[Math.floor(intervals.length / 2)], p95: intervals[Math.ceil(intervals.length * 0.95) - 1],
    max: intervals.at(-1), seconds: result.seconds, dropped: result.dropped }
  console.log('studio motion', JSON.stringify(stats))
  await test.info().attach(enter ? 'enter' : 'exit', { body: JSON.stringify(result), contentType: 'application/json' })
  expect(result.phase).toBe(enter ? 'enter' : 'exit')
  expect(result.same).toBe(true)
  expect(result.seconds).toBeGreaterThan(0)
  expect(distance(original, frames[0].rect)).toBeLessThan(2)
  expect(remaining.filter(d => d > 1 && d < size - 1).length).toBeGreaterThanOrEqual(3)
  for (let i = 1; i < frames.length; i++) expect(remaining[i]).toBeLessThanOrEqual(remaining[i - 1] + 2)
  if (enter && await page.locator('.pane-slot video').count() > 1) {
    if (result.siblingBefore && result.siblingAfter) {
      expect(distance(result.siblingBefore, result.siblingAfter)).toBeLessThan(2)
    }
    expect(frames[0].other?.[0]).toBeGreaterThan(20)
    expect(frames.some(f => f.other && f.other[1] > 0 && f.other[1] < 1)).toBe(true)
  }
  await settled(page, enter ? 'studio' : 'wall')
}

for (const [name, width, height] of [
  ['desktop', 1440, 1000], ['mixed breakpoints', 1000, 700], ['portrait', 760, 1000],
  ['short window', 1280, 550], ['single', 1440, 1000], ['mirrored pin', 1600, 900], ['16 feeds', 1920, 1080],
] as const) {
  test('moves the playing picture both ways — ' + name, async ({ page }) => {
    await page.setViewportSize({ width, height })
    await loadWall(page, name === '16 feeds' ? 16 : 3)
    if (name === 'single') {
      await page.getByRole('radio', { name: '1 格布局' }).click()
      await expect(page.locator('.pane-slot video')).toHaveCount(1)
    }
    if (name === 'mirrored pin') {
      await page.getByTestId('sidebar-tab-quality').click()
      await page.getByRole('switch', { name: '镜像布局' }).click()
      await page.getByRole('article', { name: '录音室', exact: true }).dblclick()
      await page.mouse.move(1, 1)
      await expect(page.locator('[data-pinned=true]')).toHaveCount(1)
    }
    await expect.poll(() => page.locator('.pane-motion').evaluateAll(nodes =>
      nodes.every(el => el.getAnimations().length === 0))).toBe(true)
    // Measure steady-state playback separately from the cold-entry interruption cases.
    await expect.poll(() => page.locator('.pane-slot video').evaluateAll(elements =>
      elements.every(el => el instanceof HTMLVideoElement && el.readyState >= 2 && el.currentTime > 1.6)),
      { timeout: 15_000 }).toBe(true)
    await trace(page, true)
    await trace(page, false)
    if (name === 'mirrored pin') await expect(page.locator('[data-pinned=true]')).toHaveCount(1)
  })
}

test('reverses at the displayed frame, switches rooms quickly and exits via Escape', async ({ page }) => {
  await loadWall(page)
  const result = await page.evaluate(async () => {
    const toggle = document.querySelector<HTMLButtonElement>('[data-testid=topbar-studio-btn]')!
    const wall = document.querySelector<HTMLElement>('.wall')!
    const tick = () => new Promise(resolve => requestAnimationFrame(resolve))
    toggle.click()
    const lead = wall.querySelector<HTMLElement>('[data-studio-lead] .pane-motion')!
    const read = () => {
      const r = lead.getBoundingClientRect()
      return [r.x, r.y, r.width, r.height]
    }
    const jumps = []
    for (let i = 0; i < 4; i++) {
      await tick()
      await tick()
      await tick()
      const before = read()
      toggle.click()
      jumps.push(Math.max(...read().map((v, j) => Math.abs(v - before[j]))))
    }
    const first = wall.querySelector<HTMLElement>('[data-studio-active]')!.dataset.slotId
    const step = (key: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    const before = read()
    step(']')
    const r = wall.querySelector<HTMLElement>('[data-studio-lead] .pane-motion')!.getBoundingClientRect()
    jumps.push(Math.max(...[r.x, r.y, r.width, r.height].map((v, j) => Math.abs(v - before[j]))))
    await Promise.all(wall.getAnimations({ subtree: true }).filter(anim =>
      (anim.effect as KeyframeEffect)?.target?.matches('.pane-motion')).map(anim => anim.finished))
    await tick()
    step(']')
    step('[')
    return { jumps, first, phase: wall.dataset.studioMotion }
  })
  expect(Math.max(...result.jumps)).toBeLessThan(2)
  expect(result.phase).toBe('switch')
  await settled(page, 'studio')
  await expect(page.locator('[data-studio-active]')).not.toHaveAttribute('data-slot-id', result.first!)
  await page.keyboard.press('Escape')
  await settled(page, 'wall')
})

test('resizing, opening controls and changing motion preference settle without stale layers', async ({ page }) => {
  await loadWall(page)
  const toggle = page.getByTestId('topbar-studio-btn')
  await toggle.click()
  await page.setViewportSize({ width: 1100, height: 700 })
  await settled(page, 'studio')
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[data-testid=topbar-studio-btn]')!.click()
    document.querySelector<HTMLButtonElement>('.sidebar-toggle')!.click()
  })
  await settled(page, 'wall')
  await expect.poll(() => page.locator('[data-controls-animating=true]').count()).toBe(0)
  await toggle.click()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await settled(page, 'studio')
  for (const mode of ['wall', 'studio', 'wall']) {
    const state = await toggle.evaluate((button: HTMLButtonElement) => {
      button.click()
      const wall = document.querySelector<HTMLElement>('.wall')!
      return [wall.dataset.workspaceMode, wall.hasAttribute('data-studio-motion')]
    })
    expect(state).toEqual([mode, false])
  }
  await settled(page, 'wall')
})

test('a lower tile crosses the stage boundary with matching video and desktop canvas transforms', async ({ page }) => {
  await loadWall(page)
  const tile = page.getByRole('article', { name: '游戏实况', exact: true })
  await expect(tile).toHaveAttribute('data-state', 'playing')
  const metrics = await tile.evaluate(el => {
    const video = el.querySelector('video')!
    // Exercise the canvas compensation path outside WKWebView.
    const canvas = document.createElement('canvas')
    canvas.dataset.desktopVideoSurface = 'macos'
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none'
    video.after(canvas)
    const motion = el.closest<HTMLElement>('.pane-motion')!
    const before = motion.getBoundingClientRect()
    el.querySelector<HTMLButtonElement>('.studio-enter-btn')!.click()
    const after = motion.getBoundingClientRect()
    const wall = el.closest('.wall')!
    const flight = motion.getAnimations()[0]
    const picture = video.getAnimations()[0]
    const overlay = canvas.getAnimations()[0]
    const own = wall.getAnimations({ subtree: true }).filter(animation => {
      const target = (animation.effect as KeyframeEffect).target
      return target?.matches('.pane-motion, .studio-inspector, .studio-topbar, .studio-timeline-bar, video, canvas')
    })
    for (const animation of own) animation.pause()
    // Seek the actual effects at 6.25ms steps. This checks interpolation,
    // independent of the refresh rate and frame delivery of the host.
    const duration = Number(flight.effect!.getTiming().duration)
    let maxError = 0
    let previous = before.top
    let backwards = 0
    for (let time = 0; time <= duration; time += 6.25) {
      for (const animation of [flight, picture, overlay]) animation.currentTime = time
      const parent = new DOMMatrix(getComputedStyle(motion).transform)
      const child = new DOMMatrix(getComputedStyle(video).transform)
      maxError = Math.max(maxError, Math.abs(parent.a * child.a / (parent.d * child.d) - 1))
      const top = motion.getBoundingClientRect().top
      backwards = Math.max(backwards, top - previous)
      previous = top
    }
    for (const animation of own) animation.currentTime = 66
    const canvasMatches = getComputedStyle(canvas).transform === getComputedStyle(video).transform
    return {
      maxError, backwards, canvasMatches, distance: before.top - previous,
      initialError: Math.max(Math.abs(before.top - after.top), Math.abs(before.left - after.left)),
    }
  })
  await test.info().attach('enter from bottom row at 66ms', { body: await page.screenshot(), contentType: 'image/png' })
  expect(metrics.initialError).toBeLessThan(2)
  expect(metrics.distance).toBeGreaterThan(100)
  expect(metrics.backwards).toBeLessThan(1)
  expect(metrics.maxError).toBeLessThan(0.005)
  expect(metrics.canvasMatches).toBe(true)
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) if (animation.playState === 'paused') animation.play()
  })
  await settled(page, 'studio')
  await page.keyboard.press('Escape')
  await settled(page, 'wall')
  await expect(tile).toHaveAttribute('data-state', 'playing')
})

test('removing the moving room leaves the surviving panes visible and usable', async ({ page }) => {
  await loadWall(page)
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[data-testid=topbar-studio-btn]')!.click()
    document.querySelector<HTMLButtonElement>('[data-studio-active] .remove-button')!.click()
  })
  await settled(page, 'wall')
  await expect(page.locator('.pane-slot video:visible')).toHaveCount(2)
  await page.getByTestId('topbar-studio-btn').click()
  await settled(page, 'studio')
})

test('a scrolled focus rail returns to the same row after studio', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await loadWall(page, 16)
  await page.getByRole('button', { name: '放大 录音室 1', exact: true }).click()
  const board = page.getByTestId('pane-board')
  await expect(board.locator('[data-rail=true]')).toHaveCount(15)
  await expect.poll(() => board.locator('.pane-motion').evaluateAll(nodes =>
    nodes.every(el => el.getAnimations().length === 0))).toBe(true)
  const scroll = await board.evaluate(el => {
    el.scrollTop = el.scrollHeight
    return el.scrollTop
  })
  expect(scroll).toBeGreaterThan(0)
  await board.locator('[data-rail=true] .studio-enter-btn').last().evaluate((el: HTMLButtonElement) => el.click())
  await settled(page, 'studio')
  await page.keyboard.press('Escape')
  await settled(page, 'wall')
  expect(await board.evaluate(el => el.scrollTop)).toBeCloseTo(scroll, 0)
})

test('Alt+S exits during entry and releases paused animations without remounting players', async ({ page }) => {
  await loadWall(page)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const players = await page.locator('.pane-slot video').elementHandles()
  for (const attempt of [0, 1, 2]) {
    await page.keyboard.press('Alt+KeyS')
    if (attempt) await settled(page, 'studio')
    await page.keyboard.press('Alt+KeyS')
    if (attempt === 1) await page.evaluate(() => {
      for (const el of document.querySelectorAll('[data-studio-hold], .pane-motion')) {
        for (const animation of el.getAnimations()) animation.pause()
      }
    })
    await settled(page, 'wall')
    for (const player of players) expect(await player.evaluate(el => el instanceof Element && el.isConnected && !el.closest('[inert]'))).toBe(true)
  }
  expect(errors).toEqual([])
})

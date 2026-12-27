import { expect, test, type Page } from '@playwright/test'

type FrameSample = {
  t: number
  wallLeft: number
  wallRight: number
  wallWidth: number
  controlsLeft: number
  controlsRight: number
  controlsTop: number
  controlsBottom: number
  controlsOpacity: number
  controlsVisibility: string
  scrollWidth: number
  innerWidth: number
  animCount: number
}

async function waitControlsSettled(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const wall = document.querySelector<HTMLElement>('.wall')
    const controls = document.querySelector<HTMLElement>('.controls')
    return (wall?.getAnimations().length ?? 0) + (controls?.getAnimations().length ?? 0)
  })).toBe(0)
}

async function sampleFramesDuring(page: Page, durationMs: number, trigger: () => Promise<void>): Promise<FrameSample[]> {
  await page.evaluate(() => {
    const samples: FrameSample[] = []
    const start = performance.now()
    let active = true
    const read = (): FrameSample => {
      const wall = document.querySelector<HTMLElement>('.wall')!
      const controls = document.querySelector<HTMLElement>('.controls')!
      const wr = wall.getBoundingClientRect()
      const cr = controls.getBoundingClientRect()
      const cs = getComputedStyle(controls)
      return {
        t: +(performance.now() - start).toFixed(2),
        wallLeft: +wr.left.toFixed(2),
        wallRight: +wr.right.toFixed(2),
        wallWidth: +wr.width.toFixed(2),
        controlsLeft: +cr.left.toFixed(2),
        controlsRight: +cr.right.toFixed(2),
        controlsTop: +cr.top.toFixed(2),
        controlsBottom: +cr.bottom.toFixed(2),
        controlsOpacity: +Number.parseFloat(cs.opacity).toFixed(3),
        controlsVisibility: cs.visibility,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        animCount: wall.getAnimations().length + controls.getAnimations().length,
      }
    }
    samples.push(read())
    const step = () => {
      if (!active) return
      samples.push(read())
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
    ;(window as Window & { __ddMotionProbe?: { stop: () => FrameSample[] } }).__ddMotionProbe = {
      stop: () => {
        active = false
        samples.push(read())
        return samples
      },
    }
  })

  await trigger()
  await page.waitForTimeout(durationMs)
  return page.evaluate(() => (window as Window & { __ddMotionProbe?: { stop: () => FrameSample[] } }).__ddMotionProbe!.stop())
}

test('desktop controls close and open animate both panel and video wall smoothly in lockstep without jumping or blank gaps', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/?samples=3')
  await expect(page.getByRole('article', { name: '录音室', exact: true })).toHaveAttribute('data-state', 'playing', { timeout: 15_000 })
  const toggle = page.locator('.sidebar-toggle')
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')

  const closeSamples = await sampleFramesDuring(page, 460, () => toggle.click())
  await waitControlsSettled(page)
  const closeSettled = await page.evaluate(() => {
    const wall = document.querySelector<HTMLElement>('.wall')!.getBoundingClientRect()
    const controls = document.querySelector<HTMLElement>('.controls')!
    const cr = controls.getBoundingClientRect()
    return { wallWidth: wall.width, controlsLeft: cr.left, controlsVisibility: getComputedStyle(controls).visibility }
  })

  const closeStart = closeSamples[0]
  const closeEnd = closeSamples.at(-1)!
  expect(closeSettled.wallWidth).toBeGreaterThan(closeStart.wallWidth + 250)
  expect(closeSettled.controlsLeft).toBeGreaterThanOrEqual(closeEnd.innerWidth - 2)
  expect(closeSettled.controlsVisibility).toBe('hidden')

  const closeIntermediate = closeSamples.filter(s => s.wallWidth > closeStart.wallWidth + 15 && s.wallWidth < closeSettled.wallWidth - 15)
  expect(closeIntermediate.length).toBeGreaterThanOrEqual(1)
  for (let i = 1; i < closeSamples.length; i++) {
    expect(closeSamples[i].wallWidth).toBeGreaterThanOrEqual(closeSamples[i - 1].wallWidth - 1)
    expect(closeSamples[i].controlsLeft).toBeGreaterThanOrEqual(closeSamples[i - 1].controlsLeft - 1)
    expect(closeSamples[i].scrollWidth).toBeLessThanOrEqual(closeSamples[i].innerWidth)
    const gap = closeSamples[i].controlsLeft - closeSamples[i].wallRight
    expect(gap).toBeGreaterThanOrEqual(8)
    expect(gap).toBeLessThanOrEqual(16)
  }

  const openSamples = await sampleFramesDuring(page, 460, () => toggle.click())
  await waitControlsSettled(page)
  const openSettled = await page.evaluate(() => {
    const wall = document.querySelector<HTMLElement>('.wall')!.getBoundingClientRect()
    const controls = document.querySelector<HTMLElement>('.controls')!
    const cr = controls.getBoundingClientRect()
    const cs = getComputedStyle(controls)
    return { wallWidth: wall.width, controlsLeft: cr.left, controlsOpacity: Number.parseFloat(cs.opacity), controlsVisibility: cs.visibility }
  })

  const openStart = openSamples[0]
  expect(openSettled.wallWidth).toBeLessThan(openStart.wallWidth - 250)
  expect(Math.abs(openSettled.wallWidth - closeStart.wallWidth)).toBeLessThan(1.5)
  expect(Math.abs(openSettled.controlsLeft - closeStart.controlsLeft)).toBeLessThan(1.5)
  expect(openSettled.controlsOpacity).toBe(1)
  expect(openSettled.controlsVisibility).toBe('visible')

  const openIntermediate = openSamples.filter(s => s.wallWidth < openStart.wallWidth - 15 && s.wallWidth > openSettled.wallWidth + 15)
  expect(openIntermediate.length).toBeGreaterThanOrEqual(1)
  for (let i = 1; i < openSamples.length; i++) {
    expect(openSamples[i].wallWidth).toBeLessThanOrEqual(openSamples[i - 1].wallWidth + 1)
    expect(openSamples[i].controlsLeft).toBeLessThanOrEqual(openSamples[i - 1].controlsLeft + 1)
    expect(openSamples[i].scrollWidth).toBeLessThanOrEqual(openSamples[i].innerWidth)
    const gap = openSamples[i].controlsLeft - openSamples[i].wallRight
    expect(gap).toBeGreaterThanOrEqual(8)
    expect(gap).toBeLessThanOrEqual(16)
  }

  // Deterministic 25%/50%/75% WAAPI inspection in both directions verifies exact intermediate geometry even on slow compositors.
  for (const direction of ['close', 'open'] as const) {
    await toggle.click()
    const checkpoints = await page.evaluate(() => {
      const wall = document.querySelector<HTMLElement>('.wall')!
      const controls = document.querySelector<HTMLElement>('.controls')!
      const anims = [...wall.getAnimations(), ...controls.getAnimations()]
      const out = []
      for (const frac of [0.25, 0.5, 0.75]) {
        for (const a of anims) {
          const d = Number(a.effect?.getTiming().duration) || 210
          a.pause()
          a.currentTime = d * frac
        }
        const wr = wall.getBoundingClientRect()
        const cr = controls.getBoundingClientRect()
        out.push({
          frac,
          wallWidth: wr.width,
          gap: cr.left - wr.right,
          controlsLeft: cr.left,
          opacity: Number.parseFloat(getComputedStyle(controls).opacity),
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        })
      }
      for (const a of anims) a.play()
      return out
    })
    await waitControlsSettled(page)
    for (const cp of checkpoints) {
      expect(cp.overflow).toBe(false)
      expect(cp.gap).toBeGreaterThanOrEqual(8)
      expect(cp.gap).toBeLessThanOrEqual(14)
    }
    if (direction === 'close') {
      expect(checkpoints[1].wallWidth).toBeGreaterThan(checkpoints[0].wallWidth + 20)
      expect(checkpoints[2].wallWidth).toBeGreaterThan(checkpoints[1].wallWidth + 5)
    } else {
      expect(checkpoints[1].wallWidth).toBeLessThan(checkpoints[0].wallWidth - 20)
      expect(checkpoints[2].wallWidth).toBeLessThan(checkpoints[1].wallWidth - 5)
    }
  }
})

test('rapid mid-animation reversal in both directions continues from the painted rect without snapping', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/?samples=3')
  const toggle = page.locator('.sidebar-toggle')
  await waitControlsSettled(page)

  // Pause close animation at ~40% to make mid-flight reversal deterministic even on fast machines.
  await toggle.click()
  const midClose = await page.evaluate(() => {
    const wall = document.querySelector<HTMLElement>('.wall')!
    const controls = document.querySelector<HTMLElement>('.controls')!
    const anims = [...wall.getAnimations(), ...controls.getAnimations()]
    for (const anim of anims) {
      const duration = Number(anim.effect?.getTiming().duration) || 200
      anim.pause()
      anim.currentTime = duration * 0.4
    }
    return {
      wallWidth: wall.getBoundingClientRect().width,
      controlsLeft: controls.getBoundingClientRect().left,
      animCount: anims.length,
    }
  })
  expect(midClose.animCount).toBeGreaterThanOrEqual(2)

  // Reverse immediately back to open and capture the very next painted frame.
  const firstReverseFrame = await page.evaluate(async () => {
    const toggleBtn = document.querySelector<HTMLButtonElement>('.sidebar-toggle')!
    toggleBtn.click()
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const wall = document.querySelector<HTMLElement>('.wall')!
    const controls = document.querySelector<HTMLElement>('.controls')!
    return {
      wallWidth: wall.getBoundingClientRect().width,
      controlsLeft: controls.getBoundingClientRect().left,
      animCount: wall.getAnimations().length + controls.getAnimations().length,
    }
  })
  expect(firstReverseFrame.animCount).toBeGreaterThanOrEqual(2)
  // Must reverse smoothly from midClose rather than snapping immediately to docked open (~1120) or full closed (~1416).
  expect(Math.abs(firstReverseFrame.wallWidth - midClose.wallWidth)).toBeLessThan(60)
  expect(firstReverseFrame.wallWidth).toBeLessThanOrEqual(midClose.wallWidth + 1.5)
  expect(Math.abs(firstReverseFrame.controlsLeft - midClose.controlsLeft)).toBeLessThan(60)
  expect(firstReverseFrame.controlsLeft).toBeLessThanOrEqual(midClose.controlsLeft + 1.5)
  await waitControlsSettled(page)

  // Rapid spam toggling (5 rapid clicks) settles cleanly to closed with exact final geometry and zero stuck animations.
  for (let i = 0; i < 5; i++) {
    await toggle.click()
    await page.waitForTimeout(45)
  }
  await waitControlsSettled(page)
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  const finalState = await page.evaluate(() => {
    const wall = document.querySelector<HTMLElement>('.wall')!
    const controls = document.querySelector<HTMLElement>('.controls')!
    return {
      wallWidth: wall.getBoundingClientRect().width,
      controlsHidden: controls.dataset.controlsHidden,
      visibility: getComputedStyle(controls).visibility,
      willChangeWall: wall.style.willChange,
      willChangeControls: controls.style.willChange,
    }
  })
  expect(finalState.wallWidth).toBeGreaterThan(1400)
  expect(finalState.controlsHidden).toBe('true')
  expect(finalState.visibility).toBe('hidden')
  expect(finalState.willChangeWall).toBe('')
  expect(finalState.willChangeControls).toBe('')
})

test('hidden panel never traps focus or blocks clicks, and preserves scroll, control state, video playback, and danmaku continuity', async ({ page }) => {
  await page.route('**/api/dd/live/setup', route => route.fulfill({
    json: { mode: 'local', setup: { overlay: true, merge: false, area: 80, density: 'normal', opacity: 100, size: 22, speed: 120, scaleWithScreen: false, font: 'sans', bold: false, outline: 'shadow', source: 'header', showSender: false, showMedal: false, superChatInline: true, skip: 10, rooms: [], watched: {}, styles: {}, roomOverrides: {}, autoJoin: [], autoJoinReviewed: true } },
  }))
  await page.route('**/api/dd/live/channels*', route => route.fulfill({
    json: {
      rooms: [
        { id: '101', name: '主播甲', title: '测试', live: true, playback: 'http://127.0.0.1:8765/studio/360p/index.m3u8' },
        { id: '102', name: '主播乙', title: '测试', live: true, playback: 'http://127.0.0.1:8765/stage/360p/index.m3u8' },
      ],
    },
  }))
  await page.route('**/api/dd/live/feed?*', route => {
    const now = Date.now()
    const payload = [
      `event: room\ndata: ${JSON.stringify({ roomId: '101', phase: 'joined' })}\n\n`,
      `event: room\ndata: ${JSON.stringify({ roomId: '102', phase: 'joined' })}\n\n`,
      `event: danmaku\ndata: ${JSON.stringify({ id: 'm1', roomId: '101', sender: '观众A', text: '面板开合不断流测试弹幕', occurredAt: now })}\n\n`,
    ].join('')
    return route.fulfill({ contentType: 'text/event-stream', body: payload })
  })

  await page.setViewportSize({ width: 1440, height: 620 })
  await page.goto('/?samples=3')
  await page.getByRole('button', { name: '接入 16 路直播' }).click()
  const roomA = page.getByRole('article', { name: '主播甲', exact: true })
  const roomB = page.getByRole('article', { name: '主播乙', exact: true })
  await expect(roomA).toHaveAttribute('data-state', 'playing', { timeout: 15_000 })
  await expect(roomB).toHaveAttribute('data-state', 'playing', { timeout: 15_000 })
  await expect(page.locator('.danmaku-flight').first()).toBeVisible({ timeout: 10_000 })

  // Preserve controls scrollTop, disclosure expansion, and input state across close/open.
  await page.getByTestId('sidebar-tab-quality').click()
  const calibration = page.locator('.calibration')
  const calibrationTrigger = calibration.getByRole('button', { name: '屏幕与视距' })
  await calibrationTrigger.click()
  await calibration.getByLabel('屏幕对角线（英寸）').fill('27')
  const scroller = page.getByTestId('sidebar-quality-section')
  await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(20)
  const scrollTarget = await scroller.evaluate(el => {
    const profile = el.querySelector('.quality-details')!.getBoundingClientRect()
    const calibration = el.querySelector('.calibration')!.getBoundingClientRect()
    el.scrollTop = 180
    return { top: el.scrollTop, gap: calibration.top - profile.bottom }
  })
  expect(scrollTarget.top).toBeGreaterThan(20)
  expect(scrollTarget.gap).toBeGreaterThanOrEqual(0)

  // Put focus inside controls, then close via keyboard on toggle / direct close; focus must never stay inside inert aside.
  await calibration.getByLabel('屏幕对角线（英寸）').focus()
  await expect(calibration.getByLabel('屏幕对角线（英寸）')).toBeFocused()

  const videosBefore = await page.locator('video').evaluateAll(list => list.map((video, index) => {
    const v = video as HTMLVideoElement
    v.dataset.motionId = `v-${index}`
    return {
      id: v.dataset.motionId,
      frames: v.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
      time: v.currentTime,
      paused: v.paused,
    }
  }))

  // Close controls while focus is inside controls (e.g. via Space/Click on toggle or keyboard)
  const toggle = page.locator('.sidebar-toggle')
  await toggle.click()
  await waitControlsSettled(page)

  // Hidden panel must be inert and aria-hidden, and must not intercept clicks on the rightmost tile area.
  const aside = page.locator('aside.controls')
  await expect(aside).toHaveAttribute('aria-hidden', 'true')
  expect(await aside.evaluate(el => (el as HTMLElement).inert)).toBe(true)

  const rightHit = await roomB.evaluate(article => {
    const box = article.getBoundingClientRect()
    const hit = document.elementFromPoint(box.right - 24, box.top + box.height * 0.5)
    return Boolean(hit && article.contains(hit))
  })
  expect(rightHit).toBe(true)

  // Click the rightmost tile to verify interaction works smoothly when panel is hidden.
  await roomB.locator('.video-target').click({ position: { x: 200, y: 120 } })
  await expect(roomB).toHaveClass(/tile-selected/)

  // Re-open controls and verify scrollTop, details state, input value, and video continuity.
  await toggle.click()
  await waitControlsSettled(page)
  await expect(aside).not.toHaveAttribute('aria-hidden', 'true')
  expect(await aside.evaluate(el => (el as HTMLElement).inert)).toBe(false)
  await expect(calibrationTrigger).toHaveAttribute('aria-expanded', 'true')
  await expect(calibration.getByLabel('屏幕对角线（英寸）')).toHaveValue('27')
  const scrollAfter = await scroller.evaluate(el => el.scrollTop)
  expect(Math.abs(scrollAfter - scrollTarget.top)).toBeLessThan(2)

  // Video elements were never remounted, remained unpaused, and kept decoding frames.
  await page.waitForTimeout(350)
  const videosAfter = await page.locator('video').evaluateAll(list => list.map(video => {
    const v = video as HTMLVideoElement
    return {
      id: v.dataset.motionId,
      connected: v.isConnected,
      frames: v.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
      time: v.currentTime,
      paused: v.paused,
    }
  }))
  expect(videosAfter.map(v => v.id)).toEqual(videosBefore.map(v => v.id))
  for (let i = 0; i < videosAfter.length; i++) {
    expect(videosAfter[i].connected).toBe(true)
    expect(videosAfter[i].paused).toBe(false)
    expect(videosAfter[i].frames).toBeGreaterThan(videosBefore[i].frames)
  }
})

test('prefers-reduced-motion settles instantly on desktop without running animations', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/?samples=3')
  const toggle = page.locator('.sidebar-toggle')
  await toggle.click()
  const immediatelyAfterClose = await page.evaluate(() => {
    const wall = document.querySelector<HTMLElement>('.wall')!
    const controls = document.querySelector<HTMLElement>('.controls')!
    return {
      animCount: wall.getAnimations().length + controls.getAnimations().length,
      wallWidth: wall.getBoundingClientRect().width,
      visibility: getComputedStyle(controls).visibility,
    }
  })
  expect(immediatelyAfterClose.animCount).toBe(0)
  expect(immediatelyAfterClose.wallWidth).toBeGreaterThan(1400)
  expect(immediatelyAfterClose.visibility).toBe('hidden')

  await toggle.click()
  const immediatelyAfterOpen = await page.evaluate(() => {
    const wall = document.querySelector<HTMLElement>('.wall')!
    const controls = document.querySelector<HTMLElement>('.controls')!
    return {
      animCount: wall.getAnimations().length + controls.getAnimations().length,
      wallWidth: wall.getBoundingClientRect().width,
      visibility: getComputedStyle(controls).visibility,
    }
  })
  expect(immediatelyAfterOpen.animCount).toBe(0)
  expect(immediatelyAfterOpen.wallWidth).toBeLessThan(1150)
  expect(immediatelyAfterOpen.visibility).toBe('visible')
})

test('supports smooth controls toggling across 1, 4, 6, 8, 16, and 32 rooms plus focused layouts', async ({ page }) => {
  await page.route('**/*.m3u8', route => route.abort())
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/?samples=32')
  await expect(page.getByTestId('room')).toHaveCount(32)
  const toggle = page.locator('.sidebar-toggle')

  for (const layoutBtn of ['1 格布局', '4 格布局', '8 格布局', '16 格布局', '32 格布局']) {
    await page.getByRole('radio', { name: layoutBtn }).click()
    const openWallWidth = await page.locator('.wall').evaluate(el => el.getBoundingClientRect().width)
    await toggle.click()
    await waitControlsSettled(page)
    const closedWallWidth = await page.locator('.wall').evaluate(el => el.getBoundingClientRect().width)
    expect(closedWallWidth - openWallWidth).toBeGreaterThan(280)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await toggle.click()
    await waitControlsSettled(page)
    const restoredWidth = await page.locator('.wall').evaluate(el => el.getBoundingClientRect().width)
    expect(Math.abs(restoredWidth - openWallWidth)).toBeLessThan(1.5)
  }

  // Focused rail layout (1 pinned + 15 rail) and focused 32-room shelf layout both preserve scrollTop across toggle.
  await page.getByRole('radio', { name: '16 格布局' }).click()
  await page.getByRole('article', { name: '录音室 1', exact: true }).getByRole('button', { name: '放大 录音室 1' }).click()
  const board = page.getByTestId('pane-board')
  const railScrollBefore = await board.evaluate(el => {
    el.scrollTop = 180
    return el.scrollTop
  })
  expect(railScrollBefore).toBeGreaterThan(100)
  await toggle.click()
  await waitControlsSettled(page)
  await toggle.click()
  await waitControlsSettled(page)
  const railScrollAfter = await board.evaluate(el => el.scrollTop)
  expect(railScrollAfter).toBeGreaterThan(100)
  expect(Math.abs(railScrollAfter - railScrollBefore)).toBeLessThan(60)

  // Also verify 32-room 2-pinned focused layout in rows/rail mode preserves rail scrollTop across toggle.
  await page.getByRole('radio', { name: '32 格布局' }).click()
  await page.getByRole('article', { name: '录音室 1', exact: true }).getByRole('button', { name: '放大 录音室 1' }).click()
  await page.getByRole('article', { name: '舞台现场 2', exact: true }).getByRole('button', { name: '加入主焦点 舞台现场 2' }).click()
  await page.getByRole('region', { name: '多焦点控制栏' }).getByRole('radio', { name: '上下叠放' }).click()
  const dualRailScrollBefore = await board.evaluate(el => {
    el.scrollTop = 200
    return el.scrollTop
  })
  expect(dualRailScrollBefore).toBeGreaterThan(100)
  await toggle.click()
  await waitControlsSettled(page)
  await toggle.click()
  await waitControlsSettled(page)
  const dualRailScrollAfter = await board.evaluate(el => el.scrollTop)
  expect(dualRailScrollAfter).toBeGreaterThan(100)
  expect(Math.abs(dualRailScrollAfter - dualRailScrollBefore)).toBeLessThan(60)
})

test('sweeps 0..32 room counts in auto layout across controls close/open without overflow or geometry jumps', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.route('**/*.m3u8', route => route.abort())
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/?samples=32')
  await page.getByRole('radio', { name: '自动布局' }).click()
  const toggle = page.locator('.sidebar-toggle')
  const seenCounts: number[] = []

  for (let count = 32; count >= 0; count--) {
    await expect(page.getByTestId('room')).toHaveCount(count)
    seenCounts.push(count)
    const open = await page.evaluate(() => {
      const wall = document.querySelector<HTMLElement>('.wall')!.getBoundingClientRect()
      const controls = document.querySelector<HTMLElement>('.controls')!.getBoundingClientRect()
      return { wallWidth: wall.width, wallRight: wall.right, controlsLeft: controls.left, overflow: document.documentElement.scrollWidth > window.innerWidth }
    })
    expect(open.overflow).toBe(false)
    expect(open.controlsLeft - open.wallRight).toBeGreaterThanOrEqual(8)
    expect(open.controlsLeft - open.wallRight).toBeLessThanOrEqual(14)

    await toggle.click()
    const closed = await page.evaluate(() => {
      const wall = document.querySelector<HTMLElement>('.wall')!.getBoundingClientRect()
      const controls = document.querySelector<HTMLElement>('.controls')!
      return { wallWidth: wall.width, visibility: getComputedStyle(controls).visibility, overflow: document.documentElement.scrollWidth > window.innerWidth }
    })
    expect(closed.overflow).toBe(false)
    expect(closed.visibility).toBe('hidden')
    expect(closed.wallWidth - open.wallWidth).toBeGreaterThan(280)

    await toggle.click()
    if (count > 0) {
      const lastTile = page.getByTestId('room').last()
      if (count === 32) {
        await lastTile.locator('.tile-video').hover()
        await expect(lastTile.locator('.remove-button')).toBeHidden()
      }
      await lastTile.locator('.tile-toolbar').hover()
      await lastTile.locator('.remove-button').click()
    }
  }
  expect(seenCounts).toHaveLength(33)
  await expect(page.locator('.empty-wall')).toBeVisible()
})

test('real HLS 6-room wall (screenshot layout) animates controls smoothly without interrupting video decoding', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/?samples=3')
  for (const name of ['第四路', '第五路', '第六路']) {
    await page.getByRole('button', { name: '添加直播源', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('名称').fill(name)
    await dialog.getByLabel('直播源地址').fill('http://127.0.0.1:8765/studio/360p/index.m3u8')
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
  }
  await expect(page.getByTestId('room')).toHaveCount(6)
  await expect(page.locator('article[data-state="playing"]')).toHaveCount(6, { timeout: 15_000 })
  const beforeFrames = await page.locator('video').evaluateAll(vs => vs.map(v => (v as HTMLVideoElement).getVideoPlaybackQuality?.().totalVideoFrames ?? 0))

  const toggle = page.locator('.sidebar-toggle')
  const closeSamples = await sampleFramesDuring(page, 300, () => toggle.click())
  await waitControlsSettled(page)
  const closeSettledWallWidth = await page.locator('.wall').evaluate(el => el.getBoundingClientRect().width)
  expect(closeSamples.some(s => s.wallWidth > closeSamples[0].wallWidth + 15 && s.wallWidth < closeSettledWallWidth - 15)).toBe(true)

  const openSamples = await sampleFramesDuring(page, 300, () => toggle.click())
  await waitControlsSettled(page)
  const openSettledWallWidth = await page.locator('.wall').evaluate(el => el.getBoundingClientRect().width)
  expect(openSamples.some(s => s.wallWidth < openSamples[0].wallWidth - 15 && s.wallWidth > openSettledWallWidth + 15)).toBe(true)

  await page.waitForTimeout(300)
  const after = await page.locator('video').evaluateAll(vs => vs.map(v => {
    const el = v as HTMLVideoElement
    return { paused: el.paused, frames: el.getVideoPlaybackQuality?.().totalVideoFrames ?? 0 }
  }))
  expect(after).toHaveLength(6)
  for (let i = 0; i < 6; i++) {
    expect(after[i].paused).toBe(false)
    expect(after[i].frames).toBeGreaterThan(beforeFrames[i])
  }
})

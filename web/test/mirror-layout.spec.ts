import { expect, test, type Page } from '@playwright/test'

const room = (page: Page, name: string) => page.getByRole('article', { name, exact: true })

async function box(page: Page, selector: string) {
  const rect = await page.locator(selector).first().boundingBox()
  if (!rect) throw new Error(`${selector} is not visible`)
  return rect
}

async function settled(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    (document.querySelector('.wall')?.getAnimations().length ?? 0)
    + (document.querySelector('.controls')?.getAnimations().length ?? 0))).toBe(0)
}

test('mirror layout flips panel and focus stage sides, keeps video nodes and content unreflected, and persists after reload', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/?samples=3')
  await expect(room(page, '录音室')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 })
  const toggle = page.locator('.sidebar-toggle')
  await page.getByTestId('sidebar-tab-quality').click()
  const mirror = page.getByRole('switch', { name: '镜像布局' })

  // Default: controls on the right, wall on the left, nothing persisted.
  await expect(mirror).not.toBeChecked()
  expect(await page.evaluate(() => localStorage.getItem('openvup-dd:mirror-layout'))).toBeNull()
  let wall = await box(page, '.wall')
  let controls = await box(page, '.controls')
  expect(controls.x).toBeGreaterThan(wall.x + wall.width - 2)
  await info.attach('default placement', { body: await page.screenshot(), contentType: 'image/png' })

  // Tag the exact video element: it must survive the flip.
  await room(page, '录音室').locator('video').evaluate(video => { video.setAttribute('data-mirror-probe', 'same') })

  await mirror.click()
  await expect(mirror).toBeChecked()
  await expect(page.locator('.workspace')).toHaveAttribute('data-mirror-layout', 'true')
  wall = await box(page, '.wall')
  controls = await box(page, '.controls')
  expect(controls.x + controls.width).toBeLessThanOrEqual(wall.x + 2)
  await info.attach('mirrored placement', { body: await page.screenshot(), contentType: 'image/png' })

  // Content is never reflected and text direction is untouched.
  const reflection = await page.evaluate(() => {
    const video = document.querySelector('[data-mirror-probe]') as HTMLVideoElement
    const chain: string[] = []
    for (let node: Element | null = video; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.transform !== 'none') chain.push(`${node.tagName}.${node.className}:${style.transform}`)
    }
    return { chain, direction: getComputedStyle(document.body).direction, dir: document.documentElement.dir }
  })
  expect(reflection.direction).toBe('ltr')
  expect(reflection.dir).toBe('')
  expect(reflection.chain.filter(entry => /-1,|scaleX\(-/.test(entry))).toEqual([])

  // Hide / show panel attaches to the left side.
  await toggle.click()
  await settled(page)
  await expect(page.locator('.controls')).toHaveAttribute('data-controls-hidden', 'true')
  expect((await box(page, '.wall')).width).toBeGreaterThan(1380)
  await toggle.click()
  await settled(page)
  await expect(page.locator('.controls')).toHaveAttribute('data-controls-hidden', 'false')
  wall = await box(page, '.wall')
  controls = await box(page, '.controls')
  expect(controls.x + controls.width).toBeLessThanOrEqual(wall.x + 2)

  // Focus geometry: the stage moves to the right, rail to the left, same tile order untouched.
  const board = page.getByTestId('pane-board')
  await room(page, '录音室').dblclick()
  const stage = board.locator('[data-pinned="true"]')
  await expect(stage).toHaveCount(1)
  await expect.poll(async () => {
    const boardBox = (await board.boundingBox())!
    const stageBox = (await stage.boundingBox())!
    return (stageBox.x + stageBox.width) / (boardBox.x + boardBox.width)
  }).toBeGreaterThan(0.98)
  const railBox = (await board.locator('[data-rail="true"]').first().boundingBox())!
  const stageBox = (await stage.boundingBox())!
  expect(railBox.x + railBox.width).toBeLessThanOrEqual(stageBox.x + 6)
  await expect.poll(() => board.locator('.pane-motion').evaluateAll(nodes =>
    nodes.reduce((count, node) => count + node.getAnimations().length, 0))).toBe(0)
  await info.attach('mirrored focus stage', { body: await page.screenshot(), contentType: 'image/png' })

  // Divider: ArrowLeft grows the mirrored stage (its divider moves left).
  const divider = page.getByRole('separator', { name: '主画面宽度' })
  const before = Number(await divider.getAttribute('aria-valuenow'))
  await divider.press('ArrowLeft')
  expect(Number(await divider.getAttribute('aria-valuenow'))).toBeGreaterThan(before)
  await divider.press('Home')

  // Same DOM video element, still playing.
  await expect(page.locator('[data-mirror-probe="same"]')).toHaveCount(1)
  await expect(room(page, '录音室').locator('video')).toHaveAttribute('data-mirror-probe', 'same')
  await expect.poll(() => room(page, '录音室').locator('video').evaluate(video => !(video as HTMLVideoElement).paused)).toBe(true)

  // The narrow layout still uses its bottom drawer.
  await page.setViewportSize({ width: 820, height: 1000 })
  const dock = page.getByRole('navigation', { name: '快捷控制' })
  await dock.getByRole('button', { name: '观看控制', exact: true }).click()
  await settled(page)
  const sheet = await box(page, '.controls')
  const rightDock = await page.locator('.controls').evaluate(element =>
    document.documentElement.clientWidth - parseFloat(getComputedStyle(element).right))
  expect(sheet.x + sheet.width).toBeCloseTo(rightDock, 0)
  await dock.getByRole('button', { name: '收起控制', exact: true }).click()
  await settled(page)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await expect(page.locator('.workspace')).toHaveAttribute('data-mirror-layout', 'true')

  // Restart persistence.
  await page.reload()
  await expect(room(page, '录音室')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('switch', { name: '镜像布局' })).toBeChecked()
  wall = await box(page, '.wall')
  controls = await box(page, '.controls')
  expect(controls.x + controls.width).toBeLessThanOrEqual(wall.x + 2)

  await page.getByRole('switch', { name: '镜像布局' }).click()
  expect(await page.evaluate(() => localStorage.getItem('openvup-dd:mirror-layout'))).toBeNull()
})

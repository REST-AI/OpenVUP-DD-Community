import { choose } from './choice.ts'
import { expect, test } from '@playwright/test'

test('emote sizing respects transparent margins, type size, track spacing and fallback text', async ({ page }) => {
  await page.goto('about:blank')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rooms = [{ id: '1001', name: '房间甲', title: '' }, { id: '1002', name: '房间乙', title: '' }]
  const assets = await page.evaluate(() => [0, 16].map(inset => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    const ctx = canvas.getContext('2d')!
    ctx.fillRect(inset, inset, 64 - 2 * inset, 64 - 2 * inset)
    return canvas.toDataURL().split(',')[1]
  }))
  const messages = ['满框', '留白', '无跨域', '失效', '句内'].map((name, index) => {
    const token = '[' + name + ']'
    const url = 'https://i0.hdslb.com/bfs/live/example-' + index + '.png'
    return { roomId: '1001', id: String(index), text: index === 4 ? '喜欢' + token : token,
      emotes: [{ token, url }], occurredAt: Date.now() + index }
  })
  for (const [i, message] of messages.entries()) {
    await page.route(message.emotes[0].url, route => i === 3 ? route.abort() : route.fulfill({
      contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': i === 2 ? 'https://example.org' : '*' },
      body: Buffer.from(assets[i === 0 ? 0 : 1], 'base64'),
    }))
  }
  await page.route('**/api/dd/live/directory', route => route.fulfill({ json: { rooms } }))
  await page.route('**/api/dd/live/feed?*', route => route.fulfill({
    contentType: 'text/event-stream', body: 'retry: 60000\n\n' + messages.map(message =>
      `event: danmaku\ndata: ${JSON.stringify(message)}\n\n`).join(''),
  }))
  await page.goto('/?view=danmaku&mode=flow')
  await page.getByRole('button', { name: '接入 16 个在播房间' }).click()
  const flow = page.getByRole('region', { name: '滚动弹幕' })
  const full = flow.locator('img[alt="[满框]"]')
  const padded = flow.locator('img[alt="[留白]"]')
  await expect(full.locator('..')).toHaveCSS('width', '36px')
  await expect(full).toHaveCSS('transform', 'none')
  await expect(padded).toHaveCSS('transform', /matrix\(1\.88/)
  await expect.poll(() => flow.locator('img[alt="[无跨域]"]').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(64)
  await expect(flow.locator('img[alt="[无跨域]"]')).not.toHaveAttribute('crossorigin', 'anonymous')
  await expect(flow.getByText('[失效]', { exact: true })).toBeAttached()
  await expect(flow.getByText('喜欢[句内]', { exact: true })).toBeAttached()
  const settings = page.getByText('弹幕设置', { exact: true })
  const wallHeight = await flow.evaluate(el => el.clientHeight)
  await settings.click()
  const size = page.getByRole('slider', { name: '弹幕字号' })
  await expect(size).toBeVisible()
  expect(await flow.evaluate(el => el.clientHeight)).toBe(wallHeight)
  await size.fill('34')
  await size.press('Escape')
  await expect(settings).toBeFocused()
  await expect(full.locator('..')).toHaveCSS('width', '68px')
  await settings.click()
  const density = page.getByRole('combobox', { name: '弹幕密度' })
  await density.click()
  await page.keyboard.press('Escape')
  await expect(density).toBeFocused()
  await choose(density, 'more')
  await settings.click()
  await expect(full.locator('..')).toHaveCSS('width', '56px')
  const slots = await flow.locator('.danmaku-emote-wrap[data-standalone]:not([data-failed])').evaluateAll(nodes =>
    nodes.map(node => node.getBoundingClientRect()).sort((a, b) => a.top - b.top))
  expect(slots.length).toBe(3)
  for (const [index, slot] of slots.entries()) {
    expect(slot.height).toBe(56)
    if (index) expect(slot.top).toBeGreaterThan(slots[index - 1].bottom)
  }
  await page.getByRole('radio', { name: '列表', exact: true }).click()
  const timeline = page.getByRole('list', { name: '实时弹幕' })
  await expect(timeline.locator('img[alt="[留白]"]')).toHaveCSS('transform', /matrix\(1\.88/)
  await timeline.getByRole('button', { name: '房间甲', exact: true }).first().click()
  const inline = timeline.locator('img[alt="[句内]"]').locator('..')
  await expect(inline).toBeVisible()
  expect(await inline.evaluate(el => el.getBoundingClientRect().width / parseFloat(getComputedStyle(el).fontSize))).toBeCloseTo(1.55)
})

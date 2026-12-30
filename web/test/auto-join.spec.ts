import { expect, test, type Locator, type Page } from '@playwright/test'

const anchors = Array.from({ length: 230 }, (_, index) => ({
  id: String(91001 + index), name: `示例主播${index + 1}`, title: '示例标题',
  live: index < 6, popularity: 5,
}))
const selected = anchors.slice(9, 29).map(anchor => anchor.id)

async function workspace(page: Page) {
  const saves: string[][] = []
  await page.addInitScript(anchors => {
    window.addEventListener('message', event => {
      const request = event.data
      if (event.source !== window || request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      window.postMessage({ ...request, type: 'ready' }, location.origin)
      window.postMessage({ ...request, type: 'result', status: 'ready', anchors }, location.origin)
    })
  }, anchors)
  await page.route('**/api/dd/live/**', route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path.endsWith('/setup')) {
      if (request.method() === 'PUT') saves.push(request.postDataJSON().autoJoin)
      return route.fulfill({ json: {
        mode: 'account', user: { id: 'test', name: '测试' }, setup: { autoJoinReviewed: true, autoJoin: selected },
      } })
    }
    if (path.endsWith('/statuses')) return route.fulfill({
      json: { states: Object.fromEntries(anchors.map(anchor => [anchor.id, anchor.live])) },
    })
    if (/\/(watch|feed|stream)$/.test(path)) return route.fulfill({
      contentType: 'text/event-stream', body: 'retry: 60000\n\n',
    })
    return route.fulfill({ json: { avatars: {}, rooms: [], anchors: [], items: [], totalMatched: 0 } })
  })
  await page.goto('/?samples=3')
  const sidebar = page.getByRole('button', { name: '配置开播自动加入' })
  await expect(sidebar).toBeEnabled()
  return { saves, sidebar, dialog: page.getByRole('dialog', { name: '开播自动加入' }) }
}

async function settle(dialog: Locator) {
  await expect(dialog.getByTestId('autojoin-item')).toHaveCount(60)
  await dialog.evaluate(async node => {
    await new Promise(requestAnimationFrame)
    await Promise.all(node.getAnimations({ subtree: true })
      .filter(animation => animation.effect?.getTiming().iterations !== Infinity)
      .map(animation => animation.finished.catch(() => {})))
    await new Promise(requestAnimationFrame)
  })
}

// Measure in the renderer, including the frame when a running transform ends.
// A driver round trip can miss the whole transition, especially on a busy wall.
async function checkFilters(dialog: Locator) {
  const stats = await dialog.evaluate(async node => {
    const get = (selector: string) => node.querySelector<HTMLElement>(selector)!
    const grid = get('.autojoin-grid')
    const tabs = node.querySelectorAll<HTMLButtonElement>('.autojoin-tabs button')
    const measure = () => {
      const { left, right, top, bottom } = grid.getBoundingClientRect()
      const search = get('.autojoin-search').getBoundingClientRect()
      return {
        edges: [left, right, top, bottom, search.left, search.right, search.top,
          get('.autojoin-tabs').getBoundingClientRect().top, get('.autojoin-footer').getBoundingClientRect().top],
        gap: Math.max(Math.abs(left - search.left), Math.abs(right - search.right)),
        outer: node.scrollHeight - node.clientHeight,
        inner: grid.scrollHeight - grid.clientHeight,
        horizontal: grid.scrollWidth - grid.clientWidth,
        width: get('.autojoin-card').offsetWidth,
        count: grid.querySelectorAll('.autojoin-card').length,
      }
    }
    const frames = [measure()]
    for (const [step, index] of [1, 2, 1, 2, 1, 0].entries()) {
      tabs[index].click()
      let idle = 0
      do {
        await new Promise(requestAnimationFrame)
        const frame = measure()
        frames.push(frame)
        // Reverse the fourth switch while its transition is still in flight.
        if (step === 3) break
        idle = grid.getAnimations({ subtree: true }).some(animation => animation.id === 'dd-view') ? 0 : idle + 1
      } while (idle < 3)
    }
    return {
      samples: frames.length,
      counts: [...new Set(frames.map(f => f.count))],
      drift: Math.max(...frames.flatMap(f => f.edges.map((n, i) => Math.abs(n - frames[0].edges[i])))),
      gap: Math.max(...frames.map(f => f.gap)),
      outer: Math.max(...frames.map(f => f.outer)),
      horizontal: Math.max(...frames.map(f => f.horizontal)),
      columnWidths: [...new Set(frames.map(f => f.width))],
      live: Math.max(...frames.filter(f => f.count === 6).map(f => f.inner)),
      selected: Math.min(...frames.filter(f => f.count === 20).map(f => f.inner)),
      gutter: grid.offsetWidth - grid.clientWidth - grid.clientLeft * 2,
    }
  })
  expect(stats.counts).toEqual([60, 6, 20])
  expect(stats, JSON.stringify(stats)).toMatchObject({ outer: 0, horizontal: 0 })
  expect(stats.drift).toBeLessThanOrEqual(1)
  expect(stats.gap).toBeLessThanOrEqual(1)
  expect(stats.columnWidths).toHaveLength(1)
  expect(stats.selected).toBeGreaterThan(0)
  return stats
}

for (const mode of ['classic', 'overlay']) {
  const withScrollbar = test.extend({
    launchOptions: async ({ launchOptions, browserName }, use) => {
      if (browserName !== 'chromium') return use(launchOptions)
      // Enabling the feature alone follows the OS preference, which can be classic.
      await use({
        ...launchOptions,
        ignoreDefaultArgs: ['--hide-scrollbars'],
        args: [...(launchOptions.args ?? []), `--enable-features=OverlayScrollbar:mode/${mode}`],
      })
    },
  })
  withScrollbar(`auto-join keeps the list, search, tabs and actions anchored with ${mode} scrollbars`, async ({ page, browserName }, info) => {
    const results = []
    await page.setViewportSize({ width: 2560, height: 1380 })
    const { dialog } = await workspace(page)
    await page.getByTitle('添加直播源', { exact: true }).click()
    await page.getByRole('dialog', { name: '添加直播源' }).getByRole('button', { name: /开播自动加入/ }).click()
    for (const reducedMotion of ['no-preference', 'reduce'] as const) {
      await page.emulateMedia({ reducedMotion })
      for (const [width, height] of [[2560, 1380], [1280, 720], [960, 480], [800, 400]]) {
        await page.setViewportSize({ width, height })
        await settle(dialog)
        const stats = await checkFilters(dialog)
        results.push({ width, height, reducedMotion, ...stats })
        if (height >= 720) expect(stats.live).toBe(0)
        if (browserName === 'chromium') expect(stats.gutter > 0).toBe(mode === 'classic')
      }
    }
    await info.attach('auto-join-frames', { body: JSON.stringify(results), contentType: 'application/json' })
  })
}

test('auto-join wheel, keyboard, pagination and saved choices stay inside the requested list', async ({ page, browserName }) => {
  const nextControl = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'
  const { dialog, sidebar, saves } = await workspace(page)
  await sidebar.click()
  await settle(dialog)
  await dialog.getByRole('tab', { name: /已勾选/ }).click()
  const list = dialog.locator('.autojoin-grid')
  await list.hover()
  await page.mouse.wheel(0, 140)
  await expect.poll(() => list.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
  await dialog.locator('.autojoin-search').hover()
  await page.mouse.wheel(0, 140)
  await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame) })
  expect(await dialog.evaluate(node => node.scrollTop)).toBe(0)
  await dialog.getByRole('tab', { name: /全部/ }).click()
  const search = dialog.getByRole('textbox', { name: '筛选关注主播' })
  await page.setViewportSize({ width: 430, height: 340 })
  await search.fill('无此主播')
  await expect(dialog.getByText('没有匹配的关注主播')).toBeVisible()
  expect(await list.evaluate(node => node.scrollHeight - node.clientHeight)).toBe(0)
  await search.clear()
  for (const count of [120, 180, 230]) {
    await dialog.getByRole('button', { name: /显示更多关注/ }).click()
    await expect(dialog.getByTestId('autojoin-item')).toHaveCount(count)
  }
  const last = dialog.getByRole('checkbox', { name: '示例主播230', exact: true })
  await last.focus()
  await expect(last).toBeInViewport()
  await page.keyboard.press('Space')
  await expect(last).toBeChecked()
  await page.keyboard.press(nextControl)
  const cancel = dialog.getByRole('button', { name: '取消' })
  await expect(cancel).toBeFocused()
  await expect(cancel).toBeInViewport()
  await page.keyboard.press(nextControl)
  const confirm = dialog.getByRole('button', { name: '确认自动加入名单' })
  await expect(confirm).toBeFocused()
  await expect(confirm).toBeInViewport()
  await cancel.click()
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.getByTestId('topbar-ingest-menu-btn').click()
  await page.getByTestId('topbar-sources-btn').click()
  const sources = page.getByRole('dialog', { name: '直播来源' })
  await sources.getByRole('tab', { name: /开播自动加入/ }).click()
  await settle(sources)
  await expect(sources.getByRole('tab', { name: /已勾选 20/ })).toBeVisible()
  expect(saves).toEqual([])
  await checkFilters(sources)
  await sources.getByRole('tab', { name: /^直播中/ }).click()
  await sources.getByRole('checkbox', { name: '示例主播1', exact: true }).check()
  await sources.getByRole('tab', { name: /已勾选 21/ }).click()
  await expect(sources.getByTestId('autojoin-item')).toHaveCount(21)
  await sources.getByRole('button', { name: '确认自动加入名单' }).click()
  await expect(sources.getByText('已保存')).toBeVisible()
  await expect.poll(() => saves.map(saved => [...saved].sort())).toEqual([['91001', ...selected]])
})

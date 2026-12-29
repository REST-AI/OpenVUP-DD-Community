import { expect, test, type Locator, type Page } from '@playwright/test'

// Sample in the same browser turn as the input. A round trip to the runner
// can outlast a 165ms transition on a busy decoder.
async function switchView(button: Locator) {
  return button.evaluate(async node => {
    ;(node as HTMLElement).click()
    await new Promise(requestAnimationFrame)
    return document.getAnimations().filter(animation => animation.id === 'dd-view').map(animation => {
      const effect = animation.effect as KeyframeEffect
      return {
        target: effect.target?.getAttribute('data-testid') ?? effect.target?.tagName,
        from: effect.getKeyframes()[0].transform,
      }
    })
  })
}

async function settled(page: Page) {
  await expect.poll(() => page.evaluate(() => document.getAnimations().filter(a => a.id === 'dd-view').length)).toBe(0)
}

test('watch control tabs and tutorial pages follow navigation direction and keep keyboard focus', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/?samples=3')
  const controls = page.getByRole('tablist', { name: '观看控制分组' })
  const sources = controls.getByRole('tab', { name: '来源' })
  const audio = controls.getByRole('tab', { name: '声音' })
  await expect(sources).toHaveAttribute('aria-selected', 'true')
  expect(await switchView(audio)).toEqual([{ target: 'sidebar-audio-section', from: 'translateX(8px)' }])
  expect(await switchView(sources)).toEqual([{ target: 'sidebar-sources-section', from: 'translateX(-8px)' }])
  await sources.press('ArrowRight')
  await expect(controls.getByRole('tab', { name: '弹幕' })).toBeFocused()
  await expect(page.getByRole('tabpanel')).toHaveCount(1)
  await settled(page)

  const help = page.getByRole('button', { name: '操作教程', exact: true })
  await help.click()
  const nav = page.getByRole('navigation', { name: '教程分类目录' })
  expect(await switchView(nav.getByRole('button', { name: '关注同步与开播自动加入' })))
    .toEqual([{ target: 'ARTICLE', from: 'translateY(8px)' }])
  expect(await switchView(nav.getByRole('button', { name: '接入直播与添加源' })))
    .toEqual([{ target: 'ARTICLE', from: 'translateY(-8px)' }])
  await page.keyboard.press('Escape')
  await expect(help).toBeFocused()
  await settled(page)
})

test('secondary display animates only the selected view and stops on reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/?view=danmaku&follow=0')
  const markers = page.getByRole('tab', { name: /打点箱/ })
  expect(await switchView(markers)).toEqual([{ target: 'dd-markers-box', from: 'translateX(8px)' }])
  expect(await switchView(page.getByRole('tab', { name: 'UID 跨房画像' })))
    .toEqual([{ target: 'uid-footprint-panel', from: 'translateX(-8px)' }])
  await settled(page)
  expect(await switchView(page.getByTestId('switch-to-classic-wall-btn')))
    .toEqual([{ target: 'MAIN', from: 'translateX(-8px)' }])
  await settled(page)
  expect(await switchView(page.getByRole('radio', { name: '列表', exact: true })))
    .toEqual([{ target: 'OL', from: 'translateX(8px)' }])
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await settled(page)
  expect(await switchView(page.getByTestId('switch-to-event-machine-btn'))).toEqual([])
  await expect(page.getByTestId('dd-event-machine')).toBeVisible()
  expect(await switchView(markers)).toEqual([])
  await expect(page.getByTestId('dd-markers-box')).toBeVisible()
})

test('studio inspection and markers keep live video mounted and release dismissed controls', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/?samples=3')
  const live = page.getByRole('article', { name: '录音室', exact: true })
  await live.click()
  await live.locator('video').evaluate(video => video.setAttribute('data-view-sentinel', 'original'))
  await page.getByTestId('topbar-studio-btn').click()
  const fastClip = page.getByTestId('studio-tab-clip')
  await expect(fastClip).toBeVisible()
  expect(await switchView(fastClip)).toEqual([{ target: 'DIV', from: 'translateX(8px)' }])
  await expect(page.getByTestId('studio-clip-inspector-tab')).toBeVisible()
  expect(await switchView(page.getByTestId('studio-tab-all')))
    .toEqual([{ target: 'studio-nonbili-state', from: 'translateX(-8px)' }])
  await page.getByTestId('studio-timeline-pin-btn').click()
  const list = page.getByTestId('studio-marker-popover')
  await page.getByTestId('studio-timeline-marker-count').click()
  await expect(list).toHaveAttribute('data-dd-panel', 'open')
  const leaving = await list.evaluate(async node => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await new Promise(requestAnimationFrame)
    return [(node as HTMLElement).inert, node.getAttribute('data-dd-panel')]
  })
  expect(leaving).toEqual([true, 'closing'])
  await expect(list).toHaveCount(0)
  await expect(page.getByTestId('studio-inspector')).toBeVisible()
  await expect(live.locator('video')).toHaveAttribute('data-view-sentinel', 'original')
})

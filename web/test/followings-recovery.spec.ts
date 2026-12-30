import { expect, test } from '@playwright/test'

test('followings recovers from unavailable secure IDs, keeps same-account cache and drops revoked replies', async ({ page }) => {
  const errors: Error[] = []
  page.on('pageerror', error => errors.push(error))
  await page.addInitScript(() => {
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined })
    window.addEventListener('message', event => {
      const request = event.data
      if (event.source !== window || request?.channel !== 'openvup-dd:followings' || request.type !== 'read') return
      const reply = (data: object) => window.postMessage({ ...request, ...data }, location.origin)
      reply({ type: 'ready' })
      if (sessionStorage.getItem('revoke')) reply({ type: 'permission-changed', granted: false })
      reply({ type: 'result', status: 'ready', anchors: [
        { id: '8001', name: '本机关注样本', title: '节目', live: true, popularity: null },
      ] })
    })
  })
  await page.route('**/api/dd/live/**', route => {
    if (route.request().url().endsWith('/setup')) return route.fulfill({
      json: { mode: 'account', user: { id: 'follow-test', name: '测试' }, setup: { autoJoinReviewed: true } },
    })
    return route.fulfill({ json: { avatars: {}, rooms: [], anchors: [] } })
  })
  await page.goto('/')
  await page.getByTitle('添加直播源', { exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '添加直播源' })
  const sync = dialog.getByRole('button', { name: '手动刷新关注列表' })
  const anchor = dialog.getByRole('option', { name: /本机关注样本/ })
  await expect(dialog).toContainText('关注同步暂时失败')
  await expect(sync).toBeEnabled()
  await page.evaluate(() => Reflect.deleteProperty(crypto, 'randomUUID'))
  await sync.click()
  await expect(dialog).toContainText('已同步 1 位关注主播')
  await expect(anchor).toBeVisible()
  await page.evaluate(() => Object.defineProperty(crypto, 'randomUUID', {
    configurable: true, value() { throw new Error('restricted') },
  }))
  await sync.click()
  await expect(dialog).toContainText('关注同步暂时失败')
  await expect(sync).toBeEnabled()
  await expect(anchor).toBeVisible()
  await page.evaluate(() => {
    Reflect.deleteProperty(crypto, 'randomUUID')
    sessionStorage.setItem('revoke', 'yes')
  })
  await sync.click()
  await expect(dialog).toContainText('未授权关注同步')
  await expect(anchor).toHaveCount(0)
  expect(errors).toEqual([])
})

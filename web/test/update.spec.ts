import { test, expect, type Page, type TestInfo } from '@playwright/test'
import type { UpdateSnapshot } from '../src/use-desktop-update.ts'

type Snapshot = UpdateSnapshot | null

declare global {
  interface Window {
    testUpdate: {
      publish(snapshot: Snapshot): void
      choices: string[]
    }
  }
}

const offer: UpdateSnapshot = {
  id: 'one', phase: 'offer', currentVersion: '0.3.4', version: '0.3.5',
  notes: '- 更新提醒、下载进度和重试都在工作台内显示。\n- 从本版发起 Windows 更新时，安装器将在后台运行。',
}

async function desktop(page: Page, initial: Snapshot = null, light = false) {
  await page.addInitScript(({ initial, light }) => {
    if (light) localStorage.setItem('openvup-dd:theme', 'light')
    let state = initial
    window.testUpdate = {
      choices: [],
      publish(snapshot) {
        state = snapshot
        window.dispatchEvent(new Event('dd-update-change'))
      },
    }
    window.openvupDDUpdate = {
      async snapshot() { return state },
      async respond(id, action) {
        window.testUpdate.choices.push(id + ':' + action)
        if (state?.id !== id) return false
        if (action === 'accept' || action === 'retry') {
          window.testUpdate.publish({ ...state, phase: 'download', received: 0, total: null })
        } else window.testUpdate.publish(null)
        return true
      },
    }
  }, { initial, light })
  await page.goto('/?samples=3')
}

function publish(page: Page, patch: Partial<UpdateSnapshot>) {
  return page.evaluate(state => window.testUpdate.publish(state), { ...offer, ...patch })
}
const dialog = (p: Page) => p.getByRole('dialog', { name: '软件更新' })
const choices = (p: Page) => p.evaluate(() => window.testUpdate.choices)
const capture = async (page: Page, info: TestInfo, name: string) => {
  await info.attach(name, { body: await dialog(page).screenshot(), contentType: 'image/png' })
}

test('desktop update stays inside the workbench from consent through verified handoff', async ({ page }, info) => {
  await desktop(page, offer)
  const panel = dialog(page)
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('当前版本 0.3.4')
  await expect(panel).toContainText('OpenVUP DD 0.3.5')
  await expect(panel.getByRole('listitem')).toHaveText(offer.notes.split('\n').map(line => line.slice(2)))
  await expect(page.locator('#root')).toHaveJSProperty('inert', true)
  await expect(panel).toHaveAttribute('data-agent-hidden', '')
  await expect(panel.getByRole('button', { name: '关闭' })).toBeFocused()
  await capture(page, info, 'offer-dark')
  for (const key of ['Control+k', 'Alt+s', 'a', 'l', '2']) await page.keyboard.press(key)
  await expect(page.getByRole('dialog')).toHaveCount(1)
  const start = panel.getByRole('button', { name: '立即更新' })
  await start.click()
  await expect.poll(() => choices(page)).toEqual(['one:accept'])
  const bar = panel.getByRole('progressbar')
  await expect(bar).toBeVisible()
  await expect(bar).not.toHaveAttribute('aria-valuenow')
  await publish(page, { phase: 'download', received: 12_800_000, total: 32_000_000 })
  await expect(bar).toHaveAttribute('aria-valuenow', '40')
  await expect(panel).toContainText('12.8 MB / 32.0 MB')
  await capture(page, info, 'progress-dark')
  for (const [phase, label] of [
    ['verifying', '正在准备安装'], ['waiting', '等待切片导出完成'],
    ['dialog', '完成其他窗口中的操作'], ['confirming', '正在准备安装'], ['installing', '正在安装'],
  ] as const) {
    await publish(page, { phase })
    await expect(panel.getByRole('status')).toContainText(label)
    if (phase === 'verifying' || phase === 'confirming') {
      await expect(bar).toHaveAttribute('aria-valuetext', label)
      await expect(panel).not.toContainText(/签名|校验|发布状态|发布规则/)
    }
    if (phase === 'verifying') await capture(page, info, 'preparing-dark')
  }
  await page.keyboard.press('Escape')
  await page.mouse.click(10, 10)
  await expect(panel).toBeVisible()
  await expect(panel.getByRole('button', { name: '取消更新' })).toBeDisabled()
  expect(await choices(page)).toEqual(['one:accept'])
  expect(page.context().pages()).toHaveLength(1)
})

test('desktop update waits for feedback, keeps release notes inert and restores focus', async ({ page }) => {
  await desktop(page)
  const opener = page.getByRole('button', { name: '反馈', exact: true })
  await opener.click()
  const feedback = page.getByRole('dialog', { name: '反馈' })
  await feedback.getByLabel('标题', { exact: true }).fill('还在填写')
  const notes = '<a href="https://example.invalid">纯文本</a>'
  await publish(page, { notes })
  await expect(feedback.getByLabel('标题', { exact: true })).toHaveValue('还在填写')
  await expect(dialog(page)).toHaveCount(0)
  await feedback.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog(page)).toContainText(notes)
  await expect(dialog(page).getByRole('link')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog(page)).toHaveCount(0)
  await expect(page.locator('#root')).toHaveJSProperty('inert', false)
  await expect.poll(() => choices(page)).toEqual(['one:later'])
  await opener.focus()
  await publish(page, { id: 'two' })
  await dialog(page).getByRole('button', { name: '稍后' }).click()
  await expect(opener).toBeFocused()
})

test('desktop update retries within one panel, supports cancellation and closes withdrawn offers', async ({ page }, info) => {
  await desktop(page, { ...offer, id: 'error', phase: 'error', message: '此更新暂时无法安装，请稍后重试。' }, true)
  const panel = dialog(page)
  await expect(panel.getByRole('alert')).toHaveText('此更新暂时无法安装，请稍后重试。')
  await capture(page, info, 'retry-light')
  await panel.getByRole('button', { name: '重试' }).click()
  await expect(panel.getByRole('progressbar')).toBeVisible()
  await publish(page, { phase: 'download', id: 'again', received: 6_000_000 })
  await expect(panel).toContainText('6.0 MB')
  await panel.getByRole('button', { name: '取消', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await publish(page, { id: 'gone', phase: 'withdrawn', message: '此更新已撤回。' })
  await expect(panel.getByRole('alert')).toHaveText('此更新已撤回。')
  await expect(panel.getByRole('button', { name: '重试' })).toHaveCount(0)
  await panel.getByRole('button', { name: '知道了' }).click()
  await expect(panel).toHaveCount(0)
  expect(await choices(page)).toEqual(['error:retry', 'again:cancel', 'gone:dismiss'])
})

test('desktop update never trusts a synthetic event without the desktop bridge', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(detail => window.dispatchEvent(new CustomEvent('dd-update-change', { detail })), offer)
  await expect(page.getByRole('button', { name: '反馈', exact: true })).toBeVisible()
  await expect(dialog(page)).toHaveCount(0)
  await expect(page.locator('#root')).toHaveJSProperty('inert', false)
})

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`desktop update preserves download content on exit and replaces it on reopen (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    await desktop(page, { ...offer, phase: 'download', received: 6_000_000, total: 12_000_000 })
    const panel = dialog(page)
    await expect(panel).toHaveCSS('opacity', '1')
    await expect(panel).toContainText('50%')
    const exit = await panel.evaluate(async el => {
      const content = el.textContent
      window.testUpdate.publish(null)
      const samples = []
      while (el.isConnected && samples.length < 30) {
        await new Promise(requestAnimationFrame)
        if (el.isConnected && el.hasAttribute('inert')) {
          samples.push(el.textContent === content && !document.getElementById('root')?.inert)
          if (samples.length >= 2) break
        }
      }
      return samples
    })
    if (reducedMotion === 'no-preference') expect(exit.length).toBeGreaterThan(0)
    expect(exit.every(Boolean)).toBe(true)
    await publish(page, { id: 'second', version: '0.3.6', phase: 'withdrawn', message: '已撤回' })
    await expect(panel).toContainText('0.3.6')
    await expect(panel).not.toContainText('0.3.5')
    await expect(panel.getByRole('alert')).toHaveText('已撤回')
    await panel.getByRole('button', { name: '知道了' }).click()
    await expect(panel).toHaveCount(0)
    expect(await choices(page)).toEqual(['second:dismiss'])
  })
}

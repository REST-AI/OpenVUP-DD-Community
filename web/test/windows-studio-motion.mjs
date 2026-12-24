// Run once per *new* WebView2 process on the isolated Windows HLS fixture.
// See Benchmarks/DesktopWall/README.md. Never attach to the installed client.
import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'

const browser = await chromium.connectOverCDP('http://127.0.0.1:9357', { timeout: 10_000 })
try {
  const pages = browser.contexts().flatMap(context => context.pages())
    .filter(page => page.url().startsWith('http://127.0.0.1:5357/'))
  assert.equal(pages.length, 1, 'Expected one isolated workbench on port 5357')
  const [page] = pages
  await page.waitForFunction(() => (
    window.openvupDDFeedbackEnvironment?.os === 'windows' && document.documentElement.hasAttribute('data-dd-window')
    && performance.getEntriesByType('resource').some(entry => entry.name.startsWith('http://127.0.0.1:8765/'))
  ), undefined, { timeout: 10_000 })
  const skip = page.getByTestId('account-picker-dismiss')
  if (await skip.isVisible()) await skip.click()
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'wall')
  const videos = page.locator('.pane-slot video')
  await expect(videos).toHaveCount(16)
  await expect.poll(() => videos.evaluateAll(nodes => nodes.every(v =>
    v.readyState >= 2 && v.videoWidth === 1920 && v.videoHeight === 1080 && v.currentTime > 1.6
  )), { timeout: 15_000 }).toBe(true)

  // Sample the first entry before any other Studio interaction. A long wait
  // before the animation starts can still leave plenty of intermediate frames.
  const result = await page.evaluate(async () => {
    const tick = () => new Promise(resolve => requestAnimationFrame(resolve))
    const wall = document.querySelector('.wall')
    const videos = [...wall.querySelectorAll('.pane-slot video')]
    const box = node => {
      const r = node.getBoundingClientRect()
      return [r.x, r.y, r.width, r.height]
    }
    const distance = (a, b) => Math.max(...a.map((n, i) => Math.abs(n - b[i])))
    const start = await tick()
    const initial = new Map(videos.map(v => [v, { rect: box(v.closest('.pane-motion')), time: v.currentTime }]))
    document.querySelector('[data-testid=topbar-studio-btn]').click()
    const lead = wall.querySelector('[data-studio-lead] .pane-motion')
    const video = lead.querySelector('video')
    const before = initial.get(video)
    const frames = [{ t: 0, rect: box(lead) }]
    while (wall.dataset.studioMotion && frames.at(-1).t < 1500) {
      frames.push({ t: (await tick()) - start, rect: box(lead) })
    }
    const end = box(lead)
    const size = distance(before.rect, end)
    const remaining = frames.map(f => distance(f.rect, end))
    return {
      initialError: distance(before.rect, frames[0].rect),
      firstMove: frames.slice(1).find(f => distance(f.rect, frames[0].rect) > 1)?.t ?? null,
      maxGap: Math.max(...frames.slice(1).map((f, i) => f.t - frames[i].t)),
      intermediate: remaining.filter(d => d > 1 && d < size - 1).length,
      same: videos.every(v => wall.contains(v)), advanced: video.currentTime > before.time,
      duration: frames.at(-1).t, visible: !document.hidden,
    }
  })
  console.log(JSON.stringify(result))
  assert(result.visible && result.same && result.advanced)
  assert(result.initialError < 2, 'The first frame jumped')
  assert(result.intermediate >= 3, 'Too few intermediate frames')
  assert(result.firstMove !== null && result.firstMove <= 200, 'First motion took more than 200 ms')
  assert(result.maxGap <= 150, 'Frame gap exceeded 150 ms')
  await expect(page.locator('.wall')).toHaveAttribute('data-workspace-mode', 'studio')
  await expect(page.locator('[data-studio-motion], [data-studio-hold], [data-studio-lead]')).toHaveCount(0)
} finally {
  await browser.close()
}

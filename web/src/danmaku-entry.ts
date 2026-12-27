// A receipt identifies the author for the lifetime of a feed. Its short, one-shot
// transition only applies to a new comment, never to the history of a new grid.
export type OwnReceipt = { source: 'manual' | 'wheel'; receivedAt: number }
const presented = new WeakSet<OwnReceipt>()
const travelMs = 200

export function presentEntry(receipt: OwnReceipt, viewport: HTMLElement, line: HTMLElement): number {
  if (presented.has(receipt)) return 0
  presented.add(receipt)
  if (performance.now() - receipt.receivedAt > 3000 || document.hidden
    || matchMedia('(prefers-reduced-motion: reduce)').matches || getComputedStyle(viewport).opacity === '0') return 0

  if (receipt.source === 'wheel') {
    line.dataset.entry = 'wheel'
    return 0
  }

  const wall = viewport.closest('.wall')
  const icon = wall?.querySelector<SVGSVGElement>('.composer-send-btn svg')
  if (!wall || !icon || document.querySelector('.composer-flight')) return 0
  const button = icon.getBoundingClientRect()
  const startX = button.left + button.width / 2
  const startY = button.top + button.height / 2
  const edge = viewport.getBoundingClientRect().right
  const row = line.getBoundingClientRect()
  const y = row.top + row.height / 2
  const hit = document.elementFromPoint(edge - 8, y)
  const panel = wall.querySelector('.composer-popover')?.getBoundingClientRect()
  if (panel && (Math.min(startX, edge) < panel.right + 8 && Math.max(startX, edge) > panel.left - 8)) return 0
  if (!button.width || !row.height || !wall.contains(hit) || edge > innerWidth
    || hit?.closest('.danmaku-composer, .tile-toolbar, .focus-stage-bar')
    || !icon.parentElement?.contains(document.elementFromPoint(startX, startY))) return 0

  // End tangent points left even for a room to the right of the send button.
  const bend = Math.min(130, Math.hypot(edge - startX, y - startY) * .3)
  const lift = Math.min(innerWidth - 8, startX + bend)
  const turn = Math.min(innerWidth, edge + 36)
  const path = `M ${startX} ${startY} C ${lift} ${startY - bend}, ${turn} ${y}, ${edge} ${y}`
  const plane = icon.cloneNode(true) as SVGSVGElement
  plane.setAttribute('aria-hidden', 'true')
  plane.setAttribute('class', 'composer-flight')
  plane.setAttribute('stroke-width', '1.8')
  plane.dataset.testid = 'composer-flight'
  plane.dataset.roomId = line.dataset.room
  plane.style.offsetPath = `path("${path}")`
  plane.style.animationDuration = travelMs + 'ms'
  document.body.append(plane)
  const started = performance.now()
  function check(now: number) {
    const bounds = line.getBoundingClientRect()
    if (!line.isConnected || !icon?.isConnected || now - started > travelMs + 50
      || Math.abs(viewport.getBoundingClientRect().right - edge) > 2
      || Math.abs(bounds.top + bounds.height / 2 - y) > 2) {
      plane.remove()
      return
    }
    requestAnimationFrame(check)
  }
  requestAnimationFrame(check)
  line.dataset.entry = 'manual'
  return travelMs
}

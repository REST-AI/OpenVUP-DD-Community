import { flush } from 'solid-js'

// Animate the same portraits between the stack, the tray, and the room list.
// Move only the image, so hit targets and keyboard focus are stable immediately.
export function transitionAvatars(root: HTMLElement, update: () => void, focus: string) {
  const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches
  const faces = () => root.querySelectorAll<HTMLElement>('[data-face]')
  const before = new Map<string, DOMRect>()
  if (animate) {
    for (const face of faces()) before.set(face.dataset.face!, face.getBoundingClientRect())
  }
  update()
  flush()
  if (focus) {
    const button = root.querySelector<HTMLButtonElement>(focus)
    button?.focus({ preventScroll: true })
    button?.scrollIntoView({ behavior: 'instant', block: 'nearest' })
  }
  if (!animate) return
  for (const face of faces()) {
    const old = before.get(face.dataset.face!)
    if (!old?.width) continue
    const next = face.getBoundingClientRect()
    if (!next.width) continue
    const dx = old.x + old.width / 2 - next.x - next.width / 2
    const dy = old.y + old.height / 2 - next.y - next.height / 2
    if (Math.abs(dx) + Math.abs(dy) < 2) continue
    face.animate([
      { transform: `translate(${dx}px, ${dy}px) scale(${old.width / next.width})`, opacity: .92 },
      { transform: 'none', opacity: 1 },
    ], { duration: 265, easing: 'cubic-bezier(.22,1,.36,1)' })
  }
}

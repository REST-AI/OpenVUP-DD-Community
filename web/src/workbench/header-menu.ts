import { flush } from 'solid-js'

export function navigateMenu(event: KeyboardEvent, root: HTMLElement | undefined, open: () => void) {
  if (!root || event.altKey || event.ctrlKey || event.metaKey) return
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  if (!root.querySelector('[role="menu"]:not([inert])')) {
    open()
    flush()
  }
  const items = [...root.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')]
    .filter(item => item.getClientRects().length > 0)
  const current = items.findIndex(item => item === event.target)
  const last = items.length - 1
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
    : event.key === 'ArrowDown' ? (current === last ? 0 : current + 1)
      : current <= 0 ? last : current - 1
  items[next]?.focus()
}

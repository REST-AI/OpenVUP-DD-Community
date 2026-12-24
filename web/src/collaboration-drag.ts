import type { MemberChange } from './collaboration.ts'

export type DragPreview = { id: string; fromGroup: boolean; change?: MemberChange }

// Pointer capture keeps the same gesture inside WebView2 and regular browsers.
// Only a drop on a named target can change the draft.
export function attachCollaborationDrag(
  root: HTMLElement,
  preview: (value?: DragPreview) => void,
  drop: (change: MemberChange) => void,
  canAdd: () => boolean,
) {
  let cancel: (() => void) | undefined
  let suppressClick = false

  function start(event: PointerEvent) {
    if (cancel || !event.isPrimary || event.button !== 0) return
    suppressClick = false
    const source = (event.target as Element).closest<HTMLElement>('[data-drag-member]')
    const id = source?.dataset.dragMember
    if (!source || !id) return
    const fromGroup = !!source.closest('[data-tray]')
    const { pointerId, clientX, clientY } = event
    const lifetime = new AbortController()
    const options = { signal: lifetime.signal, capture: true }
    let ghost: HTMLElement | undefined
    let change: MemberChange | undefined
    let last: Element | null | undefined

    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      if (!ghost) {
        if (Math.hypot(e.clientX - clientX, e.clientY - clientY) < 6) return
        const face = source.querySelector('.anchor-avatar')
        if (!face) return
        ghost = face.cloneNode(true) as HTMLElement
        ghost.classList.add('collab-ghost')
        document.body.append(ghost)
        source.dataset.dragging = ''
      }
      ghost.style.transform = `translate3d(${e.clientX}px, ${e.clientY}px, 0)`
      const hit = document.elementFromPoint(e.clientX, e.clientY)
      if (hit === last) return
      last = hit
      change = undefined
      if (hit && root.contains(hit)) {
        if (fromGroup && hit.closest('[data-pool]')) change = { kind: 'remove', id }
        if (!fromGroup && hit.closest('[data-tray]')) {
          const target = hit.closest<HTMLElement>('[data-replace]')?.dataset.replace
          if (target) change = { kind: 'replace', id, target }
          else if (canAdd()) change = { kind: 'add', id }
        }
      }
      preview({ id, fromGroup, change })
    }

    const finish = (commit: boolean) => {
      lifetime.abort()
      cancel = undefined
      if (source.hasPointerCapture(pointerId)) source.releasePointerCapture(pointerId)
      // Escape can arrive before the drag threshold. Suppress its follow-up
      // click too, without swallowing an ordinary short press.
      suppressClick = !commit || !!ghost
      if (!ghost) return
      ghost.remove()
      delete source.dataset.dragging
      preview()
      if (commit && change) drop(change)
    }

    cancel = () => finish(false)
    source.setPointerCapture(pointerId)
    // A departing room can unmount its button. In that case capture loss
    // is delivered to the document, not to the detached element.
    document.addEventListener('pointermove', move, options)
    document.addEventListener('pointerup', e => {
      if (e.pointerId !== pointerId) return
      if (!root.contains(source)) return finish(false)
      move(e)
      finish(true)
    }, options)
    for (const type of ['pointercancel', 'lostpointercapture'] as const) {
      document.addEventListener(type, e => { if (e.pointerId === pointerId) finish(false) }, options)
    }
    window.addEventListener('blur', cancel, { signal: lifetime.signal })
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      finish(false)
    }, options)
  }
  function stopClick(event: MouseEvent) {
    if (suppressClick && event.detail !== 0) {
      event.preventDefault()
      event.stopPropagation()
      suppressClick = false
    }
  }
  root.addEventListener('pointerdown', start)
  root.addEventListener('click', stopClick, true)
  return () => {
    cancel?.()
    root.removeEventListener('pointerdown', start)
    root.removeEventListener('click', stopClick, true)
  }
}

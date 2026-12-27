import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { ArrowLeftRight } from './icons.tsx'
import {
  adjustRowPairWeights,
  idealShelfStageRatio,
  paneColumns,
  paneRects,
  resolveDualOrientation,
  resolveRailLayout,
  shelfColumns,
  stageRects,
  type DualArrangement,
  type DualOrientation,
  type PaneLayout,
} from './panes.ts'

export type PaneSlot = { id: string; label?: string; content: () => JSX.Element; empty?: boolean }
type Axis = 'stage' | 'shelf' | 'split-row' | 'split-col'
type PairResize = { leftId: string; rightId: string; startX: number; baseWeights: Map<string, number> }
type DropFrame = { id: string; left: number; top: number; width: number; height: number }
type PaneDrag = {
  id: string
  pointerId?: number
  startX: number
  startY: number
  clientX: number
  clientY: number
  phase: 'pressed' | 'dragging' | 'canceled'
  target?: string
  dropFrame?: DropFrame
  slotEl: HTMLElement
  motionEl: HTMLElement | null
  contentEl: HTMLElement
  anchorX: number
  anchorY: number
  padLeft: number
  padTop: number
  padRight: number
  padBottom: number
  scrollBounds: { element: Element; maxY: number; maxX: number }[]
}
type DragView = { source: string; dragging: boolean; target?: string; dropFrame?: DropFrame }

const percent = (value: number) => value * 100 + '%'
const dragThreshold = 6
const defaultStageWidth = 0.78
const defaultSplit = 0.5
const paneControls = 'button, a, input, select, textarea, [role="button"], [contenteditable="true"], [data-pane-resize="true"]'
const settleEase = 'cubic-bezier(0.22, 1, 0.36, 1)'

function shallowArrayEqual<T extends readonly unknown[]>(a: T, b: T): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

function containsPoint(element: HTMLElement, x: number, y: number) {
  const box = element.getBoundingClientRect()
  return x >= box.left && x < box.right && y >= box.top && y < box.bottom
}

// Advance the scrollable wall (or the page on touch layouts) while a held card
// rests near a visible edge. Use elapsed time so a 160 Hz display scrolls at
// the same speed as a 60 Hz display.
function scrollDragEdge(wall: HTMLElement, gesture: PaneDrag, elapsed: number) {
  const { clientX: x, clientY: y } = gesture
  const rect = wall.getBoundingClientRect()
  const top = Math.max(0, rect.top)
  const bottom = Math.min(window.innerHeight, rect.bottom)
  if (x < rect.left || x >= rect.right || y < top || y >= bottom) return false
  const edge = Math.min(44, (bottom - top) / 4)
  const proximity = Math.max(0, 1 - (bottom - y) / edge) - Math.max(0, 1 - (y - top) / edge)
  if (!proximity) return false
  const boundary = gesture.scrollBounds.find(({ maxY }) => maxY > 1)
  if (!boundary) return false
  const { element, maxY } = boundary
  const before = element.scrollTop
  const delta = Math.sign(proximity) * Math.max(1, Math.abs(proximity) * elapsed * 0.8)
  element.scrollTop = Math.min(maxY, Math.max(0, before + delta))
  return element.scrollTop !== before
}

function clearDragStyles(gesture: PaneDrag) {
  gesture.contentEl.style.translate = ''
  gesture.contentEl.style.scale = ''
  gesture.contentEl.style.transformOrigin = ''
  document.documentElement.classList.remove('is-pane-dragging')
}

export function PaneBoard(props: {
  layout: PaneLayout
  slots: PaneSlot[]
  pinned: string[]
  studioSlotId?: string
  dualArrangement?: DualArrangement
  /** Layout geometry only: focused stage/dividers sit on the opposite side; content is never reflected. */
  mirror?: boolean
  preview?: string
  resetVersion?: number
  onGrab: () => void
  onSwap: (from: string, to: string) => void
  onEffectiveDualModeChange?: (mode: DualOrientation) => void
}) {
  let board: HTMLDivElement | undefined
  let drag: PaneDrag | null = null
  let edgeFrame = 0
  let pairResize: PairResize | null = null
  let suppressClick = false
  let justDropped: string | undefined = undefined
  let positions = new Map<string, DOMRect>()
  const slides = new Map<string, Animation>()

  const [dragView, setDragView] = createSignal<DragView>()
  const [customStageWidth, setCustomStageWidth] = createSignal<number | undefined>(undefined)
  const [customStageHeight, setCustomStageHeight] = createSignal<number | undefined>(undefined)
  const [split, setSplit] = createSignal(defaultSplit)
  const [resizing, setResizing] = createSignal<Axis | 'pair' | undefined>(undefined)
  const [rowWeights, setRowWeights] = createSignal<Map<string, number>>(new Map())
  const [boardSize, setBoardSize] = createSignal({
    width: typeof window !== 'undefined' ? Math.max(320, window.innerWidth - 320) : 1280,
    height: typeof window !== 'undefined' ? Math.max(320, window.innerHeight - 80) : 720,
  })

  const ids = createMemo(() => props.slots.map(slot => slot.id), { equals: shallowArrayEqual })
  const idSet = createMemo(() => new Set(ids()))
  const studioActive = createMemo(() => Boolean(props.studioSlotId && idSet().has(props.studioSlotId)))
  const sortableCount = createMemo(() => props.slots.filter(slot => !slot.empty).length)
  const columns = createMemo(() => paneColumns(props.layout, ids().length))
  // Preserve explicit pinned order so Focus 1 stays anchored when Focus 2 is added or swapped.
  const primary = createMemo(() => {
    const valid = idSet()
    return props.pinned.filter(id => valid.has(id))
  }, { equals: shallowArrayEqual })
  const primarySet = createMemo(() => new Set(primary()))
  const allFocused = createMemo(() => primary().length > 1 && primary().length === sortableCount())
  const rail = createMemo(() => {
    if (allFocused()) return []
    const pinnedSet = primarySet()
    return ids().filter(id => !pinnedSet.has(id))
  }, { equals: shallowArrayEqual })
  const focused = createMemo(() => primary().length > 0 && sortableCount() > 1 && props.layout !== 1)

  const effectiveDualMode = createMemo(() =>
    resolveDualOrientation(props.dualArrangement ?? 'auto', boardSize().width, boardSize().height),
  )
  const focusMode = createMemo<'rail' | 'shelf'>(() =>
    focused() && primary().length >= 2 && effectiveDualMode() === 'columns' ? 'shelf' : 'rail',
  )
  const autoStageHeight = createMemo(() =>
    idealShelfStageRatio(boardSize().width, boardSize().height, primary().length),
  )
  const stageHeight = createMemo(() => allFocused() ? 1 : customStageHeight() ?? autoStageHeight())
  const shelfCols = createMemo(() =>
    focusMode() === 'shelf'
      ? shelfColumns(boardSize().width, rail().length, boardSize().height * (1 - autoStageHeight()))
      : 1,
  )
  const railPlan = createMemo(() =>
    focusMode() === 'rail'
      ? resolveRailLayout(boardSize().width, boardSize().height, customStageWidth(), rail().length, primary().length)
      : { columns: 1, rows: 1, stageWidth: customStageWidth() ?? defaultStageWidth, fitHeight: false },
  )
  const stageWidth = createMemo(() => railPlan().stageWidth)
  const railCols = createMemo(() => railPlan().columns)
  const railRows = createMemo(() => railPlan().rows)
  const railFit = createMemo(() => focusMode() === 'rail' && railPlan().fitHeight)
  const shelfRows = createMemo(() => Math.max(1, Math.ceil(rail().length / shelfCols())))

  const rectangles = createMemo(() => paneRects(props.layout, ids(), focused() ? undefined : rowWeights()))
  const stage = createMemo(() => stageRects(primary(), split(), focusMode() === 'shelf' ? 'columns' : 'rows'))
  const arrangement = createMemo(() =>
    JSON.stringify([props.layout, ids(), primary(), focusMode(), effectiveDualMode(), shelfCols(), railCols(), railFit()]),
  )
  const visibleSlots = createMemo(() =>
    allFocused() ? props.slots.filter(slot => !slot.empty) : props.slots,
  )

  function measure() {
    return new Map(Array.from(board?.querySelectorAll<HTMLElement>('.pane-slot') ?? [], slot => {
      const surface = slot.querySelector<HTMLElement>('.pane-content') ?? slot.firstElementChild ?? slot
      return [slot.dataset.slotId!, surface.getBoundingClientRect()] as const
    }))
  }

  const dualModeNotifyDeps = createMemo(
    () => [effectiveDualMode(), props.onEffectiveDualModeChange] as const,
    { equals: shallowArrayEqual },
  )
  createEffect(dualModeNotifyDeps, ([mode, onChange]) => {
    onChange?.(mode)
  })

  const resetDeps = createMemo(
    () => [props.resetVersion ?? 0, props.layout] as const,
    { equals: shallowArrayEqual },
  )
  createEffect(resetDeps, () => {
    setRowWeights(previous => previous.size ? new Map() : previous)
    setCustomStageWidth(undefined)
    setCustomStageHeight(undefined)
    setSplit(defaultSplit)
  })

  createEffect(arrangement, () => {
    const wall = board
    if (!wall || studioActive() || wall.closest('[data-studio-motion]')) return
    const previous = positions
    const droppedId = justDropped
    justDropped = undefined
    for (const animation of slides.values()) animation.cancel()
    slides.clear()
    const next = measure()
    positions = next
    if (droppedId) {
      const droppedContent = wall.querySelector<HTMLElement>(`.pane-slot[data-slot-id="${CSS.escape(droppedId)}"] .pane-content`)
      if (droppedContent) droppedContent.style.transition = ''
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    for (const slot of wall.querySelectorAll<HTMLElement>('.pane-slot')) {
      const id = slot.dataset.slotId!
      if (id === drag?.id) continue
      const before = previous.get(id)
      const after = next.get(id)
      const motion = slot.firstElementChild
      if (!before || !after || !(motion instanceof HTMLElement) || !after.width || !after.height) continue
      const dx = before.left - after.left
      const dy = before.top - after.top
      const sx = before.width / after.width
      const sy = before.height / after.height
      if (Math.abs(dx) + Math.abs(dy) < 1 && Math.abs(sx - 1) + Math.abs(sy - 1) < 0.01) continue
      if (id === droppedId) slot.dataset.settling = 'true'
      const animation = motion.animate([
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})` },
        { transform: 'none' },
      ], { duration: id === droppedId ? 220 : 240, easing: settleEase })
      slides.set(id, animation)
      const cleanup = () => {
        if (slides.get(id) === animation) slides.delete(id)
        if (slot.dataset.settling) delete slot.dataset.settling
      }
      animation.onfinish = cleanup
      animation.oncancel = cleanup
    }
  })

  const measureDeps = createMemo(
    () => [stageWidth(), stageHeight(), split(), rowWeights(), resizing()] as const,
    { equals: shallowArrayEqual },
  )
  createEffect(measureDeps, ([, , , , activeResizing]) => {
    if (!activeResizing) positions = measure()
  })

  function animateReturn(gesture: PaneDrag) {
    const { id, slotEl, contentEl, motionEl } = gesture
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const before = contentEl.getBoundingClientRect()
    const prevTransition = contentEl.style.transition
    contentEl.style.transition = 'none'
    clearDragStyles(gesture)
    slotEl.removeAttribute('data-held')
    slotEl.removeAttribute('data-dragging')
    const after = contentEl.getBoundingClientRect()
    contentEl.style.transition = prevTransition
    if (reducedMotion || !motionEl) return
    slides.get(id)?.cancel()
    if (!after.width || !after.height) return
    const dx = before.left - after.left
    const dy = before.top - after.top
    const sx = before.width / after.width
    const sy = before.height / after.height
    if (Math.abs(dx) + Math.abs(dy) < 1 && Math.abs(sx - 1) + Math.abs(sy - 1) < 0.01) return
    slotEl.dataset.settling = 'true'
    const animation = motionEl.animate([
      { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})` },
      { transform: 'none' },
    ], { duration: 210, easing: settleEase })
    slides.set(id, animation)
    const cleanup = () => {
      if (slides.get(id) === animation) slides.delete(id)
      if (slotEl.dataset.settling) delete slotEl.dataset.settling
    }
    animation.onfinish = cleanup
    animation.oncancel = cleanup
  }

  function finishDrag(animate = false) {
    const gesture = drag
    drag = null
    if (gesture) {
      if (animate) animateReturn(gesture)
      else clearDragStyles(gesture)
    } else {
      document.documentElement.classList.remove('is-pane-dragging')
    }
    setDragView(undefined)
  }

  function startDrag(event: MouseEvent, wall: HTMLDivElement, pointer?: PointerEvent) {
    if (event.button !== 0 || event.defaultPrevented || event.ctrlKey || event.metaKey || drag) return
    if (!(event.target instanceof Element)) return
    const slot = event.target.closest<HTMLElement>('[data-sortable="true"]')
    if (!slot || slot.parentElement !== wall) return
    const handle = event.target.closest<HTMLElement>('[data-pane-handle]')
    if (!handle && event.target.closest(paneControls)) return
    if (pointer?.pointerType === 'touch' && handle?.dataset.paneHandle !== 'title') return
    const id = slot.dataset.slotId
    const contentEl = slot.querySelector<HTMLElement>('.pane-content')
    if (!id || !contentEl) return

    const motionEl = slot.firstElementChild instanceof HTMLElement ? slot.firstElementChild : null
    // Sample exact painted box BEFORE canceling any running FLIP or hover-preview scale.
    const painted = contentEl.getBoundingClientRect()
    const anchorX = painted.width > 0 ? (event.clientX - painted.left) / painted.width : 0.5
    const anchorY = painted.height > 0 ? (event.clientY - painted.top) / painted.height : 0.5

    const settling = slides.get(id)
    const resuming = settling && (settling.pending || settling.playState === 'running')
    settling?.cancel()

    const slotRect = slot.getBoundingClientRect()
    const cs = getComputedStyle(slot)
    const padLeft = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.borderLeftWidth) || 0)
    const padRight = (parseFloat(cs.paddingRight) || 0) + (parseFloat(cs.borderRightWidth) || 0)
    const padTop = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.borderTopWidth) || 0)
    const padBottom = (parseFloat(cs.paddingBottom) || 0) + (parseFloat(cs.borderBottomWidth) || 0)
    const baseWidth = Math.max(1, slotRect.width - padLeft - padRight)
    const baseHeight = Math.max(1, slotRect.height - padTop - padBottom)
    // Translated cards can extend a browser's scrollable overflow. Keep the
    // unlifted wall's bounds, so its last real room stays under the pointer.
    const scrollBounds = [wall, document.scrollingElement]
      .filter((element): element is Element => element !== null)
      .map(element => ({
        element, maxX: element.scrollWidth - element.clientWidth, maxY: element.scrollHeight - element.clientHeight,
      }))
    const tx0 = event.clientX - (slotRect.left + padLeft + anchorX * baseWidth)
    const ty0 = event.clientY - (slotRect.top + padTop + anchorY * baseHeight)

    contentEl.style.transformOrigin = `${anchorX * 100}% ${anchorY * 100}%`
    contentEl.style.translate = `${tx0}px ${ty0}px`
    if (resuming) {
      // A large pane can be halfway into a thumbnail. Keep its painted size,
      // as well as the point under the pointer, until the next release.
      contentEl.style.transition = 'none'
      contentEl.style.scale = `${painted.width / baseWidth} ${painted.height / baseHeight}`
      contentEl.getBoundingClientRect()
      contentEl.style.transition = ''
    }

    if (pointer) {
      const captureTarget = handle ?? slot
      captureTarget.setPointerCapture(pointer.pointerId)
    }
    drag = {
      id,
      pointerId: pointer?.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      phase: 'pressed',
      slotEl: slot,
      motionEl,
      contentEl,
      anchorX,
      anchorY,
      padLeft,
      padTop,
      padRight,
      padBottom,
      scrollBounds,
    }
    setDragView({ source: id, dragging: false })
    props.onGrab()
  }

  function targetAt(x: number, y: number, sourceId: string) {
    const wall = board
    if (!wall || !containsPoint(wall, x, y)) return
    const hit = wall.ownerDocument.elementFromPoint(x, y)
    if (!hit || !wall.contains(hit)) return
    // Pinned stage slots sit sticky above scrolling rail/shelf slots, so check them first.
    for (const child of wall.children) {
      if (!(child instanceof HTMLElement) || child.dataset.pinned !== 'true') continue
      if (containsPoint(child, x, y)) {
        return child.dataset.sortable === 'true' && child.dataset.slotId !== sourceId ? child.dataset.slotId : undefined
      }
    }
    // Don't hit scrolled-underneath shelf tiles through gaps in the sticky stage backdrop.
    const backdrop = wall.querySelector<HTMLElement>('.focus-stage-backdrop')
    if (backdrop && containsPoint(backdrop, x, y)) return
    for (const child of wall.children) {
      if (!(child instanceof HTMLElement) || child.dataset.sortable !== 'true' || child.dataset.pinned === 'true' || child.dataset.slotId === sourceId) continue
      if (containsPoint(child, x, y)) return child.dataset.slotId
    }
  }

  function measureDropFrame(targetId: string | undefined): DropFrame | undefined {
    const wall = board
    if (!wall || !targetId) return undefined
    const slot = Array.from(wall.children).find(
      (child): child is HTMLElement => child instanceof HTMLElement && child.dataset.slotId === targetId,
    )
    if (!slot) return undefined
    const wallBox = wall.getBoundingClientRect()
    const slotBox = slot.getBoundingClientRect()
    const cs = getComputedStyle(slot)
    const padLeft = parseFloat(cs.paddingLeft) || 0
    const padRight = parseFloat(cs.paddingRight) || 0
    const padTop = parseFloat(cs.paddingTop) || 0
    const padBottom = parseFloat(cs.paddingBottom) || 0
    return {
      id: targetId,
      left: slotBox.left - wallBox.left + wall.scrollLeft + padLeft,
      top: slotBox.top - wallBox.top + wall.scrollTop + padTop,
      width: Math.max(0, slotBox.width - padLeft - padRight),
      height: Math.max(0, slotBox.height - padTop - padBottom),
    }
  }

  function scheduleEdgeScroll(previousTime = performance.now()) {
    if (edgeFrame) return
    edgeFrame = requestAnimationFrame(time => {
      edgeFrame = 0
      const gesture = drag
      const wall = board
      if (!wall || gesture?.phase !== 'dragging') return
      if (scrollDragEdge(wall, gesture, Math.min(40, time - previousTime))) {
        positionDrag(gesture, false, true)
        scheduleEdgeScroll(time)
      }
    })
  }

  function moveDrag(x: number, y: number, pointerId?: number) {
    const gesture = drag
    if (!gesture || gesture.pointerId !== pointerId || gesture.phase === 'canceled') return
    const wasDragging = gesture.phase === 'dragging'
    if (!wasDragging) {
      if (Math.hypot(x - gesture.startX, y - gesture.startY) < dragThreshold) return
      gesture.phase = 'dragging'
      suppressClick = true
      gesture.slotEl.dataset.dragging = 'true'
      document.documentElement.classList.add('is-pane-dragging')
    }
    gesture.clientX = x
    gesture.clientY = y
    positionDrag(gesture, !wasDragging, false)
    scheduleEdgeScroll()
  }

  function positionDrag(gesture: PaneDrag, started: boolean, scrolled = false) {
    const { clientX: x, clientY: y } = gesture
    const slotRect = gesture.slotEl.getBoundingClientRect()
    // The wall can gain a scrollbar during a drag, changing the width of a
    // 16:9 room and its height. Map the grab point onto the current surface.
    const width = Math.max(1, slotRect.width - gesture.padLeft - gesture.padRight)
    const height = Math.max(1, slotRect.height - gesture.padTop - gesture.padBottom)
    const tx = x - (slotRect.left + gesture.padLeft + gesture.anchorX * width)
    const ty = y - (slotRect.top + gesture.padTop + gesture.anchorY * height)
    const target = targetAt(x, y, gesture.id)
    const changedTarget = gesture.target !== target
    const previous = gesture.dropFrame
    const dropFrame = started || changedTarget || scrolled ? measureDropFrame(target) : previous
    // The frame uses board coordinates. Scrolling past a stationary grid item
    // generally leaves it unchanged; only sticky targets need to move.
    const movedFrame = dropFrame && previous && (
      Math.abs(dropFrame.left - previous.left) > 0.25 || Math.abs(dropFrame.top - previous.top) > 0.25 ||
      dropFrame.width !== previous.width || dropFrame.height !== previous.height
    )
    // Single compositor-only write on the dragged card — no signal update per pointer move
    gesture.contentEl.style.translate = `${tx}px ${ty}px`
    if (started || changedTarget || movedFrame) {
      gesture.target = target
      gesture.dropFrame = dropFrame
      setDragView(previousView => previousView
        ? { ...previousView, dragging: true, target, dropFrame }
        : { source: gesture.id, dragging: true, target, dropFrame })
    }
  }

  createEffect(boardSize, () => {
    if (drag?.phase === 'dragging') positionDrag(drag, false, true)
  })

  function releaseDrag(x: number, y: number, pointerId?: number) {
    const gesture = drag
    if (!gesture || gesture.pointerId !== pointerId) return
    if (gesture.phase === 'canceled') {
      drag = null
      document.documentElement.classList.remove('is-pane-dragging')
      setDragView(undefined)
      return
    }
    const moved = gesture.phase === 'dragging' || Math.hypot(x - gesture.startX, y - gesture.startY) >= dragThreshold
    const target = moved ? targetAt(x, y, gesture.id) : undefined
    if (moved) suppressClick = true
    if (target) {
      // Measure current visual positions BEFORE clearing the dragged card's live 1:1 translate!
      const before = measure()
      drag = null
      gesture.contentEl.style.transition = 'none'
      clearDragStyles(gesture)
      setDragView(undefined)
      if (!before.has(gesture.id)) {
        gesture.contentEl.style.transition = ''
        return
      }
      justDropped = gesture.id
      positions = before
      props.onSwap(gesture.id, target)
    } else {
      drag = null
      animateReturn(gesture)
      setDragView(undefined)
    }
  }

  function cancelPointerDrag(event: PointerEvent) {
    if (drag?.pointerId === event.pointerId) finishDrag(true)
  }

  function preventDragClick(event: MouseEvent) {
    if (!suppressClick || event.detail === 0) return
    event.preventDefault()
    event.stopPropagation()
  }

  onSettled(() => {
    const wall = board
    let lostMouse: ReturnType<typeof setTimeout> | undefined

    const updateSize = () => {
      if (!wall || wall.dataset.studioSlot || wall.closest('[data-controls-animating="true"]')) return
      const width = wall.clientWidth
      const height = wall.clientHeight
      if (!width || !height) return
      setBoardSize(prev => Math.abs(prev.width - width) < 2 && Math.abs(prev.height - height) < 2 ? prev : { width, height })
    }
    const onControlsSettled = () => {
      updateSize()
      if (!drag) positions = measure()
    }
    let observer: ResizeObserver | undefined
    if (wall) {
      updateSize()
      observer = new ResizeObserver(updateSize)
      observer.observe(wall)
    }
    window.addEventListener('dd:controls-settled', onControlsSettled)
    wall?.addEventListener('dd:studio-settled', onControlsSettled)

    const onPointerDownCapture = (event: PointerEvent) => {
      if (event.isPrimary && !drag) suppressClick = false
      positions = measure()
    }
    const onClickCapture = (event: MouseEvent) => {
      preventDragClick(event)
    }
    const onDblClickCapture = (event: MouseEvent) => {
      preventDragClick(event)
      if (!event.defaultPrevented) positions = measure()
    }
    const onDragStartCapture = (event: DragEvent) => {
      event.preventDefault()
    }
    if (wall) {
      wall.addEventListener('pointerdown', onPointerDownCapture, true)
      wall.addEventListener('click', onClickCapture, true)
      wall.addEventListener('dblclick', onDblClickCapture, true)
      wall.addEventListener('dragstart', onDragStartCapture, true)
    }

    function cancelWithEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !drag || drag.phase === 'canceled') return
      event.preventDefault()
      drag.phase = 'canceled'
      suppressClick = true
      animateReturn(drag)
      setDragView(undefined)
    }
    function moveMouse(event: MouseEvent) {
      const current = drag
      if (!current || current.pointerId !== undefined) return
      if (event.buttons & 1) {
        clearTimeout(lostMouse)
        lostMouse = undefined
        moveDrag(event.clientX, event.clientY)
      } else if (lostMouse === undefined) {
        lostMouse = setTimeout(() => {
          lostMouse = undefined
          if (drag === current) finishDrag(true)
        }, 160)
      }
    }
    function releaseMouse(event: MouseEvent) {
      if (event.button !== 0) return
      clearTimeout(lostMouse)
      lostMouse = undefined
      releaseDrag(event.clientX, event.clientY)
    }
    function followScroll() {
      const gesture = drag
      if (gesture?.phase !== 'dragging') return
      for (const { element, maxX, maxY } of gesture.scrollBounds) {
        if (element.scrollTop > maxY) element.scrollTop = maxY
        if (element.scrollLeft > maxX) element.scrollLeft = maxX
      }
      positionDrag(gesture, false, true)
    }
    const onBlur = () => finishDrag(true)

    window.addEventListener('keydown', cancelWithEscape, true)
    window.addEventListener('mousemove', moveMouse, true)
    window.addEventListener('mouseup', releaseMouse, true)
    window.addEventListener('blur', onBlur)
    window.addEventListener('scroll', followScroll, { capture: true, passive: true })

    return () => {
      observer?.disconnect()
      window.removeEventListener('dd:controls-settled', onControlsSettled)
      wall?.removeEventListener('dd:studio-settled', onControlsSettled)
      if (wall) {
        wall.removeEventListener('pointerdown', onPointerDownCapture, true)
        wall.removeEventListener('click', onClickCapture, true)
        wall.removeEventListener('dblclick', onDblClickCapture, true)
        wall.removeEventListener('dragstart', onDragStartCapture, true)
      }
      clearTimeout(lostMouse)
      window.removeEventListener('keydown', cancelWithEscape, true)
      window.removeEventListener('mousemove', moveMouse, true)
      window.removeEventListener('mouseup', releaseMouse, true)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('scroll', followScroll, true)
      cancelAnimationFrame(edgeFrame)
      for (const animation of slides.values()) animation.cancel()
      slides.clear()
      document.documentElement.classList.remove('is-pane-dragging')
    }
  })

  function resize(axis: Axis, value: number) {
    if (axis === 'stage') setCustomStageWidth(Math.min(0.88, Math.max(0.5, value)))
    else if (axis === 'shelf') setCustomStageHeight(Math.min(0.82, Math.max(0.4, value)))
    else setSplit(Math.min(0.75, Math.max(0.25, value)))
  }

  function resetAxis(axis: Axis) {
    if (axis === 'stage') setCustomStageWidth(undefined)
    else if (axis === 'shelf') setCustomStageHeight(undefined)
    else setSplit(defaultSplit)
  }

  function pointerResize(event: PointerEvent & { currentTarget: HTMLDivElement }, axis: Axis) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || !board) return
    const box = board.getBoundingClientRect()
    if (axis === 'stage' || axis === 'split-col') {
      const fromLeft = (event.clientX - box.left) / Math.max(1, board.clientWidth)
      resize(axis, props.mirror ? 1 - fromLeft : fromLeft)
    } else {
      resize(axis, (event.clientY - box.top) / Math.max(1, board.clientHeight))
    }
  }

  function keyboardResize(event: KeyboardEvent, axis: Axis) {
    if (event.key === '0' || event.key === 'Home') {
      event.preventDefault()
      resetAxis(axis)
      return
    }
    const isVertical = axis === 'stage' || axis === 'split-col'
    const keys = isVertical ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
    if (!keys.includes(event.key)) return
    event.preventDefault()
    const current = axis === 'stage' ? stageWidth() : axis === 'shelf' ? stageHeight() : split()
    // Mirrored vertical dividers grow toward the opposite arrow key.
    const flip = isVertical && props.mirror ? -1 : 1
    resize(axis, current + (event.key === keys[0] ? -0.025 : 0.025) * flip)
  }

  function FocusDivider(dividerProps: { axis: Axis }) {
    const axis = dividerProps.axis
    const isVertical = axis === 'stage' || axis === 'split-col'
    const min = axis === 'stage' ? 50 : axis === 'shelf' ? 40 : 25
    const max = axis === 'stage' ? 88 : axis === 'shelf' ? 82 : 75
    const value = () => (axis === 'stage' ? stageWidth() : axis === 'shelf' ? stageHeight() : split())
    const label = () =>
      axis === 'stage'
        ? '主画面宽度'
        : axis === 'shelf'
          ? '主画面高度'
          : axis === 'split-col'
            ? (primary().length === 2 ? '两个主画面的宽度比例' : '主焦点区域宽度比例')
            : (primary().length === 2 ? '两个主画面的高度比例' : '主焦点区域高度比例')

    return (
      <div
        class={`focus-divider focus-divider-${axis}`}
        data-resizing={resizing() === axis || undefined}
        role="separator"
        tabindex={0}
        title={`拖动调整${label()}，双击恢复默认`}
        aria-label={label()}
        aria-orientation={isVertical ? 'vertical' : 'horizontal'}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Math.round(value() * 100)}
        onPointerDown={event => {
          if (event.button !== 0) return
          event.preventDefault()
          event.currentTarget.focus()
          event.currentTarget.setPointerCapture(event.pointerId)
          setResizing(axis)
        }}
        onPointerMove={event => pointerResize(event, axis)}
        onLostPointerCapture={() => setResizing(undefined)}
        onDblClick={event => {
          event.stopPropagation()
          resetAxis(axis)
        }}
        onKeyDown={event => keyboardResize(event, axis)}
      />
    )
  }

  const boardClassName = createMemo(() =>
    'room-grid layout-' + props.layout
    + (studioActive() ? ' studio-board' : '')
    + (!studioActive() && focused() ? ' focused-wall focused-' + focusMode() : '')
    + (!studioActive() && focused() && primary().length >= 2 ? ' dual-' + effectiveDualMode() : '')
    + (resizing() ? ' focus-resizing' : ''),
  )

  return (
    <div
      ref={el => { board = el }}
      class={boardClassName()}
      data-testid="pane-board"
      data-studio-slot={studioActive() ? props.studioSlotId : undefined}
      data-mirror={props.mirror ? 'true' : undefined}
      data-layout={props.layout}
      data-focus-mode={focused() ? focusMode() : undefined}
      data-rail-fit={focused() && railFit() ? 'true' : undefined}
      data-dual-orientation={focused() && primary().length >= 2 ? effectiveDualMode() : undefined}
      data-drag-active={dragView()?.dragging ? 'true' : undefined}
      style={{
        '--wall-columns': String(paneColumns(props.layout, ids().length)),
        '--stage-width': percent(allFocused() ? 1 : stageWidth()),
        '--stage-height-ratio': String(stageHeight()),
        '--stage-band-height': `calc(var(--wall-height) * ${stageHeight()})`,
        '--rail-count': String(rail().length),
        '--rail-columns': String(railCols()),
        '--rail-rows': String(railRows()),
        '--shelf-columns': String(shelfCols()),
        '--shelf-total-rows': String(shelfRows() + 1),
        '--dual-split': percent(split()),
        '--stage-split-height': `calc(var(--wall-height) * ${split()})`,
      }}
      // Mouse events report each button separately, including a left drag with another button held.
      onMouseDown={event => {
        if (studioActive() || event.button !== 0) return
        if (drag?.pointerId === undefined) {
          if (drag) finishDrag(false)
          suppressClick = false
        }
        startDrag(event, event.currentTarget)
      }}
      onPointerDown={event => { if (!studioActive() && event.pointerType !== 'mouse' && event.isPrimary) startDrag(event, event.currentTarget, event) }}
      onPointerMove={event => { if (event.pointerType !== 'mouse') moveDrag(event.clientX, event.clientY, event.pointerId) }}
      onPointerUp={event => { if (event.pointerType !== 'mouse') releaseDrag(event.clientX, event.clientY, event.pointerId) }}
      onPointerCancel={cancelPointerDrag}
      onLostPointerCapture={cancelPointerDrag}
    >
      <Show when={!studioActive() && focused() && focusMode() === 'shelf'}>
        <div class="focus-stage-backdrop" aria-hidden="true" />
      </Show>
      <For each={visibleSlots()} keyed={slot => slot.id}>
        {(slot, index) => {
          const id = untrack(() => slot().id)
          const content = untrack(() => slot().content())
          const pinnedHere = createMemo(() => focused() && primarySet().has(id))
          const held = createMemo(() => id === dragView()?.source)
          const dropTarget = createMemo(() => id === dragView()?.target)
          const rect = createMemo(() => (pinnedHere() ? stage() : rectangles()).get(id) ?? { x: 0, y: 0, width: 1, height: 1 })
          const originX = createMemo(() => {
            const { x, width } = rect()
            return x < 0.01 ? 'left' : x + width > 0.99 ? 'right' : 'center'
          })
          const originY = createMemo(() => {
            const { y, height } = rect()
            return y < 0.01 ? 'top' : y + height > 0.99 ? 'bottom' : 'center'
          })
          const nextSlot = createMemo(() => {
            const cols = columns()
            const idx = index()
            return !focused() && props.layout !== 1 && cols > 1 && (idx % cols) < cols - 1
              ? props.slots[idx + 1]
              : undefined
          })
          const canResizeRight = createMemo(() => {
            if (studioActive()) return false
            const next = nextSlot()
            return Boolean(!slot().empty && next && !next.empty)
          })
          const railPos = createMemo(() => rail().indexOf(id))
          const railCol = createMemo(() => {
            const pos = railPos()
            return focusMode() === 'shelf'
              ? (pos >= 0 ? (pos % shelfCols()) + 1 : 1)
              : (pos >= 0 ? (pos % railCols()) + 1 : 1)
          })
          const railRow = createMemo(() => {
            const pos = railPos()
            return focusMode() === 'shelf'
              ? (pos >= 0 ? Math.floor(pos / shelfCols()) + 2 : 2)
              : (pos >= 0 ? Math.floor(pos / railCols()) + 1 : 1)
          })
          const pinOrder = createMemo(() => (pinnedHere() ? primary().indexOf(id) + 1 : 0))
          const stageUnit = createMemo(() => (focusMode() === 'shelf' ? 'var(--stage-band-height)' : 'var(--wall-height)'))

          return (
            <div
              class="pane-slot"
              data-slot-id={id}
              data-studio-active={studioActive() && props.studioSlotId === id ? 'true' : undefined}
              data-studio-hidden={studioActive() && props.studioSlotId !== id ? 'true' : undefined}
              data-sortable={!studioActive() && !slot().empty && props.layout !== 1 && sortableCount() > 1 ? 'true' : undefined}
              data-preview={!studioActive() && !dragView() && sortableCount() > 1 && id === props.preview ? 'true' : undefined}
              data-pinned={pinnedHere() ? 'true' : undefined}
              data-pin-order={pinOrder() || undefined}
              data-rail={focused() && !pinnedHere() ? 'true' : undefined}
              data-held={held() ? 'true' : undefined}
              data-dragging={held() && dragView()?.dragging ? 'true' : undefined}
              data-drop-target={dropTarget() ? 'true' : undefined}
              style={{
                order: pinnedHere() ? pinOrder() - primary().length - 1 : undefined,
                '--pane-x': percent(rect().x),
                '--pane-y': percent(rect().y),
                '--pane-width': percent(rect().width),
                '--pane-height': percent(rect().height),
                '--pane-origin': `${originX()} ${originY()}`,
                '--rail-index': String(railPos() + 1),
                '--rail-col': String(railCol()),
                '--rail-row': String(railRow()),
                '--stage-top': `calc(${stageUnit()} * ${rect().y})`,
                '--stage-height': `calc(${stageUnit()} * ${rect().height})`,
              }}
            >
              <div class="pane-motion">
                <div class="pane-content">
                  {content}
                  <Show when={held() && dragView()?.dragging ? dragView()?.target : undefined}>
                    {targetId => {
                      const targetLabel = createMemo(() => props.slots.find(entry => entry.id === targetId())?.label)
                      return (
                        <span
                          class="pane-exchange-hint"
                          data-testid="drag-swap-cue"
                          data-swap-target={targetId()}
                        >
                          <ArrowLeftRight size={12} aria-hidden="true" />
                          <span>松手换位</span>
                          <Show when={targetLabel()}>
                            {label => <strong>{label()}</strong>}
                          </Show>
                        </span>
                      )
                    }}
                  </Show>
                </div>
              </div>
              <Show when={canResizeRight()}>
                <button
                  type="button"
                  class="pane-pair-resizer"
                  data-pane-resize="true"
                  aria-label="调整同行相邻画面比例"
                  title="拖动调整同行两路画面比例，双击恢复等宽"
                  onPointerDown={event => {
                    const right = nextSlot()
                    if (event.button !== 0 || !board || !right) return
                    event.preventDefault()
                    event.stopPropagation()
                    event.currentTarget.setPointerCapture(event.pointerId)
                    pairResize = { leftId: id, rightId: right.id, startX: event.clientX, baseWeights: new Map(rowWeights()) }
                    setResizing('pair')
                  }}
                  onPointerMove={event => {
                    const active = pairResize
                    if (!active || !event.currentTarget.hasPointerCapture(event.pointerId) || !board) return
                    const deltaRatio = (event.clientX - active.startX) / Math.max(1, board.clientWidth)
                    setRowWeights(adjustRowPairWeights(ids(), props.layout, active.baseWeights, active.leftId, active.rightId, deltaRatio))
                  }}
                  onLostPointerCapture={() => {
                    pairResize = null
                    setResizing(undefined)
                  }}
                  onDblClick={event => {
                    event.stopPropagation()
                    const right = nextSlot()
                    if (!right) return
                    setRowWeights(previous => {
                      const next = new Map(previous)
                      next.delete(id)
                      next.delete(right.id)
                      return next
                    })
                  }}
                  onKeyDown={event => {
                    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                    const right = nextSlot()
                    if (!right) return
                    event.preventDefault()
                    event.stopPropagation()
                    setRowWeights(previous => adjustRowPairWeights(ids(), props.layout, previous, id, right.id, event.key === 'ArrowLeft' ? -0.04 : 0.04))
                  }}
                />
              </Show>
            </div>
          )
        }}
      </For>
      <Show when={dragView()?.dragging ? dragView()?.dropFrame : undefined}>
        {frame => (
          <div
            class="pane-drop-frame"
            data-testid="drop-target-frame"
            data-target-id={frame().id}
            aria-hidden="true"
            style={{
              left: frame().left + 'px',
              top: frame().top + 'px',
              width: frame().width + 'px',
              height: frame().height + 'px',
            }}
          />
        )}
      </Show>
      <Show when={!studioActive() && focused() && !allFocused() && focusMode() === 'rail'}>
        <FocusDivider axis="stage" />
      </Show>
      <Show when={!studioActive() && focused() && focusMode() === 'rail' && (primary().length === 2 || primary().length === 3)}>
        <FocusDivider axis="split-row" />
      </Show>
      <Show when={!studioActive() && focused() && !allFocused() && focusMode() === 'shelf'}>
        <FocusDivider axis="shelf" />
      </Show>
      <Show when={!studioActive() && focused() && focusMode() === 'shelf' && (primary().length === 2 || primary().length === 3)}>
        <FocusDivider axis="split-col" />
      </Show>
    </div>
  )
}

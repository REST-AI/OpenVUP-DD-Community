import { createEffect, createSignal, flush, onSettled } from 'solid-js'
import { CONTROLS_EASE } from '../controls-motion.ts'
import { containFrames, paneTransform } from '../studio-motion.ts'
import { cacheStudioBackdrop } from './studio-backdrop.ts'
import type { Room } from '../RoomTile.tsx'

declare global {
  interface Window {
    readonly openvupDDSoftwareRaster?: boolean
  }
}

const panels = ':scope > :is(.studio-timeline-bar, .studio-inspector)'
const slots = '.pane-slot[data-slot-id]'
const layer = (slot: HTMLElement) => slot.querySelector<HTMLElement>(':scope > .pane-motion')!

function snapshot(el: HTMLElement) {
  return { rect: el.getBoundingClientRect(), opacity: Number(getComputedStyle(el).opacity) }
}

function visible(rect: DOMRect) {
  return rect.width > 1 && rect.height > 1 && rect.bottom > 0 && rect.top < innerHeight
    && rect.right > 0 && rect.left < innerWidth
}

// Keep outgoing surfaces in place while removing them from layout and hit testing.
function hold(el: HTMLElement, rect: DOMRect, origin: DOMRect) {
  el.inert = true
  el.dataset.studioHold = ''
  el.style.setProperty('--hold-x', (rect.left - origin.left) + 'px')
  el.style.setProperty('--hold-y', (rect.top - origin.top) + 'px')
  el.style.setProperty('--hold-w', rect.width + 'px')
  el.style.setProperty('--hold-h', rect.height + 'px')
  return () => {
    el.inert = false
    delete el.dataset.studioHold
    for (const key of ['x', 'y', 'w', 'h']) el.style.removeProperty('--hold-' + key)
  }
}

export function useStudioMotion(refs: { wallEl?: HTMLElement }, current: () => Room | undefined) {
  const [retiring, setRetiring] = createSignal<Room>()
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  let release: (() => void) | undefined
  let destination: string | undefined
  let railScroll = 0
  // With software raster the first pose can move immediately. Pausing here
  // would queue a second paint behind the initial workbench layout.
  let coldWindowsSurface = /Windows/.test(navigator.userAgent) && !window.openvupDDSoftwareRaster

  function finish() {
    const dispose = release
    release = undefined
    setRetiring(undefined)
    dispose?.()
  }

  function transitionStudio(next: string | undefined, commit: () => void, immediate = false) {
    const previous = current()
    if (next === previous?.id) return commit()
    const wall = refs.wallEl
    const board = wall?.querySelector<HTMLElement>('.room-grid')
    // Studio changes a scrollable rail into a single, non-scrolling pane.
    // Preserve its offset through room switches, including reduced motion.
    if (!previous) railScroll = board?.scrollTop ?? 0
    if (immediate || !wall || !board || reduced.matches || document.hidden || wall.dataset.controlsAnimating
      || board.dataset.dragActive || !wall.animate) {
      finish()
      commit()
      flush()
      if (board && !next) {
        board.dispatchEvent(new Event('dd:studio-settled'))
        flush()
        board.scrollTop = railScroll
      }
      return
    }

    const prepareSurface = coldWindowsSurface && !previous && !release
    const switching = !!previous && !!next
    // A bracket key halfway through entry hands the current trajectory to
    // the next room. A settled studio only needs a short picture change.
    const switchRoom = switching && wall.dataset.studioMotion !== 'enter'
    const id = next ?? previous!.id
    const before = new Map<string, ReturnType<typeof snapshot>>()
    const oldPanels = new Map<HTMLElement, ReturnType<typeof snapshot>>()
    if (!switchRoom) {
      // Sample the displayed frame before cancelling an interrupted flight.
      for (const slot of board.querySelectorAll<HTMLElement>(slots)) {
        if (slot.dataset.studioHidden && !slot.hasAttribute('data-studio-hold')) continue
        const state = snapshot(layer(slot))
        if (visible(state.rect)) before.set(slot.dataset.slotId!, state)
      }
      for (const el of wall.querySelectorAll<HTMLElement>(panels)) oldPanels.set(el, snapshot(el))
    }
    const interrupted = !!release
    finish()
    for (const el of board.querySelectorAll<HTMLElement>('.pane-motion')) {
      for (const animation of el.getAnimations()) animation.cancel()
    }
    const animations: Animation[] = []
    const cleanups: (() => void)[] = []
    const restoreBackdrop = cacheStudioBackdrop(wall)
    if (restoreBackdrop) cleanups.push(restoreBackdrop)
    destination = next
    wall.dataset.studioMotion = switchRoom ? 'switch' : next ? 'enter' : 'exit'
    const cleanup = () => {
      for (const animation of animations) animation.cancel()
      for (const remove of cleanups) remove()
      delete wall.dataset.studioMotion
      board.dispatchEvent(new Event('dd:studio-settled'))
    }
    release = cleanup
    // A paused WebView animation can leave finished pending indefinitely.
    const settle = () => { if (release === cleanup) finish() }
    const deadline = window.setTimeout(settle, 750)
    cleanups.push(() => window.clearTimeout(deadline))
    if (!next) {
      const origin = wall.getBoundingClientRect()
      setRetiring(previous)
      for (const [el, state] of oldPanels) cleanups.push(hold(el, state.rect, origin))
    }
    commit()
    flush()
    if (!next) {
      // The wall may have changed size while hidden (rotation, controls, window resize).
      board.dispatchEvent(new Event('dd:studio-settled'))
      flush()
      board.scrollTop = railScroll
    }
    const lead = board.querySelector<HTMLElement>(`.pane-slot[data-slot-id="${CSS.escape(id)}"]`)
    if (!lead || current()?.id !== next || release !== cleanup) return finish()
    const motion = layer(lead)
    const target = motion.getBoundingClientRect()
    const source = before.get(switching ? previous.id : id)
    const plan = source && visible(target) && paneTransform(source.rect, target)
    const duration = switchRoom ? 155 : interrupted ? 210 : next ? 290 : 250
    const timing = { duration, easing: CONTROLS_EASE, fill: 'both' as const }
    const boardRect = board.getBoundingClientRect()
    const video = motion.querySelector('video')
    const videoRect = video?.getBoundingClientRect()

    lead.dataset.studioLead = ''
    cleanups.push(() => delete lead.dataset.studioLead)
    if (plan && source) {
      animations.push(motion.animate([
        { transform: plan.transform, opacity: source.opacity },
        { transform: 'translate3d(0,0,0) scale(1,1)', opacity: 1 },
      ], timing))
      if (video && videoRect) {
        const aspect = (videoRect.width / videoRect.height) / (video.videoWidth / video.videoHeight)
        const frames = containFrames(plan.sx, plan.sy, aspect)
        if (frames.length) {
          animations.push(video.animate(frames, timing))
          const canvas = motion.querySelector('canvas[data-desktop-video-surface="macos"]')
          if (canvas) animations.push(canvas.animate(frames, timing))
        }
      }
    } else {
      animations.push(motion.animate([{ opacity: 0.35, transform: 'translateY(5px)' }, { opacity: 1, transform: 'none' }], timing))
    }

    if (!switchRoom) {
      const strip = wall.closest('.app')?.querySelector(next ? '.studio-inline-strip' : '.layout-picker, .dual-focus')
      if (strip) animations.push(strip.animate([
        { opacity: 0, transform: 'translateY(-5px)' },
        { opacity: 1, transform: 'none' },
      ], { ...timing, duration: 155 }))
      for (const slot of board.querySelectorAll<HTMLElement>(slots)) {
        if (slot === lead) continue
        const state = before.get(slot.dataset.slotId!)
        if (next) {
          if (!state || (switching && slot.dataset.slotId === previous.id)) continue
          cleanups.push(hold(slot, state.rect, boardRect))
        }
        animations.push(layer(slot).animate({ opacity: [state?.opacity ?? 0, next ? 0 : 1] },
          { ...timing, duration: next ? 140 : duration, easing: 'ease-out' }))
      }
      for (const el of wall.querySelectorAll<HTMLElement>(panels)) {
        const opacity = oldPanels.get(el)?.opacity ?? 0
        const shift = el.matches('.studio-inspector') && innerWidth > 1120 ? 'translateX(22px)' : 'translateY(14px)'
        animations.push(el.animate([
          { opacity: prepareSurface ? 0.015 : opacity, transform: next ? (opacity ? 'none' : shift) : 'none' },
          { opacity: next ? 1 : 0, transform: next ? 'none' : shift },
        ], { ...timing, duration: next ? duration : 145, easing: next ? CONTROLS_EASE : 'ease-out' }))
      }
    }
    // On the first Windows frame the GPU can spend the entire duration
    // rasterizing the new glass surfaces. Submit the starting pose first,
    // so a cold frame cannot consume the running animation's timeline.
    if (prepareSurface) {
      coldWindowsSurface = false
      for (const animation of animations) animation.pause()
      // At high refresh rates several callbacks can already be queued with
      // timestamps predating the layout commit. Wait for a fresh frame.
      const readyAt = performance.now() + 16
      const begin = (timestamp: number) => {
        if (timestamp < readyAt) {
          frame = requestAnimationFrame(begin)
          return
        }
        for (const animation of animations) animation.play()
      }
      let frame = requestAnimationFrame(begin)
      cleanups.push(() => cancelAnimationFrame(frame))
    }
    void Promise.allSettled(animations.map(animation => animation.finished)).then(settle)
  }

  createEffect(() => current()?.id, id => {
    if (release && id !== destination) finish()
  })
  onSettled(() => {
    const wall = refs.wallEl
    wall?.addEventListener('dd:controls-start', finish)
    window.addEventListener('resize', finish)
    reduced.addEventListener('change', finish)
    document.addEventListener('visibilitychange', finish)
    return () => {
      wall?.removeEventListener('dd:controls-start', finish)
      window.removeEventListener('resize', finish)
      reduced.removeEventListener('change', finish)
      document.removeEventListener('visibilitychange', finish)
      finish()
    }
  })
  return { transitionStudio, displayedStudio: () => current() ?? retiring() }
}

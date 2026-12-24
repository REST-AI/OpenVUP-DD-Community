import { createSignal, flush, onSettled } from 'solid-js'
import {
  computeControlsMotionPlan,
  CONTROLS_EASE,
  CONTROLS_OPACITY_IN_EASE,
  CONTROLS_OPACITY_OUT_EASE,
  type ControlsMotionSnapshot,
} from '../controls-motion.ts'
import type { WallState } from './use-wall-state.ts'

const narrowLayoutQuery = '(max-width: 960px), (orientation: portrait) and (max-width: 1120px)'

export function useControlsMotion(wallState: WallState) {
  const { mirrorLayout } = wallState

  const [showControls, setShowControls] = createSignal(!window.matchMedia(narrowLayoutQuery).matches)

  const controlsRefs: {
    workspaceEl: HTMLElement | undefined
    wallEl: HTMLElement | undefined
    controlsEl: HTMLElement | undefined
    sidebarToggleEl: HTMLButtonElement | undefined
    portraitControlsToggleEl: HTMLButtonElement | undefined
  } = {
    workspaceEl: undefined,
    wallEl: undefined,
    controlsEl: undefined,
    sidebarToggleEl: undefined,
    portraitControlsToggleEl: undefined,
  }
  let activeControlsAnims: Animation[] = []
  let controlsMotionToken = 0

  function stopControlsMotion(settleHidden?: boolean, dispatchSettled = true) {
    controlsMotionToken++
    const wasDesktopAnimating = controlsRefs.wallEl?.dataset.controlsAnimating === 'true'
    const animations = activeControlsAnims
    activeControlsAnims = []
    if (controlsRefs.controlsEl && settleHidden !== undefined) {
      controlsRefs.controlsEl.dataset.controlsHidden = settleHidden ? 'true' : 'false'
    }
    for (const animation of animations) animation.cancel()
    if (controlsRefs.wallEl) {
      controlsRefs.wallEl.style.willChange = ''
      delete controlsRefs.wallEl.dataset.controlsAnimating
    }
    if (controlsRefs.controlsEl) {
      controlsRefs.controlsEl.style.willChange = ''
      delete controlsRefs.controlsEl.dataset.controlsAnimating
    }
    if (dispatchSettled && wasDesktopAnimating) window.dispatchEvent(new Event('dd:controls-settled'))
  }

  function commitControlsMotion(open: boolean, snapshot: ControlsMotionSnapshot | null) {
    const hadDesktopMotion = controlsRefs.wallEl?.dataset.controlsAnimating === 'true'
    stopControlsMotion(undefined, false)
    if (!controlsRefs.controlsEl || !controlsRefs.wallEl || !controlsRefs.workspaceEl) return
    const currentWallEl = controlsRefs.wallEl
    const currentControlsEl = controlsRefs.controlsEl
    const currentWorkspaceEl = controlsRefs.workspaceEl

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const nowNarrow = window.matchMedia(narrowLayoutQuery).matches
    const wsRect = currentWorkspaceEl.getBoundingClientRect()
    const wsStyle = getComputedStyle(currentWorkspaceEl)
    const wsPadRight = Number.parseFloat(wsStyle.paddingRight) || 12
    const wsPadLeft = Number.parseFloat(wsStyle.paddingLeft) || 12
    const plan = computeControlsMotionPlan({
      opening: open,
      snapshot,
      reducedMotion,
      nowNarrow,
      viewportWidth: window.innerWidth,
      afterWallRect: currentWallEl.getBoundingClientRect(),
      workspaceRight: wsRect.right,
      workspacePadRight: wsPadRight,
      mirror: mirrorLayout(),
      workspaceLeft: wsRect.left,
      workspacePadLeft: wsPadLeft,
      controlsWidth: currentControlsEl.offsetWidth,
    })

    if (!plan) {
      currentControlsEl.dataset.controlsHidden = open ? 'false' : 'true'
      if (hadDesktopMotion) window.dispatchEvent(new Event('dd:controls-settled'))
      return
    }

    const token = ++controlsMotionToken
    currentControlsEl.dataset.controlsHidden = 'false'
    currentControlsEl.dataset.controlsAnimating = 'true'
    currentControlsEl.style.willChange = 'transform, opacity'

    const animations: Animation[] = []
    const opacityEase = open ? CONTROLS_OPACITY_IN_EASE : CONTROLS_OPACITY_OUT_EASE

    if (plan.kind === 'desktop') {
      currentWallEl.dataset.controlsAnimating = 'true'
      currentWallEl.style.willChange = 'transform'
      if (Math.abs(plan.fromWallScaleX - plan.toWallScaleX) > 0.001) {
        animations.push(currentWallEl.animate(
          [{ transform: `scaleX(${plan.fromWallScaleX})` }, { transform: `scaleX(${plan.toWallScaleX})` }],
          { duration: plan.duration, easing: CONTROLS_EASE, fill: 'both' },
        ))
      }
      animations.push(currentControlsEl.animate(
        [
          { transform: `translate3d(${plan.fromControlsTx}px, 0px, 0px)` },
          { transform: `translate3d(${plan.toControlsTx}px, 0px, 0px)` },
        ],
        { duration: plan.duration, easing: CONTROLS_EASE, fill: 'both' },
      ))
      animations.push(currentControlsEl.animate(
        [{ opacity: plan.fromOpacity }, { opacity: plan.toOpacity }],
        { duration: plan.duration, easing: opacityEase, fill: 'both' },
      ))
    } else {
      animations.push(currentControlsEl.animate(
        [{ transform: plan.fromTransform }, { transform: plan.toTransform }],
        { duration: plan.duration, easing: CONTROLS_EASE, fill: 'both' },
      ))
      animations.push(currentControlsEl.animate(
        [{ opacity: plan.fromOpacity }, { opacity: plan.toOpacity }],
        { duration: plan.duration, easing: opacityEase, fill: 'both' },
      ))
    }

    for (const animation of animations) {
      animation.currentTime = 0
    }

    activeControlsAnims = animations
    const finish = () => {
      if (controlsMotionToken !== token) return
      activeControlsAnims = []
      currentControlsEl.dataset.controlsHidden = open ? 'false' : 'true'
      for (const animation of animations) animation.cancel()
      currentWallEl.style.willChange = ''
      currentControlsEl.style.willChange = ''
      delete currentWallEl.dataset.controlsAnimating
      delete currentControlsEl.dataset.controlsAnimating
      if (plan.kind === 'desktop') window.dispatchEvent(new Event('dd:controls-settled'))
    }
    void Promise.allSettled(animations.map(animation => animation.finished)).then(finish)
  }

  function setControlsOpen(nextOrUpdater: boolean | ((previous: boolean) => boolean), animate = true) {
    const previous = showControls()
    const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(previous) : nextOrUpdater
    if (next === previous) {
      if (!animate) stopControlsMotion(!next)
      return
    }
    controlsRefs.wallEl?.dispatchEvent(new Event('dd:controls-start'))
    const narrow = window.matchMedia(narrowLayoutQuery).matches
    const controlsStyle = controlsRefs.controlsEl ? getComputedStyle(controlsRefs.controlsEl) : null
    const snapshot: ControlsMotionSnapshot = {
      wallRect: controlsRefs.wallEl?.getBoundingClientRect() ?? null,
      controlsRect: controlsRefs.controlsEl?.getBoundingClientRect() ?? null,
      controlsTransform: controlsStyle?.transform ?? 'none',
      controlsOpacity: controlsStyle ? Number.parseFloat(controlsStyle.opacity) : (previous ? 1 : 0),
      narrow,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      animate,
    }
    if (!next && controlsRefs.controlsEl && document.activeElement instanceof HTMLElement && controlsRefs.controlsEl.contains(document.activeElement)) {
      const target = narrow ? controlsRefs.portraitControlsToggleEl : controlsRefs.sidebarToggleEl
      if (target && target.getClientRects().length > 0) target.focus()
      else document.activeElement.blur()
    }
    setShowControls(next)
    flush()
    commitControlsMotion(next, snapshot)
  }

  // Collapse the slide-over inspector drawer automatically when resizing from desktop into narrow/portrait mode.
  onSettled(() => {
    if (controlsMotionToken === 0) commitControlsMotion(showControls(), null)
    const media = window.matchMedia(narrowLayoutQuery)
    const onMediaChange = (event: MediaQueryListEvent) => {
      if (event.matches) setControlsOpen(false, false)
      else stopControlsMotion(!showControls())
    }
    const onResize = () => {
      if (activeControlsAnims.length > 0) stopControlsMotion(!showControls())
    }
    const reducedMedia = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onReducedChange = (event: MediaQueryListEvent) => {
      if (event.matches && activeControlsAnims.length > 0) stopControlsMotion(!showControls())
    }
    media.addEventListener('change', onMediaChange)
    window.addEventListener('resize', onResize)
    reducedMedia.addEventListener('change', onReducedChange)
    return () => {
      media.removeEventListener('change', onMediaChange)
      window.removeEventListener('resize', onResize)
      reducedMedia.removeEventListener('change', onReducedChange)
      stopControlsMotion(undefined, false)
    }
  })

  return {
    showControls, controlsRefs, setControlsOpen,
    closeDrawer() {
      if (showControls() && window.matchMedia(narrowLayoutQuery).matches) setControlsOpen(false)
    },
  }
}

export type ControlsMotion = ReturnType<typeof useControlsMotion>

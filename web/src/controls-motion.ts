export const CONTROLS_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'
export const CONTROLS_OPACITY_IN_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)'
export const CONTROLS_OPACITY_OUT_EASE = 'cubic-bezier(0.55, 0, 0.85, 0.25)'
export const CONTROLS_DESKTOP_OPEN_MS = 240
export const CONTROLS_DESKTOP_CLOSE_MS = 210
export const CONTROLS_NARROW_OPEN_MS = 220
export const CONTROLS_NARROW_CLOSE_MS = 180
export const CONTROLS_DESKTOP_EXIT_PAD_PX = 12
export const CONTROLS_NARROW_OFFSET_Y_PX = 14
export const CONTROLS_NARROW_CLOSED_SCALE = 0.98

export type RectLike = { left: number; right: number; width: number; height: number }

export type ControlsMotionSnapshot = {
  wallRect: RectLike | null
  controlsRect: RectLike | null
  controlsTransform: string
  controlsOpacity: number
  narrow: boolean
  viewportWidth: number
  viewportHeight: number
  animate: boolean
}

export type DesktopMotionPlan = {
  kind: 'desktop'
  duration: number
  fromWallScaleX: number
  toWallScaleX: number
  fromControlsTx: number
  toControlsTx: number
  fromOpacity: number
  toOpacity: number
}

export type NarrowMotionPlan = {
  kind: 'narrow'
  duration: number
  fromTransform: string
  toTransform: string
  fromOpacity: number
  toOpacity: number
}

export type ControlsMotionPlan = DesktopMotionPlan | NarrowMotionPlan | null

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

export function scaleDurationForFraction(baseMs: number, fraction: number): number {
  const clamped = clamp(Number.isFinite(fraction) ? fraction : 1, 0, 1)
  if (clamped < 0.02) return 0
  return Math.round(baseMs * (0.45 + 0.55 * clamped))
}

export function computeControlsMotionPlan({
  opening,
  snapshot,
  reducedMotion,
  nowNarrow,
  viewportWidth,
  afterWallRect,
  workspaceRight,
  workspacePadRight,
  controlsWidth,
  mirror = false,
  workspaceLeft = 0,
  workspacePadLeft = 0,
}: {
  opening: boolean
  snapshot: ControlsMotionSnapshot | null
  reducedMotion: boolean
  nowNarrow: boolean
  viewportWidth: number
  afterWallRect: RectLike | null
  workspaceRight: number
  workspacePadRight: number
  controlsWidth: number
  mirror?: boolean
  workspaceLeft?: number
  workspacePadLeft?: number
}): ControlsMotionPlan {
  if (!snapshot || !snapshot.animate || reducedMotion) return null
  if (snapshot.narrow !== nowNarrow) return null
  if (Math.abs(viewportWidth - snapshot.viewportWidth) > 2) return null

  const fromOpacity = clamp(
    Number.isFinite(snapshot.controlsOpacity) ? snapshot.controlsOpacity : (opening ? 0 : 1),
    0,
    1,
  )
  const toOpacity = opening ? 1 : 0

  if (nowNarrow) {
    const closedTransform = `translate3d(0px, ${CONTROLS_NARROW_OFFSET_Y_PX}px, 0px) scale(${CONTROLS_NARROW_CLOSED_SCALE})`
    const openTransform = 'translate3d(0px, 0px, 0px) scale(1)'
    const fromTransform = snapshot.controlsTransform && snapshot.controlsTransform !== 'none'
      ? snapshot.controlsTransform
      : (opening ? closedTransform : openTransform)
    const toTransform = opening ? openTransform : closedTransform
    const remaining = Math.abs(toOpacity - fromOpacity)
    const duration = scaleDurationForFraction(
      opening ? CONTROLS_NARROW_OPEN_MS : CONTROLS_NARROW_CLOSE_MS,
      remaining > 0.02 ? remaining : 1,
    )
    if (duration <= 0) return null
    return {
      kind: 'narrow',
      duration,
      fromTransform,
      toTransform,
      fromOpacity,
      toOpacity,
    }
  }

  if (!afterWallRect || afterWallRect.width <= 0 || controlsWidth <= 0) return null

  const slideDistance = controlsWidth + CONTROLS_DESKTOP_EXIT_PAD_PX
  // Mirrored layout docks the panel on the left and slides it out toward negative x.
  const sign = mirror ? -1 : 1
  const dockedLeft = mirror
    ? workspaceLeft + workspacePadLeft
    : workspaceRight - workspacePadRight - controlsWidth
  const rawFromTx = snapshot.controlsRect
    ? sign * (snapshot.controlsRect.left - dockedLeft)
    : (opening ? slideDistance : 0)
  const fromMagnitude = clamp(rawFromTx, 0, slideDistance)
  const toMagnitude = opening ? 0 : slideDistance
  const fromControlsTx = sign * fromMagnitude + 0 // + 0 normalizes -0
  const toControlsTx = sign * toMagnitude + 0

  const fromWallScaleX = snapshot.wallRect && snapshot.wallRect.width > 0
    ? clamp(snapshot.wallRect.width / afterWallRect.width, 0.4, 2.5)
    : 1

  const panelTravelFraction = Math.abs(toMagnitude - fromMagnitude) / Math.max(1, slideDistance)
  const wallDeltaPx = snapshot.wallRect ? Math.abs(snapshot.wallRect.width - afterWallRect.width) : 0
  const travelFraction = Math.max(panelTravelFraction, Math.min(1, wallDeltaPx / Math.max(1, slideDistance)))
  if (travelFraction < 0.01 && Math.abs(toOpacity - fromOpacity) < 0.02) return null

  const duration = scaleDurationForFraction(
    opening ? CONTROLS_DESKTOP_OPEN_MS : CONTROLS_DESKTOP_CLOSE_MS,
    travelFraction,
  )
  if (duration <= 0) return null

  return {
    kind: 'desktop',
    duration,
    fromWallScaleX,
    toWallScaleX: 1,
    fromControlsTx,
    toControlsTx,
    fromOpacity,
    toOpacity,
  }
}

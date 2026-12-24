import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeControlsMotionPlan,
  CONTROLS_DESKTOP_CLOSE_MS,
  CONTROLS_DESKTOP_EXIT_PAD_PX,
  CONTROLS_DESKTOP_OPEN_MS,
  scaleDurationForFraction,
  type ControlsMotionSnapshot,
} from '../src/controls-motion.ts'

function desktopGeometry(viewportWidth: number, inspectorWidth: number, open: boolean) {
  const pad = 12
  const gap = 10
  const fullWallWidth = viewportWidth - pad * 2
  const dockedWallWidth = fullWallWidth - inspectorWidth - gap
  const dockedLeft = viewportWidth - pad - inspectorWidth
  const slideDistance = inspectorWidth + CONTROLS_DESKTOP_EXIT_PAD_PX
  return {
    workspaceRight: viewportWidth,
    workspacePadRight: pad,
    dockedLeft,
    slideDistance,
    wallRect: { left: pad, right: pad + (open ? dockedWallWidth : fullWallWidth), width: open ? dockedWallWidth : fullWallWidth, height: 900 },
    controlsRect: { left: open ? dockedLeft : dockedLeft + slideDistance, right: (open ? dockedLeft : dockedLeft + slideDistance) + inspectorWidth, width: inspectorWidth, height: 900 },
  }
}

test('desktop open and close plans preserve exact start visual geometry across desktop widths and 4K', () => {
  for (const [viewportWidth, inspectorWidth] of [[1024, 286], [1440, 286], [1920, 286], [2560, 340], [3840, 340]] as const) {
    const openGeo = desktopGeometry(viewportWidth, inspectorWidth, true)
    const closedGeo = desktopGeometry(viewportWidth, inspectorWidth, false)

    const closePlan = computeControlsMotionPlan({
      opening: false,
      snapshot: {
        wallRect: openGeo.wallRect,
        controlsRect: openGeo.controlsRect,
        controlsTransform: 'none',
        controlsOpacity: 1,
        narrow: false,
        viewportWidth,
        viewportHeight: 1000,
        animate: true,
      },
      reducedMotion: false,
      nowNarrow: false,
      viewportWidth,
      afterWallRect: closedGeo.wallRect,
      workspaceRight: closedGeo.workspaceRight,
      workspacePadRight: closedGeo.workspacePadRight,
      controlsWidth: inspectorWidth,
    })

    assert.ok(closePlan && closePlan.kind === 'desktop')
    assert.equal(closePlan.duration, CONTROLS_DESKTOP_CLOSE_MS)
    assert.ok(Math.abs(closePlan.fromWallScaleX * closedGeo.wallRect.width - openGeo.wallRect.width) < 1e-6)
    assert.equal(closePlan.toWallScaleX, 1)
    assert.equal(closePlan.fromControlsTx, 0)
    assert.equal(closePlan.toControlsTx, closedGeo.slideDistance)
    assert.equal(closePlan.fromOpacity, 1)
    assert.equal(closePlan.toOpacity, 0)

    const openPlan = computeControlsMotionPlan({
      opening: true,
      snapshot: {
        wallRect: closedGeo.wallRect,
        controlsRect: closedGeo.controlsRect,
        controlsTransform: `translate3d(${closedGeo.slideDistance}px, 0, 0)`,
        controlsOpacity: 0,
        narrow: false,
        viewportWidth,
        viewportHeight: 1000,
        animate: true,
      },
      reducedMotion: false,
      nowNarrow: false,
      viewportWidth,
      afterWallRect: openGeo.wallRect,
      workspaceRight: openGeo.workspaceRight,
      workspacePadRight: openGeo.workspacePadRight,
      controlsWidth: inspectorWidth,
    })

    assert.ok(openPlan && openPlan.kind === 'desktop')
    assert.equal(openPlan.duration, CONTROLS_DESKTOP_OPEN_MS)
    assert.ok(Math.abs(openPlan.fromWallScaleX * openGeo.wallRect.width - closedGeo.wallRect.width) < 1e-6)
    assert.equal(openPlan.toWallScaleX, 1)
    assert.equal(openPlan.fromControlsTx, openGeo.slideDistance)
    assert.equal(openPlan.toControlsTx, 0)
    assert.equal(openPlan.fromOpacity, 0)
    assert.equal(openPlan.toOpacity, 1)
  }
})

test('mid-flight desktop reversal starts from exact painted position without jumping and scales duration', () => {
  const viewportWidth = 1440
  const inspectorWidth = 286
  const openGeo = desktopGeometry(viewportWidth, inspectorWidth, true)
  const closedGeo = desktopGeometry(viewportWidth, inspectorWidth, false)

  for (const progress of [0.15, 0.4, 0.72]) {
    const paintedWallWidth = openGeo.wallRect.width + (closedGeo.wallRect.width - openGeo.wallRect.width) * progress
    const paintedControlsLeft = openGeo.dockedLeft + openGeo.slideDistance * progress
    const paintedOpacity = 1 - progress

    const reverseOpen = computeControlsMotionPlan({
      opening: true,
      snapshot: {
        wallRect: { left: 12, right: 12 + paintedWallWidth, width: paintedWallWidth, height: 900 },
        controlsRect: { left: paintedControlsLeft, right: paintedControlsLeft + inspectorWidth, width: inspectorWidth, height: 900 },
        controlsTransform: `matrix(1, 0, 0, 1, ${openGeo.slideDistance * progress}, 0)`,
        controlsOpacity: paintedOpacity,
        narrow: false,
        viewportWidth,
        viewportHeight: 1000,
        animate: true,
      },
      reducedMotion: false,
      nowNarrow: false,
      viewportWidth,
      afterWallRect: openGeo.wallRect,
      workspaceRight: openGeo.workspaceRight,
      workspacePadRight: openGeo.workspacePadRight,
      controlsWidth: inspectorWidth,
    })

    assert.ok(reverseOpen && reverseOpen.kind === 'desktop')
    assert.ok(Math.abs(reverseOpen.fromWallScaleX * openGeo.wallRect.width - paintedWallWidth) < 1e-6)
    assert.ok(Math.abs(openGeo.dockedLeft + reverseOpen.fromControlsTx - paintedControlsLeft) < 1e-6)
    assert.ok(Math.abs(reverseOpen.fromOpacity - paintedOpacity) < 1e-6)
    assert.ok(reverseOpen.duration < CONTROLS_DESKTOP_OPEN_MS)
    assert.ok(reverseOpen.duration >= Math.round(CONTROLS_DESKTOP_OPEN_MS * 0.45))
  }
})

test('skips animation on reduced motion, breakpoint switch, viewport resize, or animate=false', () => {
  const openGeo = desktopGeometry(1440, 286, true)
  const closedGeo = desktopGeometry(1440, 286, false)
  const baseSnapshot: ControlsMotionSnapshot = {
    wallRect: openGeo.wallRect,
    controlsRect: openGeo.controlsRect,
    controlsTransform: 'none',
    controlsOpacity: 1,
    narrow: false,
    viewportWidth: 1440,
    viewportHeight: 1000,
    animate: true,
  }

  assert.equal(computeControlsMotionPlan({
    opening: false,
    snapshot: baseSnapshot,
    reducedMotion: true,
    nowNarrow: false,
    viewportWidth: 1440,
    afterWallRect: closedGeo.wallRect,
    workspaceRight: 1440,
    workspacePadRight: 12,
    controlsWidth: 286,
  }), null)

  assert.equal(computeControlsMotionPlan({
    opening: false,
    snapshot: baseSnapshot,
    reducedMotion: false,
    nowNarrow: true,
    viewportWidth: 1440,
    afterWallRect: closedGeo.wallRect,
    workspaceRight: 1440,
    workspacePadRight: 12,
    controlsWidth: 286,
  }), null)

  assert.equal(computeControlsMotionPlan({
    opening: false,
    snapshot: baseSnapshot,
    reducedMotion: false,
    nowNarrow: false,
    viewportWidth: 1200,
    afterWallRect: closedGeo.wallRect,
    workspaceRight: 1200,
    workspacePadRight: 12,
    controlsWidth: 286,
  }), null)

  assert.equal(computeControlsMotionPlan({
    opening: false,
    snapshot: { ...baseSnapshot, animate: false },
    reducedMotion: false,
    nowNarrow: false,
    viewportWidth: 1440,
    afterWallRect: closedGeo.wallRect,
    workspaceRight: 1440,
    workspacePadRight: 12,
    controlsWidth: 286,
  }), null)

  assert.equal(scaleDurationForFraction(200, 0), 0)
})

test('mirrored desktop plan docks on the left and slides toward negative x', () => {
  const pad = 12
  const width = 286
  const slide = width + CONTROLS_DESKTOP_EXIT_PAD_PX
  const viewportWidth = 1440
  const wall = { left: 0, right: 0, width: 1000, height: 900 }
  const base = {
    reducedMotion: false,
    nowNarrow: false,
    viewportWidth,
    workspaceRight: viewportWidth,
    workspacePadRight: pad,
    workspaceLeft: 0,
    workspacePadLeft: pad,
    controlsWidth: width,
    mirror: true,
  }
  const snapshot = (left: number, opacity: number): ControlsMotionSnapshot => ({
    wallRect: wall,
    controlsRect: { left, right: left + width, width, height: 900 },
    controlsTransform: 'none',
    controlsOpacity: opacity,
    narrow: false,
    viewportWidth,
    viewportHeight: 1000,
    animate: true,
  })
  const close = computeControlsMotionPlan({ ...base, opening: false, snapshot: snapshot(pad, 1), afterWallRect: { ...wall, width: 1416 } })
  assert.ok(close && close.kind === 'desktop')
  assert.equal(close.fromControlsTx, 0)
  assert.equal(close.toControlsTx, -slide)

  const open = computeControlsMotionPlan({ ...base, opening: true, snapshot: snapshot(pad - slide, 0), afterWallRect: wall })
  assert.ok(open && open.kind === 'desktop')
  assert.equal(open.fromControlsTx, -slide)
  assert.equal(open.toControlsTx, 0)

  const mid = computeControlsMotionPlan({ ...base, opening: false, snapshot: snapshot(pad - 100, 0.6), afterWallRect: { ...wall, width: 1416 } })
  assert.ok(mid && mid.kind === 'desktop')
  assert.equal(mid.fromControlsTx, -100)
})

export type DanmakuPaneRole = 'single' | 'primary' | 'rail' | 'grid'

export const DANMAKU_PIXEL_THRESHOLDS: Record<DanmakuPaneRole, { minWidth: number; minHeight: number }> = {
  // Explicit per-room mode must still work when a 16-way grid makes every tile small.
  grid: { minWidth: 1, minHeight: 1 },
  single: { minWidth: 220, minHeight: 120 },
  primary: { minWidth: 320, minHeight: 180 },
  rail: { minWidth: 460, minHeight: 260 },
}

/**
 * Determine whether a single room pane is large enough (in absolute CSS pixels)
 * to display room-specific scrolling danmaku without obscuring the video content.
 */
export function shouldShowPaneDanmaku(
  widthPx: number,
  heightPx: number,
  role: DanmakuPaneRole,
): boolean {
  if (!Number.isFinite(widthPx) || !Number.isFinite(heightPx) || widthPx <= 0 || heightPx <= 0) {
    return role === 'single' || role === 'primary'
  }
  const threshold = DANMAKU_PIXEL_THRESHOLDS[role]
  return widthPx >= threshold.minWidth && heightPx >= threshold.minHeight
}

export type PaneLayout = 'auto' | 1 | 4 | 8 | 16 | 32
export type DualOrientation = 'rows' | 'columns'
export type DualArrangement = 'auto' | DualOrientation
type Rect = { x: number; y: number; width: number; height: number }

const columnsByLayout = { 1: 1, 4: 2, 8: 4, 16: 4, 32: 8 }
const wallRect = { x: 0, y: 0, width: 1, height: 1 }

export function paneColumns(layout: PaneLayout, count: number) {
  return layout === 'auto' ? Math.max(1, Math.ceil(Math.sqrt(count))) : columnsByLayout[layout]
}

function placeGrid(rectangles: Map<string, Rect>, ids: string[], columns: number, rows: number, region: Rect) {
  const cellWidth = region.width / columns
  const cellHeight = region.height / rows
  ids.forEach((id, index) => rectangles.set(id, {
    x: region.x + (index % columns) * cellWidth,
    y: region.y + Math.floor(index / columns) * cellHeight,
    width: cellWidth,
    height: cellHeight,
  }))
}

export function paneRects(layout: PaneLayout, ids: string[], weights?: ReadonlyMap<string, number>) {
  const rectangles = new Map<string, Rect>()
  const columns = paneColumns(layout, ids.length)
  const rows = Math.max(1, Math.ceil((layout === 'auto' ? ids.length : layout) / columns))
  if (!weights?.size) {
    placeGrid(rectangles, ids, columns, rows, wallRect)
    return rectangles
  }
  const cellHeight = wallRect.height / rows
  for (let row = 0; row < rows; row++) {
    const start = row * columns
    const rowIds = ids.slice(start, start + columns)
    if (!rowIds.length) break
    const rowWeights = rowIds.map(id => {
      const value = weights.get(id)
      return typeof value === 'number' && Number.isFinite(value) ? Math.min(2.4, Math.max(0.45, value)) : 1
    })
    const emptySlots = columns - rowIds.length
    const totalWeight = rowWeights.reduce((sum, w) => sum + w, 0) + emptySlots
    let cursorX = wallRect.x
    const y = wallRect.y + row * cellHeight
    rowIds.forEach((id, col) => {
      const width = (rowWeights[col] / totalWeight) * wallRect.width
      rectangles.set(id, { x: cursorX, y, width, height: cellHeight })
      cursorX += width
    })
  }
  return rectangles
}

export function adjustRowPairWeights(
  ids: string[],
  layout: PaneLayout,
  current: ReadonlyMap<string, number>,
  leftId: string,
  rightId: string,
  deltaRatio: number,
): Map<string, number> {
  const columns = paneColumns(layout, ids.length)
  const leftIndex = ids.indexOf(leftId)
  const rightIndex = ids.indexOf(rightId)
  if (leftIndex < 0 || rightIndex < 0 || Math.floor(leftIndex / columns) !== Math.floor(rightIndex / columns)) {
    return new Map(current)
  }
  const rowStart = Math.floor(leftIndex / columns) * columns
  const rowIds = ids.slice(rowStart, rowStart + columns)
  const emptySlots = columns - rowIds.length
  const totalWeight = rowIds.reduce((sum, id) => sum + (current.get(id) ?? 1), 0) + emptySlots
  const leftCurrent = current.get(leftId) ?? 1
  const rightCurrent = current.get(rightId) ?? 1
  const pairTotal = leftCurrent + rightCurrent
  const deltaWeight = deltaRatio * totalWeight
  const minWeight = Math.max(0.45, pairTotal * 0.22)
  const nextLeft = Math.min(pairTotal - minWeight, Math.max(minWeight, leftCurrent + deltaWeight))
  const nextRight = pairTotal - nextLeft
  const next = new Map(current)
  next.set(leftId, Number(nextLeft.toFixed(4)))
  next.set(rightId, Number(nextRight.toFixed(4)))
  return next
}

export function stageRects(ids: string[], split: number, orientation: DualOrientation = 'rows') {
  const rectangles = new Map<string, Rect>()
  const clamped = Math.min(0.75, Math.max(0.25, split))
  if (ids.length === 2) {
    if (orientation === 'columns') {
      rectangles.set(ids[0], { x: 0, y: 0, width: clamped, height: 1 })
      rectangles.set(ids[1], { x: clamped, y: 0, width: 1 - clamped, height: 1 })
    } else {
      rectangles.set(ids[0], { ...wallRect, height: clamped })
      rectangles.set(ids[1], { ...wallRect, y: clamped, height: 1 - clamped })
    }
  } else if (ids.length === 3) {
    if (orientation === 'columns') {
      rectangles.set(ids[0], { x: 0, y: 0, width: clamped, height: 1 })
      rectangles.set(ids[1], { x: clamped, y: 0, width: 1 - clamped, height: 0.5 })
      rectangles.set(ids[2], { x: clamped, y: 0.5, width: 1 - clamped, height: 0.5 })
    } else {
      rectangles.set(ids[0], { x: 0, y: 0, width: 1, height: clamped })
      rectangles.set(ids[1], { x: 0, y: clamped, width: 0.5, height: 1 - clamped })
      rectangles.set(ids[2], { x: 0.5, y: clamped, width: 0.5, height: 1 - clamped })
    }
  } else {
    const columns = paneColumns('auto', ids.length)
    placeGrid(rectangles, ids, columns, Math.max(1, Math.ceil(ids.length / columns)), wallRect)
  }
  return rectangles
}

export function resolveDualOrientation(arrangement: DualArrangement, boardWidth: number, boardHeight: number): DualOrientation {
  if (arrangement !== 'auto') return arrangement
  if (boardWidth > 0 && boardHeight > 0 && boardWidth / boardHeight < 1.12) return 'rows'
  return 'columns'
}

export function shelfColumns(boardWidth: number, railCount: number, availHeight?: number) {
  if (railCount <= 1) return 1
  const width = Math.max(320, boardWidth)
  const minTileWidth = 128
  const maxCols = Math.min(railCount, 14, Math.max(2, Math.floor(width / minTileWidth)))
  if (availHeight && availHeight > 80) {
    // Prefer the fewest columns (= largest 16:9 thumbnails) that still fit every secondary room on screen.
    for (let cols = 2; cols <= maxCols; cols++) {
      const rows = Math.ceil(railCount / cols)
      const tileWidth = width / cols
      const rowHeight = Math.max(20, tileWidth - 8) * (9 / 16) + 38
      if (rows * rowHeight <= availHeight + 4) return cols
    }
  }
  const raw = Math.max(2, Math.floor(width / 172))
  const preferred = railCount <= 14 ? Math.min(7, raw) : Math.min(8, raw)
  return Math.min(railCount, Math.max(2, preferred))
}

export function railColumns(railWidth: number, railCount: number) {
  if (railCount <= 3 || railWidth < 380) return 1
  return Math.min(2, Math.floor(railWidth / 190))
}

export type RailLayout = {
  columns: number
  rows: number
  stageWidth: number
  fitHeight: boolean
}

const DEFAULT_STAGE_WIDTH = 0.78
const COMPACT_RAIL_CHROME_HEIGHT = 38

function fittedVideoArea(slotWidth: number, slotHeight: number) {
  const usableWidth = Math.max(0, slotWidth - 8)
  const usableHeight = Math.max(0, slotHeight - COMPACT_RAIL_CHROME_HEIGHT)
  const videoHeight = Math.min(usableHeight, usableWidth * (9 / 16))
  const videoWidth = videoHeight * (16 / 9)
  return videoWidth * videoHeight
}

/**
 * Compute rail columns, rows, stage share and whether the rail should fill
 * the exact wall height. For a 5-room single-focus wall (1 primary + 4 rail),
 * shrink the 4 secondary rooms slightly and stack them vertically (1×4) so
 * they fill the full right-hand height without dead space or scrolling; if the
 * user widens the right rail enough that 2×2 gives noticeably larger 16:9
 * video frames, switch smoothly to 2×2 while still filling the full height.
 */
export function resolveRailLayout(
  boardWidth: number,
  boardHeight: number,
  customStageWidth: number | undefined,
  railCount: number,
  primaryCount: number,
): RailLayout {
  const safeWidth = Math.max(320, boardWidth)
  const safeHeight = Math.max(240, boardHeight)

  if (primaryCount === 1 && railCount === 4) {
    if (customStageWidth === undefined) {
      const slotHeight = safeHeight / 4
      const videoHeight = Math.max(48, slotHeight - COMPACT_RAIL_CHROME_HEIGHT)
      const idealRailWidth = videoHeight * (16 / 9) + 8
      const clampedRailWidth = Math.min(safeWidth * 0.36, Math.max(safeWidth * 0.18, idealRailWidth))
      const stageWidth = Number(Math.min(0.82, Math.max(0.64, 1 - clampedRailWidth / safeWidth)).toFixed(3))
      return {
        columns: 1,
        rows: 4,
        stageWidth,
        fitHeight: slotHeight >= 96,
      }
    }

    const stageWidth = Math.min(0.88, Math.max(0.5, customStageWidth))
    const railWidth = safeWidth * (1 - stageWidth)
    const canTwoCol = railWidth >= 380
    const area1x4 = fittedVideoArea(railWidth, safeHeight / 4)
    const area2x2 = canTwoCol ? fittedVideoArea(railWidth / 2, safeHeight / 2) : 0
    if (canTwoCol && area2x2 > area1x4 * 1.1) {
      return {
        columns: 2,
        rows: 2,
        stageWidth,
        fitHeight: safeHeight / 2 >= 120,
      }
    }
    return {
      columns: 1,
      rows: 4,
      stageWidth,
      fitHeight: safeHeight / 4 >= 96,
    }
  }

  const stageWidth = customStageWidth !== undefined ? Math.min(0.88, Math.max(0.5, customStageWidth)) : DEFAULT_STAGE_WIDTH
  const columns = railColumns(safeWidth * (1 - stageWidth), railCount)
  const rows = Math.max(1, Math.ceil(railCount / columns))
  return { columns, rows, stageWidth, fitHeight: false }
}

export function idealShelfStageRatio(boardWidth: number, boardHeight: number, primaryCount: number) {
  if (boardWidth <= 0 || boardHeight <= 0) return 0.54
  const cols = primaryCount <= 2 ? 2 : primaryCount === 3 ? 2 : Math.max(2, Math.ceil(Math.sqrt(primaryCount)))
  const rows = primaryCount <= 3 ? 1 : Math.ceil(primaryCount / cols)
  const paneWidth = Math.max(180, boardWidth / cols - 10)
  const idealHeight = (paneWidth * (9 / 16) + 46) * rows
  const headroom = primaryCount === 3 ? 1.24 : 1.09
  const ratio = (idealHeight / boardHeight) * headroom
  const minRatio = primaryCount >= 4 ? 0.56 : 0.44
  return Number(Math.min(0.72, Math.max(minRatio, ratio)).toFixed(3))
}

export function swapPositions<T>(items: T[], from: number, to: number) {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return items
  const next = items.slice()
  next[from] = items[to]
  next[to] = items[from]
  return next
}

export function toggleSelection(selected: string[], id: string) {
  return selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id]
}

export function focusTargets(visible: string[], selected: string[], id: string) {
  return selected.includes(id) ? visible.filter(item => selected.includes(item)) : [id]
}

export function togglePinnedRoom(pinned: string[], visible: string[], id: string): string[] {
  if (!visible.includes(id) || visible.length <= 1) return pinned
  const active = pinned.filter(item => visible.includes(item))
  return toggleSelection(active, id)
}

export function previewStep(ids: string[], layout: PaneLayout, current: string | undefined, key: string) {
  if (!ids.length) return undefined
  const index = current ? ids.indexOf(current) : -1
  if (index < 0) return ids[0]
  const columns = paneColumns(layout, ids.length)
  switch (key) {
    case 'ArrowLeft': return ids[index % columns > 0 ? index - 1 : index]
    case 'ArrowRight': return ids[index % columns < columns - 1 && index + 1 < ids.length ? index + 1 : index]
    case 'ArrowUp': return ids[index >= columns ? index - columns : index]
    case 'ArrowDown': return ids[index + columns < ids.length ? index + columns : index]
    default: return current
  }
}

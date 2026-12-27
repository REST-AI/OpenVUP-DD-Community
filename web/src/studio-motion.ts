type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>

export function paneTransform(from: Box, to: Box) {
  if (Math.min(from.width, from.height, to.width, to.height) < 2) return
  const sx = from.width / to.width
  const sy = from.height / to.height
  const x = from.left - to.left
  const y = from.top - to.top
  return { sx, sy, transform: `translate3d(${x}px,${y}px,0) scale(${sx},${sy})` }
}

// Parent and child share the same eased timeline. Counter the parent's
// non-uniform scale so the picture stays contained without stretching.
// Space samples logarithmically for the small end of a large zoom.
export function containFrames(sx: number, sy: number, aspect: number): Keyframe[] {
  if (!Number.isFinite(aspect) || aspect <= 0 || Math.abs(sx - sy) < 0.001) return []
  // aspect = destination box ratio / intrinsic video ratio
  const offsets = new Set([0, 1])
  for (const scale of [sx, sy]) {
    if (Math.abs(scale - 1) < 0.001) continue
    for (let i = 1; i < 24; i++) offsets.add((scale ** (i / 24) - scale) / (1 - scale))
  }
  return [...offsets].sort((a, b) => a - b).map(offset => {
    const x = sx + (1 - sx) * offset
    const y = sy + (1 - sy) * offset
    const fit = Math.min(x * aspect, y) / Math.min(aspect, 1)
    return { offset, transform: `scale(${fit / x},${fit / y})` }
  })
}

export function handleCardPointerMove(event: PointerEvent) {
  const el = event.currentTarget as HTMLElement | null
  if (!el) return
  const rect = el.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  el.style.setProperty('--mx', `${(((event.clientX - rect.left) / rect.width) * 100).toFixed(1)}%`)
  el.style.setProperty('--my', `${(((event.clientY - rect.top) / rect.height) * 100).toFixed(1)}%`)
}

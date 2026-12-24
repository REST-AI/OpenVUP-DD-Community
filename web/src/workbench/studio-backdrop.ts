// During a flight, rasterize the current ambient tint once at low resolution.
// The ambient canvases are already 48x27. Expanding them to the viewport
// before blurring can force a full-window filter pass for every video frame.
export function cacheStudioBackdrop(wall: HTMLElement) {
  const backdrop = wall.closest('.app')?.querySelector('.ambient-backdrop')
  if (!backdrop || !('filter' in CanvasRenderingContext2D.prototype)) return
  const layers = Array.from(backdrop.querySelectorAll<HTMLCanvasElement>('canvas.ambient-wash'), source => {
    const style = getComputedStyle(source)
    return { source, opacity: Number(style.opacity), filter: style.filter }
  })
  const restore: (() => void)[] = []
  for (const { source, opacity, filter } of layers) {
    if (opacity > 0) {
      const cached = document.createElement('canvas')
      cached.width = 192
      cached.height = 108
      const context = cached.getContext('2d')
      if (!context) continue
      const scale = Math.max(innerWidth * 1.2 / cached.width, innerHeight * 1.2 / cached.height)
      context.filter = filter.replace(/blur\(([\d.]+)px\)/, (_, px) => `blur(${Number(px) / scale}px)`)
      context.drawImage(source, 0, 0, cached.width, cached.height)
      cached.className = 'ambient-wash'
      cached.style.filter = 'none'
      cached.style.opacity = String(opacity)
      source.after(cached)
      restore.push(() => cached.remove())
    }
    source.style.visibility = 'hidden'
    restore.push(() => { source.style.visibility = '' })
  }
  return () => { for (const reset of restore) reset() }
}

export type Mode = 'auto' | 'original'
export type Pixels = { width: number; height: number }
export type Level = Pixels & { index: number; bitrate: number }
export type ViewingDistance = { diagonalInches: number; distanceCm: number }
type Calibration = ViewingDistance & { screenWidth: number; screenHeight: number }

export function fitPixels(width: number, height: number, scale: number, aspect: number, calibration?: Calibration): Pixels {
  const fitted = {
    width: Math.min(width, height * aspect) * scale,
    height: Math.min(height, width / aspect) * scale,
  }
  if (!calibration || !Object.values(calibration).every(value => Number.isFinite(value) && value > 0)) return fitted
  const { screenWidth, screenHeight, diagonalInches, distanceCm } = calibration
  const cmPerPixel = diagonalInches * 2.54 / Math.hypot(screenWidth, screenHeight)
  const visiblePixels = (pixels: number) => 120 * 180 / Math.PI * Math.atan(pixels * cmPerPixel / (2 * distanceCm))
  const factor = Math.min(1, fitted.width > 0 ? visiblePixels(fitted.width) / fitted.width : 1,
    fitted.height > 0 ? visiblePixels(fitted.height) / fitted.height : 1)
  return { width: fitted.width * factor, height: fitted.height * factor }
}

export function chooseLevel(
  levels: Level[], demand: Pixels, mode: Mode, current?: number | null,
): number | null {
  const ordered = levels.filter(level => level.width > 0 && level.height > 0).sort(
    (a, b) => a.width * a.height - b.width * b.height || a.bitrate - b.bitrate,
  )
  const highest = ordered.at(-1) ?? levels.at(-1)
  if (!highest) return null
  if (mode === 'original') return highest.index

  const fits = (level: Level, multiplier = 1) =>
    level.width * multiplier + 1e-6 >= demand.width && level.height * multiplier + 1e-6 >= demand.height
  const active = ordered.findIndex(level => level.index === current)
  if (active < 0) return (ordered.find(level => fits(level)) ?? highest).index

  const previous = ordered[active]
  if (fits(previous)) {
    return (ordered.slice(0, active).find(level => fits(level, 0.92)) ?? previous).index
  }
  if (fits(previous, 1.05)) return previous.index
  return (ordered.find(level => fits(level)) ?? highest).index
}

export function parseSource(value: string): URL | null {
  try {
    const url = new URL(value.trim())
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    return !url.username && !url.password && (url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
      ? url : null
  } catch {
    return null
  }
}

type Job = (done: () => void) => void

export class SwitchQueue {
  private limit: number
  private waiting = new Map<string, Job>()
  private running = new Map<string, () => void>()

  constructor(limit = 2) {
    this.limit = Math.max(1, limit)
  }

  request(key: string, job: Job) {
    this.waiting.set(key, job)
    this.drain()
  }

  cancel(key: string) {
    this.clearWaiting(key)
    this.running.get(key)?.()
  }

  clearWaiting(key: string) {
    this.waiting.delete(key)
  }

  private drain() {
    if (this.running.size >= this.limit) return
    for (const [key, job] of this.waiting) {
      if (this.running.has(key)) continue
      this.waiting.delete(key)
      const finish = () => {
        if (this.running.get(key) !== finish) return
        this.running.delete(key)
        this.drain()
      }
      this.running.set(key, finish)
      try {
        job(finish)
      } catch (error) {
        finish()
        throw error
      }
      if (this.running.size >= this.limit) return
    }
  }
}

export type RGB = { r: number; g: number; b: number }

export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const d = max - min
  let h = 0
  if (d > 1e-6) {
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60
    else if (max === gn) h = ((bn - rn) / d + 2) * 60
    else h = ((rn - gn) / d + 4) * 60
  }
  const s = max > 1e-6 ? d / max : 0
  return [h, s, max]
}

export function hsvToRgb(h: number, s: number, v: number): RGB {
  const c = v * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  let r = 0, g = 0, b = 0
  if (h < 60) { r = c; g = x }
  else if (h < 120) { r = x; g = c }
  else if (h < 180) { g = c; b = x }
  else if (h < 240) { g = x; b = c }
  else if (h < 300) { r = x; b = c }
  else { r = c; b = x }
  const m = v - c
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  }
}

export function backdropGradient(tint: RGB, light: boolean): { top: string; foot: string; glow: string } {
  const [h, rawS] = rgbToHsv(tint.r, tint.g, tint.b)
  if (light) {
    const s = rawS > 0.1 ? Math.min(Math.max(rawS * 0.42, 0.12), 0.24) : 0.04
    const top = hsvToRgb(h, s, 0.96)
    const foot = hsvToRgb((h + 14) % 360, s * 0.85, 0.91)
    const glow = hsvToRgb(h, Math.min(0.45, s * 1.8), 0.94)
    return {
      top: `rgb(${top.r}, ${top.g}, ${top.b})`,
      foot: `rgb(${foot.r}, ${foot.g}, ${foot.b})`,
      glow: `rgba(${glow.r}, ${glow.g}, ${glow.b}, 0.55)`,
    }
  }
  const s = rawS > 0.12 ? Math.min(Math.max(rawS * 1.25, 0.44), 0.66) : rawS * 0.6
  const top = hsvToRgb(h, s, 0.30)
  const foot = hsvToRgb((h + 10) % 360, Math.min(s * 1.05, 0.68), 0.17)
  const glow = hsvToRgb(h, Math.min(0.72, s * 1.15), 0.44)
  return {
    top: `rgb(${top.r}, ${top.g}, ${top.b})`,
    foot: `rgb(${foot.r}, ${foot.g}, ${foot.b})`,
    glow: `rgba(${glow.r}, ${glow.g}, ${glow.b}, 0.36)`,
  }
}

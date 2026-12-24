export function rangeFill(value: number, min: number, max: number) {
  const fraction = max > min ? (value - min) / (max - min) : 0
  return { '--filled': `${100 * Math.max(0, Math.min(1, fraction))}%` }
}

export function rangeFill(value: number, min: number, max: number) {
  const fraction = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0
  // A native range thumb travels the rail width minus its own width.
  return { '--filled': `calc(${fraction * 100}% + ${0.5 - fraction} * var(--thumb-width))` }
}

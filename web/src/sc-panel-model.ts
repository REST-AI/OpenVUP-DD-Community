import type { SuperChatTierOption } from './commerce-types.ts'

export type Spring1DState = {
  pos: number
  vel: number
}

export function stopRatio(index: number, count: number): number {
  if (count <= 0) return 0.5
  return (index + 0.5) / count
}

/**
 * Apple WWDC18 asymptotic rubber-banding damping for soft boundaries past first/last stop.
 */
export function rubberBandOffset(offset: number, limit = 0.055): number {
  if (offset === 0) return 0
  const abs = Math.abs(offset)
  const damped = (1 - 1 / (abs * 14 + 1)) * limit
  return offset < 0 ? -damped : damped
}

export function applyLeverBounds(rawRatio: number, count: number, limit = 0.055): number {
  if (count <= 1) return 0.5
  const minR = stopRatio(0, count)
  const maxR = stopRatio(count - 1, count)
  if (rawRatio < minR) return minR + rubberBandOffset(rawRatio - minR, limit)
  if (rawRatio > maxR) return maxR + rubberBandOffset(rawRatio - maxR, limit)
  return rawRatio
}

export function findNearestAvailableTierIndex(
  ratio: number,
  tiers: readonly Pick<SuperChatTierOption, 'unavailableReason'>[],
  fallbackIndex = 0,
): number {
  const count = tiers.length
  if (count === 0) return -1
  let best = -1
  let bestDist = Infinity
  for (let i = 0; i < count; i++) {
    if (tiers[i].unavailableReason) continue
    const d = Math.abs(ratio - stopRatio(i, count))
    if (d < bestDist) {
      bestDist = d
      best = i
    }
  }
  if (best >= 0) return best
  return Math.max(0, Math.min(count - 1, fallbackIndex))
}

/**
 * Apple WWDC18 momentum projection + magnetic snap onto nearest selectable tier.
 */
export function projectLeverIndex(
  pos: number,
  velocity: number,
  tiers: readonly Pick<SuperChatTierOption, 'unavailableReason'>[],
  fallbackIndex = 0,
): number {
  const count = tiers.length
  if (count === 0) return -1
  const minR = stopRatio(0, count)
  const maxR = stopRatio(count - 1, count)
  const projected = Math.max(minR, Math.min(maxR, pos + velocity * 0.08))
  return findNearestAvailableTierIndex(projected, tiers, fallbackIndex)
}

/**
 * Exact Apple SwiftUI Spring(duration, bounce) semi-implicit Euler 2x sub-stepped solver.
 * omega = 2 * PI / duration, zeta = 1 - bounce.
 */
export function stepSpring1D(
  state: Spring1DState,
  target: number,
  dt: number,
  duration: number,
  bounce: number,
): Spring1DState {
  const clampedDt = Math.min(0.032, Math.max(0, dt))
  if (clampedDt === 0) return state
  const omega = (2 * Math.PI) / Math.max(0.05, duration)
  const zeta = Math.max(0.05, 1 - bounce)
  let pos = state.pos
  let vel = state.vel
  const h = clampedDt / 2
  for (let i = 0; i < 2; i++) {
    const disp = pos - target
    const acc = -(omega * omega) * disp - 2 * zeta * omega * vel
    vel += acc * h
    pos += vel * h
  }
  return { pos, vel }
}

/**
 * Apple WWDC25 Liquid Glass velocity-driven stretch along the travel axis.
 */
export function computeStretchTarget(velocity: number, dragging: boolean): number {
  if (!dragging) return 1
  return Math.min(1.28, 1 + Math.abs(velocity) * 0.095)
}

export function formatScTierStop(tier: Pick<SuperChatTierOption, 'amount' | 'currencySymbol'>): string {
  return tier.amount >= 1000 && tier.amount % 1000 === 0
    ? `${tier.currencySymbol}${tier.amount / 1000}k`
    : `${tier.currencySymbol}${tier.amount}`
}

export function formatScDurationFull(label: string): string {
  return label
    .replace(/^(\d+)m$/, '$1 分钟')
    .replace(/^(\d+)s$/, '$1 秒')
    .replace(/^(\d+)h$/, '$1 小时')
}

export function resolveScVisualTier(amount: number | undefined, fallback: 'base' | 'mid' | 'high' = 'base'): 'base' | 'mid' | 'high' {
  if (amount == null || !Number.isFinite(amount)) return fallback
  if (amount >= 1000) return 'high'
  if (amount >= 100) return 'mid'
  return 'base'
}

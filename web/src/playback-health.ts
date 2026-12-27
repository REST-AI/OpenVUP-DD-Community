// One clock per Bilibili tile. Never compare a source's frame rate with the
// display rate. Five frames over one second of media can be perfectly healthy.
export type PlaybackSample = {
  time: number
  presented?: number
  paused: boolean
  started: boolean
  failed: boolean
}
export type RecoveryAction = 'wait' | 'healthy' | 'resume' | 'refresh' | 'backoff'

const delays = [6_000, 12_000, 30_000, 60_000]
const softAfter = 5_000
const refreshAfter = 8_000
const startupGrace = 15_000
const stableFor = 20_000
const windowMs = 30_000

type Interval = { end: number; duration: number; lost: number }

export class PlaybackHealth {
  private previous?: PlaybackSample
  private last = 0
  private startedAt = 0
  private intervals: Interval[] = []
  private stable = 0
  private impairedSince?: number
  private nudged = false
  private attempts = 0
  private nextRetry = 0

  // Replacing the media element must not replenish the retry budget.
  reset(now: number) {
    this.last = this.startedAt = now
    this.previous = undefined
    this.stable = 0
    this.impairedSince = undefined
    this.nudged = false
    this.intervals = []
  }

  // Count from completion. A slow directory lookup must not spend the
  // cooldown while it is still in flight or reuse losses for another lookup.
  attempted(now: number, manual: boolean) {
    if (manual) this.attempts = 0
    this.nextRetry = now + delays[Math.min(this.attempts++, delays.length - 1)]
    this.stable = 0
    this.intervals = []
  }

  remaining(now: number) {
    return Math.max(0, Math.ceil((this.nextRetry - now) / 1000))
  }

  sample(now: number, current: PlaybackSample): RecoveryAction {
    const elapsed = now - this.last
    const prior = this.previous
    this.previous = current
    this.last = now
    const request = now < this.nextRetry ? 'backoff' : 'refresh'
    if (current.failed) return request
    if (!current.started) return now - this.startedAt >= startupGrace ? request : 'wait'
    if (!prior?.started || elapsed <= 0) return 'wait'

    // Credit at most real time. Seeking to the edge must not mask a prior stall.
    const frozen = current.presented !== undefined && prior.presented !== undefined
      && prior.presented > 0 && current.presented === prior.presented
    const played = current.paused || frozen ? 0 : Math.max(0, (current.time - prior.time) * 1000)
    const lost = Math.max(0, elapsed - played)
    const slow = lost > elapsed * .5
    this.intervals.push({ end: now, duration: elapsed, lost })
    while (this.intervals[0].end <= now - windowMs) this.intervals.shift()

    this.stable = slow ? 0 : this.stable + elapsed
    if (this.stable >= stableFor) {
      this.attempts = this.nextRetry = 0
      this.intervals = []
    }
    if (this.stable >= 2_000) {
      this.nudged = false
      this.impairedSince = undefined
      return 'healthy'
    }
    if (!slow) return 'wait'

    const alreadyImpaired = this.impairedSince !== undefined
    this.impairedSince ??= now - elapsed
    let recentLoss = 0, totalLoss = 0, consecutive = 0, episodes = 0
    for (const step of this.intervals) {
      if (step.end > now - refreshAfter) recentLoss += step.lost
      if (step.lost > step.duration * .5) {
        totalLoss += step.lost
        if (!consecutive) episodes++
        consecutive += step.duration
      } else consecutive = 0
    }
    // A trickle of frames must not reset the timer. Only act during a bad
    // interval, never on a stream which has already resumed normal playback.
    const sustained = now - this.impairedSince >= refreshAfter
      && recentLoss >= refreshAfter * .55
    // After playback has recovered, require confirmation of a new stall.
    // Intermittent trickles without two good seconds still accumulate.
    const repeated = alreadyImpaired && episodes >= 3 && totalLoss >= 8_000
    if (sustained || repeated) return request
    if (!this.nudged && consecutive >= softAfter) {
      this.nudged = true
      return 'resume'
    }
    return 'wait'
  }
}

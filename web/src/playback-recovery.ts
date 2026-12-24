import { SwitchQueue } from './quality.ts'

type Check = (now: number, waking: boolean) => void
const backgroundGrace = 5_000
const checkInterval = 1_000

export class PlaybackRecovery {
  readonly requests = new SwitchQueue(2)
  private checks = new Set<Check>()

  register(check: Check) {
    this.checks.add(check)
    return () => { this.checks.delete(check) }
  }

  start() {
    let wasHidden = document.hidden
    let lastTick = Date.now()
    const check = (waking: boolean) => {
      const now = Date.now()
      const delayed = now - lastTick >= backgroundGrace
      lastTick = now
      if (!document.hidden && navigator.onLine) {
        for (const checkRoom of this.checks) checkRoom(now, waking || delayed)
      }
    }
    const onVisibility = () => {
      if (!document.hidden && wasHidden) check(true)
      wasHidden = document.hidden
    }
    const online = () => check(true)
    const pageShown = (event: PageTransitionEvent) => { if (event.persisted) check(true) }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', online)
    window.addEventListener('pageshow', pageShown)
    const timer = window.setInterval(() => check(false), checkInterval)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', online)
      window.removeEventListener('pageshow', pageShown)
    }
  }
}

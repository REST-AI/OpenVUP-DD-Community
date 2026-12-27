import { SwitchQueue } from './quality.ts'

type Check = (now: number, waking: boolean) => void
const backgroundGrace = 5_000
const checkInterval = 1_000

export class PlaybackRecovery {
  readonly requests = new SwitchQueue(2)
  private checks = new Map<Check, () => void>()

  register(check: Check, suspend: () => void) {
    this.checks.set(check, suspend)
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
        for (const checkRoom of this.checks.keys()) checkRoom(now, waking || delayed)
      }
    }
    const suspend = () => {
      for (const cancel of this.checks.values()) cancel()
    }
    const onVisibility = () => {
      if (document.hidden) suspend()
      else if (wasHidden) check(true)
      wasHidden = document.hidden
    }
    const online = () => check(true)
    const pageShown = (event: PageTransitionEvent) => { if (event.persisted) check(true) }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('offline', suspend)
    window.addEventListener('online', online)
    window.addEventListener('pageshow', pageShown)
    const timer = window.setInterval(() => check(false), checkInterval)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('offline', suspend)
      window.removeEventListener('online', online)
      window.removeEventListener('pageshow', pageShown)
    }
  }
}

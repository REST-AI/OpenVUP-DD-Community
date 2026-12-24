import { createEffect, onSettled } from 'solid-js'
import type { MediaSettings } from './use-media-settings.ts'
import type { MediaSession } from './use-media-session.ts'

export function useMediaDiagnostics(mediaSettings: MediaSettings, mediaSession: MediaSession) {
  const { diagnostics, setRenderPerf, audio, setRestrictedAudioCount } = mediaSettings
  const { mixer, recovery } = mediaSession

  onSettled(() => recovery.start())

  createEffect(
    () => diagnostics(),
    enabled => {
      if (!enabled) return
      let rafId = 0
      let last = performance.now()
      let frames = 0
      let sumMs = 0
      let jank = 0
      let windowStart = last
      const step = (now: number) => {
        const dt = now - last
        last = now
        frames++
        sumMs += dt
        if (dt > 34) jank++
        if (now - windowStart >= 1500) {
          setRenderPerf({ jankFrames: jank, avgFrameMs: Number((sumMs / Math.max(1, frames)).toFixed(1)) })
          frames = 0
          sumMs = 0
          jank = 0
          windowStart = now
        }
        rafId = requestAnimationFrame(step)
      }
      rafId = requestAnimationFrame(step)
      return () => cancelAnimationFrame(rafId)
    },
  )

  createEffect(
    () => audio(),
    enabled => {
      if (!enabled) {
        setRestrictedAudioCount(0)
        return
      }
      const timer = window.setInterval(() => {
        let restricted = 0
        for (const state of mixer.getChannelStates().values()) {
          if (state === 'cors-restricted' || state === 'fallback') restricted++
        }
        setRestrictedAudioCount(restricted)
      }, 1500)
      return () => window.clearInterval(timer)
    },
  )
}

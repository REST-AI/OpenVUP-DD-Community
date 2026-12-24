import { createEffect, createMemo } from 'solid-js'
import { backdropGradient, rgbToHsv, type RGB } from './ambient-color.ts'

function sampleDominantTint(ctx: CanvasRenderingContext2D, width: number, height: number): RGB | null {
  try {
    const { data } = ctx.getImageData(0, 0, width, height)
    let rSum = 0, gSum = 0, bSum = 0, weightSum = 0
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2]
      const [, s, v] = rgbToHsv(r, g, b)
      // Favor mid-bright saturated colors while avoiding pure black/white clipping
      const w = (0.25 + s * 1.8) * (v > 0.08 && v < 0.96 ? 1 : 0.2)
      rSum += r * w
      gSum += g * w
      bSum += b * w
      weightSum += w
    }
    if (weightSum < 1) return null
    return {
      r: Math.round(rSum / weightSum),
      g: Math.round(gSum / weightSum),
      b: Math.round(bSum / weightSum),
    }
  } catch {
    // Cross-origin tainted video frames cannot be read via getImageData.
    return null
  }
}

const fallbackTint: RGB = { r: 78, g: 110, b: 162 }

export function AmbientBackdrop(props: {
  activeRoomId: string | undefined
  light: boolean
  focused: boolean
}) {
  let layerA: HTMLCanvasElement | undefined
  let layerB: HTMLCanvasElement | undefined
  let container: HTMLDivElement | undefined
  let activeSlot: 'a' | 'b' = 'a'
  let scratch: HTMLCanvasElement | null = null

  const sampleKey = createMemo(
    () => ({ activeRoomId: props.activeRoomId, light: props.light }),
    { equals: (a, b) => a.activeRoomId === b.activeRoomId && a.light === b.light },
  )

  createEffect(sampleKey, ({ activeRoomId, light }) => {
    const host = container
    if (!host) return

    const sample = () => {
      if (document.hidden || document.querySelector('.wall[data-studio-motion]')) return
      const video = activeRoomId
        ? document.querySelector<HTMLVideoElement>(`[data-slot-id="${CSS.escape(activeRoomId)}"] video`)
        : document.querySelector<HTMLVideoElement>('.room-grid video')

      const w = 48
      const h = 27
      if (!scratch) {
        scratch = document.createElement('canvas')
        scratch.width = w
        scratch.height = h
      }
      const sctx = scratch.getContext('2d', { willReadFrequently: true })
      let tint = fallbackTint
      let hasFrame = false

      if (sctx && video && video.readyState >= 2 && video.videoWidth > 0) {
        try {
          sctx.drawImage(video, 0, 0, w, h)
          const sampled = sampleDominantTint(sctx, w, h)
          if (sampled) {
            tint = sampled
            hasFrame = true
          }
        } catch {
          // Ignore unreadable frames gracefully.
        }
      }

      const palette = backdropGradient(tint, light)
      host.style.setProperty('--ambient-top', palette.top)
      host.style.setProperty('--ambient-foot', palette.foot)
      host.style.setProperty('--ambient-glow', palette.glow)

      const nextSlot = activeSlot === 'a' ? 'b' : 'a'
      const target = nextSlot === 'a' ? layerA : layerB
      const prev = nextSlot === 'a' ? layerB : layerA
      if (target && prev) {
        const ctx = target.getContext('2d')
        if (ctx) {
          ctx.clearRect(0, 0, w, h)
          if (hasFrame && scratch) {
            ctx.drawImage(scratch, 0, 0, w, h)
          }
        }
        target.dataset.visible = hasFrame ? 'true' : 'false'
        prev.dataset.visible = 'false'
        activeSlot = nextSlot
      }
    }

    // Immediate sample + delayed retry for newly loading videos + calm 3.5s drift refresh
    sample()
    const settle = window.setTimeout(sample, 900)
    const interval = window.setInterval(sample, 3500)
    return () => {
      window.clearTimeout(settle)
      window.clearInterval(interval)
    }
  })

  return (
    <div
      ref={el => { container = el }}
      class={['ambient-backdrop', { 'is-focused': props.focused }]}
      aria-hidden="true"
    >
      <div class="ambient-gradient" />
      <canvas ref={el => { layerA = el }} class="ambient-wash" width={48} height={27} data-visible="false" />
      <canvas ref={el => { layerB = el }} class="ambient-wash" width={48} height={27} data-visible="false" />
      <div class="ambient-vignette" />
    </div>
  )
}

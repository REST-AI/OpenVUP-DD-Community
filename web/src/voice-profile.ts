export const voiceBandEdges = [75, 180, 350, 700, 1400, 2800, 5000] as const

export function estimatePitch(waveform: Float32Array, sampleRate: number) {
  const stride = Math.max(1, Math.round(sampleRate / 4000))
  const rate = sampleRate / stride
  const length = Math.min(Math.floor(rate * .06), Math.floor(waveform.length / stride))
  const lastLag = Math.ceil(rate / 72)
  const firstLag = Math.max(2, Math.floor(rate / 430))
  if (length < lastLag * 2) return undefined

  const samples = new Float32Array(length)
  const start = waveform.length - length * stride
  for (let i = 0; i < length; i++) {
    let sum = 0
    for (let j = 0; j < stride; j++) sum += waveform[start + i * stride + j]
    samples[i] = sum / stride
  }
  const differences = new Float32Array(lastLag + 1)
  let cumulative = 0
  for (let lag = 1; lag <= lastLag; lag++) {
    let difference = 0
    for (let i = 0; i < length - lastLag; i++) {
      const delta = samples[i] - samples[i + lag]
      difference += delta * delta
    }
    cumulative += difference
    differences[lag] = cumulative > 1e-8 ? difference * lag / cumulative : 1
  }
  // Use the first reliable period to avoid reporting a multiple of that period.
  for (let lag = firstLag; lag < lastLag; lag++) {
    const [before, current, after] = [differences[lag - 1], differences[lag], differences[lag + 1]]
    if (current >= .23 || current > before || current > after) continue
    const curvature = 2 * (before - 2 * current + after)
    const offset = curvature > 0 ? Math.max(-.5, Math.min(.5, (before - after) / curvature)) : 0
    return rate / (lag + offset)
  }
}

export function voiceSpectrum(decibels: Float32Array, hzPerBin: number) {
  const fractions = new Array<number>(voiceBandEdges.length - 1).fill(0)
  let total = 0
  for (let band = 0; band < fractions.length; band++) {
    const stop = Math.min(decibels.length, Math.ceil(voiceBandEdges[band + 1] / hzPerBin))
    for (let bin = Math.ceil(voiceBandEdges[band] / hzPerBin); bin < stop; bin++) {
      fractions[band] += 10 ** (decibels[bin] / 10)
    }
    total += fractions[band]
  }
  return total > 0 ? fractions.map(value => value / total) : undefined
}

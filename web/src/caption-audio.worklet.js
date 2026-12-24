// Captures mono 16 kHz signed 16-bit little-endian PCM in 200 ms frames (3200 samples = 6400 bytes)
// from an existing Mixer MediaElementAudioSourceNode branch. This node has no audio output.

const TARGET_RATE = 16000
const FRAME_SAMPLES = 3200 // 200 ms at 16 kHz
const FRAME_BYTES = FRAME_SAMPLES * 2
const MAX_IN_FLIGHT = 4

function createButterworthLowpass(inputRate, cutoffHz) {
  const fc = Math.min(cutoffHz, inputRate * 0.45)
  const w0 = (2 * Math.PI * fc) / inputRate
  const cos = Math.cos(w0)
  const sin = Math.sin(w0)
  const alpha = sin / (2 * Math.SQRT1_2)
  const a0 = 1 + alpha
  return {
    b0: ((1 - cos) * 0.5) / a0,
    b1: (1 - cos) / a0,
    b2: ((1 - cos) * 0.5) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
    z1: 0,
    z2: 0,
  }
}

function stepBiquad(state, x) {
  const y = state.b0 * x + state.z1
  state.z1 = state.b1 * x - state.a1 * y + state.z2
  state.z2 = state.b2 * x - state.a2 * y
  return y
}

class CaptionPcmTapProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const maxInFlight = options?.processorOptions?.maxInFlight
    this.maxInFlight = typeof maxInFlight === 'number' && maxInFlight >= 1 ? Math.floor(maxInFlight) : MAX_IN_FLIGHT
    this.ratio = sampleRate / TARGET_RATE
    this.needsFilter = sampleRate > TARGET_RATE + 1
    this.lpf1 = this.needsFilter ? createButterworthLowpass(sampleRate, 7200) : null
    this.lpf2 = this.needsFilter ? createButterworthLowpass(sampleRate, 7200) : null
    this.phase = 0
    this.prevSample = 0
    this.buffer = new ArrayBuffer(FRAME_BYTES)
    this.view = new DataView(this.buffer)
    this.offset = 0
    this.sumSquares = 0
    this.peak = 0
    this.inFlight = 0
    this.dropped = 0
    this.stopped = false

    this.port.onmessage = ({ data }) => {
      if (data === 'stop') {
        this.stopped = true
        this.port.close()
      } else if (data === 'ack') {
        if (this.inFlight > 0) this.inFlight--
      }
    }
  }

  emitSample(sample) {
    const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
    this.view.setInt16(this.offset * 2, int16, true)
    this.offset++
    this.sumSquares += clamped * clamped
    const abs = clamped < 0 ? -clamped : clamped
    if (abs > this.peak) this.peak = abs

    if (this.offset === FRAME_SAMPLES) {
      if (this.inFlight < this.maxInFlight) {
        this.inFlight++
        const buffer = this.buffer
        const rms = Math.sqrt(this.sumSquares / FRAME_SAMPLES)
        const peak = this.peak
        const dropped = this.dropped
        this.dropped = 0
        this.buffer = new ArrayBuffer(FRAME_BYTES)
        this.view = new DataView(this.buffer)
        this.port.postMessage({ buffer, rms, peak, dropped }, [buffer])
      } else {
        this.dropped++
      }
      this.offset = 0
      this.sumSquares = 0
      this.peak = 0
    }
  }

  process(inputs) {
    if (this.stopped) return false
    const input = inputs[0]
    if (!input || input.length === 0 || !input[0]) return true

    const channelCount = input.length
    const length = input[0].length
    const ch0 = input[0]
    const ch1 = channelCount > 1 ? input[1] : null

    for (let i = 0; i < length; i++) {
      let mono
      if (channelCount === 1) {
        mono = ch0[i]
      } else if (channelCount === 2 && ch1) {
        mono = (ch0[i] + ch1[i]) * 0.5
      } else {
        let sum = 0
        for (let c = 0; c < channelCount; c++) sum += input[c][i]
        mono = sum / channelCount
      }

      const filtered = this.needsFilter
        ? stepBiquad(this.lpf2, stepBiquad(this.lpf1, mono))
        : mono

      while (this.phase <= 0) {
        const t = 1 + this.phase
        const interpolated = this.prevSample + (filtered - this.prevSample) * t
        this.emitSample(interpolated)
        this.phase += this.ratio
      }

      this.prevSample = filtered
      this.phase -= 1
    }
    return true
  }
}

registerProcessor('dd-caption-pcm-tap', CaptionPcmTapProcessor)

import { conversationPans, levelingGain, type Side } from './focus-audio.ts'
import type { createSpeechDetector } from './speech.ts'
import { estimatePitch, voiceSpectrum } from './voice-profile.ts'

export type ManualPan = -1 | 0 | 1
export type AudioChannelState = 'idle' | 'webaudio' | 'fallback' | 'cors-restricted'
export type CaptionSourceState =
  | { status: 'ready'; source: MediaElementAudioSourceNode; context: AudioContext; heardSignal: boolean; corsSuspected: boolean }
  | { status: 'locked' }
  | { status: 'fallback' }
  | { status: 'paused' }
  | { status: 'inactive' }

export type PreGainSpeechSignal = {
  playing: boolean
  voiceActive: boolean
  audioLevel: number
  heardSignal: boolean
  corsSuspected: boolean
}

type Input = {
  media: HTMLVideoElement
  graph?: {
    source: MediaElementAudioSourceNode
    meter: AnalyserNode
    gain: GainNode
    panner: StereoPannerNode
    lastGain: number
    lastPan: number
  }
  detectorHandle?: number
  preGainDetectorHandle?: number
  voiceUntil: number
  preGainVoiceUntil: number
  preGainLevel: number
  soundingUntil: number
  signalLevel: number
  loudness?: number
  pitch?: number
  spectrum?: number[]
  nextProfileAt: number
  graphFailed?: boolean
  silentPolls: number
  heardSignal: boolean
}

export type AudioMix = {
  focus: string | undefined; secondary?: string; background: number
  conversations?: ReadonlyMap<string, string | undefined>; manualPans?: ReadonlyMap<string, ManualPan>
}
  | { selected: ReadonlyMap<string, number>; manualPans?: ReadonlyMap<string, ManualPan> }

export class Mixer {
  private inputs = new Map<string, Input>()
  private context?: AudioContext
  private destination?: DynamicsCompressorNode
  private output?: AnalyserNode
  private waveform?: Float32Array<ArrayBuffer>
  private frequencies?: Float32Array<ArrayBuffer>
  private detector?: Awaited<ReturnType<typeof createSpeechDetector>>
  private detectorLoading?: Promise<unknown>
  private analysisTimer?: number
  private pans = new Map<string, Side>()
  private routeKey?: string
  private profileCursor = 0
  private enabled = false
  private routing: AudioMix = { focus: undefined, background: 0 }
  private master = 1
  private muted = new Set<string>()
  private captureRooms = new Set<string>()

  register(id: string, media: HTMLVideoElement) {
    const input: Input = {
      media,
      voiceUntil: 0,
      preGainVoiceUntil: 0,
      preGainLevel: 0,
      soundingUntil: 0,
      signalLevel: 0,
      nextProfileAt: 0,
      silentPolls: 0,
      heardSignal: false,
    }
    this.inputs.set(id, input)
    this.apply()
    return () => {
      const entry = this.inputs.get(id)
      if (entry?.media !== media) return
      entry.graph?.source.disconnect()
      entry.graph?.meter.disconnect()
      entry.graph?.gain.disconnect()
      entry.graph?.panner.disconnect()
      this.clearVoice(entry)
      this.clearPreGainVoice(entry)
      this.inputs.delete(id)
      this.apply()
    }
  }

  async unlock() {
    if (!this.context) {
      const Audio = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (Audio) {
        try {
          // Give WebView2 more output buffering headroom under game load.
          // Keep the same context across focus changes to avoid cutting audio.
          const windowsDesktop = window.openvupDDDesktopAccount && /Windows/i.test(window.navigator.userAgent)
          this.context = windowsDesktop ? new Audio({ latencyHint: 'playback' }) : new Audio()
          this.destination = this.context.createDynamicsCompressor()
          this.output = this.context.createAnalyser()
          this.output.fftSize = 256
          this.destination.connect(this.output).connect(this.context.destination)
          this.waveform = new Float32Array(2 ** Math.ceil(Math.log2(this.context.sampleRate * .06)))
          this.frequencies = new Float32Array(this.waveform.length / 2)
        } catch {
          this.context = undefined
          this.destination = undefined
          this.output = undefined
        }
      }
    }
    await this.context?.resume()
    this.syncAnalysis()
    this.apply()
  }

  setCaptureRooms(rooms: ReadonlySet<string>, options?: { suspend?: boolean }) {
    this.captureRooms = new Set(rooms)
    this.syncAnalysis()
    this.apply()
    if (options?.suspend && !this.enabled && this.captureRooms.size === 0 && this.context?.state === 'running') {
      void this.context.suspend().catch(() => {})
    }
  }

  captionSource(id: string): CaptionSourceState {
    const entry = this.inputs.get(id)
    if (!entry) return { status: 'inactive' }
    if (entry.graphFailed) return { status: 'fallback' }
    if (!this.context || this.context.state !== 'running') return { status: 'locked' }
    if (entry.media.paused || entry.media.ended || entry.media.readyState < 2) return { status: 'paused' }
    if (!entry.graph) {
      if (this.captureRooms.has(id)) this.apply()
      if (entry.graphFailed) return { status: 'fallback' }
      if (!entry.graph) return { status: 'inactive' }
    }
    const corsSuspected = !entry.heardSignal && entry.silentPolls >= 35 && entry.media.readyState >= 3
    return {
      status: 'ready',
      source: entry.graph.source,
      context: this.context,
      heardSignal: entry.heardSignal,
      corsSuspected,
    }
  }

  getPreGainSpeechActivity(): Map<string, PreGainSpeechSignal> {
    const now = this.context?.currentTime ?? 0
    const running = this.context?.state === 'running'
    const result = new Map<string, PreGainSpeechSignal>()
    for (const [id, entry] of this.inputs) {
      const playing = !entry.media.paused && !entry.media.ended && entry.media.readyState >= 2
      const corsSuspected = running && !entry.heardSignal && entry.silentPolls >= 35 && playing && entry.media.readyState >= 3
      result.set(id, {
        playing,
        voiceActive: running && playing && entry.preGainVoiceUntil > now,
        audioLevel: running && playing ? entry.preGainLevel : 0,
        heardSignal: entry.heardSignal,
        corsSuspected,
      })
    }
    return result
  }

  mix(routing: AudioMix, master: number, muted: Set<string>, enabled: boolean) {
    this.routing = routing
    this.master = master
    this.muted = muted
    this.enabled = enabled
    this.syncAnalysis()
    this.apply()
  }

  level(samples: Uint8Array<ArrayBuffer>) {
    const meter = this.output
    if (!meter || !this.enabled) return 0
    meter.getByteTimeDomainData(samples)
    const meanSquare = samples.reduce((sum, sample) => sum + ((sample - 128) / 128) ** 2, 0) / samples.length
    return Math.min(1, 3.5 * Math.sqrt(meanSquare))
  }

  getVoiceActivity(): Map<string, boolean> {
    const now = this.context?.currentTime ?? 0
    const result = new Map<string, boolean>()
    for (const [id, entry] of this.inputs) {
      result.set(id, this.enabled && entry.voiceUntil > now)
    }
    return result
  }

  roomSoundActivity(id: string): { active: boolean; level: number } {
    if (!this.enabled || this.muted.has(id)) return { active: false, level: 0 }
    const entry = this.inputs.get(id)
    if (!entry || entry.media.paused || entry.media.ended || entry.media.readyState < 2) {
      return { active: false, level: 0 }
    }
    const now = this.context?.currentTime ?? 0
    if (entry.graph && this.context && entry.heardSignal) {
      const active = entry.soundingUntil > now
      return { active, level: active ? Math.max(0.15, entry.signalLevel) : 0 }
    }
    if (entry.graphFailed || !this.context || entry.silentPolls >= 35) {
      return { active: true, level: 0.45 }
    }
    return { active: false, level: 0 }
  }

  songSource(id: string) {
    const input = this.inputs.get(id)
    if (this.enabled && this.context?.state === 'running' && !this.muted.has(id)
      && input && !input.media.paused && !input.media.ended && input.media.readyState >= 2) return input.graph?.source
  }

  getChannelStates(): Map<string, AudioChannelState> {
    const result = new Map<string, AudioChannelState>()
    for (const [id, entry] of this.inputs) {
      if (!this.enabled) {
        result.set(id, 'idle')
      } else if (entry.graphFailed || !this.context) {
        result.set(id, 'fallback')
      } else if (!entry.heardSignal && entry.silentPolls >= 35 && !entry.media.paused && entry.media.readyState >= 3) {
        result.set(id, 'cors-restricted')
      } else if (entry.graph) {
        result.set(id, 'webaudio')
      } else {
        result.set(id, 'idle')
      }
    }
    return result
  }

  private syncAnalysis() {
    const needsAnalysis = (this.enabled || this.captureRooms.size > 0) && Boolean(this.context)
    if (needsAnalysis) {
      const needsDetector = (this.enabled && 'focus' in this.routing) || this.captureRooms.size > 0
      if (needsDetector) {
        this.detectorLoading ??= import('./speech.ts').then(module => module.createSpeechDetector()).then(detector => {
          this.detector = detector
        }).catch(() => undefined)
      }
      if (!this.enabled || !('focus' in this.routing)) {
        this.pans.clear()
        this.routeKey = undefined
        for (const entry of this.inputs.values()) {
          this.clearVoice(entry)
          if (!this.enabled) {
            entry.soundingUntil = 0
            entry.signalLevel = 0
          }
        }
      }
      if (this.captureRooms.size === 0) {
        for (const entry of this.inputs.values()) {
          this.clearPreGainVoice(entry)
          entry.preGainLevel = 0
        }
      }
      this.analysisTimer ??= window.setInterval(() => this.analyse(), 60)
    } else if (this.analysisTimer !== undefined) {
      window.clearInterval(this.analysisTimer)
      this.analysisTimer = undefined
      this.pans.clear()
      this.routeKey = undefined
      for (const entry of this.inputs.values()) {
        this.clearVoice(entry)
        this.clearPreGainVoice(entry)
        entry.preGainLevel = 0
        entry.soundingUntil = 0
        entry.signalLevel = 0
      }
    }
  }

  private clearVoice(entry: Input) {
    if (entry.detectorHandle) this.detector?.close(entry.detectorHandle)
    entry.detectorHandle = undefined
    entry.voiceUntil = 0
    if (entry.media.dataset.voice !== undefined) delete entry.media.dataset.voice
  }

  private clearPreGainVoice(entry: Input) {
    if (entry.preGainDetectorHandle) this.detector?.close(entry.preGainDetectorHandle)
    entry.preGainDetectorHandle = undefined
    entry.preGainVoiceUntil = 0
  }

  private analyse() {
    const context = this.context
    const samples = this.waveform
    const routing = this.routing
    if (!context || context.state !== 'running' || !samples) return
    const now = context.currentTime
    const start = Math.max(0, samples.length - Math.round(context.sampleRate * .06))
    const isFocusMode = 'focus' in routing
    const entries = [...this.inputs]
    const offset = this.profileCursor % Math.max(1, entries.length)
    this.profileCursor = offset + 2
    let profileBudget = 2
    for (let index = 0; index < entries.length; index++) {
      const [id, entry] = entries[(index + offset) % entries.length]
      const playbackActive = this.enabled && Boolean(entry.graph) && !entry.media.paused && !this.muted.has(id)
        && (isFocusMode ? (routing.background > 0 || id === routing.focus || id === routing.secondary) : Boolean(routing.selected.get(id)))
      const captionActive = this.captureRooms.has(id) && Boolean(entry.graph)
        && !entry.media.paused && !entry.media.ended && entry.media.readyState >= 2

      if (!playbackActive) {
        this.clearVoice(entry)
        entry.soundingUntil = 0
        entry.signalLevel = 0
      }
      if (!captionActive) {
        this.clearPreGainVoice(entry)
        entry.preGainLevel = 0
      }
      if (!playbackActive && !captionActive) continue

      entry.graph!.meter.getFloatTimeDomainData(samples)
      let sum = 0
      for (let i = start; i < samples.length; i++) sum += samples[i] * samples[i]
      const rms = Math.sqrt(sum / (samples.length - start))
      if (rms > 1e-6) {
        entry.heardSignal = true
        entry.silentPolls = 0
      } else if (!entry.media.paused && entry.media.readyState >= 3 && !entry.media.muted) {
        entry.silentPolls = Math.min(100, entry.silentPolls + 1)
      }
      const normalized = Math.min(1, rms * 18)

      if (captionActive) {
        entry.preGainLevel = normalized > entry.preGainLevel ? normalized : entry.preGainLevel * 0.72
        if (this.detector) {
          entry.preGainDetectorHandle ??= this.detector.open()
          const detected = entry.preGainDetectorHandle && this.detector.sample(
            entry.preGainDetectorHandle, samples, context.sampleRate, Math.max(1, levelingGain(rms)),
          ) && rms > .0015
          if (detected) {
            entry.preGainVoiceUntil = now + .45
          }
        }
      }

      if (!playbackActive) continue

      entry.signalLevel = normalized > entry.signalLevel ? normalized : entry.signalLevel * 0.72
      if (rms > .002) {
        entry.soundingUntil = now + .35
      }
      if (!isFocusMode) continue
      if (this.detector) {
        entry.detectorHandle ??= this.detector.open()
        const detected = entry.detectorHandle && this.detector.sample(
          entry.detectorHandle, samples, context.sampleRate, Math.max(1, levelingGain(rms)),
        ) && rms > .0015
        if (detected) {
          entry.voiceUntil = now + .38
          if (profileBudget > 0 && entry.nextProfileAt <= now && routing.background > 0) {
            this.profile(entry, samples, context.sampleRate, now)
            profileBudget--
          }
        }
        const voice = String(entry.voiceUntil > now)
        if (entry.media.dataset.voice !== voice) entry.media.dataset.voice = voice
      }
      if (rms > .0015 && (id === routing.focus || id === routing.secondary || entry.voiceUntil > now)) {
        const previous = entry.loudness ?? rms
        const rate = rms > previous ? .18 : .045
        entry.loudness = previous + (rms - previous) * rate
      }
    }
    if (this.enabled && isFocusMode) this.apply()
  }

  private profile(entry: Input, samples: Float32Array, sampleRate: number, now: number) {
    const meter = entry.graph?.meter
    const frequencies = this.frequencies
    if (!meter || !frequencies) return
    const pitch = estimatePitch(samples, sampleRate)
    if (pitch !== undefined) {
      const previous = entry.pitch ?? pitch
      entry.pitch = previous * Math.max(.74, Math.min(1.35, pitch / previous)) ** .24
      entry.media.dataset.pitch = entry.pitch.toFixed(0)
    }
    meter.getFloatFrequencyData(frequencies)
    const spectrum = voiceSpectrum(frequencies, sampleRate / meter.fftSize)
    if (spectrum) entry.spectrum = entry.spectrum?.map((previous, band) => previous * .75 + spectrum[band] * .25) ?? spectrum
    entry.nextProfileAt = now + .45
    this.routeKey = undefined
  }

  private apply() {
    const routing = this.routing
    const context = this.context
    const now = context?.currentTime ?? 0
    const active = [...this.inputs].filter(([id, entry]) => !this.muted.has(id)
      && ('selected' in routing ? routing.selected.has(id) : !entry.media.paused && entry.voiceUntil > now))
    const normalization = Math.sqrt(Math.max(1, active.length))
    if ('focus' in routing && routing.background > 0 && this.enabled) {
      const background = active.filter(([id]) => routing.conversations?.has(id)).map(([id, { pitch, spectrum }]) =>
        ({ id, group: routing.conversations?.get(id), pitch, spectrum }),
      )
      const routeKey = JSON.stringify(background.map(({ id, group }) => [id, group, routing.manualPans?.get(id)]))
      if (this.routeKey !== routeKey) {
        this.pans = conversationPans(background, this.pans, routing.manualPans)
        this.routeKey = routeKey
      }
    } else {
      this.pans.clear()
      this.routeKey = undefined
    }
    const foregroundTalking = 'focus' in routing && this.master > 0
      && active.some(([id]) => id === routing.focus || id === routing.secondary)
    for (const [id, entry] of this.inputs) {
      const needsGraph = this.enabled || this.captureRooms.has(id)
      if (needsGraph && context && this.destination && this.waveform && !entry.graph && !entry.graphFailed) {
        try {
          const meter = context.createAnalyser()
          meter.fftSize = this.waveform.length
          meter.smoothingTimeConstant = 0
          const gain = context.createGain()
          const panner = context.createStereoPanner()
          const source = context.createMediaElementSource(entry.media)
          gain.gain.value = 0
          source.connect(meter).connect(gain).connect(panner).connect(this.destination)
          entry.graph = { source, meter, gain, panner, lastGain: 0, lastPan: 0 }
        } catch {
          entry.graphFailed = true
          // Hosts that cannot route media into Web Audio still get per-element volume.
        }
      }
      const backgroundSide = this.pans.get(id)
      const pan = 'selected' in routing ? routing.manualPans?.get(id) ?? 0 : backgroundSide ?? 0
      const weight = 'selected' in routing ? (routing.selected.get(id) ?? 0) / normalization
        : levelingGain(entry.loudness) * (id === routing.focus ? 1
          : id === routing.secondary ? .5 : backgroundSide ? routing.background * (foregroundTalking ? .5 : 1) : 0)
      const value = !this.enabled || this.muted.has(id) ? 0 : this.master * weight
      const graph = entry.graph
      if (graph && context) {
        if (value === 0 && !this.enabled) {
          if (graph.lastGain !== 0) {
            graph.gain.gain.setTargetAtTime(0, now, .02)
            graph.lastGain = 0
          }
        } else if (Math.abs(value - graph.lastGain) >= .001) {
          graph.gain.gain.setTargetAtTime(value, now, .055)
          graph.lastGain = value
        }
        if (pan !== graph.lastPan) {
          graph.panner.pan.setTargetAtTime(pan, now, .055)
          graph.lastPan = pan
        }
        const shouldKeepUnmuted = this.enabled || (this.captureRooms.has(id) && context.state === 'running')
        if (entry.media.volume !== 1) entry.media.volume = 1
        if (entry.media.muted === shouldKeepUnmuted) entry.media.muted = !shouldKeepUnmuted
      } else {
        entry.media.volume = Math.min(1, value)
        entry.media.muted = value === 0
      }
      const gain = value.toFixed(3)
      if (entry.media.dataset.gain !== gain) entry.media.dataset.gain = gain
      if (entry.media.dataset.pan !== String(pan)) entry.media.dataset.pan = String(pan)
    }
  }
}

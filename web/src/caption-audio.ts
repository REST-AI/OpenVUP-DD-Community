import workletUrl from './caption-audio.worklet.js?url&no-inline'

export const CAPTION_PCM_SAMPLE_RATE = 16_000
export const CAPTION_PCM_FRAME_MS = 200
export const CAPTION_PCM_FRAME_SAMPLES = (CAPTION_PCM_SAMPLE_RATE * CAPTION_PCM_FRAME_MS) / 1000
export const CAPTION_PCM_FRAME_BYTES = CAPTION_PCM_FRAME_SAMPLES * 2

export type CaptionPcmFrame = {
  buffer: ArrayBuffer
  rms: number
  peak: number
  dropped: number
}

export type CaptionAudioTapOptions = {
  speechBandFilter: boolean
  onFrame: (frame: CaptionPcmFrame) => void
  onError: (message: string) => void
}

export type CaptionAudioTap = {
  setSpeechBandFilter: (enabled: boolean) => void
  dispose: () => void
}

const workletModules = new WeakMap<BaseAudioContext, Promise<void>>()

function loadCaptionWorklet(context: BaseAudioContext): Promise<void> {
  let pending = workletModules.get(context)
  if (!pending) {
    if (!context.audioWorklet) {
      return Promise.reject(new Error('当前浏览器不支持 AudioWorklet 音频采集。'))
    }
    pending = context.audioWorklet.addModule(workletUrl)
    workletModules.set(context, pending)
    pending.catch(() => {
      if (workletModules.get(context) === pending) workletModules.delete(context)
    })
  }
  return pending
}

/**
 * Attaches an independent pre-gain PCM tap to an existing Mixer
 * MediaElementAudioSourceNode. Never touches the listening GainNode/destination
 * path. Optional speech-band preprocessing applies modest bandpass + gentle
 * dynamics leveling to this branch only (not source separation).
 */
export function attachCaptionAudioTap(
  source: MediaElementAudioSourceNode,
  options: CaptionAudioTapOptions,
): CaptionAudioTap {
  const context = source.context
  let disposed = false
  let speechBandEnabled = options.speechBandFilter
  let workletNode: AudioWorkletNode | null = null
  let connectedTarget: AudioNode | null = null
  let filterChain: AudioNode[] = []

  function disconnectBranch() {
    if (connectedTarget) {
      try { source.disconnect(connectedTarget) } catch { /* Mixer may have disconnected source already. */ }
      connectedTarget = null
    }
    for (const node of filterChain) {
      try { node.disconnect() } catch { /* ignore */ }
    }
    filterChain = []
  }

  function wireBranch() {
    if (disposed || !workletNode) return
    disconnectBranch()
    try {
      if (!speechBandEnabled) {
        source.connect(workletNode)
        connectedTarget = workletNode
        return
      }
      // Modest speech-band preprocessing (120 Hz HPF -> 4200 Hz LPF -> 2.2 kHz presence -> gentle compressor).
      const highpass = context.createBiquadFilter()
      highpass.type = 'highpass'
      highpass.frequency.value = 120
      highpass.Q.value = Math.SQRT1_2

      const lowpass = context.createBiquadFilter()
      lowpass.type = 'lowpass'
      lowpass.frequency.value = 4200
      lowpass.Q.value = Math.SQRT1_2

      const presence = context.createBiquadFilter()
      presence.type = 'peaking'
      presence.frequency.value = 2200
      presence.Q.value = 0.9
      presence.gain.value = 3

      const leveler = context.createDynamicsCompressor()
      leveler.threshold.value = -28
      leveler.knee.value = 18
      leveler.ratio.value = 3
      leveler.attack.value = 0.005
      leveler.release.value = 0.12

      filterChain = [highpass, lowpass, presence, leveler]
      source.connect(highpass)
      highpass.connect(lowpass)
      lowpass.connect(presence)
      presence.connect(leveler)
      leveler.connect(workletNode)
      connectedTarget = highpass
    } catch {
      disconnectBranch()
      if (!disposed) options.onError('无法连接字幕音频采集分支。')
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    disconnectBranch()
    if (workletNode) {
      workletNode.port.onmessage = null
      try { workletNode.port.postMessage('stop') } catch { /* ignore */ }
      try { workletNode.port.close() } catch { /* ignore */ }
      try { workletNode.disconnect() } catch { /* ignore */ }
      workletNode = null
    }
  }

  void loadCaptionWorklet(context).then(() => {
    if (disposed) return
    const node = new AudioWorkletNode(context, 'dd-caption-pcm-tap', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { maxInFlight: 4 },
    })
    node.onprocessorerror = () => {
      if (disposed) return
      dispose()
      options.onError('音频采集处理器异常中断。')
    }
    node.port.onmessage = (event: MessageEvent<CaptionPcmFrame>) => {
      if (disposed) return
      node.port.postMessage('ack')
      const data = event.data
      if (data && data.buffer instanceof ArrayBuffer) {
        options.onFrame(data)
      }
    }
    workletNode = node
    wireBranch()
  }).catch(() => {
    if (disposed) return
    dispose()
    options.onError('无法初始化字幕音频采集模块。')
  })

  return {
    setSpeechBandFilter(enabled: boolean) {
      if (disposed || speechBandEnabled === enabled) return
      speechBandEnabled = enabled
      wireBranch()
    },
    dispose,
  }
}

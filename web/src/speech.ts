import initialize from '@echogarden/fvad-wasm'
import wasmUrl from '@echogarden/fvad-wasm/fvad.wasm?url'

const voiceRate = 16_000
const frameLength = 480

export async function createSpeechDetector() {
  const wasm = await initialize({ locateFile: () => wasmUrl })
  const address = wasm._malloc(frameLength * 2)
  if (!address) throw new Error('Unable to allocate the speech analysis frame')

  return {
    open() {
      const handle = wasm._fvad_new()
      if (handle) {
        wasm._fvad_set_sample_rate(handle, voiceRate)
        wasm._fvad_set_mode(handle, 2)
      }
      return handle
    },
    close(handle: number) { wasm._fvad_free(handle) },
    sample(handle: number, waveform: Float32Array, inputRate: number, boost: number) {
      // WebRTC VAD takes 30 ms mono PCM frames. Average input samples before downsampling.
      const step = inputRate / voiceRate
      const frameSize = frameLength * step
      const pcm = wasm.HEAP16.subarray(address >> 1, (address >> 1) + frameLength)
      let voiced = false
      for (let frame = 2; frame >= 1; frame--) {
        const offset = Math.max(0, Math.round(waveform.length - frame * frameSize))
        let start = offset
        for (let i = 0; i < frameLength; i++) {
          const end = Math.min(waveform.length, Math.max(start + 1, offset + Math.round((i + 1) * step)))
          let sum = 0
          for (let j = start; j < end; j++) sum += waveform[j]
          pcm[i] = Math.max(-32768, Math.min(32767, sum * boost * 32768 / Math.max(1, end - start)))
          start = end
        }
        const detected = wasm._fvad_process(handle, address, frameLength) === 1
        voiced ||= detected
      }
      return voiced
    },
  }
}

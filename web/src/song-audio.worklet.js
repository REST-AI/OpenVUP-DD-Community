// The mixer supplies mono PCM from one existing media element. This node has no audio output.
class SongAudioWindow extends AudioWorkletProcessor {
  constructor() {
    super()
    this.length = Math.round(sampleRate * .975)
    this.samples = new Float32Array(this.length)
    this.offset = 0
    this.stopped = false
    this.pending = false
    this.port.onmessage = ({ data }) => {
      if (data === 'stop') { this.stopped = true; this.port.close() }
      else this.pending = false
    }
  }

  process(inputs) {
    if (this.stopped) return false
    const channel = inputs[0]?.[0]
    if (!channel) { this.offset = 0; return true }
    let cursor = 0
    while (cursor < channel.length) {
      const count = Math.min(channel.length - cursor, this.length - this.offset)
      this.samples.set(channel.subarray(cursor, cursor + count), this.offset)
      this.offset += count
      cursor += count
      if (this.offset === this.length) {
        if (!this.pending) {
          this.pending = true
          this.port.postMessage(this.samples, [this.samples.buffer])
          this.samples = new Float32Array(this.length)
        }
        this.offset = 0
      }
    }
    return true
  }
}
registerProcessor('dd-song-audio-window', SongAudioWindow)

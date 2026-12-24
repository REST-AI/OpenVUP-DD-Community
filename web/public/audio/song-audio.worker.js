// Classic worker for MediaPipe's importScripts-based WASM loader. All four assets are same-origin.
let classifier
const voices = ['Singing', 'Choir', 'Yodeling', 'Child singing', 'Synthetic singing', 'Rapping', 'Humming', 'Vocal music']
self.onmessage = async ({ data }) => {
  try {
    if (data.assets) {
      const { bundle, loader, wasm, model } = data.assets
      const { AudioClassifier } = await import(bundle)
      classifier = await AudioClassifier.createFromOptions({ wasmLoaderPath: loader, wasmBinaryPath: wasm }, {
        baseOptions: { modelAssetPath: model }, categoryAllowlist: [...voices, 'Speech', 'Music'],
      })
      self.postMessage({ ready: true })
      return
    }
    const samples = data.samples
    if (!classifier || !samples?.length) return
    let power = 0
    for (let i = 0; i < samples.length; i++) power += samples[i] * samples[i]
    const scores = { speech: 0, music: 0, singing: 0 }
    if (power / samples.length > 1e-7) {
      const result = classifier.classify(samples, data.rate)
      for (const category of result[0]?.classifications[0]?.categories ?? []) {
        if (category.categoryName === 'Speech') scores.speech = category.score
        else if (category.categoryName === 'Music') scores.music = category.score
        else if (voices.includes(category.categoryName)) scores.singing = Math.max(scores.singing, category.score)
      }
    }
    const message = data.id !== undefined ? { id: data.id, scores } : { scores }
    self.postMessage(message)
  } catch {
    self.postMessage({ unavailable: true })
  }
}

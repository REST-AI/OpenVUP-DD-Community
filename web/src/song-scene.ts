// YAMNet's quantized singing scores are often small for vocals mixed with instruments.
// Across ~1 s windows, require repeated vocal evidence and let speech veto weak cues.
export type AudioScores = { singing: number; music: number; speech: number }

export class SongSceneWindow {
  private votes: number[] = []
  private active = false

  observe({ singing, music, speech }: AudioScores) {
    const strong = singing >= .10 && singing > speech
    const vocal = singing >= .06 && singing >= speech * .4
    const accompanied = music >= .30 && singing >= .011 && singing >= speech * .5
    this.votes.push(strong ? 2 : Number(vocal || accompanied))
    if (this.votes.length > 6) this.votes.shift()
    const total = this.votes.reduce((sum, score) => sum + score, 0)
    if (total >= 3) this.active = true
    else if (!total) this.active = false
    return this.active
  }
}

// A full second without callbacks can be normal. Discard evidence across long media stalls.
export const maxSongSampleGapMs = 3500

import { SongSceneWindow, type AudioScores } from './song-scene.ts'

export type CaptionAudioSceneKind = 'none' | 'music' | 'singing'

export type RoomAudioSceneState = {
  kind: CaptionAudioSceneKind
  /** True only after sustained, distinct high-confidence music with negligible speech/singing confidence. */
  musicOnlyConfirmed: boolean
  /** True when YAMNet speech confidence indicates simultaneous speech alongside music. */
  speechCoPresent: boolean
  lastScores?: AudioScores
  updatedAt: number
}

export const EMPTY_AUDIO_SCENE: RoomAudioSceneState = Object.freeze({
  kind: 'none',
  musicOnlyConfirmed: false,
  speechCoPresent: false,
  updatedAt: 0,
})

const MUSIC_ENTER_SCORE = 0.32
const MUSIC_WITH_VOCAL_SCORE = 0.22
const MUSIC_WITH_VOCAL_SINGING_MIN = 0.06
const MUSIC_WINDOW_SIZE = 5
const MUSIC_ENTER_RECENT_WINDOW = 3
const MUSIC_ENTER_HITS = 2
const MUSIC_EXIT_STREAK = 3

// Conservative thresholds for music-only suppression so ambiguous speech is never suppressed.
const MUSIC_ONLY_MIN_MUSIC = 0.55
const MUSIC_ONLY_MAX_SPEECH = 0.08
const MUSIC_ONLY_MAX_SINGING = 0.05
const MUSIC_ONLY_CONFIRM_STREAK = 3
const SPEECH_COPRESENT_THRESHOLD = 0.15

/**
 * Per-room audio scene tracker driven by local YAMNet AudioScores (~1 s windows).
 * - Separates background music from singing (reusing SongSceneWindow vocal evidence).
 * - Applies hysteresis against single-frame flicker.
 * - Confirms instrumental music-only only after sustained high music + near-zero speech,
 *   and drops music-only confirmation immediately on the first sign of speech or singing.
 */
export class CaptionAudioSceneTracker {
  private songWindow = new SongSceneWindow()
  private recentMusicHits: boolean[] = []
  private musicActive = false
  private musicOffStreak = 0
  private musicOnlyStreak = 0
  private musicOnlyConfirmed = false
  private state: RoomAudioSceneState = EMPTY_AUDIO_SCENE

  getState(): RoomAudioSceneState {
    return this.state
  }

  observe(scores: AudioScores, now = Date.now()): RoomAudioSceneState {
    const singingActive = this.songWindow.observe(scores)

    const isMusicFrame =
      singingActive
      || scores.music >= MUSIC_ENTER_SCORE
      || (scores.music >= MUSIC_WITH_VOCAL_SCORE && scores.singing >= MUSIC_WITH_VOCAL_SINGING_MIN)

    this.recentMusicHits.push(isMusicFrame)
    if (this.recentMusicHits.length > MUSIC_WINDOW_SIZE) {
      this.recentMusicHits.shift()
    }

    if (!this.musicActive) {
      const tailStart = Math.max(0, this.recentMusicHits.length - MUSIC_ENTER_RECENT_WINDOW)
      let hits = 0
      for (let i = tailStart; i < this.recentMusicHits.length; i++) {
        if (this.recentMusicHits[i]) hits++
      }
      if (singingActive || hits >= MUSIC_ENTER_HITS) {
        this.musicActive = true
        this.musicOffStreak = 0
      }
    } else if (isMusicFrame) {
      this.musicOffStreak = 0
    } else {
      this.musicOffStreak++
      if (!singingActive && this.musicOffStreak >= MUSIC_EXIT_STREAK) {
        this.musicActive = false
      }
    }

    const strictlyMusicOnly =
      !singingActive
      && scores.music >= MUSIC_ONLY_MIN_MUSIC
      && scores.speech < MUSIC_ONLY_MAX_SPEECH
      && scores.singing < MUSIC_ONLY_MAX_SINGING

    if (strictlyMusicOnly) {
      this.musicOnlyStreak++
      if (this.musicOnlyStreak >= MUSIC_ONLY_CONFIRM_STREAK) {
        this.musicOnlyConfirmed = true
      }
    } else {
      // Immediate 0-frame release on any speech, singing, or uncertain audio.
      this.musicOnlyStreak = 0
      this.musicOnlyConfirmed = false
    }

    const kind: CaptionAudioSceneKind = singingActive
      ? 'singing'
      : this.musicActive
        ? 'music'
        : 'none'

    const speechCoPresent = scores.speech >= SPEECH_COPRESENT_THRESHOLD

    this.state = {
      kind,
      musicOnlyConfirmed: kind === 'music' && this.musicOnlyConfirmed,
      speechCoPresent,
      lastScores: {
        music: scores.music,
        singing: scores.singing,
        speech: scores.speech,
      },
      updatedAt: now,
    }
    return this.state
  }

  reset(): RoomAudioSceneState {
    this.songWindow = new SongSceneWindow()
    this.recentMusicHits = []
    this.musicActive = false
    this.musicOffStreak = 0
    this.musicOnlyStreak = 0
    this.musicOnlyConfirmed = false
    this.state = EMPTY_AUDIO_SCENE
    return this.state
  }
}

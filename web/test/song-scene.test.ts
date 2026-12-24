import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SongSceneWindow } from '../src/song-scene.ts'

test('isolated pitched sounds, speech over music and backing tracks alone stay in the normal scene', () => {
  const scene = new SongSceneWindow()
  for (let n = 0; n < 12; n++) assert.equal(scene.observe({ singing: .006, music: .96, speech: .01 }), false)
  for (let n = 0; n < 12; n++) assert.equal(scene.observe({ singing: .09, music: .56, speech: .91 }), false)
  assert.equal(scene.observe({ singing: .36, music: .56, speech: .01 }), false)
})

test('repeated vocal evidence enters the song scene, tolerates pauses, and clears after six quiet windows', () => {
  const scene = new SongSceneWindow()
  const singing = { singing: .04, music: .65, speech: .03 }
  const quiet = { singing: 0, music: 0, speech: 0 }
  assert.equal(scene.observe(singing), false)
  assert.equal(scene.observe(singing), false)
  assert.equal(scene.observe(quiet), false)
  assert.equal(scene.observe(singing), true)
  for (let i = 0; i < 5; i++) assert.equal(scene.observe(quiet), true)
  assert.equal(scene.observe(quiet), false)
})

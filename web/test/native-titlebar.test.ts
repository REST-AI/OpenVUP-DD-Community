import assert from 'node:assert/strict'
import test from 'node:test'
import { captionAction } from '../src/native-titlebar.ts'

test('caption gestures only accept a single primary button and respect handled events', () => {
  const left = { button: 0, buttons: 1, detail: 1, defaultPrevented: false }
  assert.equal(captionAction(left), 'drag')
  assert.equal(captionAction({ ...left, detail: 2 }), 'toggleMaximize')
  for (const patch of [{ button: 1 }, { button: 2 }, { buttons: 0 }, { buttons: 3 }, { defaultPrevented: true }]) {
    assert.equal(captionAction({ ...left, ...patch }), undefined)
  }
})

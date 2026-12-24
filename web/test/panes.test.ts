import test from 'node:test'
import assert from 'node:assert/strict'
import { focusTargets, paneRects, previewStep, resolveDualOrientation, resolveRailLayout, stageRects, swapPositions, togglePinnedRoom, toggleSelection } from '../src/panes.ts'

const ids = Array.from({ length: 16 }, (_, index) => 'r' + index)

test('16 unpinned rooms occupy equal quarters on both axes', () => {
  const rectangles = paneRects(16, ids)
  assert.equal(rectangles.size, 16)
  for (const rect of rectangles.values()) assert.deepEqual([rect.width, rect.height], [.25, .25])
  assert.deepEqual(rectangles.get('r15'), { x: .75, y: .75, width: .25, height: .25 })
})

test('the stage gives one room its full area or splits two rooms at the supplied height', () => {
  const single = stageRects(['r7'], .5)
  const main = single.get('r7')!
  assert.equal(main.width * main.height, 1)
  const pair = stageRects(['r2', 'r11'], .6)
  assert.equal(pair.size, 2)
  assert.equal(pair.get('r2')!.width, pair.get('r11')!.width)
  assert.equal(pair.get('r2')!.height, .6)
  assert.equal(pair.get('r11')!.y, .6)
})

test('the dual stage respects explicit orientation and adapts to a change in the wall shape', () => {
  assert.equal(resolveDualOrientation('auto', 1400, 700), 'columns')
  assert.equal(resolveDualOrientation('auto', 600, 900), 'rows')
  assert.equal(resolveDualOrientation('rows', 1400, 700), 'rows')
  assert.equal(resolveDualOrientation('columns', 600, 900), 'columns')
  const leftRight = stageRects(['left', 'right'], .62, 'columns')
  assert.deepEqual(leftRight.get('left'), { x: 0, y: 0, width: .62, height: 1 })
  assert.deepEqual(leftRight.get('right'), { x: .62, y: 0, width: .38, height: 1 })
})

test('two and three primary rooms cover the stage without overlaps even at the resize limits', () => {
  for (const count of [2, 3]) {
    const group = ids.slice(0, count)
    for (const orientation of ['columns', 'rows'] as const) {
      for (const share of [-.5, .5, .68, 1.5]) {
        const layout = stageRects(group, share, orientation)
        assert.deepEqual([...layout.keys()], group)
        const rects = [...layout.values()]
        assert.ok(Math.abs(rects.reduce((area, rect) => area + rect.width * rect.height, 0) - 1) < .000001)
        for (const [index, rect] of rects.entries()) {
          assert.ok(rect.width > 0 && rect.height > 0)
          assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= 1 && rect.y + rect.height <= 1)
          for (const other of rects.slice(index + 1)) {
            assert.ok(rect.x + rect.width <= other.x || other.x + other.width <= rect.x ||
              rect.y + rect.height <= other.y || other.y + other.height <= rect.y)
          }
        }
      }
    }
  }
})

test('each room can independently join or leave the primary group, including the last visible room', () => {
  for (const count of [2, 3, 16]) {
    const visible = ids.slice(0, count)
    const chosenOrder = [...visible].reverse()
    let pinned: string[] = []
    for (const [index, room] of chosenOrder.entries()) {
      pinned = togglePinnedRoom(pinned, visible, room)
      assert.deepEqual(pinned, chosenOrder.slice(0, index + 1))
    }
    const remaining = chosenOrder.filter(room => room !== visible[1])
    assert.deepEqual(togglePinnedRoom(pinned, visible, visible[1]), remaining)
    assert.deepEqual(togglePinnedRoom(pinned, visible, 'absent'), chosenOrder)
  }
})

test('automatic layout fits six rooms without requiring a preset', () => {
  const rectangles = paneRects('auto', ids.slice(0, 6))
  assert.deepEqual(rectangles.get('r5'), { x: 2 / 3, y: .5, width: 1 / 3, height: .5 })
})

test('swap exchanges occupied positions and preserves room object identity', () => {
  const first = { id: 'a' }
  const second = { id: 'b' }
  const third = { id: 'c' }
  const rooms = [first, second, third]
  const swapped = swapPositions(rooms, 0, 2)
  assert.equal(swapped[0], third)
  assert.equal(swapped[1], second)
  assert.equal(swapped[2], first)
  assert.equal(swapPositions(rooms, 0, 99), rooms)
})

test('multi-select can toggle either room and only groups a double-click on a selection member', () => {
  const selected = toggleSelection(toggleSelection([], 'r7'), 'r3')
  assert.deepEqual(focusTargets(ids, selected, 'r7'), ['r3', 'r7'])
  assert.deepEqual(focusTargets(ids, selected, 'r8'), ['r8'])
  assert.deepEqual(toggleSelection(selected, 'r7'), ['r3'])
})

test('arrow preview navigates the equal grid and clamps at a boundary', () => {
  assert.equal(previewStep(ids, 16, undefined, 'ArrowRight'), 'r0')
  assert.equal(previewStep(ids, 16, 'r0', 'ArrowDown'), 'r4')
  assert.equal(previewStep(ids, 16, 'r4', 'ArrowRight'), 'r5')
  assert.equal(previewStep(ids, 16, 'r0', 'ArrowLeft'), 'r0')
})

test('5-room single focus stacks the 4 secondary panes vertically to fill the right side and adapts when widened', () => {
  const desktop = resolveRailLayout(1600, 950, undefined, 4, 1)
  assert.equal(desktop.columns, 1)
  assert.equal(desktop.rows, 4)
  assert.equal(desktop.fitHeight, true)
  assert.ok(desktop.stageWidth >= 0.64 && desktop.stageWidth <= 0.82)

  const laptop = resolveRailLayout(1220, 700, undefined, 4, 1)
  assert.equal(laptop.columns, 1)
  assert.equal(laptop.rows, 4)
  assert.equal(laptop.fitHeight, true)

  const widened = resolveRailLayout(1600, 900, 0.52, 4, 1)
  assert.equal(widened.columns, 2)
  assert.equal(widened.rows, 2)
  assert.equal(widened.fitHeight, true)

  const sixteenRooms = resolveRailLayout(1600, 900, undefined, 15, 1)
  assert.equal(sixteenRooms.fitHeight, false)
})

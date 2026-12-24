import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateThroughput, hlsQualityOptions, QualityDirector, renderWindow, type PlaybackCounters, type Pressure } from '../src/quality-director.ts'
import { chooseLevel, fitPixels, SwitchQueue, parseSource } from '../src/quality.ts'

const levels = [360, 720, 1080, 1440, 2160].map((height, index) => ({
  index, height, width: Math.round(height * 16 / 9), bitrate: 800_000 * (index + 1),
}))

test('uses the aspect-fitted backing pixel rectangle on 1080p, 2K and 4K', () => {
  for (const [w, h, expected] of [[1920, 1080, 2], [2560, 1440, 3], [3840, 2160, 4]]) {
    assert.equal(chooseLevel(levels, fitPixels(w / 2, h / 2, 2, 16 / 9), 'auto'), expected)
  }
  assert.deepEqual(fitPixels(400, 400, 2, 9 / 16), { width: 450, height: 800 })
})

test('optional physical display and distance calibration lowers the requested pixels', () => {
  const demand = fitPixels(1920, 1080, 2, 16 / 9,
    { screenWidth: 3840, screenHeight: 2160, diagonalInches: 27, distanceCm: 110 })
  assert.ok(demand.width < 1920 && demand.width > 1750)
  assert.equal(chooseLevel(levels, demand, 'auto'), 2)
  assert.deepEqual(fitPixels(400, 220, 1, 16 / 9,
    { screenWidth: 0, screenHeight: 0, diagonalInches: 27, distanceCm: 100 }),
    fitPixels(400, 220, 1, 16 / 9))
})

test('uses real offered levels, immediate original override and tolerant thresholds', () => {
  assert.equal(chooseLevel(levels, { width: 600, height: 338 }, 'original'), 4)
  assert.equal(chooseLevel(levels, { width: 1300, height: 735 }, 'auto', 1), 1)
  assert.equal(chooseLevel(levels, { width: 1400, height: 790 }, 'auto', 1), 2)
  assert.equal(chooseLevel(levels, { width: 1250, height: 703 }, 'auto', 2), 2)
  assert.equal(chooseLevel(levels, { width: 1100, height: 619 }, 'auto', 2), 1)
  assert.equal(chooseLevel([], { width: 1200, height: 680 }, 'auto'), null)
})

test('switch queue caps concurrency, replaces queued requests and releases cancelled rooms', () => {
  const queue = new SwitchQueue(2)
  const started: string[] = []
  const completions = new Map<string, () => void>()
  const job = (key: string) => (done: () => void) => {
    started.push(key)
    completions.set(key, done)
  }
  queue.request('room-1', job('one'))
  queue.request('room-2', job('two'))
  queue.request('room-3', job('stale'))
  queue.request('room-3', job('new'))
  queue.request('room-4', job('four'))
  assert.deepEqual(started, ['one', 'two'])
  completions.get('one')!()
  assert.deepEqual(started, ['one', 'two', 'new'])
  queue.cancel('room-2')
  completions.get('two')!()
  assert.deepEqual(started, ['one', 'two', 'new', 'four'])
})

test('imports HTTPS and loopback addresses while rejecting userinfo and cleartext remote sites', () => {
  assert.ok(parseSource(' https://media.example/master.m3u8 '))
  assert.ok(parseSource('http://127.0.0.1:8765/studio/master.m3u8'))
  assert.equal(parseSource('https://user:secret@media.example/master.m3u8'), null)
  assert.equal(parseSource('http://media.example/master.m3u8'), null)
  assert.equal(parseSource('javascript:alert(1)'), null)
})



const ladder = hlsQualityOptions(levels.slice(0, 3))
function rig(cause: Pressure, persist?: Pick<Storage, 'getItem' | 'setItem'>, startTime = 0, mode: 'original' | 'auto' = 'auto') {
  const director = new QualityDirector(persist, mode)
  let count = 0, pressure = true
  for (const [id, priority] of [['main', 2], ['side', 0]] as const) {
    director.update(id, {
      name: id, options: ladder, demand: { width: 1800, height: 1000 }, active: null, priority, native: false,
      sample: (): PlaybackCounters => ({
        playing: true, frames: count * 100, dropped: pressure && cause === 'decode' && id === 'side' ? count * 10 : 0,
        stalls: pressure && cause === 'network' ? count : 0, transfers: [],
      }),
    })
  }
  function sample() {
    count++
    director.evaluate(count * 2500, { frameMs: 8, jankPct: cause === 'render' && pressure ? 18 : 0 }, startTime + 13000 * count)
  }
  return { director, sample, recover: () => { pressure = false } }
}

test('shared bandwidth counts overlapping fragment loads once, with no invented readings for native or idle media', () => {
  assert.equal(aggregateThroughput([]), null)
  assert.equal(aggregateThroughput([{ bytes: 200000, start: 0, end: 100 }, { bytes: 200000, start: 50, end: 200 }]), 16)
  assert.equal(renderWindow([8,8,8,8,8,8,8,32]).jankPct, 12.5)
})

for (const pressure of ['network','decode','render'] as const) {
  test(`sustained ${pressure} pressure reduces the secondary stream first, and clean intervals restore its real variant`, () => {
    const { director, sample, recover } = rig(pressure)
    sample(); sample(); sample()
    assert.equal(director.target('side'), ladder[1].key)
    assert.equal(director.target('main'), ladder[2].key)
    assert.equal(director.getSnapshot().rooms.find(r => r.id === 'side')?.reason, pressure)
    recover(); sample(); sample(); sample()
    assert.equal(director.target('side'), ladder[1].key)
    sample()
    assert.equal(director.target('side'), ladder[2].key)
  })
}

test('a manual choice works in both global modes', () => {
  const { director, sample } = rig('network')
  director.setPreference('side', ladder[0].key)
  for (let n=0; n<5; n++) sample()
  assert.equal(director.target('side'), ladder[0].key)
  director.setMode('original')
  assert.equal(director.target('side'), ladder[0].key)
  assert.equal(director.target('main'), ladder[2].key)
  director.setMode('auto')
  assert.equal(director.target('side'), ladder[0].key)
  director.setPreference('side', null)
  assert.equal(director.target('side'), ladder[2].key)
})

test('foreground observations survive reload by active stream count without storing titles, URLs or guessed throughput', () => {
  const values = new Map<string, string>()
  const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string,v: string) => { values.set(k,v) } }
  const { director, sample } = rig('decode', storage)
  sample(); sample(); sample(); director.save()
  const snapshot = new QualityDirector(storage).getSnapshot()
  assert.equal(snapshot.profiles[0].rooms, 2)
  assert.equal(snapshot.profiles[0].samples, 2)
  assert.equal(snapshot.profiles[0].throughputMbps, null)
  assert.equal(snapshot.profiles[0].decodeDropPct, 5)
  assert.equal(snapshot.profiles[0].pressure, 'decode')
  assert.deepEqual(snapshot.rooms, [])
})

test('an unhealthy thumbnail at its minimum never forces an otherwise healthy primary stream down', () => {
  const director = new QualityDirector(undefined, 'auto')
  let tick = 0
  for (const [id, primary] of [['primary', true], ['thumbnail', false]] as const) {
    director.update(id, { name: id, options: ladder, priority: primary ? 2 : 0, native: false, active: null,
      demand: primary ? { width: 1800, height: 1000 } : { width: 200, height: 120 },
      sample: () => ({ playing: true, frames: tick * 60, dropped: primary ? 0 : tick * 16, stalls: 0, transfers: [] }),
    })
  }
  for (tick = 1; tick <= 8; tick++) director.evaluate(tick * 2500, { frameMs: 7, jankPct: 0 })
  assert.equal(director.getSnapshot().profiles[0].pressure, 'decode')
  assert.equal(director.target('primary'), ladder[2].key)
  assert.equal(director.target('thumbnail'), ladder[0].key)
})

test('a room temporarily hidden in a different layout gets its manual level back when remounted', () => {
  const director = new QualityDirector(undefined, 'auto')
  const input = { name: '主画面', options: ladder, demand: { width: 1800, height: 1000 }, active: null, priority: 2,
    native: false, sample: () => undefined }
  director.update('id', input)
  director.setPreference('id', ladder[0].key)
  director.remove('id')
  director.retainRooms(new Set(['id']))
  director.update('id', input)
  assert.equal(director.target('id'), ladder[0].key)
  director.remove('id')
  director.retainRooms(new Set())
  director.update('id', input)
  assert.equal(director.target('id'), ladder[2].key)
})

test('normal 160/80 Hz and 120/60 Hz presentation cadence stays healthy, while repeated 40 ms long tasks are visible', () => {
  for (const fullFrame of [6.25, 8.33, 16.67]) {
    const mixed = Array.from({ length: 120 }, (_, i) => fullFrame * (i % 4 === 0 ? 2 : 1))
    assert.equal(renderWindow(mixed).jankPct, 0)
    const busy = mixed.map((dt, i) => i % 5 === 0 ? 40 : dt)
    assert.equal(renderWindow(busy).jankPct, 20)
  }
})

test('concurrent upgrades reserve the measured shared headroom before the next stream can use it', () => {
  const director = new QualityDirector(undefined, 'auto')
  let tick = 0
  let congested = true
  const options = ladder.slice(0, 2)
  for (let i = 0; i < 8; i++) {
    director.update(String(i), { name:String(i), options, active:null, demand:{width:1000,height:600}, native:false, priority:0,
      sample: () => ({ playing:true, frames:tick*60, dropped:0, stalls:congested ? tick : 16,
        // With a 20% reserve, 9.2 Mbps permits eight 0.8 Mbps renditions and one 0.8 Mbps increment.
        transfers: !congested && i === 0 ? [{ start:tick*2500-1000, end:tick*2500, bytes:1_150_000 }] : [] }),
    })
  }
  for (tick = 1; tick <= 16; tick++) director.evaluate(tick*2500, {frameMs:7,jankPct:0})
  const upgraded = () => director.getSnapshot().rooms.filter(r => r.targetLabel === options[1].label).length
  assert.equal(upgraded(), 0)
  congested = false
  for (; tick <= 25; tick++) director.evaluate(tick*2500, {frameMs:7,jankPct:0})
  assert.equal(upgraded(), 1)
})

test('a recent measured capacity row informs a matching fresh wall and clean samples reopen the higher level', () => {
  const values = new Map<string, string>()
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } }
  const first = rig('decode', storage)
  for (let i = 0; i < 5; i++) first.sample()
  first.director.save()
  const fresh = rig('decode', storage, 65000)
  fresh.recover()
  fresh.sample()
  assert.equal(fresh.director.target('side'), ladder[0].key)
  assert.equal(fresh.director.target('main'), ladder[2].key)
  for (let i = 0; i < 8; i++) fresh.sample()
  assert.equal(fresh.director.target('side'), ladder[2].key)
})


test('original-first only reduces measured streams after confirmation and respects explicit tiers', () => {
  const { director, sample, recover } = rig('decode', undefined, 0, 'original')
  assert.equal(director.getSnapshot().mode, 'original')
  sample(); sample(); sample()
  const first = director.getSnapshot().suggestions
  assert.deepEqual(first.map(item => [item.roomId, item.cause]), [['side', 'decode']])
  assert.equal(director.target('side'), ladder[2].key)
  director.declineSuggestions()
  sample(); sample()
  assert.equal(director.getSnapshot().suggestions.length, 0)
  assert.equal(director.target('side'), ladder[2].key)
  recover(); sample(); sample(); sample()
  assert.equal(director.target('side'), ladder[2].key)
  const next = rig('decode', undefined, 0, 'original')
  next.sample(); next.sample(); next.sample()
  next.director.acceptSuggestions(next.director.getSnapshot().suggestions)
  assert.equal(next.director.target('side'), ladder[1].key)
  assert.equal(next.director.target('main'), ladder[2].key)
  next.director.setPreference('side', null)
  assert.equal(next.director.target('side'), ladder[2].key)
})

test('sustained rendering pressure offers a reduction in original-first mode and waits for confirmation', () => {
  const { director, sample } = rig('render', undefined, 0, 'original')
  director.setPreference('main', ladder[2].key)

  sample()
  assert.deepEqual(director.getSnapshot().suggestions, [])
  sample()
  assert.equal(director.getSnapshot().profiles[0].pressure, 'render')
  const suggestions = director.getSnapshot().suggestions
  assert.deepEqual(suggestions.map(item => [item.roomId, item.cause, item.key]), [['side', 'render', ladder[1].key]])
  assert.equal(director.target('side'), ladder[2].key)

  director.acceptSuggestions(suggestions)
  assert.equal(director.target('main'), ladder[2].key)
  assert.equal(director.target('side'), ladder[1].key)
})

test('provider original wins over an offered enhancement and identifies a verified fallback', () => {
  const director = new QualityDirector()
  const choices = [250, 400, 10000, 20000].map((qn, index) => ({
    ...ladder[0], qn, index, key: 'qn:' + qn, label: String(qn),
  }))
  const input = { name: '直播间', options: choices, isBili: true, active: null,
    demand: { width: 200, height: 120 }, priority: 0, native: false, sample: () => undefined }
  director.update('bili', input)
  assert.equal(director.target('bili'), 'qn:10000')
  director.setPreference('bili', 'qn:250')
  assert.equal(director.target('bili'), 'qn:250')
  director.setPreference('bili', null)
  director.update('bili', { ...input, options: choices.slice(0, 2) })
  assert.equal(director.target('bili'), 'qn:400')
  assert.equal(director.getSnapshot().rooms[0].originalStatus, 'fallback')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emoteUrl, isStandaloneEmote } from '../src/live-danmaku.ts'
import { archiveImage, buildArchiveExample, buildTxtTemplate, fillTemplate, historyLines, parseLibraryArchive, parseLibraryText, recentSongCue } from '../src/support-library.ts'

test('Review and DD archives retain order, rooms and repeated original lines without user metadata', () => {
  const events = [
    { type: 'message', text: ' {主播} ', uid: 'private' }, { type: 'gift', text: '礼物' },
    { type: 'sc', text: '留言' }, { type: 'message', text: ' {主播} ' },
  ]
  assert.deepEqual(parseLibraryArchive({ session: { roomId: 123 }, events }), { 'room:123': [' {主播} ', ' {主播} '] })
  const rooms = [{ id: '123' }, { id: '456' }]
  assert.deepEqual(parseLibraryArchive({ rooms, events: [{ roomId: '456', text: '二' }, { roomId: '123', text: '一' }] }),
    { 'room:123': ['一'], 'room:456': ['二'] })
  assert.throws(() => parseLibraryArchive({ rooms, events: [{ roomId: '789', text: '错房' }] }))
  assert.throws(() => parseLibraryArchive({ session: { roomId: 123 }, events: [{ type: 'message', roomId: 456, text: '错房' }] }))
  assert.throws(() => parseLibraryArchive({ rooms, events: [] }))
})

test('TXT import and literal substitutions retain Unicode, repeats and missing fields', () => {
  assert.deepEqual(parseLibraryText('\uFEFF好听🎶\r\n\r\n好听🎶\r下一首'), ['好听🎶', '好听🎶', '下一首'])
  assert.throws(() => parseLibraryText(' \r\n'))
  assert.throws(() => parseLibraryText('ab\0c'))
  assert.deepEqual(fillTemplate('{主播}唱{歌名}！{关键词}', { 主播: '$&', 歌名: '《海》', 关键词: '' }), { text: '$&唱《海》！{关键词}', missing: '关键词' })
})

test('song hints expire, require distinct remarks and stop at a later end cue', () => {
  const msg = (text: string, occurredAt = 5000) => ({ id: 'x', roomId: '123', text, occurredAt })
  assert.equal(recentSongCue([msg('好听'), msg('好听')], 6000), false)
  const cues = [msg('好听'), msg('开唱了')]
  assert.equal(recentSongCue(cues, 6000), true)
  assert.equal(recentSongCue(cues, 36_000), false)
  assert.equal(recentSongCue([msg('唱完啦'), ...cues], 6000), false)
  const url = 'https://i0.hdslb.com/bfs/live/smile.png'
  assert.deepEqual(historyLines([{ ...msg('礼物'), amount: 100 }, { ...msg('[笑]'), emotes: [{ token: '[笑]', url }] }, msg('早')]), ['早', '[' + url + ']'])
  assert.equal(archiveImage('[' + url + ']'), url)
  assert.equal(archiveImage('[https://unrelated.invalid/bfs/live/hi]'), undefined)

  const localAsset = '/api/dd/live/emote-assets/c6f3177115ef915da729d1b25708b696.png'
  assert.equal(emoteUrl(localAsset), localAsset)
  assert.equal(archiveImage('[' + localAsset + ']'), localAsset)
  assert.deepEqual(historyLines([{ ...msg('[表情01]'), emotes: [{ token: '[表情01]', url: localAsset }] }]), ['[' + localAsset + ']'])
  assert.equal(emoteUrl('/api/dd/live/emote-assets/../secret.png'), undefined)
  assert.equal(emoteUrl('/api/dd/live/emote-assets/c6f3177115ef915da729d1b25708b696.png?url=https://evil.test'), undefined)
  assert.equal(archiveImage('[/api/dd/live/other/c6f3177115ef915da729d1b25708b696.png]'), undefined)
  assert.equal(isStandaloneEmote({ text: '[表情01]', emotes: [{ token: '[表情01]', url: localAsset }] }), true)
  assert.equal(isStandaloneEmote({ text: '喜欢[枝叶]', emotes: [{ token: '[枝叶]', url }] }), false)
})

test('built-in downloadable TXT and JSON templates round-trip through the library parsers', () => {
  const chatLines = parseLibraryText(buildTxtTemplate('chat'))
  assert.ok(chatLines.length >= 3)
  assert.ok(chatLines.some(line => line.includes('{主播}')))
  assert.ok(chatLines.some(line => line.includes('{关键词}')))

  const songLines = parseLibraryText(buildTxtTemplate('song'))
  assert.ok(songLines.length >= 3)
  assert.ok(songLines.some(line => line.includes('{歌名}')))
  assert.ok(songLines.some(line => line.includes('{应援表情}')))

  const archive = parseLibraryArchive(JSON.parse(buildArchiveExample('1727076670', '枝堇')))
  assert.ok(archive['room:1727076670'] && archive['room:1727076670'].length >= 2)
})

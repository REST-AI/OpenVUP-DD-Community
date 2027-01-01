import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'

// Match a 30 fps live encoder with a 250-frame GOP, packaged as eight
// one-second fragments plus a short tail. Do not use real URLs or media.
function encode() {
  const bytes = execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
    '-frames:v', '1250', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2',
    '-g', '250', '-bf', '0', '-sc_threshold', '0', '-video_track_timescale', '90000',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '1000000',
    '-f', 'mp4', 'pipe:1',
  ], { maxBuffer: 16 * 1024 * 1024, timeout: 15000 })
  const offsets: number[] = []
  for (let pos = 0; pos < bytes.length;) {
    const size = bytes.readUInt32BE(pos)
    if (size < 8 || pos + size > bytes.length) throw Error('Invalid fMP4 box')
    const type = bytes.toString('ascii', pos + 4, pos + 8)
    if (type === 'moof' || type === 'mfra') offsets.push(pos)
    pos += size
  }
  const init = bytes.subarray(0, offsets[0])
  const parts = Array.from({ length: 45 }, (_, i) => bytes.subarray(offsets[i], offsets[i + 1]))
  for (const [i, part] of parts.entries()) {
    expect(part.readUInt32BE(part.indexOf('trun') + 8)).toBe(i % 9 === 8 ? 10 : 30)
  }
  return { init, parts }
}

const endTime = (i: number) => Math.floor(i / 9) * 250 / 30 + Math.min(i % 9 + 1, 250 / 30)

for (const count of [1, 4]) {
  test('long GOP with jitter keeps one relay per room, rooms=' + count, async ({ page }) => {
    const { init, parts } = encode()
    const rooms = Array.from({ length: count }, (_, i) => String(1710 + i))
    const stats = rooms.map(() => ({ start: 0, gets: [] as number[], posts: [] as string[] }))
    await page.route('**/long-gop.html', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }))
    await page.route('**/api/dd/dvr/fragment/**', route => {
      const [room, stream, seq] = new URL(route.request().url()).pathname.split('/').slice(-3)
      if (seq === '0') expect(route.request().postDataBuffer()?.toString('ascii', 4, 8)).toBe('ftyp')
      stats[rooms.indexOf(room)].posts.push(stream + '/' + seq)
      return route.fulfill({ status: 204 })
    })
    await page.route('**/fixture/**', async route => {
      const [room, file] = new URL(route.request().url()).pathname.split('/').slice(-2)
      const s = stats[rooms.indexOf(room)]
      if (file === 'live.m3u8') {
        s.start ||= Date.now()
        const edge = endTime(12) + (Date.now() - s.start) / 1000
        const first = Math.max(0, Math.floor((edge - 5) * 30 / 250) * 9)
        const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-START:TIME-OFFSET=0',
          '#EXT-X-MEDIA-SEQUENCE:' + first, '#EXT-X-TARGETDURATION:1', '#EXT-X-MAP:URI="init.mp4"']
        for (let i = first; i < parts.length && endTime(i) <= edge; i++) {
          lines.push('#EXT-BILI-AUX:0|' + (i % 9 ? 'N' : 'K') + '|0|0',
            '#EXTINF:' + (i % 9 === 8 ? '0.333333' : '1') + ',', i + '.m4s')
        }
        return route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: lines.join('\n') + '\n' })
      }
      if (file === 'init.mp4') {
        if (room === rooms[0]) await new Promise(resolve => setTimeout(resolve, 180))
        return route.fulfill({ contentType: 'video/mp4', body: init })
      }
      const i = parseInt(file)
      s.gets.push(i)
      if (i === 19 && room === rooms[0]) await new Promise(resolve => setTimeout(resolve, 650))
      return route.fulfill({ contentType: 'video/mp4', body: parts[i] })
    })
    await page.goto('/long-gop.html')
    const progress = await page.evaluateHandle(async ids => {
      const mediaPath = '/src/media.ts'
      const tapPath = '/src/dvr-playback.ts'
      const { RoomMedia }: typeof import('../src/media.ts') = await import(mediaPath)
      const { admitPlayback }: typeof import('../src/dvr-playback.ts') = await import(tapPath)
      admitPlayback(ids)
      return ids.map((id, index) => {
        const video = document.createElement('video')
        video.muted = true
        video.playsInline = true
        document.body.append(video)
        let started = false
        let waiting = 0
        let waitingAt = 0
        const player = new RoomMedia(video, '/fixture/' + id + '/live.m3u8', snapshot => {
          if (snapshot.levels.length && !started) {
            started = true
            // Later tiles can receive their queue slot after manifest parsing.
            if (index >= 2) setTimeout(() => player.setQuality(0), 150)
            else player.setQuality(0)
          }
          if (snapshot.state === 'buffering') waitingAt ||= performance.now()
          if (snapshot.state === 'playing' && waitingAt) {
            waiting += performance.now() - waitingAt
            waitingAt = 0
          }
        }, true, id)
        void player.play()
        return () => {
          const q = video.getVideoPlaybackQuality()
          return { time: video.currentTime, frames: q.totalVideoFrames - q.droppedVideoFrames,
            dropped: q.droppedVideoFrames, waiting: waiting + (waitingAt ? performance.now() - waitingAt : 0) }
        }
      })
    }, rooms)
    await expect.poll(() => progress.evaluate(rows => rows.every(read => read().frames > 5))).toBe(true)
    await page.waitForTimeout(19000)
    const result = await progress.evaluate(rows => rows.map(read => read()))
    console.log('long GOP', result)
    for (const [i, row] of result.entries()) {
      const { gets, posts, start } = stats[i]
      expect(gets[0]).toBe(9)
      expect(row.frames).toBeGreaterThan(450)
      expect(row.waiting).toBeLessThan(1000)
      expect(endTime(12) + (Date.now() - start) / 1000 - row.time).toBeLessThan(5.5)
      expect(posts.length).toBeGreaterThan(18)
      expect(posts).toEqual(posts.map((_, n) => posts[0].split('/')[0] + '/' + n))
      expect(gets).toEqual(gets.map((_, n) => n + 9))
    }
  })
}

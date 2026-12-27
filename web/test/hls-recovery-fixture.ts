import { createServer, get, type ServerResponse } from 'node:http'
import { createLiveMiddleware } from '../server/live-feed.ts'

const samples = 'http://127.0.0.1:8765'
export const rooms = {
  healthy: { id: '990001', name: '测试连续播放' },
  slow: { id: '990002', name: '测试延迟首帧' },
  reset: { id: '990003', name: '测试换源' },
}

export function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

export async function recoveryFixture(app: string) {
  const samplePlaylist = await fetch(samples + '/studio/360p/index.m3u8')
  if (!samplePlaylist.ok) throw Error('Generate and serve the DD HLS samples on port 8765 first')
  const slowPlaylist = (await samplePlaylist.text()).replace(/^segment-\d+\.ts$/gm,
    name => name === 'segment-000.ts' ? '/slow/first.ts' : samples + '/studio/360p/' + name)
  const slow = gate()
  const resetFirst = gate()
  const discontinuity = gate()
  const tail = gate()
  const requests: string[] = []
  const lookups: string[] = []
  const offline = new Set<string>()
  let origin: string
  let pendingTails = 0
  let abandonedTails = 0
  const middleware = createLiveMiddleware(() => {}, {
    roomAvatar: async () => null,
    readApi: async () => { throw Error('No live upstream in the recovery fixture') },
    readChannel: async ({ id }) => {
      const room = Object.values(rooms).find(room => room.id === id)
      if (!room) throw Error('Unknown fictional channel')
      const renewed = lookups.includes(id)
      lookups.push(id)
      if (offline.has(id)) return { ...room, live: false, title: '' }
      const path = id === rooms.healthy.id ? samples + '/arcade/360p/index.m3u8'
        : id === rooms.slow.id ? origin + '/slow/index.m3u8'
        : renewed ? samples + '/stage/360p/index.m3u8' : origin + '/reset/index.m3u8'
      return { ...room, live: true, title: '', playback: path }
    },
  })
  const segment = (source: string, index: number) => `${samples}/${source}/360p/segment-${String(index).padStart(3, '0')}.ts`
  const segmentResponse = await fetch(segment('stage', 1))
  if (!segmentResponse.ok) throw Error('Missing stage sample')
  const tailBytes = Buffer.from(await segmentResponse.arrayBuffer())
  const playlist = (response: ServerResponse, body: string) =>
    response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }).end(body)

  // Keep the app and its real API middleware on one origin. Only the upstream
  // channel directory and transport interruptions belong to this fixture.
  const server = createServer((req, res) => middleware(req, res, () => {
    const asset = new URL(req.url!, app)
    if (asset.origin !== new URL(app).origin) { res.writeHead(404).end(); return }
    const path = asset.pathname
    if (path === '/slow/index.m3u8') {
      playlist(res, slowPlaylist)
    } else if (path === '/slow/first.ts') {
      requests.push(path)
      void slow.wait.then(() => res.writeHead(302, { Location: segment('studio', 0) }).end())
    } else if (path === '/reset/index.m3u8') {
      // The first packet of segment 000 precedes that of 001 by two seconds.
      // After the signalled clock reset, exhaust the real buffer at four seconds.
      playlist(res, ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2',
        '#EXT-X-PLAYLIST-TYPE:VOD', '#EXTINF:2,', '/reset/first.ts',
        '#EXT-X-DISCONTINUITY', '#EXTINF:2,', '/reset/after-cut.ts',
        '#EXTINF:2,', '/reset/tail.ts', '#EXT-X-ENDLIST', ''].join('\n'))
    } else if (path === '/reset/first.ts') {
      requests.push(path)
      void resetFirst.wait.then(() => res.writeHead(302, { Location: segment('stage', 1) }).end())
    } else if (path === '/reset/after-cut.ts') {
      void discontinuity.wait.then(() => res.writeHead(302, { Location: segment('stage', 0) }).end())
    } else if (path === '/reset/tail.ts') {
      requests.push(path)
      pendingTails++
      res.once('close', () => {
        pendingTails--
        if (!res.writableEnded) abandonedTails++
      })
      // Send the first bytes, then stall. A first-byte timeout in the HLS
      // library must not be mistaken for a second request by the application.
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': tailBytes.length })
      res.write(tailBytes.subarray(0, 8192))
      void tail.wait.then(() => res.end(tailBytes.subarray(8192)))
    } else {
      const upstream = get(asset, result => {
        res.writeHead(result.statusCode!, result.headers)
        result.pipe(res)
      })
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
      res.once('close', () => upstream.destroy())
    }
  }))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Expected a loopback address')
  origin = 'http://127.0.0.1:' + address.port
  async function close() {
    slow.open()
    resetFirst.open()
    discontinuity.open()
    tail.open()
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  }
  return { origin, slow, resetFirst, discontinuity, tail, requests, lookups, offline, close,
    tailWasCancelled: () => pendingTails === 0 && abandonedTails > 0 }
}

// A network-only integration fixture. HLS fetches and video decoding run normally.
// Omit decoder and compositor measurements so a software-rendered CI display
// cannot introduce a second bottleneck into this particular bandwidth experiment.
import { RoomMedia } from '../src/media.ts'
import { hlsQualityOptions, QualityDirector } from '../src/quality-director.ts'

export function startNetworkExperiment() {
  const director = new QualityDirector(undefined, 'auto')
  const players: RoomMedia[] = []
  for (const [index, name] of ['studio','stage','arcade'].entries()) {
    const video = document.createElement('video')
    video.id = name
    video.muted = true
    video.loop = true
    video.width = 240
    document.body.append(video)
    const player = new RoomMedia(video, 'http://127.0.0.1:8765/' + name + '/master.m3u8', snapshot => {
      const options = hlsQualityOptions(snapshot.levels)
      const active = options.find(o => o.index === snapshot.activeLevel)
      video.dataset.quality = active?.label ?? ''
      director.update(name, {
        name, options, active: active?.key ?? null, native: false, priority: index === 0 ? 2 : 0,
        demand: index === 0 ? { width: 1100, height: 619 } : { width: 400, height: 225 },
        sample: () => ({ ...player.qualityCounters(), frames: null, dropped: null }),
      })
      apply()
    })
    function apply() {
      const room = director.getSnapshot().rooms.find(r => r.id === name)
      const rank = room?.options.findIndex(option => option.key === director.target(name))
      if (rank !== undefined && rank >= 0) player.setQuality(rank)
    }
    director.subscribe(apply)
    players.push(player)
    void player.play()
  }
  const timer = setInterval(() => director.evaluate(performance.now(), { frameMs:null, jankPct:null }), 2500)
  addEventListener('pagehide', () => { clearInterval(timer); for (const p of players) p.dispose() }, { once:true })
}

import { render } from '@solidjs/web'
import { App } from './App.tsx'
import './tokens.css'
import './style.css'

type ModelContextHost = Document & {
  modelContext?: {
    registerTool?: unknown
  }
}

if (typeof (document as ModelContextHost).modelContext?.registerTool === 'function') {
  void import('./agent.ts')
}

const danmaku = new URLSearchParams(location.search).get('view') === 'danmaku'
const root = document.getElementById('root')!

if (danmaku) {
  void import('./DanmakuWall.tsx').then(({ DanmakuWall }) => {
    render(() => <DanmakuWall />, root)
  })
} else {
  render(() => <App />, root)
}

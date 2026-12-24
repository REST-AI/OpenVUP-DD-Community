import { rankAnchors, type AnchorPage } from '../src/anchor-search.ts'

// Search phrases and expected anchors are hand-labelled. Run against a fresh API process.
const queries = [
  ['枝堇', '枝堇Sumire'], ['枝堇 Sumire', '枝堇Sumire'], ['Sumire', '枝堇Sumire'],
  ['皮特', '皮特174'], ['皮特174', '皮特174'], ['皮特 174', '皮特174'],
  ['游戏星', '游戏星GameStar'], ['GameStar', '游戏星GameStar'], ['游戏星GameStar', '游戏星GameStar'],
  ['十六萤', '十六萤Izayoi'], ['Izayoi', '十六萤Izayoi'], ['十六萤Izayoi', '十六萤Izayoi'],
  ['Heart点唱', 'Heart点唱'], ['Heart 点唱', 'Heart点唱'], ['风行云', '风行云'],
  ['不死鸟', '不死鸟总监'], ['不死鸟总监', '不死鸟总监'],
  ['英雄联盟赛事', '哔哩哔哩英雄联盟赛事'], ['哔哩哔哩英雄联盟赛事', '哔哩哔哩英雄联盟赛事'],
  ['雪烛', '雪烛Yukisyo'], ['Yukisyo', '雪烛Yukisyo'],
] as const

const base = process.argv[2] ?? 'http://127.0.0.1:4173'
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]

async function search(query: string) {
  const url = new URL('/api/dd/live/search', base)
  url.searchParams.set('q', query)
  const started = performance.now()
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(7000) })
    const page: AnchorPage = await response.json()
    const top = response.ok ? rankAnchors(query, [], page.anchors).slice(0, 5).map(anchor => anchor.name) : []
    return { ms: Math.round(performance.now() - started), status: response.status, top }
  } catch { return { ms: Math.round(performance.now() - started), status: 0, top: [] } }
}

const rows = []
for (const [query, expected] of queries) {
  const cold = await search(query)
  const warm = await search(query)
  rows.push({ query, expected, cold, warm, hit: cold.top.includes(expected) })
}
const coldP95 = percentile(rows.map(row => row.cold.ms), .95)
const warmP95 = percentile(rows.map(row => row.warm.ms), .95)
const hits = rows.filter(row => row.hit).length
const failures = rows.filter(row => row.cold.status !== 200 || row.warm.status !== 200).length
console.log(JSON.stringify({ queries: rows.length, coldP95, warmP95, hits, failures, rows }, null, 2))
if (coldP95 > 150 || warmP95 > 150 || hits / rows.length < .85 || failures) process.exitCode = 1

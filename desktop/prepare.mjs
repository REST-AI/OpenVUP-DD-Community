import { access, chmod, copyFile, cp, mkdtemp, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { desktopVersion } from './scripts/version.mjs'

if (process.versions.node !== '24.21.0') throw Error('构建 DD 桌面包需要官方 Node 24.21.0 发行包。')
await desktopVersion()
const desktop = import.meta.dirname
const web = resolve(desktop, '../web')
const webRequire = createRequire(join(web, 'package.json'))
const { build } = await import(pathToFileURL(webRequire.resolve('vite')).href)
const tauri = join(desktop, 'src-tauri')
const payload = join(tauri, 'payload')
const stage = await mkdtemp(join(tauri, 'payload-stage-'))
try {
  await build({ root: web, build: { license: true } })
  await cp(join(web, 'dist'), join(stage, 'pages'), { recursive: true })
  await build({
    root: web, configFile: false, publicDir: false,
    ssr: { noExternal: ['ws'] },
    build: {
      ssr: join(desktop, 'service.mjs'), target: 'node24', outDir: stage, emptyOutDir: false, minify: false,
      license: { fileName: 'SERVER-LICENSES.md' },
      rollupOptions: { output: { format: 'es', entryFileNames: 'service.mjs' } }
    }
  })
  const node = join(stage, process.platform === 'win32' ? 'node.exe' : 'node')
  await copyFile(process.execPath, node)
  await chmod(node, 0o755)
  const bin = dirname(process.execPath)
  const licenses = [process.env.OPENVUP_NODE_LICENSE, join(bin, 'LICENSE'), resolve(bin, '../LICENSE')].filter(Boolean)
  let license
  for (const candidate of licenses) {
    try { await access(candidate); license = candidate; break } catch {}
  }
  if (!license) throw Error('请通过 OPENVUP_NODE_LICENSE 指定官方 Node 发行包的 LICENSE。')
  await copyFile(license, join(stage, 'NODE-LICENSE.txt'))
  await rm(payload, { recursive: true, force: true })
  await rename(stage, payload)
} finally {
  await rm(stage, { recursive: true, force: true })
}

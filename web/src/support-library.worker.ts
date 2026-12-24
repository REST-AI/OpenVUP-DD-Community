import { parseLibraryArchive, parseLibraryText, type LibraryScene, type TextBanks } from './support-library.ts'

self.onmessage = async ({ data }: MessageEvent<{ file: File; scene: LibraryScene }>) => {
  try {
    const name = data.file.name ?? ''
    const json = /\.json$/i.test(name)
    const txt = /\.txt$/i.test(name)
    if (!json && !txt && /\.[a-z0-9]{1,12}$/i.test(name)) {
      throw Error('仅支持 .txt 模板文件或 .json 弹幕存档文件。')
    }
    if (data.file.size > (json ? 64 : 4) * 1024 * 1024) throw Error(json ? '存档超过 64 MiB。' : 'TXT 超过 4 MiB。')
    const bytes = new Uint8Array(await data.file.arrayBuffer())
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
      : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8'
    let raw: string
    try { raw = new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/^\uFEFF/, '') }
    catch { throw Error('请选择 UTF-8 或带 BOM 的 UTF-16 文件。') }
    const banks: TextBanks = json ? parseLibraryArchive(JSON.parse(raw)) : { [data.scene]: parseLibraryText(raw) }
    self.postMessage({ banks, archive: json })
  } catch (e) {
    self.postMessage({ error: e instanceof SyntaxError ? 'JSON 格式有误，词库已保留。' : e instanceof Error ? e.message : '读取文件失败。' })
  }
}

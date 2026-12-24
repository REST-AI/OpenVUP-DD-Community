import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const desktop = resolve(import.meta.dirname, '..')
const files = [
  ['package.json', /^(  "version": ")[^"]+(")/gm, 1],
  ['src-tauri/tauri.conf.json', /("version": ")[^"]+(")/g, 1],
  ['src-tauri/Cargo.toml', /(\[package\]\r?\nname = "openvup-dd"\r?\nversion = ")[^"]+(")/g, 1],
  ['src-tauri/Cargo.lock', /(\[\[package\]\]\r?\nname = "openvup-dd"\r?\nversion = ")[^"]+(")/g, 1],
]

function parseVersion(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    || version.split('.').some(part => Number(part) > 65535)) {
    throw Error('Use a stable desktop version MAJOR.MINOR.PATCH (each part 0–65535).')
  }
  return version.split('.').map(Number)
}

export async function desktopVersion(next) {
  const version = JSON.parse(await readFile(resolve(desktop, 'package.json'), 'utf8')).version
  const current = parseVersion(version)
  if (next !== undefined) {
    const target = parseVersion(next)
    const index = target.findIndex((part, i) => part !== current[i])
    if (index === -1 || target[index] < current[index]) throw Error('Desktop versions must increase.')
  }
  const pending = []
  for (const [name, pattern, count] of files) {
    const file = resolve(desktop, name)
    const contents = await readFile(file, 'utf8')
    const matches = [...contents.matchAll(pattern)].slice(0, count)
    if (matches.length !== count || matches.some(match => match[0] !== match[1] + version + match[2])) {
      throw Error(`Desktop version mismatch in ${name}. Expected ${version}.`)
    }
    const changes = matches.reverse().reduce((text, match) =>
      text.slice(0, match.index) + match[1] + next + match[2] + text.slice(match.index + match[0].length), contents)
    pending.push([file, changes])
  }
  if (next !== undefined) {
    for (const [file, contents] of pending) await writeFile(file, contents)
  }
  return next ?? version
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , command, version, ...extra] = process.argv
  if (extra.length || (command !== 'check' && command !== 'set') || (command === 'set') !== !!version) {
    throw Error('Usage: node desktop/scripts/version.mjs check | set MAJOR.MINOR.PATCH')
  }
  console.log(await desktopVersion(version))
}

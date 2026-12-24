import { execFileSync } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { desktopVersion } from './version.mjs'

const [, , artifact, windowsCli] = process.argv
const publicKey = process.env.OPENVUP_DD_UPDATE_PUBKEY?.trim()
if (!artifact || !publicKey || !(process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || process.env.TAURI_SIGNING_PRIVATE_KEY)) {
  throw Error('Provide an update artifact, OPENVUP_DD_UPDATE_PUBKEY and the Tauri signing key.')
}

const version = await desktopVersion()
const nativeCli = windowsCli?.toLowerCase().endsWith('.exe') ? windowsCli : undefined
const signer = nativeCli ?? process.execPath
const cli = nativeCli ? [] : [join(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js')]
execFileSync(signer, [...cli, 'signer', 'sign', '--app-version', version, artifact], { stdio: 'inherit' })

const signaturePath = artifact + '.sig'
const decode = value => Buffer.from(value.trim(), 'base64').toString('utf8').split(/\r?\n/)
const signed = decode(await readFile(signaturePath, 'utf8'))
const publicBytes = Buffer.from(decode(publicKey)[1] ?? '', 'base64')
const signatureBytes = Buffer.from(signed[1] ?? '', 'base64')
if (publicBytes.length !== 42 || signatureBytes.length !== 74
  || !publicBytes.subarray(2, 10).equals(signatureBytes.subarray(2, 10))
  || !signed[2]?.split('\t').includes('version:' + version)) {
  await rm(signaturePath, { force: true })
  throw Error('The update signature does not match the embedded signing key or current version.')
}

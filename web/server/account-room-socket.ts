// The desktop package already bundles ws. Guest connections retain their existing transport.
import WebSocketClient from 'ws'
import type { RoomBinding } from './bilibili.ts'

export function openAccountSocket(binding: RoomBinding) {
  return new WebSocketClient(binding.url, {
    origin: 'https://live.bilibili.com',
    headers: { 'User-Agent': binding.ua! },
    followRedirects: false,
    handshakeTimeout: 9000,
    maxPayload: 2 * 1024 * 1024,
  }) as unknown as WebSocket
}

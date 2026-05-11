import type { ClientMessage, Ping, SyncPacket } from './types'

export function parseClientMessage(raw: string): ClientMessage | null {
  try {
    const message = JSON.parse(raw) as Partial<ClientMessage>

    if (message.type === 'ping' && typeof message.id === 'string') {
      return message as Ping
    }

    if (
      message.type === 'packet' &&
      typeof message.clientId === 'string' &&
      typeof message.packetId === 'string' &&
      message.operation === 'update' &&
      typeof message.path === 'string' &&
      typeof message.data === 'string' &&
      typeof message.createdAt === 'number'
    ) {
      return message as SyncPacket
    }
  } catch (error) {
    console.warn('sync: failed to parse websocket message', error)
  }

  return null
}

export function base64ByteLength(data: string) {
  const normalized = data.replace(/\s/g, '')
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  return Math.floor(normalized.length * 3 / 4) - padding
}

import type { Hono } from 'hono'
import type { UpgradeWebSocket } from 'hono/ws'
import { base64ByteLength, parseClientMessage } from './messages'

const appliedPackets = new Set<string>()

export function registerSyncWebSocket(app: Hono, upgradeWebSocket: UpgradeWebSocket) {
  app.get('/sync', upgradeWebSocket(() => {
    return {
      onOpen() {
        console.log('sync: websocket opened')
      },
      onMessage(event, ws) {
        if (typeof event.data !== 'string') {
          console.warn('sync: ignoring non-string websocket message')
          return
        }

        const message = parseClientMessage(event.data)

        if (!message) {
          console.warn('sync: ignoring invalid websocket message')
          return
        }

        if (message.type === 'ping') {
          ws.send(JSON.stringify({
            type: 'pong',
            id: message.id
          }))
          return
        }

        const idempotencyKey = `${message.clientId}:${message.packetId}`
        const duplicate = appliedPackets.has(idempotencyKey)
        const byteLength = base64ByteLength(message.data)

        if (!duplicate) {
          appliedPackets.add(idempotencyKey)
          console.log('sync: applied packet', {
            clientId: message.clientId,
            packetId: message.packetId,
            operation: message.operation,
            path: message.path,
            byteLength,
            createdAt: new Date(message.createdAt).toISOString()
          })
        } else {
          console.log('sync: duplicate packet acked', {
            clientId: message.clientId,
            packetId: message.packetId,
            path: message.path
          })
        }

        ws.send(JSON.stringify({
          type: 'ack',
          clientId: message.clientId,
          packetId: message.packetId
        }))
      },
      onClose() {
        console.log('sync: websocket closed')
      }
    }
  }))
}

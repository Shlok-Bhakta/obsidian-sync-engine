export type SyncPacket = {
  type: 'packet'
  clientId: string
  packetId: string
  operation: 'update'
  path: string
  data: string
  createdAt: number
}

export type Ping = {
  type: 'ping'
  id: string
}

export type ClientMessage = SyncPacket | Ping

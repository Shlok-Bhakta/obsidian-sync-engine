import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createBunWebSocket } from 'hono/bun'
import { registerSyncWebSocket } from './sync/websocket'

const { upgradeWebSocket, websocket } = createBunWebSocket()
const app = new Hono()

app.use('/*', cors())

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

app.get('/health', (c) => {
  return c.text('OK')
})

registerSyncWebSocket(app, upgradeWebSocket)

export default {
  fetch: app.fetch,
  websocket
}

/**
 * Unix domain socket HTTP/SSE IPC server implementing BoardLab's `console-backend` contract.
 */
import { createServer } from 'node:http'
import { chmodSync, existsSync, unlinkSync } from 'node:fs'

function sendJson(res, status, data) {
  if (res.headersSent) { res.end(); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

export class ConsoleIpcServer {
  constructor(socketPath, handlers) {
    this.socketPath = socketPath
    this.handlers = handlers
    this.server = null
    this.eventClients = new Set()
    this.lastOnlineKey = ''
    this.pollTimer = null
  }

  async start() {
    if (existsSync(this.socketPath)) {
      try { unlinkSync(this.socketPath) } catch {}
    }
    this.server = createServer((req, res) => {
      void this.handle(req, res)
    })
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.socketPath, resolve)
    })
    try { chmodSync(this.socketPath, 0o600) } catch {}
    this.pollTimer = setInterval(() => this.broadcastOnline(false), 1500)
    this.pollTimer.unref()
  }

  async stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    for (const client of this.eventClients) {
      try { client.end() } catch {}
    }
    this.eventClients.clear()
    if (this.server) {
      await new Promise(resolve => this.server.close(() => resolve()))
      this.server = null
    }
    if (existsSync(this.socketPath)) {
      try { unlinkSync(this.socketPath) } catch {}
    }
  }

  broadcastOnline(force = false) {
    const aliases = this.handlers.onlineAliases()
    const key = [...aliases].sort().join('\0')
    if (!force && key === this.lastOnlineKey) return
    this.lastOnlineKey = key
    const msg = `event: online\ndata: ${JSON.stringify({ aliases })}\n\n`
    for (const client of this.eventClients) {
      try { client.write(msg) } catch {}
    }
  }

  async handle(req, res) {
    const url = new URL(req.url || '/', 'http://ipc')
    try {
      if (req.method === 'GET' && url.pathname === '/console/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        })
        this.eventClients.add(res)
        const aliases = this.handlers.onlineAliases()
        this.lastOnlineKey = [...aliases].sort().join('\0')
        res.write(`event: online\ndata: ${JSON.stringify({ aliases })}\n\n`)
        const ping = setInterval(() => {
          try { res.write(': ping\n\n') } catch {}
        }, 15_000)
        res.on('close', () => {
          clearInterval(ping)
          this.eventClients.delete(res)
        })
        return
      }

      if (req.method === 'GET' && url.pathname === '/console/online') {
        return sendJson(res, 200, { aliases: this.handlers.onlineAliases() })
      }

      if (req.method === 'GET' && url.pathname === '/env') {
        return sendJson(res, 200, this.handlers.envStatus())
      }

      if (req.method === 'POST' && url.pathname === '/console/start') {
        const body = await readJson(req)
        const alias = await this.handlers.startAlias(body.adapter, String(body.alias || ''))
        this.broadcastOnline(true)
        return sendJson(res, 200, { alias })
      }

      if (req.method === 'POST' && url.pathname === '/console/stop') {
        const body = await readJson(req)
        await this.handlers.stopAlias(String(body.alias || ''))
        this.broadcastOnline(true)
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'POST' && url.pathname === '/console/stop-all') {
        const stopped = await this.handlers.stopAll()
        this.broadcastOnline(true)
        return sendJson(res, 200, { stopped })
      }

      if (req.method === 'POST' && url.pathname === '/console/gate') {
        const body = await readJson(req)
        await this.handlers.gate(String(body.alias || ''), body.gate ?? null)
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'POST' && url.pathname === '/console/send') {
        const body = await readJson(req)
        const buf = Buffer.from(String(body.dataBase64 || ''), 'base64')
        await this.handlers.send(String(body.alias || ''), buf, body.token ?? null)
        return sendJson(res, 200, { ok: true })
      }

      if (req.method === 'GET' && url.pathname === '/console/stream') {
        const alias = url.searchParams.get('alias') || ''
        const token = url.searchParams.get('token') || null
        const session = await this.handlers.open(alias, token)
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        })
        const write = (event, data) => {
          if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        write('hello', session.hello)
        write('history', session.history)
        const ping = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n')
        }, 15_000)
        const off = session.onOutput(buf => {
          write('output', { dataBase64: Buffer.from(buf).toString('base64') })
        })
        session.onClose(reason => {
          clearInterval(ping)
          off()
          write('closed', reason)
          res.end()
        })
        res.on('close', () => {
          clearInterval(ping)
          off()
          session.close()
        })
        return
      }

      return sendJson(res, 404, { error: 'Not found' })
    } catch (error) {
      return sendJson(res, 502, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}

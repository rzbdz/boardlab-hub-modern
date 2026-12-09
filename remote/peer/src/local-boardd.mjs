/**
 * Local Unix-socket client for calling back into this host's own boardd instance.
 */
import { request as httpRequest } from 'node:http'

export class LocalBoarddError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

export class LocalBoarddClient {
  constructor(socketPath) {
    this.socketPath = socketPath || null
  }

  setSocketPath(socketPath) {
    this.socketPath = socketPath
  }

  call(method, path, body, options = {}) {
    if (!this.socketPath) {
      return Promise.reject(new LocalBoarddError(503, 'unavailable', '本机 boardd Unix Socket 未就绪'))
    }
    const payload = body === undefined ? undefined : JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        socketPath: this.socketPath,
        method,
        path,
        signal: options.signal,
        headers: {
          ...(options.holder ? { 'x-boards-holder': options.holder } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
        },
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode ?? 500
          if (status >= 400) {
            let parsed = {}
            try { parsed = JSON.parse(text) } catch {}
            return reject(new LocalBoarddError(status, parsed.code ?? null, parsed.error ?? (text || `boardd 返回 ${status}`)))
          }
          if (!text.trim()) return resolve({})
          try {
            resolve(JSON.parse(text))
          } catch {
            resolve(text)
          }
        })
      })
      req.on('error', err => {
        if (err.name === 'AbortError') return reject(new LocalBoarddError(423, 'locked', '已停止排队'))
        reject(new LocalBoarddError(503, 'unavailable', `无法连接本机 boardd：${err.message}`))
      })
      if (payload) req.write(payload)
      req.end()
    })
  }

  /** Subscribe to local boardd SSE /api/events with automatic reconnect. */
  subscribeEvents(onEvent) {
    let stopped = false
    let currentReq = null
    let timer = null

    const connect = () => {
      if (stopped) return
      if (!this.socketPath) {
        timer = setTimeout(connect, 500)
        timer.unref()
        return
      }
      const req = httpRequest({ socketPath: this.socketPath, method: 'GET', path: '/api/events' }, res => {
        if (stopped) { res.destroy(); return }
        if ((res.statusCode ?? 500) >= 400) {
          res.resume()
          schedule()
          return
        }
        let buffer = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          buffer += chunk
          let idx
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 2)
            const eventName = block.match(/^event: (.*)$/m)?.[1]?.trim()
            const dataLine = block.match(/^data: (.*)$/m)?.[1]
            if (!eventName || !dataLine) continue
            try {
              onEvent(eventName, JSON.parse(dataLine))
            } catch {}
          }
        })
        res.on('end', schedule)
        res.on('error', schedule)
      })
      req.on('error', schedule)
      req.end()
      currentReq = req
    }

    const schedule = () => {
      if (stopped || timer) return
      timer = setTimeout(() => { timer = null; connect() }, 1000)
      timer.unref()
    }

    connect()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      currentReq?.destroy()
    }
  }

  /** Pipe local boardd SSE /api/console directly to a downstream HTTP ServerResponse. */
  proxyConsole(board, die, req, res) {
    if (!this.socketPath) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '本机 boardd 未就绪' }))
      return
    }
    const q = new URLSearchParams({ board, ...(die ? { die } : {}) })
    const upstream = httpRequest({ socketPath: this.socketPath, method: 'GET', path: `/api/console?${q.toString()}` }, upRes => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    upstream.on('error', err => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: `打开本机串口失败：${err.message}` }))
      } else {
        res.end()
      }
    })
    res.on('close', () => { if (!res.writableEnded) upstream.destroy() })
    upstream.end()
  }
}

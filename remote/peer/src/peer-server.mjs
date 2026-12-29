/**
 * Outbound-sharing Peer HTTP(S) Server (default 0.0.0.0:35679).
 * Serves `/peer/v1/*` exclusively with strict Bearer Token auth, expiration checks,
 * per-token live connection tracking, non-transitive local-board ACL, and SHA-256 streaming blob cache.
 */
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createWriteStream, existsSync, readFileSync, renameSync, rmSync, utimesSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_LISTEN_HOST,
  DEFAULT_LISTEN_PORT,
  decodeRemoteHolder,
  encodeRemoteHolder,
  encodeRemoteHolderV1,
  isRemotePerson,
  isTokenExpired,
  legacyHolderAliases,
  sha256Hex,
} from './identity.mjs'
import { LocalBoarddError } from './local-boardd.mjs'

const SHA256_RE = /^[0-9a-f]{64}$/
const PROTOCOL_VERSION = 1
// Advertised in health, handshake and hello: this host encodes agents as `agent:` instead of turning them into people.
const AGENT_HOLDERS = true
const MAX_JSON_BYTES = 2 * 1024 * 1024

function detectLocalIp() {
  const ifaces = networkInterfaces()
  const candidates = []
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue
    for (const addr of list) {
      if (addr.internal || addr.family !== 'IPv4') continue
      const score = name.startsWith('tailscale') ? 1 : addr.address.startsWith('100.') ? 2 : 3
      candidates.push({ score, address: addr.address })
    }
  }
  candidates.sort((a, b) => a.score - b.score)
  return candidates[0]?.address ?? '127.0.0.1'
}

function sendJson(res, status, body) {
  if (res.headersSent) { res.end(); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readJson(req, maxBytes = MAX_JSON_BYTES) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw Object.assign(new Error('请求体太大'), { status: 413, code: 'invalid' })
    chunks.push(chunk)
  }
  if (!size) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'invalid' })
  }
}

export class PeerServer extends EventEmitter {
  constructor(db, localBoardd, initialConfig = {}) {
    super()
    this.db = db
    this.localBoardd = localBoardd
    this.config = this.normalizeConfig(initialConfig)
    this.server = null
    this.listening = false
    this.listenError = null
    /** Map<tokenId, Map<connId, { connId, res, nodeId, nodeName, remoteAddress, connectedAt, ping }>> */
    this.sseClients = new Map()
    this.expiryTimer = null
    this.unsubLocalEvents = null
  }

  normalizeConfig(raw = {}) {
    const port = Number(raw.listenPort)
    const blobMaxGb = Number(raw.blobMaxGb)
    return {
      nodeName: typeof raw.nodeName === 'string' && raw.nodeName.trim() ? raw.nodeName.trim() : hostname(),
      listenHost: typeof raw.listenHost === 'string' && raw.listenHost.trim() ? raw.listenHost.trim() : DEFAULT_LISTEN_HOST,
      listenPort: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_LISTEN_PORT,
      advertiseUrl: typeof raw.advertiseUrl === 'string' && raw.advertiseUrl.trim() ? raw.advertiseUrl.trim() : '',
      tlsEnabled: raw.tlsEnabled === true,
      tlsCertPath: typeof raw.tlsCertPath === 'string' ? raw.tlsCertPath.trim() : '',
      tlsKeyPath: typeof raw.tlsKeyPath === 'string' ? raw.tlsKeyPath.trim() : '',
      blobMaxGb: Number.isFinite(blobMaxGb) && blobMaxGb > 0 ? blobMaxGb : 8,
    }
  }

  get nodeId() {
    return this.db.nodeId
  }

  get nodeName() {
    return this.config.nodeName
  }

  get actualPort() {
    const addr = this.server?.address()
    return addr && typeof addr === 'object' ? addr.port : this.config.listenPort
  }

  advertiseAddress() {
    if (this.config.advertiseUrl) return this.config.advertiseUrl
    const host = this.config.listenHost === '0.0.0.0' || this.config.listenHost === '::'
      ? detectLocalIp()
      : this.config.listenHost
    const proto = this.config.tlsEnabled ? 'https://' : ''
    return `${proto}${host}:${this.actualPort}`
  }

  statusSummary() {
    let activeConnections = 0
    for (const set of this.sseClients.values()) activeConnections += set.size
    return {
      nodeId: this.nodeId,
      nodeName: this.nodeName,
      listening: this.listening,
      listenHost: this.config.listenHost,
      listenPort: this.actualPort,
      configuredPort: this.config.listenPort,
      tlsEnabled: this.config.tlsEnabled,
      advertiseAddress: this.advertiseAddress(),
      listenError: this.listenError,
      activeConnections,
      blobs: this.db.blobStats(),
    }
  }

  async start() {
    await this.stopServerOnly()
    this.listenError = null
    try {
      const handler = (req, res) => {
        void this.handleRequest(req, res).catch(err => {
          process.stderr.write(`[remote-peer] peer-server request error: ${err instanceof Error ? err.message : String(err)}\n`)
          try { sendJson(res, 500, { error: '内部服务错误', code: 'hardware' }) } catch {}
        })
      }
      if (this.config.tlsEnabled) {
        if (!this.config.tlsCertPath || !this.config.tlsKeyPath) {
          throw new Error('已启用 HTTPS，但未填写 TLS 证书或私钥路径')
        }
        const cert = readFileSync(this.config.tlsCertPath)
        const key = readFileSync(this.config.tlsKeyPath)
        this.server = createHttpsServer({ cert, key }, handler)
      } else {
        this.server = createHttpServer(handler)
      }
      await new Promise((resolve, reject) => {
        this.server.once('error', reject)
        this.server.listen(this.config.listenPort, this.config.listenHost, () => {
          this.server.off('error', reject)
          resolve()
        })
      })
      this.listening = true
    } catch (err) {
      this.listening = false
      this.listenError = err instanceof Error ? err.message : String(err)
      this.server = null
    }

    if (!this.unsubLocalEvents) {
      this.unsubLocalEvents = this.localBoardd.subscribeEvents((eventName, payload) => {
        if (eventName === 'changed' || eventName === 'lease-granted' || eventName === 'lease-stolen') {
          void this.broadcastLocalEvent(eventName, payload).catch(err => {
            process.stderr.write(`[remote-peer] broadcastLocalEvent failed: ${err instanceof Error ? err.message : String(err)}\n`)
          })
        }
      })
    }

    if (!this.expiryTimer) {
      this.expiryTimer = setInterval(() => {
        void this.checkExpirations().catch(err => {
          process.stderr.write(`[remote-peer] checkExpirations failed: ${err instanceof Error ? err.message : String(err)}\n`)
        })
      }, 5000)
      this.expiryTimer.unref()
    }
    this.emit('status-changed')
  }

  async reconfigure(rawConfig) {
    const next = this.normalizeConfig(rawConfig)
    const needRestart =
      !this.listening
      || next.listenHost !== this.config.listenHost
      || next.listenPort !== this.config.listenPort
      || next.tlsEnabled !== this.config.tlsEnabled
      || next.tlsCertPath !== this.config.tlsCertPath
      || next.tlsKeyPath !== this.config.tlsKeyPath
    this.config = next
    if (needRestart) {
      await this.start()
    } else {
      this.emit('status-changed')
      await this.broadcastLocalEvent('changed', { board: null })
    }
  }

  async stopServerOnly() {
    for (const [tokenId, map] of this.sseClients.entries()) {
      for (const client of map.values()) {
        clearInterval(client.ping)
        try { client.res.end() } catch {}
      }
      map.clear()
      this.sseClients.delete(tokenId)
    }
    if (this.server) {
      const srv = this.server
      this.server = null
      this.listening = false
      await new Promise(resolve => {
        srv.closeAllConnections?.()
        srv.close(() => resolve())
      })
    }
  }

  async stop() {
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer)
      this.expiryTimer = null
    }
    if (this.unsubLocalEvents) {
      this.unsubLocalEvents()
      this.unsubLocalEvents = null
    }
    await this.stopServerOnly()
  }

  /** Enriched share token view with live connection state for the「远程互联」Tab. */
  listTokenViews() {
    const nowMs = Date.now()
    return this.db.listShareTokens().map(tk => {
      const activeMap = this.sseClients.get(tk.id)
      const activeConnections = activeMap
        ? [...activeMap.values()].map(c => ({
            connId: c.connId,
            nodeId: c.nodeId,
            nodeName: c.nodeName,
            remoteAddress: c.remoteAddress,
            connectedAt: c.connectedAt,
          }))
        : []
      const expired = isTokenExpired(tk.expiresAt, nowMs)
      let status
      if (!tk.enabled) status = 'disabled'
      else if (expired) status = 'expired'
      else if (activeConnections.length > 0) status = 'connected'
      else if (tk.lastConnectedAt) status = 'disconnected'
      else status = 'never'

      return {
        id: tk.id,
        remark: tk.remark,
        tokenPrefix: tk.tokenPrefix,
        enabled: tk.enabled,
        expiresAt: tk.expiresAt,
        expired,
        shareAll: tk.shareAll,
        slots: tk.slots,
        boards: tk.boards,
        permissions: tk.permissions,
        createdAt: tk.createdAt,
        lastConnectedAt: tk.lastConnectedAt,
        lastDisconnectedAt: tk.lastDisconnectedAt,
        lastPeerInfo: tk.lastPeerInfo,
        status,
        activeConnections,
      }
    })
  }

  /**
   * Enforce updated/revoked/disabled/expired token policy immediately:
   * - disconnect SSE if disabled/deleted/expired
   * - release any local leases & unqueue waiters on boards the token can no longer access
   * - notify remaining connected clients of inventory updates
   */
  async enforceTokenPolicy(tokenId, deleted = false) {
    const token = deleted ? null : this.db.getShareToken(tokenId)
    const active = Boolean(token && token.enabled && !isTokenExpired(token.expiresAt))

    if (!active) {
      this.disconnectTokenClients(tokenId, deleted ? 'Token 已删除' : (!token?.enabled ? 'Token 已停用' : 'Token 已过期'))
    }

    let allowedNames = new Set()
    if (active) {
      try {
        const allowed = await this.resolveAllowedBoards(token)
        allowedNames = new Set(allowed.map(item => item.board.name))
      } catch {}
    }

    // Release leases and unqueue waiters belonging to this token on disallowed boards.
    try {
      const state = await this.localBoardd.call('GET', '/api/state')
      const cachedTokens = this.db.listHostLeaseTokensForToken(tokenId)
      const tokenLookup = new Map(cachedTokens.map(t => [`${t.localBoard}|${t.canonicalHolder}`, t.localToken]))
      for (const board of state.boards ?? []) {
        if (board.remote || board.lab) continue
        if (active && allowedNames.has(board.name)) continue
        if (board.lease) {
          const parsed = decodeRemoteHolder(board.lease.holder)
          if (parsed?.tokenId === tokenId) {
            const leaseTok = tokenLookup.get(`${board.name}|${board.lease.holder}`) ?? null
            await this.localBoardd.call('POST', '/api/unlock', { board: board.name, token: leaseTok }, { holder: board.lease.holder }).catch(() => {})
            this.db.setHostLeaseToken(tokenId, board.name, board.lease.holder, null)
          }
        }
        for (const waiter of board.waiters ?? []) {
          const parsed = decodeRemoteHolder(waiter.holder)
          if (parsed?.tokenId === tokenId) {
            await this.localBoardd.call('POST', '/api/unqueue', { board: board.name }, { holder: waiter.holder }).catch(() => {})
          }
        }
      }
    } catch {}

    if (active) {
      this.pushToToken(tokenId, 'changed', { board: null })
    }
    this.emit('tokens-changed')
  }

  disconnectTokenClients(tokenId, reason = 'disconnected') {
    const map = this.sseClients.get(tokenId)
    if (!map || !map.size) return
    for (const client of map.values()) {
      clearInterval(client.ping)
      try {
        client.res.write(`event: revoked\ndata: ${JSON.stringify({ reason })}\n\n`)
        client.res.end()
      } catch {}
    }
    map.clear()
    this.sseClients.delete(tokenId)
    if (this.db.getShareToken(tokenId)) {
      this.db.markTokenDisconnected(tokenId)
    }
  }

  async checkExpirations() {
    const nowMs = Date.now()
    for (const token of this.db.listShareTokens()) {
      if (!isTokenExpired(token.expiresAt, nowMs)) continue
      const hasConns = (this.sseClients.get(token.id)?.size ?? 0) > 0
      const hasLeases = this.db.listHostLeaseTokensForToken(token.id).length > 0
      if (hasConns || hasLeases) {
        await this.enforceTokenPolicy(token.id, false)
      }
    }
  }

  authenticate(req) {
    const auth = String(req.headers.authorization ?? '')
    const match = auth.match(/^Bearer\s+(\S+)$/i)
    if (!match) return { ok: false, status: 401, code: 'forbidden', error: '缺少有效的 Bearer Token' }
    const digest = sha256Hex(match[1])
    const token = this.db.findShareTokenByHash(digest)
    if (!token) return { ok: false, status: 401, code: 'forbidden', error: 'Token 无效' }
    const a = Buffer.from(digest, 'hex')
    const b = Buffer.from(token.tokenHash, 'hex')
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, status: 401, code: 'forbidden', error: 'Token 无效' }
    }
    if (!token.enabled) return { ok: false, status: 403, code: 'forbidden', error: '该 Token 已被停用' }
    if (isTokenExpired(token.expiresAt)) return { ok: false, status: 403, code: 'forbidden', error: '该 Token 已过期' }
    return { ok: true, token }
  }

  /**
   * Resolve strictly LOCAL physical boards permitted by `token`.
   * Remote-mounted boards (`board.remote`) and external lab boards (`board.lab`) are NEVER re-shared!
   */
  async resolveAllowedBoards(token) {
    const state = await this.localBoardd.call('GET', '/api/state')
    const slotMap = new Map((state.slots ?? []).map(s => [s.slot, s]))
    const allowedSlots = new Set((token.slots ?? []).map(Number))
    const allowedBoardNames = new Set((token.boards ?? []).map(String))

    const localOnly = (state.boards ?? []).filter(board => !board.remote && !board.lab)
    return localOnly
      .filter(board => {
        if (token.shareAll) return true
        if (board.slot !== null && allowedSlots.has(board.slot)) return true
        if (allowedBoardNames.has(board.name)) return true
        return false
      })
      .map(board => {
        const slot = board.slot !== null ? slotMap.get(board.slot) : null
        return {
          board: {
            name: board.name,
            slot: board.slot,
            serial: board.serial,
            product: board.product,
            baseMac: board.baseMac,
            soc: board.soc,
            notes: board.notes,
            mode: board.mode,
            lastSeenAt: board.lastSeenAt,
            lease: board.lease,
            waiters: board.waiters,
            chips: (board.chips ?? []).map(chip => ({
              die: chip.die,
              baud: chip.baud,
              downloadUsbPath: chip.downloadUsbPath,
              usbId: chip.usbId,
              lastSeenAt: chip.lastSeenAt,
              online: chip.online,
            })),
          },
          canReset: Boolean(slot?.canReset),
          canFastboot: Boolean(slot?.canFastboot),
        }
      })
  }

  async requireAllowedBoard(token, boardName) {
    const allowed = await this.resolveAllowedBoards(token)
    const found = allowed.find(item => item.board.name === boardName)
    if (!found) {
      throw Object.assign(new Error(`当前 Token 无权访问板子 ${boardName}`), { status: 403, code: 'forbidden' })
    }
    return found
  }

  requirePerm(token, perm, label) {
    if (!token.permissions?.[perm]) {
      throw Object.assign(new Error(`当前 Token 未授予「${label}」权限`), { status: 403, code: 'forbidden' })
    }
  }

  peerMetaFromReq(req, body = {}) {
    const safeDecode = (val, fallback) => {
      const s = String(val ?? '').trim()
      if (!s) return fallback
      try { return decodeURIComponent(s) } catch { return s }
    }
    // The caller is decoded verbatim: trimming would turn ` user:x` into a person.
    const rawCaller = req.headers['x-boardlab-caller'] ?? body.caller
    let caller = typeof rawCaller === 'string' ? rawCaller : ''
    try { caller = decodeURIComponent(caller) } catch {}
    const peerNodeId = safeDecode(req.headers['x-boardlab-node-id'] ?? body.peerNodeId, 'n_unknown')
    const peerNodeName = safeDecode(req.headers['x-boardlab-node-name'] ?? body.peerNodeName, 'remote-peer')
    const leaseToken = typeof req.headers['x-boardlab-lease-token'] === 'string' && req.headers['x-boardlab-lease-token']
      ? req.headers['x-boardlab-lease-token']
      : (typeof body.leaseToken === 'string' && body.leaseToken ? body.leaseToken : null)
    return { peerNodeId, peerNodeName, caller, leaseToken }
  }

  pushToToken(tokenId, eventName, payload) {
    const map = this.sseClients.get(tokenId)
    if (!map) return
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of map.values()) {
      try { client.res.write(frame) } catch {}
    }
  }

  async broadcastLocalEvent(eventName, payload) {
    if (!this.sseClients.size) return
    for (const tokenId of [...this.sseClients.keys()]) {
      const token = this.db.getShareToken(tokenId)
      if (!token || !token.enabled || isTokenExpired(token.expiresAt)) {
        await this.enforceTokenPolicy(tokenId, !token)
        continue
      }
      if (payload?.board) {
        try {
          const allowed = await this.resolveAllowedBoards(token)
          if (!allowed.some(item => item.board.name === payload.board)) continue
        } catch {
          continue
        }
      }
      this.pushToToken(tokenId, eventName, payload)
    }
  }

  async handleRequest(req, res) {
    const url = new URL(req.url ?? '/', 'http://peer')
    const pathname = url.pathname

    if (req.method === 'GET' && pathname === '/peer/v1/health') {
      return sendJson(res, 200, { ok: true, protocolVersion: PROTOCOL_VERSION, agentHolders: AGENT_HOLDERS, nodeId: this.nodeId, nodeName: this.nodeName })
    }

    const auth = this.authenticate(req)
    if (!auth.ok) return sendJson(res, auth.status, { error: auth.error, code: auth.code })
    const token = auth.token

    try {
      if (req.method === 'GET' && pathname === '/peer/v1/handshake') {
        return sendJson(res, 200, {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          agentHolders: AGENT_HOLDERS,
          nodeId: this.nodeId,
          nodeName: this.nodeName,
          tokenId: token.id,
          remark: token.remark,
          expiresAt: token.expiresAt,
          permissions: token.permissions,
        })
      }

      if (req.method === 'GET' && pathname === '/peer/v1/boards') {
        const items = await this.resolveAllowedBoards(token)
        return sendJson(res, 200, {
          nodeId: this.nodeId,
          nodeName: this.nodeName,
          permissions: token.permissions,
          boards: items,
        })
      }

      if (req.method === 'GET' && pathname === '/peer/v1/events') {
        return this.handleSseEvents(req, res, token)
      }

      // Blob endpoints: HEAD / PUT /peer/v1/blobs/:sha256
      const blobMatch = pathname.match(/^\/peer\/v1\/blobs\/([0-9a-f]{64})$/)
      if (blobMatch) {
        const sha = blobMatch[1]
        if (!token.permissions.ramBoot && !token.permissions.flash) {
          return sendJson(res, 403, { error: '当前 Token 未授予启动或刷写权限', code: 'forbidden' })
        }
        const blobPath = join(this.db.blobsDir, sha)
        if (req.method === 'HEAD') {
          if (existsSync(blobPath)) {
            try { const now = new Date(); utimesSync(blobPath, now, now) } catch {}
            res.writeHead(200, { 'Cache-Control': 'no-store' })
            return res.end()
          }
          res.writeHead(404)
          return res.end()
        }
        if (req.method === 'PUT') {
          return await this.handleBlobUpload(req, res, sha, blobPath)
        }
      }

      // Board-scoped routes: /peer/v1/boards/:name/:action
      const boardMatch = pathname.match(/^\/peer\/v1\/boards\/([^/]+)\/(.+)$/)
      if (boardMatch) {
        const boardName = decodeURIComponent(boardMatch[1])
        const action = boardMatch[2]
        await this.requireAllowedBoard(token, boardName)
        return await this.handleBoardAction(req, res, url, token, boardName, action)
      }

      sendJson(res, 404, { error: '未知对等接口', code: 'not-found' })
    } catch (err) {
      if (err instanceof LocalBoarddError) {
        return sendJson(res, err.status, { error: err.message, code: err.code ?? 'hardware' })
      }
      const status = typeof err?.status === 'number' ? err.status : 500
      const code = typeof err?.code === 'string' ? err.code : 'hardware'
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err), code })
    }
  }

  handleSseEvents(req, res, token) {
    const meta = this.peerMetaFromReq(req)
    const connId = randomBytes(6).toString('hex')
    const remoteAddress = req.socket.remoteAddress ?? 'unknown'
    const connectedAt = new Date().toISOString()

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    })
    const ping = setInterval(() => {
      try { res.write(': ping\n\n') } catch {}
    }, 10_000)
    ping.unref()

    let map = this.sseClients.get(token.id)
    if (!map) {
      map = new Map()
      this.sseClients.set(token.id, map)
    }
    map.set(connId, { connId, res, nodeId: meta.peerNodeId, nodeName: meta.peerNodeName, remoteAddress, connectedAt, ping })
    this.db.markTokenConnected(token.id, { nodeId: meta.peerNodeId, nodeName: meta.peerNodeName, remoteAddress })
    this.emit('tokens-changed')

    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION, agentHolders: AGENT_HOLDERS, nodeId: this.nodeId, nodeName: this.nodeName, tokenId: token.id })}\n\n`)

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearInterval(ping)
      const currentMap = this.sseClients.get(token.id)
      if (currentMap) {
        currentMap.delete(connId)
        if (currentMap.size === 0) {
          this.sseClients.delete(token.id)
          if (this.db.getShareToken(token.id)) {
            this.db.markTokenDisconnected(token.id)
          }
        }
      }
      this.emit('tokens-changed')
    }
    res.on('close', cleanup)
  }

  async handleBlobUpload(req, res, sha, blobPath) {
    const partPath = `${blobPath}.${randomBytes(4).toString('hex')}.part`
    const hasher = createHash('sha256')
    const out = createWriteStream(partPath, { mode: 0o600 })
    let totalBytes = 0
    const maxBytes = Math.max(0.25, this.config.blobMaxGb) * 1024 * 1024 * 1024
    try {
      for await (const chunk of req) {
        totalBytes += chunk.length
        if (totalBytes > maxBytes) {
          throw Object.assign(new Error('镜像文件超过本机缓存上限'), { status: 413, code: 'invalid' })
        }
        hasher.update(chunk)
        if (!out.write(chunk)) {
          await new Promise((resolve, reject) => {
            out.once('drain', resolve)
            out.once('error', reject)
          })
        }
      }
      await new Promise((resolve, reject) => {
        out.end(err => (err ? reject(err) : resolve()))
      })
      const actual = hasher.digest('hex')
      if (actual !== sha) {
        rmSync(partPath, { force: true })
        return sendJson(res, 400, { error: `上传镜像 SHA-256 不匹配（期望 ${sha.slice(0, 12)}，实际 ${actual.slice(0, 12)}）`, code: 'invalid' })
      }
      renameSync(partPath, blobPath)
      this.db.gcBlobs(this.config.blobMaxGb)
      sendJson(res, 200, { ok: true, sha256: sha, size: totalBytes })
    } catch (err) {
      out.destroy()
      rmSync(partPath, { force: true })
      throw err
    }
  }

  async handleBoardAction(req, res, url, token, boardName, action) {
    if (req.method === 'GET' && action === 'console') {
      this.requirePerm(token, 'consoleRead', '串口只读')
      return this.localBoardd.proxyConsole(boardName, url.searchParams.get('die') || undefined, req, res)
    }

    if (req.method === 'GET' && action === 'log') {
      this.requirePerm(token, 'consoleRead', '串口只读')
      const die = url.searchParams.get('die')
      const lines = Number(url.searchParams.get('lines') ?? 200)
      const q = new URLSearchParams({ board: boardName, lines: String(lines), ...(die ? { die } : {}) })
      const result = await this.localBoardd.call('GET', `/api/log?${q.toString()}`)
      return sendJson(res, 200, result)
    }

    if (req.method === 'GET' && action === 'fastboot/status') {
      const die = url.searchParams.get('die')
      const q = new URLSearchParams({ board: boardName, ...(die ? { die } : {}) })
      const result = await this.localBoardd.call('GET', `/api/fastboot/status?${q.toString()}`)
      return sendJson(res, 200, result)
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: '方法不允许', code: 'invalid' })
    }

    const body = await readJson(req)
    const meta = this.peerMetaFromReq(req, body)
    const origin = { remark: token.remark, peerNodeId: meta.peerNodeId, tokenId: token.id }
    const canonicalHolder = encodeRemoteHolder({ caller: meta.caller, ...origin })
    // How 0.1.x encoded this caller, possibly under its name from before boardd gave agents owners.
    const olderHolders = [...new Set([meta.caller, ...legacyHolderAliases(meta.caller)]
      .map(caller => encodeRemoteHolderV1({ caller, ...origin })))]
      .filter(holder => holder !== canonicalHolder)
    const person = isRemotePerson(canonicalHolder)
    // A person may still use a lease taken before the upgrade by name; the host kept its token under the old holder.
    let leaseToken = meta.leaseToken
    if (!leaseToken && person) {
      for (const holder of olderHolders.filter(isRemotePerson)) {
        leaseToken = this.db.getHostLeaseToken(token.id, boardName, holder)
        if (leaseToken) break
      }
    }
    const rememberLease = result => {
      if (!result.token) return
      this.db.setHostLeaseToken(token.id, boardName, result.lease?.holder ?? canonicalHolder, result.token)
    }

    if (action === 'lock') {
      this.requirePerm(token, 'control', '控制与拿锁')
      const queue = body.queue === 'join' || body.queue === 'wait' ? body.queue : 'none'
      const abort = new AbortController()
      req.socket.once('close', () => abort.abort())
      const result = await this.localBoardd.call('POST', '/api/lock', {
        board: boardName,
        purpose: String(body.purpose ?? ''),
        queue,
      }, { holder: canonicalHolder, signal: abort.signal })
      rememberLease(result)
      return sendJson(res, 200, result)
    }

    if (action === 'unqueue') {
      this.requirePerm(token, 'control', '控制与拿锁')
      try {
        await this.localBoardd.call('POST', '/api/unqueue', { board: boardName }, { holder: canonicalHolder })
      } catch (err) {
        // A queue entry from before the upgrade is stored under the caller's old holder.
        if (!(err instanceof LocalBoarddError) || err.code !== 'not-found' || !olderHolders.length) throw err
        let removed = false
        for (const holder of olderHolders) {
          try {
            await this.localBoardd.call('POST', '/api/unqueue', { board: boardName }, { holder })
            removed = true
            break
          } catch {}
        }
        if (!removed) throw err
      }
      return sendJson(res, 200, { ok: true })
    }

    if (action === 'unlock') {
      this.requirePerm(token, 'control', '控制与拿锁')
      await this.localBoardd.call('POST', '/api/unlock', { board: boardName, token: leaseToken }, { holder: canonicalHolder })
      for (const holder of [canonicalHolder, ...olderHolders]) this.db.setHostLeaseToken(token.id, boardName, holder, null)
      return sendJson(res, 200, { ok: true })
    }

    if (action === 'steal') {
      this.requirePerm(token, 'control', '控制与拿锁')
      this.requirePerm(token, 'steal', '允许抢锁')
      if (!person) {
        return sendJson(res, 403, { error: '只有人可以抢锁，智能体请排队等待', code: 'forbidden' })
      }
      const result = await this.localBoardd.call('POST', '/api/steal', {
        board: boardName,
        reason: String(body.reason ?? ''),
      }, { holder: canonicalHolder })
      rememberLease(result)
      return sendJson(res, 200, result)
    }

    if (action === 'reset') {
      this.requirePerm(token, 'control', '控制与拿锁')
      await this.localBoardd.call('POST', '/api/reset', { board: boardName, token: leaseToken }, { holder: canonicalHolder })
      return sendJson(res, 200, { ok: true })
    }

    if (action === 'fastboot') {
      this.requirePerm(token, 'control', '控制与拿锁')
      await this.localBoardd.call('POST', '/api/fastboot', { board: boardName, token: leaseToken }, { holder: canonicalHolder })
      return sendJson(res, 200, { ok: true })
    }

    if (action === 'send') {
      this.requirePerm(token, 'control', '控制与拿锁')
      const result = await this.localBoardd.call('POST', '/api/send', {
        board: boardName,
        die: body.die,
        text: String(body.text ?? ''),
        newline: body.newline,
        wait: body.wait,
        timeoutMs: body.timeoutMs,
        token: leaseToken,
      }, { holder: canonicalHolder })
      return sendJson(res, 200, result)
    }

    if (action === 'fastboot/command') {
      const fbAction = String(body.action ?? '')
      if (fbAction === 'erase') this.requirePerm(token, 'flash', 'Fastboot 分区刷写')
      else this.requirePerm(token, 'control', '控制与拿锁')
      const result = await this.localBoardd.call('POST', '/api/fastboot/command', {
        board: boardName,
        die: body.die,
        action: fbAction,
        arg: body.arg,
        token: leaseToken,
      }, { holder: canonicalHolder })
      return sendJson(res, 200, result)
    }

    if (action === 'stage') {
      this.requirePerm(token, 'ramBoot', 'RAM 启动')
      if (typeof body.sha256 === 'string' && SHA256_RE.test(body.sha256)) {
        const blobPath = join(this.db.blobsDir, body.sha256)
        if (!existsSync(blobPath)) {
          return sendJson(res, 404, { error: '镜像未上传到宿主机缓存', code: 'not-found' })
        }
        const result = await this.localBoardd.call('POST', '/api/boot', {
          board: boardName,
          die: body.die,
          files: [blobPath],
          token: leaseToken,
        }, { holder: canonicalHolder })
        return sendJson(res, 200, result)
      }
      const result = await this.localBoardd.call('POST', '/api/stage', {
        board: boardName,
        die: body.die,
        firmware: String(body.firmware ?? ''),
        token: leaseToken,
      }, { holder: canonicalHolder })
      return sendJson(res, 200, result)
    }

    if (action === 'boot') {
      this.requirePerm(token, 'ramBoot', 'RAM 启动')
      if (!Array.isArray(body.files) || !body.files.length) {
        return sendJson(res, 400, { error: '缺少启动文件列表', code: 'invalid' })
      }
      const localFiles = body.files.map(item => {
        if (typeof item === 'string') return item
        const sha = String(item?.sha256 ?? '')
        if (!SHA256_RE.test(sha)) throw Object.assign(new Error('非法的镜像 sha256'), { status: 400, code: 'invalid' })
        const blobPath = join(this.db.blobsDir, sha)
        if (!existsSync(blobPath)) throw Object.assign(new Error(`镜像 ${sha.slice(0, 12)} 不在宿主机缓存中`), { status: 404, code: 'not-found' })
        return blobPath
      })
      const result = await this.localBoardd.call('POST', '/api/boot', {
        board: boardName,
        die: body.die,
        files: localFiles,
        token: leaseToken,
      }, { holder: canonicalHolder })
      return sendJson(res, 200, result)
    }

    if (action === 'flash') {
      this.requirePerm(token, 'flash', 'Fastboot 分区刷写')
      const sha = String(body.sha256 ?? '')
      if (!SHA256_RE.test(sha)) {
        return sendJson(res, 400, { error: '缺少合法的镜像 sha256', code: 'invalid' })
      }
      const blobPath = join(this.db.blobsDir, sha)
      if (!existsSync(blobPath)) {
        return sendJson(res, 404, { error: '镜像未上传到宿主机缓存', code: 'not-found' })
      }
      const result = await this.localBoardd.call('POST', '/api/flash', {
        board: boardName,
        die: body.die,
        partition: String(body.partition ?? ''),
        file: blobPath,
        reboot: body.reboot === true,
        token: leaseToken,
      }, { holder: canonicalHolder })
      return sendJson(res, 200, result)
    }

    return sendJson(res, 404, { error: `未知板子操作：${action}`, code: 'not-found' })
  }
}

/**
 * Local Unix-socket IPC Server for the remote-peer module.
 * Serves:
 * 1. BoardLab's generic ExternalBoardBridge endpoints (`/boards*`, `/events`)
 * 2. The「远程互联」Tab UI management API (`/ui/*`, `/ui/events`), proxied via `/api/modules/remote-peer/proxy/*`
 */
import { createServer } from 'node:http'
import { chmodSync, existsSync, unlinkSync } from 'node:fs'
import {
  decodeRemoteHolder,
  describeHolder,
  generatePeerId,
  generateShareToken,
  generateTokenId,
  normalizePeerAddress,
  normalizePermissions,
  sanitizeAlias,
} from './identity.mjs'
import { PeerRpcError } from './peer-client.mjs'

function sendJson(res, status, body) {
  if (res.headersSent) { res.end(); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw Object.assign(new Error('请求太大'), { status: 413, code: 'invalid' })
    chunks.push(chunk)
  }
  if (!size) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
    throw Object.assign(new Error('请求不是合法 JSON'), { status: 400, code: 'invalid' })
  }
}

export class IpcServer {
  constructor(socketPath, { db, localBoardd, peerServer, peerClient }) {
    this.socketPath = socketPath
    this.db = db
    this.localBoardd = localBoardd
    this.peerServer = peerServer
    this.peerClient = peerClient
    this.server = null
    this.boardEventClients = new Set()
    this.uiEventClients = new Set()

    this.peerClient.on('boards-changed', ev => this.broadcastBoardEvent(ev))
    this.peerClient.on('peers-changed', () => this.broadcastUiEvent('refresh', { scope: 'peers' }))
    this.peerServer.on('tokens-changed', () => this.broadcastUiEvent('refresh', { scope: 'tokens' }))
    this.peerServer.on('status-changed', () => this.broadcastUiEvent('refresh', { scope: 'status' }))
  }

  async start() {
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath)
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(err => {
        process.stderr.write(`[remote-peer] ipc-server request error: ${err instanceof Error ? err.message : String(err)}\n`)
        try { sendJson(res, 500, { error: '内部服务错误', code: 'hardware' }) } catch {}
      })
    })
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.socketPath, resolve)
    })
    chmodSync(this.socketPath, 0o600)
  }

  async stop() {
    for (const c of [...this.boardEventClients, ...this.uiEventClients]) {
      clearInterval(c.ping)
      try { c.res.end() } catch {}
    }
    this.boardEventClients.clear()
    this.uiEventClients.clear()
    if (this.server) {
      const srv = this.server
      this.server = null
      await new Promise(resolve => {
        srv.closeAllConnections?.()
        srv.close(() => resolve())
      })
    }
    if (existsSync(this.socketPath)) {
      try { unlinkSync(this.socketPath) } catch {}
    }
  }

  broadcastBoardEvent(event) {
    const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
    for (const c of this.boardEventClients) {
      try { c.res.write(frame) } catch {}
    }
  }

  broadcastUiEvent(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const c of this.uiEventClients) {
      try { c.res.write(frame) } catch {}
    }
  }

  openSse(req, res, bucket) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    })
    const ping = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 15_000)
    ping.unref()
    const entry = { res, ping }
    bucket.add(entry)
    res.write(`event: hello\ndata: {"ok":true}\n\n`)
    const close = () => { clearInterval(ping); bucket.delete(entry) }
    res.on('close', close)
  }

  async handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://ipc')
    const pathname = url.pathname

    try {
      // ---------- Generic ExternalBoardBridge endpoints ----------
      if (req.method === 'GET' && pathname === '/events') {
        return this.openSse(req, res, this.boardEventClients)
      }
      if (req.method === 'GET' && pathname === '/boards') {
        return sendJson(res, 200, { boards: this.peerClient.allBoards() })
      }
      if (req.method === 'GET' && pathname === '/boards/console') {
        return this.peerClient.proxyConsole(url.searchParams.get('board') ?? '', url.searchParams.get('die') || undefined, req, res)
      }
      if (req.method === 'GET' && pathname === '/boards/log') {
        const result = await this.peerClient.logBoard(url.searchParams.get('board') ?? '', url.searchParams.get('die') || undefined, Number(url.searchParams.get('lines') ?? 200))
        return sendJson(res, 200, result)
      }
      if (req.method === 'GET' && pathname === '/boards/fastboot/status') {
        const result = await this.peerClient.fastbootStatus(url.searchParams.get('board') ?? '', url.searchParams.get('die') || undefined)
        return sendJson(res, 200, result)
      }
      if (req.method === 'POST' && pathname === '/boards/lock') {
        const body = await readJson(req)
        const abort = new AbortController()
        req.socket.once('close', () => abort.abort())
        const result = await this.peerClient.lockBoard(body.board, body.holder, String(body.purpose ?? ''), body.queue ?? 'none', abort.signal)
        return sendJson(res, 200, result)
      }
      if (req.method === 'POST' && pathname === '/boards/unqueue') {
        const body = await readJson(req)
        await this.peerClient.unqueueBoard(body.board, body.holder)
        return sendJson(res, 200, { ok: true })
      }
      if (req.method === 'POST' && pathname === '/boards/unlock') {
        const body = await readJson(req)
        await this.peerClient.unlockBoard(body.board, body.holder, body.token ?? null)
        return sendJson(res, 200, { ok: true })
      }
      if (req.method === 'POST' && pathname === '/boards/steal') {
        const body = await readJson(req)
        const result = await this.peerClient.stealBoard(body.board, body.holder, String(body.reason ?? ''))
        return sendJson(res, 200, result)
      }
      if (req.method === 'POST' && pathname === '/boards/reset') {
        const body = await readJson(req)
        await this.peerClient.resetBoard(body.board, body.holder, body.token ?? null)
        return sendJson(res, 200, { ok: true })
      }
      if (req.method === 'POST' && pathname === '/boards/fastboot') {
        const body = await readJson(req)
        await this.peerClient.fastbootBoard(body.board, body.holder, body.token ?? null)
        return sendJson(res, 200, { ok: true })
      }
      if (req.method === 'POST' && pathname === '/boards/fastboot/command') {
        const body = await readJson(req)
        const result = await this.peerClient.fastbootCommand(body.board, body.holder, body.token ?? null, body)
        return sendJson(res, 200, result)
      }
      if (req.method === 'POST' && pathname === '/boards/send') {
        const body = await readJson(req)
        const result = await this.peerClient.sendBoard(body.board, body.holder, body.token ?? null, body)
        return sendJson(res, 200, result)
      }
      if (req.method === 'POST' && pathname === '/boards/stage') {
        const body = await readJson(req)
        const result = await this.peerClient.stageBoard(body.board, body.holder, body.token ?? null, body)
        return sendJson(res, 200, result)
      }
      if (req.method === 'POST' && pathname === '/boards/boot') {
        const body = await readJson(req)
        const result = await this.peerClient.bootBoard(body.board, body.holder, body.token ?? null, body)
        return sendJson(res, 200, result)
      }
      if (req.method === 'POST' && pathname === '/boards/flash') {
        const body = await readJson(req)
        const result = await this.peerClient.flashBoard(body.board, body.holder, body.token ?? null, body)
        return sendJson(res, 200, result)
      }

      // ----------「远程互联」Tab UI Management API ----------
      if (req.method === 'GET' && pathname === '/ui/events') {
        return this.openSse(req, res, this.uiEventClients)
      }

      if (req.method === 'GET' && pathname === '/ui/overview') {
        return sendJson(res, 200, await this.buildOverview())
      }

      if (req.method === 'POST' && pathname === '/ui/tokens') {
        const body = await readJson(req)
        return sendJson(res, 200, await this.createShareToken(body))
      }

      const tokenUpdateMatch = pathname.match(/^\/ui\/tokens\/([^/]+)$/)
      if (tokenUpdateMatch) {
        const id = decodeURIComponent(tokenUpdateMatch[1])
        if (req.method === 'POST' || req.method === 'PUT') {
          const body = await readJson(req)
          return sendJson(res, 200, await this.updateShareToken(id, body))
        }
        if (req.method === 'DELETE') {
          await this.deleteShareToken(id)
          return sendJson(res, 200, { ok: true })
        }
      }

      const tokenRotateMatch = pathname.match(/^\/ui\/tokens\/([^/]+)\/rotate$/)
      if (req.method === 'POST' && tokenRotateMatch) {
        const id = decodeURIComponent(tokenRotateMatch[1])
        return sendJson(res, 200, await this.rotateShareToken(id))
      }

      if (req.method === 'POST' && pathname === '/ui/peers') {
        const body = await readJson(req)
        return sendJson(res, 200, await this.createRemotePeer(body))
      }

      if (req.method === 'POST' && pathname === '/ui/peers/test') {
        const body = await readJson(req)
        const resTest = await this.peerClient.testPeer(body)
        return sendJson(res, 200, resTest)
      }

      const peerMatch = pathname.match(/^\/ui\/peers\/([^/]+)$/)
      if (peerMatch) {
        const id = decodeURIComponent(peerMatch[1])
        if (req.method === 'POST' || req.method === 'PUT') {
          const body = await readJson(req)
          return sendJson(res, 200, await this.updateRemotePeer(id, body))
        }
        if (req.method === 'DELETE') {
          this.deleteRemotePeer(id)
          return sendJson(res, 200, { ok: true })
        }
      }

      const peerToggleMatch = pathname.match(/^\/ui\/peers\/([^/]+)\/toggle$/)
      if (req.method === 'POST' && peerToggleMatch) {
        const id = decodeURIComponent(peerToggleMatch[1])
        const body = await readJson(req)
        return sendJson(res, 200, this.toggleRemotePeer(id, body.enabled))
      }

      const peerTestMatch = pathname.match(/^\/ui\/peers\/([^/]+)\/test$/)
      if (req.method === 'POST' && peerTestMatch) {
        const id = decodeURIComponent(peerTestMatch[1])
        const peer = this.db.getRemotePeer(id)
        if (!peer) return sendJson(res, 404, { error: '未找到该远端节点', code: 'not-found' })
        const resTest = await this.peerClient.testPeer(peer)
        return sendJson(res, 200, resTest)
      }

      sendJson(res, 404, { error: '未知模块 IPC 接口', code: 'not-found' })
    } catch (err) {
      if (err instanceof PeerRpcError) {
        return sendJson(res, err.status, { error: err.message, code: err.code ?? 'hardware' })
      }
      const status = typeof err?.status === 'number' ? err.status : 400
      const code = typeof err?.code === 'string' ? err.code : 'invalid'
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err), code })
    }
  }

  async buildOverview() {
    let localSlots = []
    let localBoards = []
    /** Map<tokenId, { board, holder }[]>: local boards currently held through each share token. */
    const heldByToken = new Map()
    try {
      const state = await this.localBoardd.call('GET', '/api/state')
      // Strictly exclude remote-mounted boards & lab boards: remote slots cannot be re-shared!
      const physicalBoards = (state.boards ?? []).filter(b => !b.remote && !b.lab)
      const boardBySlot = new Map(physicalBoards.filter(b => b.slot !== null).map(b => [b.slot, b]))
      localSlots = (state.slots ?? []).map(s => ({
        slot: s.slot,
        label: s.label ?? null,
        kind: s.kind,
        canReset: s.canReset,
        canFastboot: s.canFastboot,
        board: boardBySlot.get(s.slot)?.name ?? null,
        product: boardBySlot.get(s.slot)?.product ?? null,
      }))
      for (const b of physicalBoards) {
        const tokenId = b.lease ? decodeRemoteHolder(b.lease.holder)?.tokenId : null
        if (!tokenId) continue
        if (!heldByToken.has(tokenId)) heldByToken.set(tokenId, [])
        heldByToken.get(tokenId).push({ board: b.name, holder: describeHolder(b.lease.holder) })
      }
      localBoards = physicalBoards.map(b => ({
        name: b.name,
        slot: b.slot,
        product: b.product,
        soc: b.soc,
      }))
    } catch {}

    return {
      self: this.peerServer.statusSummary(),
      localSlots,
      localBoards,
      tokens: this.peerServer.listTokenViews().map(tk => ({ ...tk, held: heldByToken.get(tk.id) ?? [] })),
      peers: this.peerClient.listPeerViews(),
    }
  }

  parseExpiresAt(input, allowPast = false) {
    if (input === null || input === undefined || input === '' || input === 'never') return null
    if (typeof input === 'number' && Number.isFinite(input) && input > 0) {
      return new Date(Date.now() + input * 1000).toISOString()
    }
    const ts = Date.parse(String(input))
    if (!Number.isFinite(ts)) throw Object.assign(new Error('过期时间格式不合法'), { status: 400, code: 'invalid' })
    if (!allowPast && ts <= Date.now()) throw Object.assign(new Error('过期时间必须晚于当前时间'), { status: 400, code: 'invalid' })
    return new Date(ts).toISOString()
  }

  async validateLocalShareSelection(slots, boards) {
    const cleanSlots = [...new Set((Array.isArray(slots) ? slots : []).map(Number).filter(n => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b)
    const cleanBoards = [...new Set((Array.isArray(boards) ? boards : []).map(s => String(s).trim()).filter(Boolean))]
    if (cleanBoards.length) {
      const state = await this.localBoardd.call('GET', '/api/state').catch(() => ({ boards: [] }))
      for (const name of cleanBoards) {
        const found = (state.boards ?? []).find(b => b.name === name)
        if (found?.remote || found?.lab) {
          throw Object.assign(new Error(`远端插槽板子 ${name} 不允许二次分享`), { status: 400, code: 'invalid' })
        }
      }
    }
    return { slots: cleanSlots, boards: cleanBoards }
  }

  async createShareToken(body) {
    const remark = String(body.remark ?? '').trim()
    if (!remark) throw Object.assign(new Error('请填写备注说明该 Token 对应的用户'), { status: 400, code: 'invalid' })
    if (remark.length > 80) throw Object.assign(new Error('备注不能超过 80 个字符'), { status: 400, code: 'invalid' })
    const expiresAt = this.parseExpiresAt(body.expiresAt ?? body.expiresInSeconds ?? null)
    const shareAll = body.shareAll === true
    const { slots, boards } = await this.validateLocalShareSelection(body.slots, body.boards)
    if (!shareAll && !slots.length && !boards.length) {
      throw Object.assign(new Error('请至少选择一个要分享的本机槽位或板子'), { status: 400, code: 'invalid' })
    }
    const generated = generateShareToken()
    const id = generateTokenId()
    this.db.insertShareToken({
      id,
      remark,
      tokenHash: generated.hash,
      tokenPrefix: generated.prefix,
      enabled: body.enabled !== false,
      expiresAt,
      shareAll,
      slots,
      boards,
      permissions: normalizePermissions(body.permissions),
      createdAt: new Date().toISOString(),
    })
    this.broadcastUiEvent('refresh', { scope: 'tokens' })
    const view = this.peerServer.listTokenViews().find(t => t.id === id)
    return {
      token: generated.token,
      address: this.peerServer.advertiseAddress(),
      record: view,
    }
  }

  async updateShareToken(id, body) {
    const existing = this.db.getShareToken(id)
    if (!existing) throw Object.assign(new Error('未找到该分享 Token'), { status: 404, code: 'not-found' })
    const patch = {}
    if (body.remark !== undefined) {
      const remark = String(body.remark).trim()
      if (!remark) throw Object.assign(new Error('备注不能为空'), { status: 400, code: 'invalid' })
      patch.remark = remark
    }
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled)
    if (body.expiresAt !== undefined || body.expiresInSeconds !== undefined) {
      patch.expiresAt = this.parseExpiresAt(body.expiresAt !== undefined ? body.expiresAt : body.expiresInSeconds, true)
    }
    if (body.shareAll !== undefined) patch.shareAll = Boolean(body.shareAll)
    if (body.slots !== undefined || body.boards !== undefined) {
      const validated = await this.validateLocalShareSelection(
        body.slots !== undefined ? body.slots : existing.slots,
        body.boards !== undefined ? body.boards : existing.boards,
      )
      patch.slots = validated.slots
      patch.boards = validated.boards
    }
    if (body.permissions !== undefined) patch.permissions = normalizePermissions(body.permissions)
    this.db.updateShareToken(id, patch)
    await this.peerServer.enforceTokenPolicy(id, false)
    return { record: this.peerServer.listTokenViews().find(t => t.id === id) }
  }

  async rotateShareToken(id) {
    const existing = this.db.getShareToken(id)
    if (!existing) throw Object.assign(new Error('未找到该分享 Token'), { status: 404, code: 'not-found' })
    const generated = generateShareToken()
    this.db.updateShareToken(id, { tokenHash: generated.hash, tokenPrefix: generated.prefix })
    this.peerServer.disconnectTokenClients(id, 'Token 已重置')
    this.broadcastUiEvent('refresh', { scope: 'tokens' })
    return {
      token: generated.token,
      address: this.peerServer.advertiseAddress(),
      record: this.peerServer.listTokenViews().find(t => t.id === id),
    }
  }

  async deleteShareToken(id) {
    const existing = this.db.getShareToken(id)
    if (!existing) throw Object.assign(new Error('未找到该分享 Token'), { status: 404, code: 'not-found' })
    await this.peerServer.enforceTokenPolicy(id, true)
    this.db.deleteShareToken(id)
    this.broadcastUiEvent('refresh', { scope: 'tokens' })
  }

  async createRemotePeer(body) {
    const address = normalizePeerAddress(body.address)
    const token = String(body.token ?? '').trim()
    if (!token) throw Object.assign(new Error('请输入对方提供的 Token'), { status: 400, code: 'invalid' })
    const insecureTls = body.insecureTls === true

    // Perform handshake immediately to validate address/token/expiration and prevent self-connection.
    let tested = null
    if (body.skipVerify !== true) {
      tested = await this.peerClient.testPeer({ address, token, insecureTls })
    }

    const baseAlias = sanitizeAlias(body.alias || tested?.nodeName || new URL(address).hostname, 'peer')
    const taken = new Set(this.db.listRemotePeers().map(p => p.alias))
    let alias = baseAlias
    for (let i = 2; taken.has(alias); i++) alias = `${baseAlias.slice(0, 20)}-${i}`

    const id = generatePeerId()
    this.db.insertRemotePeer({
      id,
      alias,
      remark: typeof body.remark === 'string' && body.remark.trim() ? body.remark.trim() : (tested?.nodeName ?? null),
      address,
      token,
      enabled: body.enabled !== false,
      insecureTls,
      createdAt: new Date().toISOString(),
    })
    if (tested) {
      this.db.updateRemotePeerRuntime(id, {
        remoteNodeId: tested.nodeId ?? null,
        remoteNodeName: tested.nodeName ?? null,
        remoteRemark: tested.remark ?? null,
        remoteExpiresAt: tested.expiresAt ?? null,
        lastError: null,
      })
    }
    if (body.enabled !== false) {
      this.peerClient.startPeer(id)
    }
    this.broadcastUiEvent('refresh', { scope: 'peers' })
    return { peer: this.peerClient.listPeerViews().find(p => p.id === id) }
  }

  async updateRemotePeer(id, body) {
    const existing = this.db.getRemotePeer(id)
    if (!existing) throw Object.assign(new Error('未找到该远端节点'), { status: 404, code: 'not-found' })
    const patch = {}
    if (body.address !== undefined) patch.address = normalizePeerAddress(body.address)
    if (body.token !== undefined && String(body.token).trim()) patch.token = String(body.token).trim()
    if (body.alias !== undefined && String(body.alias).trim()) {
      const alias = sanitizeAlias(body.alias)
      const clash = this.db.listRemotePeers().find(p => p.id !== id && p.alias === alias)
      if (clash) throw Object.assign(new Error(`别名 ${alias} 已被其他远端节点使用`), { status: 409, code: 'conflict' })
      patch.alias = alias
    }
    if (body.remark !== undefined) patch.remark = typeof body.remark === 'string' && body.remark.trim() ? body.remark.trim() : null
    if (body.insecureTls !== undefined) patch.insecureTls = Boolean(body.insecureTls)
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled)

    this.db.updateRemotePeer(id, patch)
    const updated = this.db.getRemotePeer(id)
    if (updated.enabled) this.peerClient.startPeer(id)
    else this.peerClient.stopPeer(id)
    this.broadcastUiEvent('refresh', { scope: 'peers' })
    return { peer: this.peerClient.listPeerViews().find(p => p.id === id) }
  }

  toggleRemotePeer(id, enabled) {
    const existing = this.db.getRemotePeer(id)
    if (!existing) throw Object.assign(new Error('未找到该远端节点'), { status: 404, code: 'not-found' })
    const target = enabled !== undefined ? Boolean(enabled) : !existing.enabled
    this.db.updateRemotePeer(id, { enabled: target })
    if (target) this.peerClient.startPeer(id)
    else this.peerClient.stopPeer(id)
    this.broadcastUiEvent('refresh', { scope: 'peers' })
    return { peer: this.peerClient.listPeerViews().find(p => p.id === id) }
  }

  deleteRemotePeer(id) {
    const existing = this.db.getRemotePeer(id)
    if (!existing) throw Object.assign(new Error('未找到该远端节点'), { status: 404, code: 'not-found' })
    this.peerClient.stopPeer(id)
    this.db.deleteRemotePeer(id)
    this.broadcastUiEvent('refresh', { scope: 'peers' })
  }
}

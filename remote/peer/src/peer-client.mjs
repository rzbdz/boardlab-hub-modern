/**
 * Outbound Peer Client Manager (Connect In).
 * Maintains authenticated SSE + REST connections to configured remote BoardLab peers,
 * projects remote shared slots into local Board objects, translates holder identities seamlessly,
 * and streams SHA-256 deduplicated firmware blobs for fastboot boot/flash.
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createReadStream, statSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import {
  describeHolder,
  legacyCallerFor,
  legacyHolderAliases,
  mapHolderForLocalView,
  normalizePeerAddress,
  parseCaller,
} from './identity.mjs'

const LOCAL_HOLDER_TTL_MS = 30 * 24 * 3600 * 1000
const LOCAL_HOLDER_TOUCH_MS = 3600 * 1000

export class PeerRpcError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * Orders the calls that get a lease token per (peer, remote board, local holder). Locking a board again
 * re-issues its token, so the background claim after a promotion must never land after a caller's own
 * lock or steal: the token that call returned would be dead.
 */
class LeaseCalls {
  constructor() {
    /** Map<key, Set<Promise>>: callers' lock and steal calls in flight. */
    this.calls = new Map()
    /** Map<key, Promise>: the background claim in flight. */
    this.claims = new Map()
  }

  static key(peerId, remoteBoard, holder) {
    return JSON.stringify([peerId, remoteBoard, holder])
  }

  /** Runs a caller's call after any claim in flight, so its token is the last one issued. */
  async call(key, fn) {
    while (this.claims.has(key)) await this.claims.get(key)
    const run = fn()
    const settled = run.then(() => {}, () => {})
    let set = this.calls.get(key)
    if (!set) this.calls.set(key, set = new Set())
    set.add(settled)
    try {
      return await run
    } finally {
      set.delete(settled)
      if (!set.size) this.calls.delete(key)
    }
  }

  /** Runs the background claim once no caller's call is in flight, unless `needed()` then says otherwise. */
  async claim(key, needed, fn) {
    while (this.calls.has(key) || this.claims.has(key)) {
      await Promise.all([...(this.calls.get(key) ?? []), this.claims.get(key)])
    }
    if (!needed()) return
    const run = fn()
    this.claims.set(key, run.then(() => {}, () => {}))
    try {
      await run
    } finally {
      this.claims.delete(key)
    }
  }
}

export class PeerClientManager extends EventEmitter {
  constructor(db, getSelfNodeName) {
    super()
    this.db = db
    this.getSelfNodeName = getSelfNodeName
    /** Map<peerId, PeerConnectionState> */
    this.connections = new Map()
    this.stopped = false
    this.leaseCalls = new LeaseCalls()
    /** Map<localHolder, lastUsedMs>: holders this node has sent, to recognise its own leases on remote hosts. */
    this.localHolders = new Map()
    for (const row of this.db.listLocalHolders(new Date(Date.now() - LOCAL_HOLDER_TTL_MS).toISOString())) {
      const at = Date.parse(row.lastUsedAt) || 0
      if (at >= (this.localHolders.get(row.holder) ?? 0)) this.localHolders.set(row.holder, at)
    }
  }

  rememberHolder(holder) {
    if (typeof holder !== 'string' || !holder) return
    const now = Date.now()
    const last = this.localHolders.get(holder)
    if (last !== undefined && now - last < LOCAL_HOLDER_TOUCH_MS) return
    this.localHolders.set(holder, now)
    try { this.db.touchLocalHolder(holder, new Date(now).toISOString()) } catch {}
  }

  /** The caller sent for `holder`: as is to hosts that advertise agent holders, else in a form they keep apart from people. */
  remoteCaller(peer, holder) {
    this.rememberHolder(holder)
    const raw = typeof holder === 'string' ? holder : ''
    return this.connections.get(peer.id)?.agentHolders ? raw : legacyCallerFor(raw)
  }

  describeLocalView(holder) {
    const self = this.localHolders.has(holder)
    return { ...describeHolder(holder, { local: self }), self }
  }

  mapHolder(peer, holder) {
    return mapHolderForLocalView(holder, this.selfNodeId, peer.alias, this.localHolders.keys())
  }

  get selfNodeId() {
    return this.db.nodeId
  }

  startAll() {
    this.stopped = false
    for (const peer of this.db.listRemotePeers()) {
      if (peer.enabled) this.startPeer(peer.id)
    }
  }

  stopAll() {
    this.stopped = true
    for (const id of [...this.connections.keys()]) {
      this.stopPeer(id, false)
    }
  }

  startPeer(peerId) {
    this.stopPeer(peerId, false)
    const peer = this.db.getRemotePeer(peerId)
    if (!peer || !peer.enabled || this.stopped) return
    const state = {
      peerId,
      connected: false,
      connecting: true,
      sseReq: null,
      reconnectTimer: null,
      backoffMs: 1000,
      boards: [],
      permissions: null,
      agentHolders: false,
      lastError: null,
      stopped: false,
    }
    this.connections.set(peerId, state)
    void this.connectPeer(state).catch(err => this.handlePeerError(state, err))
  }

  stopPeer(peerId, notify = true) {
    const state = this.connections.get(peerId)
    if (!state) return
    state.stopped = true
    state.connected = false
    state.connecting = false
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer)
      state.reconnectTimer = null
    }
    if (state.sseReq) {
      state.sseReq.destroy()
      state.sseReq = null
    }
    const hadBoards = state.boards.length > 0
    state.boards = []
    this.connections.delete(peerId)
    if (notify) {
      this.emit('peers-changed')
      if (hadBoards) this.emit('boards-changed', { type: 'changed', board: null })
    }
  }

  async testPeer(peerConfig) {
    const baseUrl = normalizePeerAddress(peerConfig.address)
    const hs = await this.rpcJson(baseUrl, peerConfig.token, peerConfig.insecureTls, 'GET', '/peer/v1/handshake', undefined, { timeoutMs: 8000 })
    if (hs.nodeId && hs.nodeId === this.selfNodeId) {
      throw new PeerRpcError(400, 'invalid', '不能连接本机自身节点')
    }
    const inv = await this.rpcJson(baseUrl, peerConfig.token, peerConfig.insecureTls, 'GET', '/peer/v1/boards', undefined, { timeoutMs: 8000 })
    return {
      ok: true,
      nodeId: hs.nodeId,
      nodeName: hs.nodeName,
      remark: hs.remark,
      expiresAt: hs.expiresAt ?? null,
      permissions: hs.permissions,
      boardCount: Array.isArray(inv.boards) ? inv.boards.length : 0,
    }
  }

  async connectPeer(state) {
    if (state.stopped || this.stopped) return
    const peer = this.db.getRemotePeer(state.peerId)
    if (!peer || !peer.enabled) return
    state.connecting = true
    this.emit('peers-changed')

    try {
      const baseUrl = normalizePeerAddress(peer.address)
      const hs = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'GET', '/peer/v1/handshake', undefined, { timeoutMs: 8000 })
      if (state.stopped) return
      if (hs.nodeId === this.selfNodeId) {
        throw new PeerRpcError(400, 'invalid', '不能连接本机自身节点')
      }
      // Hosts before 0.2.0 do not advertise agent holders and would make agents people.
      state.agentHolders = hs.agentHolders === true
      this.db.updateRemotePeerRuntime(peer.id, {
        remoteNodeId: hs.nodeId ?? null,
        remoteNodeName: hs.nodeName ?? null,
        remoteRemark: hs.remark ?? null,
        remoteExpiresAt: hs.expiresAt ?? null,
        lastError: null,
      })
      await this.syncPeerBoards(state)
      if (state.stopped) return
      this.openEventStream(state)
    } catch (err) {
      this.handlePeerError(state, err)
    }
  }

  handlePeerError(state, err) {
    if (state.stopped || this.stopped) return
    if (state.sseReq) {
      const req = state.sseReq
      state.sseReq = null
      req.destroy()
    }
    const msg = err instanceof Error ? err.message : String(err)
    state.connected = false
    state.connecting = false
    state.lastError = msg
    try {
      this.db.updateRemotePeerRuntime(state.peerId, { lastError: msg })
    } catch {}
    this.markBoardsOffline(state)
    this.emit('peers-changed')
    // Do not aggressively spin on permanent auth/expiry rejection (still retry slowly in case admin re-enables).
    const delay = (err instanceof PeerRpcError && (err.status === 401 || err.status === 403)) ? 15_000 : state.backoffMs
    if (!state.reconnectTimer) {
      state.backoffMs = Math.min(state.backoffMs * 2, 15_000)
      this.scheduleReconnect(state, delay)
    }
  }

  syncPeerBoardsSafely(state, onSuccess) {
    return this.syncPeerBoards(state).then(
      () => {
        if (onSuccess && !state.stopped && !this.stopped) onSuccess()
      },
      err => {
        this.handlePeerError(state, err)
      },
    )
  }

  scheduleReconnect(state, delayMs) {
    if (state.stopped || this.stopped || state.reconnectTimer) return
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null
      void this.connectPeer(state).catch(err => this.handlePeerError(state, err))
    }, delayMs)
    state.reconnectTimer.unref()
  }

  markBoardsOffline(state) {
    if (!state.boards.length) return
    let changed = false
    state.boards = state.boards.map(b => {
      if (b.remote?.connected) {
        changed = true
        return { ...b, remote: { ...b.remote, connected: false } }
      }
      return b
    })
    if (changed) this.emit('boards-changed', { type: 'changed', board: null })
  }

  openEventStream(state) {
    if (state.stopped || this.stopped) return
    const peer = this.db.getRemotePeer(state.peerId)
    if (!peer || !peer.enabled) return
    const baseUrl = normalizePeerAddress(peer.address)
    const url = new URL('/peer/v1/events', `${baseUrl}/`)
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = send(url, {
      method: 'GET',
      rejectUnauthorized: !peer.insecureTls,
      headers: {
        Authorization: `Bearer ${peer.token}`,
        'X-BoardLab-Node-Id': this.selfNodeId,
        'X-BoardLab-Node-Name': encodeURIComponent(this.getSelfNodeName()),
      },
    }, res => {
      if (state.stopped) { res.destroy(); return }
      const status = res.statusCode ?? 500
      if (status >= 400) {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          if (state.stopped || state.sseReq !== req) return
          let msg = `对端返回 ${status}`
          try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')).error ?? msg } catch {}
          state.sseReq = null
          this.handlePeerError(state, new PeerRpcError(status, null, msg))
        })
        return
      }

      state.connected = true
      state.connecting = false
      state.backoffMs = 1000
      state.lastError = null
      this.db.updateRemotePeerRuntime(peer.id, { lastError: null })
      this.emit('peers-changed')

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
            const payload = JSON.parse(dataLine)
            if (eventName === 'hello') {
              state.agentHolders = payload?.agentHolders === true
            } else if (eventName === 'changed') {
              void this.syncPeerBoardsSafely(state)
            } else if (eventName === 'revoked') {
              const reason = String(payload?.reason ?? 'Token 已失效')
              state.connected = false
              state.lastError = reason
              state.boards = []
              this.db.updateRemotePeerRuntime(peer.id, { lastError: reason })
              this.emit('peers-changed')
              this.emit('boards-changed', { type: 'changed', board: null })
            } else if (eventName === 'lease-granted' && payload?.board) {
              const localBoard = this.localBoardName(peer.alias, payload.board)
              const mappedHolder = this.mapHolder(peer, payload.holder)
              // If this node's user was promoted asynchronously, refresh cached remote token immediately.
              void this.handleAsyncPromotion(peer, payload.board, mappedHolder)
                .catch(() => {})
                .then(() => this.syncPeerBoardsSafely(state, () => {
                  this.emit('boards-changed', { type: 'lease-granted', board: localBoard, holder: mappedHolder })
                }))
            } else if (eventName === 'lease-stolen' && payload?.board) {
              const localBoard = this.localBoardName(peer.alias, payload.board)
              const from = this.mapHolder(peer, payload.from)
              const by = this.mapHolder(peer, payload.by)
              void this.syncPeerBoardsSafely(state, () => {
                this.emit('boards-changed', { type: 'lease-stolen', board: localBoard, from, by, reason: String(payload.reason ?? '') })
              })
            }
          } catch {}
        }
      })

      const onDrop = () => {
        if (state.stopped || state.sseReq !== req) return
        state.connected = false
        state.connecting = false
        state.sseReq = null
        this.markBoardsOffline(state)
        this.emit('peers-changed')
        if (!state.reconnectTimer) {
          this.scheduleReconnect(state, state.backoffMs)
          state.backoffMs = Math.min(state.backoffMs * 2, 15_000)
        }
      }
      res.on('end', onDrop)
      res.on('error', onDrop)
    })

    req.on('error', err => {
      if (state.stopped || state.sseReq !== req) return
      state.sseReq = null
      this.handlePeerError(state, err)
    })
    state.sseReq = req
    req.end()
  }

  async handleAsyncPromotion(peer, remoteBoard, localHolder) {
    // Only a person of this node may claim a lease by name; agents keep the token from their own lock call.
    if (!this.localHolders.has(localHolder) || parseCaller(localHolder).kind !== 'user') return
    // A token cached once the caller's own calls are done means one of them got the lease.
    await this.leaseCalls.claim(LeaseCalls.key(peer.id, remoteBoard, localHolder), () => !this.db.getPeerLeaseToken(peer.id, remoteBoard, localHolder), async () => {
      try {
        const baseUrl = normalizePeerAddress(peer.address)
        const res = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/lock`, {
          purpose: '排队自动晋升',
          queue: 'none',
        }, { caller: this.remoteCaller(peer, localHolder), timeoutMs: 8000 })
        if (res?.token) {
          this.db.setPeerLeaseToken(peer.id, remoteBoard, localHolder, res.token)
        }
      } catch {}
    })
  }

  localBoardName(alias, remoteBoard) {
    return `${alias}-${remoteBoard}`
  }

  async syncPeerBoards(state) {
    const peer = this.db.getRemotePeer(state.peerId)
    if (!peer || !peer.enabled || state.stopped) return
    const baseUrl = normalizePeerAddress(peer.address)
    const data = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'GET', '/peer/v1/boards', undefined, { timeoutMs: 8000 })
    if (state.stopped) return
    const permissions = data.permissions
    state.permissions = permissions
    const peerLabel = peer.remark || peer.alias
    const mapped = (data.boards ?? []).map(item => {
      const rb = item.board
      const localName = this.localBoardName(peer.alias, rb.name)
      const lease = rb.lease
        ? { ...rb.lease, board: localName, holder: this.mapHolder(peer, rb.lease.holder) }
        : null
      const waiters = (rb.waiters ?? []).map(w => ({
        ...w,
        board: localName,
        holder: this.mapHolder(peer, w.holder),
      }))
      const chips = (rb.chips ?? []).map(chip => ({
        board: localName,
        die: chip.die,
        serialPath: null,
        baud: chip.baud ?? 115200,
        alias: null,
        downloadUsbPath: chip.downloadUsbPath ?? null,
        usbId: chip.usbId ?? null,
        lastSeenAt: chip.lastSeenAt ?? null,
        online: Boolean(chip.online),
        gateError: null,
      }))
      return {
        name: localName,
        slot: null,
        serial: rb.serial ?? null,
        product: rb.product ?? null,
        baseMac: rb.baseMac ?? null,
        soc: rb.soc ?? null,
        notes: rb.notes ?? null,
        source: 'remote',
        mode: rb.mode ?? 'unknown',
        chips,
        lease,
        waiters,
        lastSeenAt: rb.lastSeenAt ?? null,
        lab: null,
        remote: {
          moduleId: 'remote-peer',
          peerId: peer.id,
          peerLabel,
          remoteBoard: rb.name,
          remoteSlot: rb.slot ?? null,
          connected: true,
          canReset: Boolean(item.canReset),
          canFastboot: Boolean(item.canFastboot),
          permissions,
        },
      }
    })
    const before = JSON.stringify(state.boards)
    const after = JSON.stringify(mapped)
    state.boards = mapped
    this.db.updateRemotePeerRuntime(peer.id, {
      remoteNodeId: data.nodeId ?? peer.remoteNodeId,
      remoteNodeName: data.nodeName ?? peer.remoteNodeName,
      lastSyncAt: new Date().toISOString(),
      lastError: null,
    })
    if (before !== after) {
      this.emit('boards-changed', { type: 'changed', board: null })
      this.emit('peers-changed')
    }
  }

  allBoards() {
    const out = []
    for (const state of this.connections.values()) {
      out.push(...state.boards)
    }
    return out
  }

  listPeerViews() {
    return this.db.listRemotePeers().map(peer => {
      const st = this.connections.get(peer.id)
      let status
      if (!peer.enabled) status = 'disconnected'
      else if (st?.connected) status = 'connected'
      else if (st?.connecting) status = 'connecting'
      else status = 'error'
      return {
        id: peer.id,
        alias: peer.alias,
        remark: peer.remark,
        address: peer.address,
        hasToken: Boolean(peer.token),
        enabled: peer.enabled,
        insecureTls: peer.insecureTls,
        remoteNodeId: peer.remoteNodeId,
        remoteNodeName: peer.remoteNodeName,
        remoteRemark: peer.remoteRemark,
        remoteExpiresAt: peer.remoteExpiresAt,
        lastSyncAt: peer.lastSyncAt,
        lastError: st?.lastError ?? peer.lastError,
        status,
        permissions: st?.permissions ?? null,
        boards: (st?.boards ?? []).map(b => ({
          name: b.name,
          remoteBoard: b.remote?.remoteBoard,
          remoteSlot: b.remote?.remoteSlot ?? null,
          product: b.product,
          busy: Boolean(b.lease),
          holder: b.lease ? this.describeLocalView(b.lease.holder) : null,
        })),
      }
    })
  }

  resolveBoardTarget(localBoardName) {
    for (const [peerId, state] of this.connections.entries()) {
      const board = state.boards.find(b => b.name === localBoardName)
      if (!board) continue
      const peer = this.db.getRemotePeer(peerId)
      if (!peer || !peer.enabled) throw new PeerRpcError(502, 'hardware', `远端节点已停用`)
      if (!state.connected) throw new PeerRpcError(502, 'hardware', `远端节点 ${peer.alias} 当前已断连`)
      return { peer, state, board, remoteBoard: board.remote.remoteBoard, baseUrl: normalizePeerAddress(peer.address) }
    }
    throw new PeerRpcError(404, 'not-found', `没有这块远端板子：${localBoardName}`)
  }

  resolveLeaseToken(peer, remoteBoard, holder, explicitToken) {
    if (explicitToken) return explicitToken
    // A lease taken before boardd gave agents owners is cached under the holder's old name.
    for (const key of [holder, ...legacyHolderAliases(holder)]) {
      const token = this.db.getPeerLeaseToken(peer.id, remoteBoard, key)
      if (token) return token
    }
    return null
  }

  async lockBoard(localBoardName, holder, purpose, queue, signal) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const res = await this.leaseCalls.call(LeaseCalls.key(peer.id, remoteBoard, holder), async () => {
      const res = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/lock`, {
        purpose,
        queue,
      }, { caller: this.remoteCaller(peer, holder), signal, timeoutMs: queue === 'wait' ? undefined : 30_000 })
      // Queued without a token holds no lease, so a cached token is stale and must not stop the claim at promotion.
      if (res.token || res.queued) this.db.setPeerLeaseToken(peer.id, remoteBoard, holder, res.token ?? null)
      return res
    })
    await this.syncPeerBoards(state).catch(() => {})
    return {
      ...res,
      lease: res.lease ? { ...res.lease, board: localBoardName, holder: this.mapHolder(peer, res.lease.holder) } : null,
    }
  }

  async unqueueBoard(localBoardName, holder) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/unqueue`, {}, { caller: this.remoteCaller(peer, holder), timeoutMs: 15_000 })
    await this.syncPeerBoards(state).catch(() => {})
  }

  async unlockBoard(localBoardName, holder, token) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const leaseToken = this.resolveLeaseToken(peer, remoteBoard, holder, token)
    await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/unlock`, {}, {
      caller: this.remoteCaller(peer, holder),
      leaseToken,
      timeoutMs: 15_000,
    })
    for (const key of [holder, ...legacyHolderAliases(holder)]) this.db.setPeerLeaseToken(peer.id, remoteBoard, key, null)
    await this.syncPeerBoards(state).catch(() => {})
  }

  async stealBoard(localBoardName, holder, reason) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const res = await this.leaseCalls.call(LeaseCalls.key(peer.id, remoteBoard, holder), async () => {
      const res = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/steal`, {
        reason,
      }, { caller: this.remoteCaller(peer, holder), timeoutMs: 15_000 })
      if (res.token) {
        this.db.setPeerLeaseToken(peer.id, remoteBoard, holder, res.token)
      }
      return res
    })
    await this.syncPeerBoards(state).catch(() => {})
    return {
      ...res,
      lease: res.lease ? { ...res.lease, board: localBoardName, holder: this.mapHolder(peer, res.lease.holder) } : null,
    }
  }

  async resetBoard(localBoardName, holder, token) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const leaseToken = this.resolveLeaseToken(peer, remoteBoard, holder, token)
    await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/reset`, {}, {
      caller: this.remoteCaller(peer, holder),
      leaseToken,
      timeoutMs: 60_000,
    })
    await this.syncPeerBoards(state).catch(() => {})
  }

  async fastbootBoard(localBoardName, holder, token) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const leaseToken = this.resolveLeaseToken(peer, remoteBoard, holder, token)
    await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/fastboot`, {}, {
      caller: this.remoteCaller(peer, holder),
      leaseToken,
      timeoutMs: 60_000,
    })
    await this.syncPeerBoards(state).catch(() => {})
  }

  async fastbootStatus(localBoardName, die) {
    const { peer, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const q = new URLSearchParams(die ? { die } : {})
    const qs = q.toString() ? `?${q.toString()}` : ''
    const res = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'GET', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/fastboot/status${qs}`, undefined, { timeoutMs: 15_000 })
    return { ...res, board: localBoardName }
  }

  async fastbootCommand(localBoardName, holder, token, input) {
    const { peer, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const leaseToken = this.resolveLeaseToken(peer, remoteBoard, holder, token)
    return this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/fastboot/command`, {
      die: input.die,
      action: input.action,
      arg: input.arg,
    }, { caller: this.remoteCaller(peer, holder), leaseToken, timeoutMs: 120_000 })
  }

  async logBoard(localBoardName, die, lines = 200) {
    const { peer, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const q = new URLSearchParams({ lines: String(lines), ...(die ? { die } : {}) })
    return this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'GET', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/log?${q.toString()}`, undefined, { timeoutMs: 15_000 })
  }

  async sendBoard(localBoardName, holder, token, input) {
    const { peer, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const leaseToken = this.resolveLeaseToken(peer, remoteBoard, holder, token)
    const timeoutMs = Math.min((input.timeoutMs ?? 15_000) + 15_000, 320_000)
    return this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/send`, {
      die: input.die,
      text: input.text,
      newline: input.newline,
      wait: input.wait,
      timeoutMs: input.timeoutMs,
    }, { caller: this.remoteCaller(peer, holder), leaseToken, timeoutMs })
  }

  proxyConsole(localBoardName, die, req, res) {
    let target
    try {
      target = this.resolveBoardTarget(localBoardName)
    } catch (err) {
      res.writeHead(err.status ?? 502, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: err.message, code: err.code ?? 'hardware' }))
      return
    }
    const { peer, remoteBoard, baseUrl } = target
    const q = new URLSearchParams(die ? { die } : {})
    const qs = q.toString() ? `?${q.toString()}` : ''
    const url = new URL(`/peer/v1/boards/${encodeURIComponent(remoteBoard)}/console${qs}`, `${baseUrl}/`)
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const upstream = send(url, {
      method: 'GET',
      rejectUnauthorized: !peer.insecureTls,
      headers: {
        Authorization: `Bearer ${peer.token}`,
        'X-BoardLab-Node-Id': this.selfNodeId,
        'X-BoardLab-Node-Name': encodeURIComponent(this.getSelfNodeName()),
      },
    }, upRes => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    upstream.on('error', err => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: `连接远端串口失败：${err.message}`, code: 'hardware' }))
      } else {
        res.end()
      }
    })
    res.on('close', () => { if (!res.writableEnded) upstream.destroy() })
    upstream.end()
  }

  async ensureBlobUploaded(peer, baseUrl, localPath, sha256) {
    const exists = await this.headBlob(baseUrl, peer.token, peer.insecureTls, sha256)
    if (exists) return
    await this.putBlob(baseUrl, peer.token, peer.insecureTls, localPath, sha256)
  }

  headBlob(baseUrl, token, insecureTls, sha256) {
    const url = new URL(`/peer/v1/blobs/${sha256}`, `${baseUrl}/`)
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise((resolve, reject) => {
      const req = send(url, {
        method: 'HEAD',
        rejectUnauthorized: !insecureTls,
        headers: {
          Authorization: `Bearer ${token}`,
          'X-BoardLab-Node-Id': this.selfNodeId,
          'X-BoardLab-Node-Name': encodeURIComponent(this.getSelfNodeName()),
        },
      }, res => {
        res.resume()
        if (res.statusCode === 200) return resolve(true)
        if (res.statusCode === 404) return resolve(false)
        reject(new PeerRpcError(res.statusCode ?? 500, res.statusCode === 403 ? 'forbidden' : 'hardware', `检查远端缓存失败 (${res.statusCode})`))
      })
      req.on('error', err => reject(new PeerRpcError(502, 'hardware', `无法连接远端节点：${err.message}`)))
      req.end()
    })
  }

  putBlob(baseUrl, token, insecureTls, localPath, sha256) {
    const size = statSync(localPath).size
    const url = new URL(`/peer/v1/blobs/${sha256}`, `${baseUrl}/`)
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise((resolve, reject) => {
      const req = send(url, {
        method: 'PUT',
        rejectUnauthorized: !insecureTls,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
          'X-BoardLab-Node-Id': this.selfNodeId,
          'X-BoardLab-Node-Name': encodeURIComponent(this.getSelfNodeName()),
        },
      }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode ?? 500
          if (status >= 400) {
            let parsed = {}
            try { parsed = JSON.parse(text) } catch {}
            return reject(new PeerRpcError(status, parsed.code ?? 'hardware', parsed.error ?? `上传镜像失败 (${status})`))
          }
          resolve()
        })
      })
      req.on('error', err => reject(new PeerRpcError(502, 'hardware', `上传镜像失败：${err.message}`)))
      const stream = createReadStream(localPath)
      stream.on('error', err => { req.destroy(err); reject(new PeerRpcError(400, 'invalid', `读取本地文件失败：${err.message}`)) })
      stream.pipe(req)
    })
  }

  async stageBoard(localBoardName, holder, token, input) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const leaseToken = this.resolveLeaseToken(peer, remoteBoard, holder, token)
    const body = { die: input.die, firmware: input.firmware }
    if (input.file?.path && input.file?.sha256) {
      await this.ensureBlobUploaded(peer, baseUrl, input.file.path, input.file.sha256)
      body.sha256 = input.file.sha256
    }
    const res = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/stage`, body, {
      caller: this.remoteCaller(peer, holder),
      leaseToken,
      timeoutMs: 180_000,
    })
    await this.syncPeerBoards(state).catch(() => {})
    return res
  }

  async bootBoard(localBoardName, holder, token, input) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const leaseToken = this.resolveLeaseToken(peer, remoteBoard, holder, token)
    const files = []
    for (const f of input.files ?? []) {
      await this.ensureBlobUploaded(peer, baseUrl, f.path, f.sha256)
      files.push({ sha256: f.sha256, name: f.name })
    }
    const res = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/boot`, {
      die: input.die,
      files,
    }, { caller: this.remoteCaller(peer, holder), leaseToken, timeoutMs: 600_000 })
    await this.syncPeerBoards(state).catch(() => {})
    return res
  }

  async flashBoard(localBoardName, holder, token, input) {
    const { peer, state, remoteBoard, baseUrl } = this.resolveBoardTarget(localBoardName)
    const leaseToken = this.resolveLeaseToken(peer, remoteBoard, holder, token)
    await this.ensureBlobUploaded(peer, baseUrl, input.file.path, input.file.sha256)
    const res = await this.rpcJson(baseUrl, peer.token, peer.insecureTls, 'POST', `/peer/v1/boards/${encodeURIComponent(remoteBoard)}/flash`, {
      die: input.die,
      partition: input.partition,
      sha256: input.file.sha256,
      reboot: input.reboot === true,
    }, { caller: this.remoteCaller(peer, holder), leaseToken, timeoutMs: 600_000 })
    await this.syncPeerBoards(state).catch(() => {})
    return res
  }

  rpcJson(baseUrl, token, insecureTls, method, path, body, options = {}) {
    const url = new URL(path, `${baseUrl}/`)
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    const payload = body === undefined ? undefined : JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = send(url, {
        method,
        signal: options.signal,
        rejectUnauthorized: !insecureTls,
        headers: {
          Authorization: `Bearer ${token}`,
          'X-BoardLab-Node-Id': this.selfNodeId,
          'X-BoardLab-Node-Name': encodeURIComponent(this.getSelfNodeName()),
          ...(options.caller ? { 'X-BoardLab-Caller': encodeURIComponent(options.caller) } : {}),
          ...(options.leaseToken ? { 'X-BoardLab-Lease-Token': options.leaseToken } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
        },
      }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          if (timer) clearTimeout(timer)
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode ?? 500
          if (status >= 400) {
            let parsed = {}
            try { parsed = JSON.parse(text) } catch {}
            return reject(new PeerRpcError(status, parsed.code ?? null, parsed.error ?? (text || `对端返回 ${status}`)))
          }
          if (!text.trim()) return resolve({})
          try {
            resolve(JSON.parse(text))
          } catch {
            resolve(text)
          }
        })
      })
      const timer = options.timeoutMs ? setTimeout(() => {
        req.destroy(new PeerRpcError(504, 'hardware', `请求远端节点超时`))
      }, options.timeoutMs) : null
      req.on('error', err => {
        if (timer) clearTimeout(timer)
        if (err instanceof PeerRpcError) return reject(err)
        if (err.name === 'AbortError') return reject(new PeerRpcError(423, 'locked', '已停止排队'))
        reject(new PeerRpcError(502, 'hardware', `无法连接远端节点：${err.message}`))
      })
      if (payload) req.write(payload)
      req.end()
    })
  }
}

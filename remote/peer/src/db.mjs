/**
 * Module-private SQLite database for remote-peer:
 * - meta (stable node_id)
 * - share_tokens (outbound sharing tokens with remark, expiration, local slots/boards, permissions)
 * - remote_peers (inbound connections to remote BoardLab nodes)
 * - peer_lease_tokens (cached remote lease tokens held by local users/agents)
 * - host_lease_tokens (cached local lease tokens granted to remote tokens, used for clean revoke/expiry unlock)
 * - local_holders (holders this node has sent to remote hosts, used to recognise its own leases there)
 */
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { generateNodeId, normalizePermissions } from './identity.mjs'

export class PeerDb {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    this.dataDir = dataDir
    this.blobsDir = join(dataDir, 'blobs')
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 })
    this.dbFile = join(dataDir, 'peer.sqlite')
    this.db = new DatabaseSync(this.dbFile)
    try { chmodSync(this.dbFile, 0o600) } catch {}
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
    this.init()
  }

  init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS share_tokens (
        id TEXT PRIMARY KEY,
        remark TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        expires_at TEXT,
        share_all INTEGER NOT NULL DEFAULT 0,
        slots TEXT NOT NULL DEFAULT '[]',
        boards TEXT NOT NULL DEFAULT '[]',
        permissions TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_connected_at TEXT,
        last_disconnected_at TEXT,
        last_peer_info TEXT
      );
      CREATE TABLE IF NOT EXISTS remote_peers (
        id TEXT PRIMARY KEY,
        alias TEXT NOT NULL UNIQUE,
        remark TEXT,
        address TEXT NOT NULL,
        token TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        insecure_tls INTEGER NOT NULL DEFAULT 0,
        remote_node_id TEXT,
        remote_node_name TEXT,
        remote_remark TEXT,
        remote_expires_at TEXT,
        last_sync_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS peer_lease_tokens (
        peer_id TEXT NOT NULL REFERENCES remote_peers(id) ON DELETE CASCADE,
        remote_board TEXT NOT NULL,
        local_holder TEXT NOT NULL,
        remote_token TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (peer_id, remote_board, local_holder)
      );
      CREATE TABLE IF NOT EXISTS host_lease_tokens (
        token_id TEXT NOT NULL REFERENCES share_tokens(id) ON DELETE CASCADE,
        local_board TEXT NOT NULL,
        canonical_holder TEXT NOT NULL,
        local_token TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (token_id, local_board, canonical_holder)
      );
      CREATE TABLE IF NOT EXISTS local_holders (
        holder TEXT PRIMARY KEY,
        last_used_at TEXT NOT NULL
      );
    `)
    if (!this.getMeta('node_id')) {
      this.setMeta('node_id', generateNodeId())
    }
  }

  close() {
    this.db.close()
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)
    return row ? String(row.value) : null
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  }

  get nodeId() {
    return this.getMeta('node_id')
  }

  // ---------- share_tokens ----------

  listShareTokens() {
    return this.db.prepare('SELECT * FROM share_tokens ORDER BY created_at DESC').all().map(toShareToken)
  }

  getShareToken(id) {
    const row = this.db.prepare('SELECT * FROM share_tokens WHERE id=?').get(id)
    return row ? toShareToken(row) : null
  }

  findShareTokenByHash(hash) {
    const row = this.db.prepare('SELECT * FROM share_tokens WHERE token_hash=?').get(hash)
    return row ? toShareToken(row) : null
  }

  insertShareToken(record) {
    this.db.prepare(`
      INSERT INTO share_tokens(id, remark, token_hash, token_prefix, enabled, expires_at, share_all, slots, boards, permissions, created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      record.id,
      record.remark,
      record.tokenHash,
      record.tokenPrefix,
      record.enabled ? 1 : 0,
      record.expiresAt ?? null,
      record.shareAll ? 1 : 0,
      JSON.stringify(record.slots ?? []),
      JSON.stringify(record.boards ?? []),
      JSON.stringify(normalizePermissions(record.permissions)),
      record.createdAt,
    )
    return this.getShareToken(record.id)
  }

  updateShareToken(id, patch) {
    const existing = this.getShareToken(id)
    if (!existing) return null
    const next = {
      remark: patch.remark !== undefined ? patch.remark : existing.remark,
      enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (existing.enabled ? 1 : 0),
      expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
      shareAll: patch.shareAll !== undefined ? (patch.shareAll ? 1 : 0) : (existing.shareAll ? 1 : 0),
      slots: patch.slots !== undefined ? patch.slots : existing.slots,
      boards: patch.boards !== undefined ? patch.boards : existing.boards,
      permissions: patch.permissions !== undefined ? normalizePermissions(patch.permissions) : existing.permissions,
      tokenHash: patch.tokenHash ?? existing.tokenHash,
      tokenPrefix: patch.tokenPrefix ?? existing.tokenPrefix,
    }
    this.db.prepare(`
      UPDATE share_tokens
      SET remark=?, enabled=?, expires_at=?, share_all=?, slots=?, boards=?, permissions=?, token_hash=?, token_prefix=?
      WHERE id=?
    `).run(
      next.remark,
      next.enabled,
      next.expiresAt,
      next.shareAll,
      JSON.stringify(next.slots),
      JSON.stringify(next.boards),
      JSON.stringify(next.permissions),
      next.tokenHash,
      next.tokenPrefix,
      id,
    )
    return this.getShareToken(id)
  }

  markTokenConnected(id, peerInfo) {
    const now = new Date().toISOString()
    this.db.prepare('UPDATE share_tokens SET last_connected_at=?, last_peer_info=? WHERE id=?')
      .run(now, JSON.stringify(peerInfo), id)
  }

  markTokenDisconnected(id) {
    const now = new Date().toISOString()
    this.db.prepare('UPDATE share_tokens SET last_disconnected_at=? WHERE id=?').run(now, id)
  }

  deleteShareToken(id) {
    return this.db.prepare('DELETE FROM share_tokens WHERE id=?').run(id).changes > 0
  }

  // ---------- remote_peers ----------

  listRemotePeers() {
    return this.db.prepare('SELECT * FROM remote_peers ORDER BY created_at DESC').all().map(toRemotePeer)
  }

  getRemotePeer(id) {
    const row = this.db.prepare('SELECT * FROM remote_peers WHERE id=?').get(id)
    return row ? toRemotePeer(row) : null
  }

  insertRemotePeer(record) {
    this.db.prepare(`
      INSERT INTO remote_peers(id, alias, remark, address, token, enabled, insecure_tls, created_at)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(
      record.id,
      record.alias,
      record.remark ?? null,
      record.address,
      record.token,
      record.enabled ? 1 : 0,
      record.insecureTls ? 1 : 0,
      record.createdAt,
    )
    return this.getRemotePeer(record.id)
  }

  updateRemotePeer(id, patch) {
    const existing = this.getRemotePeer(id)
    if (!existing) return null
    this.db.prepare(`
      UPDATE remote_peers
      SET alias=?, remark=?, address=?, token=?, enabled=?, insecure_tls=?
      WHERE id=?
    `).run(
      patch.alias !== undefined ? patch.alias : existing.alias,
      patch.remark !== undefined ? patch.remark : existing.remark,
      patch.address !== undefined ? patch.address : existing.address,
      patch.token !== undefined ? patch.token : existing.token,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (existing.enabled ? 1 : 0),
      patch.insecureTls !== undefined ? (patch.insecureTls ? 1 : 0) : (existing.insecureTls ? 1 : 0),
      id,
    )
    return this.getRemotePeer(id)
  }

  updateRemotePeerRuntime(id, patch) {
    const existing = this.getRemotePeer(id)
    if (!existing) return
    this.db.prepare(`
      UPDATE remote_peers
      SET remote_node_id=?, remote_node_name=?, remote_remark=?, remote_expires_at=?, last_sync_at=?, last_error=?
      WHERE id=?
    `).run(
      patch.remoteNodeId !== undefined ? patch.remoteNodeId : existing.remoteNodeId,
      patch.remoteNodeName !== undefined ? patch.remoteNodeName : existing.remoteNodeName,
      patch.remoteRemark !== undefined ? patch.remoteRemark : existing.remoteRemark,
      patch.remoteExpiresAt !== undefined ? patch.remoteExpiresAt : existing.remoteExpiresAt,
      patch.lastSyncAt !== undefined ? patch.lastSyncAt : existing.lastSyncAt,
      patch.lastError !== undefined ? patch.lastError : existing.lastError,
      id,
    )
  }

  deleteRemotePeer(id) {
    return this.db.prepare('DELETE FROM remote_peers WHERE id=?').run(id).changes > 0
  }

  // ---------- lease token caches ----------

  setPeerLeaseToken(peerId, remoteBoard, localHolder, remoteToken) {
    if (!remoteToken) {
      this.db.prepare('DELETE FROM peer_lease_tokens WHERE peer_id=? AND remote_board=? AND local_holder=?')
        .run(peerId, remoteBoard, localHolder)
      return
    }
    this.db.prepare(`
      INSERT INTO peer_lease_tokens(peer_id, remote_board, local_holder, remote_token, updated_at)
      VALUES(?,?,?,?,?)
      ON CONFLICT(peer_id, remote_board, local_holder) DO UPDATE SET remote_token=excluded.remote_token, updated_at=excluded.updated_at
    `).run(peerId, remoteBoard, localHolder, remoteToken, new Date().toISOString())
  }

  getPeerLeaseToken(peerId, remoteBoard, localHolder) {
    const row = this.db.prepare('SELECT remote_token FROM peer_lease_tokens WHERE peer_id=? AND remote_board=? AND local_holder=?')
      .get(peerId, remoteBoard, localHolder)
    return row ? String(row.remote_token) : null
  }

  setHostLeaseToken(tokenId, localBoard, canonicalHolder, localToken) {
    if (!localToken) {
      this.db.prepare('DELETE FROM host_lease_tokens WHERE token_id=? AND local_board=? AND canonical_holder=?')
        .run(tokenId, localBoard, canonicalHolder)
      return
    }
    this.db.prepare(`
      INSERT INTO host_lease_tokens(token_id, local_board, canonical_holder, local_token, updated_at)
      VALUES(?,?,?,?,?)
      ON CONFLICT(token_id, local_board, canonical_holder) DO UPDATE SET local_token=excluded.local_token, updated_at=excluded.updated_at
    `).run(tokenId, localBoard, canonicalHolder, localToken, new Date().toISOString())
  }

  getHostLeaseToken(tokenId, localBoard, canonicalHolder) {
    const row = this.db.prepare('SELECT local_token FROM host_lease_tokens WHERE token_id=? AND local_board=? AND canonical_holder=?')
      .get(tokenId, localBoard, canonicalHolder)
    return row ? String(row.local_token) : null
  }

  // ---------- local holders ----------

  touchLocalHolder(holder, at = new Date().toISOString()) {
    this.db.prepare(`
      INSERT INTO local_holders(holder, last_used_at) VALUES(?,?)
      ON CONFLICT(holder) DO UPDATE SET last_used_at=excluded.last_used_at
    `).run(holder, at)
  }

  /** Holders used since `sinceIso`, plus every holder that still has a cached remote lease token. */
  listLocalHolders(sinceIso) {
    this.db.prepare('DELETE FROM local_holders WHERE last_used_at < ?').run(sinceIso)
    const rows = this.db.prepare(`
      SELECT holder, last_used_at AS at FROM local_holders
      UNION SELECT local_holder AS holder, updated_at AS at FROM peer_lease_tokens
    `).all()
    return rows.map(row => ({ holder: String(row.holder), lastUsedAt: String(row.at) }))
  }

  listHostLeaseTokensForToken(tokenId) {
    return this.db.prepare('SELECT * FROM host_lease_tokens WHERE token_id=?').all(tokenId).map(row => ({
      tokenId: String(row.token_id),
      localBoard: String(row.local_board),
      canonicalHolder: String(row.canonical_holder),
      localToken: String(row.local_token),
    }))
  }

  // ---------- blob cache stats & GC ----------

  blobStats() {
    if (!existsSync(this.blobsDir)) return { count: 0, bytes: 0 }
    let count = 0
    let bytes = 0
    for (const name of readdirSync(this.blobsDir)) {
      if (!/^[0-9a-f]{64}$/.test(name)) continue
      try {
        const st = statSync(join(this.blobsDir, name))
        if (st.isFile()) { count++; bytes += st.size }
      } catch {}
    }
    return { count, bytes }
  }

  purgeBlobs() {
    let removed = 0
    if (!existsSync(this.blobsDir)) return { removed: 0 }
    for (const name of readdirSync(this.blobsDir)) {
      try {
        rmSync(join(this.blobsDir, name), { force: true })
        removed++
      } catch {}
    }
    return { removed }
  }

  gcBlobs(maxGb = 8, maxAgeDays = 3) {
    if (!existsSync(this.blobsDir)) return
    const maxBytes = Math.max(0.25, Number(maxGb) || 8) * 1024 * 1024 * 1024
    const cutoff = Date.now() - maxAgeDays * 86_400_000
    const entries = []
    let total = 0
    for (const name of readdirSync(this.blobsDir)) {
      if (!/^[0-9a-f]{64}$/.test(name)) continue
      const full = join(this.blobsDir, name)
      try {
        const st = statSync(full)
        if (!st.isFile()) continue
        if (st.mtimeMs < cutoff) {
          rmSync(full, { force: true })
          continue
        }
        entries.push({ full, mtimeMs: st.mtimeMs, size: st.size })
        total += st.size
      } catch {}
    }
    if (total <= maxBytes) return
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const item of entries) {
      if (total <= maxBytes) break
      try { rmSync(item.full, { force: true }); total -= item.size } catch {}
    }
  }
}

function parseJson(raw, fallback) {
  try { return JSON.parse(String(raw ?? '')) } catch { return fallback }
}

function toShareToken(row) {
  return {
    id: String(row.id),
    remark: String(row.remark),
    tokenHash: String(row.token_hash),
    tokenPrefix: String(row.token_prefix),
    enabled: row.enabled === 1,
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    shareAll: row.share_all === 1,
    slots: parseJson(row.slots, []),
    boards: parseJson(row.boards, []),
    permissions: normalizePermissions(parseJson(row.permissions, {})),
    createdAt: String(row.created_at),
    lastConnectedAt: row.last_connected_at ? String(row.last_connected_at) : null,
    lastDisconnectedAt: row.last_disconnected_at ? String(row.last_disconnected_at) : null,
    lastPeerInfo: row.last_peer_info ? parseJson(row.last_peer_info, null) : null,
  }
}

function toRemotePeer(row) {
  return {
    id: String(row.id),
    alias: String(row.alias),
    remark: row.remark ? String(row.remark) : null,
    address: String(row.address),
    token: String(row.token),
    enabled: row.enabled === 1,
    insecureTls: row.insecure_tls === 1,
    remoteNodeId: row.remote_node_id ? String(row.remote_node_id) : null,
    remoteNodeName: row.remote_node_name ? String(row.remote_node_name) : null,
    remoteRemark: row.remote_remark ? String(row.remote_remark) : null,
    remoteExpiresAt: row.remote_expires_at ? String(row.remote_expires_at) : null,
    lastSyncAt: row.last_sync_at ? String(row.last_sync_at) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: String(row.created_at),
  }
}

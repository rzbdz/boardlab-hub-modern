/**
 * Identity, token generation, address normalization, and cross-peer holder translation.
 */
import { createHash, randomBytes } from 'node:crypto'

export const DEFAULT_LISTEN_HOST = '0.0.0.0'
export const DEFAULT_LISTEN_PORT = 35679

export const DEFAULT_PERMISSIONS = {
  consoleRead: true,
  control: true,
  ramBoot: true,
  flash: false,
  steal: false,
}

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex')
}

export function generateNodeId() {
  return `n_${randomBytes(4).toString('hex')}`
}

export function generateTokenId() {
  return `tk_${randomBytes(4).toString('hex')}`
}

export function generatePeerId() {
  return `pr_${randomBytes(4).toString('hex')}`
}

export function generateShareToken() {
  const secret = randomBytes(24).toString('base64url')
  const raw = `blp_${secret}`
  return {
    token: raw,
    hash: sha256Hex(raw),
    prefix: raw.slice(0, 12),
  }
}

export function normalizePermissions(input) {
  const src = input && typeof input === 'object' ? input : {}
  return {
    consoleRead: src.consoleRead !== false,
    control: src.control !== false,
    ramBoot: src.ramBoot !== false,
    flash: src.flash === true,
    steal: src.steal === true,
  }
}

/**
 * Normalize user-supplied `host:port` or `http(s)://host:port` into an HTTP(S) base URL without trailing slash.
 */
export function normalizePeerAddress(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('请输入远端地址（例如 192.168.1.10:35679）')
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) && !/^https?:\/\//i.test(raw)) {
    throw new Error(`远端地址只支持 http:// 或 https://（或直接填 地址:端口）：${raw}`)
  }
  const withProto = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  let url
  try {
    url = new URL(withProto)
  } catch {
    throw new Error(`远端地址格式不合法：${raw}`)
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) {
    throw new Error(`远端地址只支持 http:// 或 https://（或直接填 地址:端口）：${raw}`)
  }
  return url.toString().replace(/\/$/, '')
}

export function sanitizeAlias(input, fallback = 'peer') {
  const cleaned = String(input ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  if (!cleaned) return fallback
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `p-${cleaned}`.slice(0, 24)
}

function slugRemark(remark, tokenId) {
  const cleaned = String(remark ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24)
  return cleaned || tokenId
}

/**
 * Encode a remote peer caller into an ASCII, HTTP-header-safe, boardd-valid HOLDER string
 * (`^(user|claude|dsh|workspace):[^\s]{1,120}$`) while preserving caller kind and embedding tokenId + peerNodeId.
 */
export function encodeRemoteHolder({ caller, remark, peerNodeId, tokenId }) {
  const raw = String(caller ?? 'user:remote').trim()
  const match = raw.match(/^(user|claude|dsh|workspace):([^\s]+)$/)
  const kind = match ? match[1] : 'user'
  const localName = (match ? match[2] : raw).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'remote'
  const label = slugRemark(remark, tokenId)
  const node = String(peerNodeId || 'n_unknown').replace(/[^a-z0-9_]/gi, '').slice(0, 16) || 'n_unknown'
  const tk = String(tokenId || 'tk_unknown').replace(/[^a-z0-9_]/gi, '').slice(0, 16) || 'tk_unknown'
  return `${kind}:${localName}@${label}~${node}~${tk}`
}

const REMOTE_HOLDER_RE = /^(user|claude|dsh|workspace):([^@\s]+)@([^~\s]+)~(n_[a-zA-Z0-9_]+)~(tk_[a-zA-Z0-9_]+)$/

export function decodeRemoteHolder(holder) {
  const match = String(holder ?? '').match(REMOTE_HOLDER_RE)
  if (!match) return null
  return {
    kind: match[1],
    localName: match[2],
    remark: match[3],
    peerNodeId: match[4],
    tokenId: match[5],
  }
}

/**
 * Translate a holder string reported by a remote host into how the local client node should display/match it.
 * - Holders originating from THIS node (`peerNodeId === selfNodeId`) map back to `${kind}:${localName}`
 *   so local Web UI (`holder === state.you`) and CLI work seamlessly.
 * - Holders from other remote peers map to `${kind}:${localName}@${remark}`.
 * - Local holders on the remote host map to `${kind}:${localName}@${peerAlias}` so they never collide with local users.
 */
export function mapHolderForLocalView(holder, selfNodeId, peerAlias) {
  const parsed = decodeRemoteHolder(holder)
  if (parsed) {
    if (parsed.peerNodeId === selfNodeId) {
      return `${parsed.kind}:${parsed.localName}`
    }
    return `${parsed.kind}:${parsed.localName}@${parsed.remark}`
  }
  const match = String(holder ?? '').match(/^(user|claude|dsh|workspace):([^\s]+)$/)
  if (!match) return String(holder ?? '')
  return `${match[1]}:${match[2]}@${peerAlias}`
}

export function isTokenExpired(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return false
  const ts = Date.parse(expiresAt)
  return Number.isFinite(ts) && ts <= nowMs
}

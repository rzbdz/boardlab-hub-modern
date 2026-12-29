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

/** Holder prefixes BoardLab accepted before agents named their owner. The list is closed. */
export const LEGACY_AGENT_PREFIXES = ['claude', 'codex', 'mcp', 'dsh', 'workspace']

// boardd accepts at most 120 non-space characters after the kind prefix.
const HOLDER_BODY_MAX = 120
// Name length kept by hosts that do not advertise agent holders (remote-peer 0.1.x).
const V1_NAME_MAX = 40
const OWNER_MAX = 24
const CLIENT_MAX = 20
const DIGEST_LEN = 12

const CLEAN_SEGMENT = /^[A-Za-z0-9._-]+$/
// A person's name and an agent's owner may contain `@` (`user:a@corp.com`); fitSegment replaces it when encoding.
const PERSON_RE = /^user:([^\s~:/]+)$/
const LEGACY_RE = /^(claude|codex|mcp|dsh|workspace):(\S+)$/
const AGENT_RE = /^agent:(?:([^\s:/~]+):)?([^\s:/@~]+)(?:\/(\S+))?$/

function cleanText(raw) {
  return String(raw).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
}

/**
 * Classify a caller as a person or an agent. Only an exact `user:<name>` is a person;
 * legacy prefixes become agents without an owner, and anything unrecognizable is an agent of client `unknown`.
 */
export function parseCaller(caller) {
  const raw = typeof caller === 'string' ? caller : ''
  const person = raw.match(PERSON_RE)
  if (person) return { kind: 'user', name: person[1] }
  const agent = raw.match(AGENT_RE)
  if (agent) return { kind: 'agent', owner: agent[1] ?? null, client: agent[2], session: agent[3] ?? null, opaque: false }
  const legacy = raw.match(LEGACY_RE)
  if (legacy) return { kind: 'agent', owner: null, client: legacy[1], session: legacy[2], opaque: false }
  return { kind: 'agent', owner: null, client: 'unknown', session: raw || null, opaque: true }
}

/**
 * Keep a name segment as is when it is short and plain; otherwise keep a readable prefix and append `~<digest>`.
 * Plain segments never contain `~`, so distinct inputs stay distinct.
 */
function fitSegment(raw, max, force = false) {
  if (!force && raw.length <= max && CLEAN_SEGMENT.test(raw)) return raw
  const digest = sha256Hex(raw).slice(0, DIGEST_LEN)
  return `${cleanText(raw).slice(0, Math.max(0, max - DIGEST_LEN - 1))}~${digest}`
}

function originSuffix({ remark, peerNodeId, tokenId }) {
  const label = slugRemark(remark, tokenId)
  const node = String(peerNodeId || 'n_unknown').replace(/[^a-z0-9_]/gi, '').slice(0, 16) || 'n_unknown'
  const tk = String(tokenId || 'tk_unknown').replace(/[^a-z0-9_]/gi, '').slice(0, 16) || 'tk_unknown'
  return `@${label}~${node}~${tk}`
}

/**
 * Encode a remote peer caller into the holder used on this host:
 * `user:<name>@<remark>~<node>~<token>` for a person and
 * `agent:[<owner>:]<client>[/<session>]@<remark>~<node>~<token>` for everything else.
 * The result is ASCII and fits boardd's `[^\s]{1,120}` after the kind prefix.
 */
export function encodeRemoteHolder({ caller, remark, peerNodeId, tokenId }) {
  const suffix = originSuffix({ remark, peerNodeId, tokenId })
  const budget = HOLDER_BODY_MAX - suffix.length
  const id = parseCaller(caller)
  if (id.kind === 'user') return `user:${fitSegment(id.name, budget)}${suffix}`
  const owner = id.owner ? fitSegment(id.owner, OWNER_MAX) : null
  const client = fitSegment(id.client, CLIENT_MAX)
  const head = owner ? `${owner}:${client}` : client
  const session = id.session ? `/${fitSegment(id.session, budget - head.length - 1, id.opaque)}` : ''
  return `agent:${head}${session}${suffix}`
}

/** The encoding of remote-peer 0.1.x hosts, used to find leases and tokens recorded before the upgrade. */
export function encodeRemoteHolderV1({ caller, remark, peerNodeId, tokenId }) {
  const raw = String(caller ?? 'user:remote').trim()
  const match = raw.match(/^(user|claude|dsh|workspace):([^\s]+)$/)
  const kind = match ? match[1] : 'user'
  const localName = cleanText(match ? match[2] : raw).slice(0, V1_NAME_MAX) || 'remote'
  return `${kind}:${localName}${originSuffix({ remark, peerNodeId, tokenId })}`
}

/**
 * The caller to send to a host that does not advertise agent holders. Such a host keeps `user`, `claude`, `dsh`
 * and `workspace` and turns every other prefix into a person, so agents are sent as `claude:` with owner and client
 * readable and a digest that keeps them apart within the host's 40-character cut.
 */
export function legacyCallerFor(holder) {
  const raw = typeof holder === 'string' ? holder : ''
  const id = parseCaller(raw)
  if (id.kind === 'user') {
    if (id.name.length <= V1_NAME_MAX && CLEAN_SEGMENT.test(id.name)) return raw
    return `user:${cleanText(id.name).slice(0, V1_NAME_MAX - 11)}-${sha256Hex(raw).slice(0, 10)}`
  }
  if (/^(claude|dsh|workspace):[A-Za-z0-9._-]{1,40}$/.test(raw)) return raw
  const parts = [
    id.owner ? cleanText(id.owner).slice(0, 12) : '',
    cleanText(id.client).slice(0, 12),
    id.session ? cleanText(id.session) : '',
  ].filter(Boolean)
  return `claude:${parts.join('.').slice(0, V1_NAME_MAX - 11)}-${sha256Hex(raw).slice(0, 10)}`
}

/** Older names of a local holder: `agent:<owner>:claude/<id>` was `claude:<id>` before boardd gave agents owners. */
export function legacyHolderAliases(holder) {
  const id = parseCaller(holder)
  if (id.kind !== 'agent' || id.opaque || !id.session || !LEGACY_AGENT_PREFIXES.includes(id.client)) return []
  const alias = `${id.client}:${id.session}`
  return alias === holder ? [] : [alias]
}

const REMOTE_HOLDER_RE = /^(user|agent|claude|dsh|workspace):([^@\s]+)@([^~@\s]+)~(n_[a-zA-Z0-9_]+)~(tk_[a-zA-Z0-9_]+)$/

export function decodeRemoteHolder(holder) {
  const match = String(holder ?? '').match(REMOTE_HOLDER_RE)
  if (!match) return null
  const [, prefix, localName, remark, peerNodeId, tokenId] = match
  const base = { prefix, localName, identity: `${prefix}:${localName}`, remark, peerNodeId, tokenId }
  if (prefix === 'user') return { kind: 'user', name: localName, ...base }
  if (prefix !== 'agent') return { kind: 'agent', owner: null, client: prefix, session: localName, ...base }
  const slash = localName.indexOf('/')
  const head = slash >= 0 ? localName.slice(0, slash) : localName
  const session = slash >= 0 ? localName.slice(slash + 1) : null
  const colon = head.indexOf(':')
  return {
    kind: 'agent',
    owner: colon >= 0 ? head.slice(0, colon) : null,
    client: colon >= 0 ? head.slice(colon + 1) : head,
    session,
    ...base,
  }
}

/** Whether a holder encoded on this host belongs to a person. */
export function isRemotePerson(holder) {
  return decodeRemoteHolder(holder)?.kind === 'user'
}

const formsCache = new Map()

/** The holders a host may have recorded for `local`, current encoding first. */
function remoteFormsOf(local, ctx) {
  const key = `${local}\n${ctx.remark}\n${ctx.peerNodeId}\n${ctx.tokenId}`
  let forms = formsCache.get(key)
  if (forms) return forms
  const fallback = new Set()
  for (const caller of [local, ...legacyHolderAliases(local)]) {
    fallback.add(encodeRemoteHolder({ caller, ...ctx }))
    fallback.add(encodeRemoteHolderV1({ caller, ...ctx }))
  }
  fallback.add(encodeRemoteHolderV1({ caller: legacyCallerFor(local), ...ctx }))
  forms = { primary: encodeRemoteHolder({ caller: local, ...ctx }), fallback }
  if (formsCache.size >= 5000) formsCache.clear()
  formsCache.set(key, forms)
  return forms
}

function viewIdentity(parsed) {
  return parsed.prefix === 'user' || parsed.prefix === 'agent'
    ? parsed.identity
    : `agent:${parsed.prefix}/${parsed.localName}`
}

/**
 * Translate a holder string reported by a remote host into how the local client node should display/match it.
 * - Holders originating from THIS node map back to exactly the local holder that took them, found among
 *   `knownLocalHolders` (the holders this node has sent), so the page and CLI can compare for equality.
 * - Holders from other remote peers keep their identity and gain `@<remark>`.
 * - The host's own holders gain `@<peerAlias>` so they never collide with local ones.
 */
export function mapHolderForLocalView(holder, selfNodeId, peerAlias, knownLocalHolders = []) {
  const parsed = decodeRemoteHolder(holder)
  if (parsed) {
    if (parsed.peerNodeId === selfNodeId) {
      const ctx = { remark: parsed.remark, peerNodeId: parsed.peerNodeId, tokenId: parsed.tokenId }
      const known = [...knownLocalHolders]
      const exact = known.find(local => remoteFormsOf(local, ctx).primary === holder)
      if (exact !== undefined) return exact
      const older = known.find(local => remoteFormsOf(local, ctx).fallback.has(holder))
      if (older !== undefined) return older
      return parsed.identity
    }
    return `${viewIdentity(parsed)}@${parsed.remark}`
  }
  const raw = String(holder ?? '')
  if (/^(user|agent):\S+$/.test(raw)) return `${raw}@${peerAlias}`
  const legacy = raw.match(LEGACY_RE)
  if (legacy) return `agent:${legacy[1]}/${legacy[2]}@${peerAlias}`
  return raw
}

/**
 * Who a holder is, for display: a person, or an agent with owner and client, plus its origin (remark or peer alias).
 * A plain holder's origin follows its last `@`; pass `local` for a holder of this node, which has no origin.
 */
export function describeHolder(holder, { local = false } = {}) {
  const encoded = decodeRemoteHolder(holder)
  if (encoded) {
    return encoded.kind === 'user'
      ? { kind: 'user', name: encoded.name, origin: encoded.remark }
      : { kind: 'agent', owner: encoded.owner, client: encoded.client, session: encoded.session, origin: encoded.remark }
  }
  const raw = String(holder ?? '')
  const at = local ? -1 : raw.lastIndexOf('@')
  const origin = at >= 0 ? raw.slice(at + 1) : null
  const id = parseCaller(at >= 0 ? raw.slice(0, at) : raw)
  if (id.kind === 'user') return { kind: 'user', name: id.name, origin }
  return { kind: 'agent', owner: id.owner, client: id.client, session: id.session, origin }
}

export function isTokenExpired(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return false
  const ts = Date.parse(expiresAt)
  return Number.isFinite(ts) && ts <= nowMs
}

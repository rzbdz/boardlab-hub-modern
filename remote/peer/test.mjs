import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// A namespace import keeps the file loadable against older sources, so single tests can be compared across versions.
import * as identity from './src/identity.mjs'
import { PeerDb } from './src/db.mjs'
import { PeerClientManager, PeerRpcError } from './src/peer-client.mjs'
import { PeerServer } from './src/peer-server.mjs'
import { LocalBoarddError } from './src/local-boardd.mjs'

const {
  decodeRemoteHolder,
  describeHolder,
  encodeRemoteHolder,
  encodeRemoteHolderV1,
  generateShareToken,
  isTokenExpired,
  legacyCallerFor,
  mapHolderForLocalView,
  normalizePeerAddress,
} = identity

describe('remote-peer identity helpers', () => {
  it('encodes, decodes, and maps remote holders symmetrically across nodes (ASCII header-safe)', () => {
    const canonical = encodeRemoteHolder({
      caller: 'user:alice',
      remark: 'team-driver',
      peerNodeId: 'n_bbbb1111',
      tokenId: 'tk_1234abcd',
    })
    assert.equal(canonical, 'user:alice@team-driver~n_bbbb1111~tk_1234abcd')
    const parsed = decodeRemoteHolder(canonical)
    assert.equal(parsed.kind, 'user')
    assert.equal(parsed.name, 'alice')
    assert.equal(parsed.remark, 'team-driver')
    assert.equal(parsed.peerNodeId, 'n_bbbb1111')
    assert.equal(parsed.tokenId, 'tk_1234abcd')
    // Pure CJK remark falls back to ASCII tokenId so HTTP headers never fail
    const cjkCanonical = encodeRemoteHolder({
      caller: 'user:alice',
      remark: '张三 驱动组',
      peerNodeId: 'n_bbbb1111',
      tokenId: 'tk_1234abcd',
    })
    assert.match(cjkCanonical, /^user:[\x21-\x7e]{1,120}$/)
    assert.equal(mapHolderForLocalView(cjkCanonical, 'n_bbbb1111', 'lab-a'), 'user:alice')
    // On originating node B -> maps back to local user:alice
    assert.equal(mapHolderForLocalView(canonical, 'n_bbbb1111', 'lab-a'), 'user:alice')
    // On third-party node C -> preserves remote attribution
    assert.equal(mapHolderForLocalView(canonical, 'n_cccc2222', 'lab-a'), 'user:alice@team-driver')
    // Host's own local user -> tagged with peer alias on client nodes
    assert.equal(mapHolderForLocalView('user:admin', 'n_bbbb1111', 'lab-a'), 'user:admin@lab-a')
  })

  it('normalizes host:port and http(s) peer addresses', () => {
    assert.equal(normalizePeerAddress('192.168.1.10:35679'), 'http://192.168.1.10:35679')
    assert.equal(normalizePeerAddress('https://lab.example.com:35679/'), 'https://lab.example.com:35679')
    assert.throws(() => normalizePeerAddress(''), /请输入远端地址/)
    assert.throws(() => normalizePeerAddress('ftp://example.com:21'), /只支持 http/)
  })

  it('evaluates token expiration accurately', () => {
    assert.equal(isTokenExpired(null), false)
    assert.equal(isTokenExpired(new Date(Date.now() + 60_000).toISOString()), false)
    assert.equal(isTokenExpired(new Date(Date.now() - 1000).toISOString()), true)
  })
})

describe('remote-peer PeerDb', () => {
  it('persists stable nodeId, share tokens, and remote peers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peer-db-test-'))
    try {
      const db = new PeerDb(dir)
      const nodeId = db.nodeId
      assert.match(nodeId, /^n_[0-9a-f]{8}$/)

      const gen = generateShareToken()
      db.insertShareToken({
        id: 'tk_test0001',
        remark: '测试用户',
        tokenHash: gen.hash,
        tokenPrefix: gen.prefix,
        enabled: true,
        expiresAt: null,
        shareAll: false,
        slots: [0, 1],
        boards: [],
        permissions: { consoleRead: true, control: true, ramBoot: true, flash: true, steal: false },
        createdAt: new Date().toISOString(),
      })

      const found = db.findShareTokenByHash(gen.hash)
      assert.equal(found.remark, '测试用户')
      assert.deepEqual(found.slots, [0, 1])
      assert.equal(found.permissions.flash, true)
      assert.equal(found.permissions.steal, false)

      db.close()
      const reopened = new PeerDb(dir)
      assert.equal(reopened.nodeId, nodeId)
      assert.equal(reopened.listShareTokens().length, 1)
      reopened.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const check = () => {
      if (predicate()) return resolve()
      if (Date.now() - start >= timeoutMs) return reject(new Error('timed out waiting for condition'))
      setTimeout(check, 15)
    }
    check()
  })
}

async function runShutdownAfterSseEventTest(sseFrame) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-client-test-'))
  const unhandled = []
  const onUnhandled = err => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)

  let sseRes = null
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/peer/v1/handshake') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        ok: true,
        protocolVersion: 1,
        nodeId: 'n_remote01',
        nodeName: 'remote-node',
        tokenId: 'tk_test0001',
        remark: 'remote',
        expiresAt: null,
        permissions: { consoleRead: true, control: true, ramBoot: true, flash: false, steal: false },
      }))
      return
    }
    if (req.method === 'GET' && req.url === '/peer/v1/boards') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        nodeId: 'n_remote01',
        nodeName: 'remote-node',
        permissions: { consoleRead: true, control: true, ramBoot: true, flash: false, steal: false },
        boards: [
          {
            board: { name: 'board-a', slot: 0, mode: 'booted', chips: [], lease: null, waiters: [] },
            canReset: true,
            canFastboot: true,
          },
        ],
      }))
      return
    }
    if (req.method === 'GET' && req.url === '/peer/v1/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      })
      sseRes = res
      res.write('event: hello\ndata: {"ok":true}\n\n')
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  const db = new PeerDb(dir)
  const peerId = 'pr_test0001'
  db.insertRemotePeer({
    id: peerId,
    alias: 'lab-r',
    remark: 'remote-test',
    address: `http://127.0.0.1:${port}`,
    token: 'blp_testtoken',
    enabled: true,
    insecureTls: false,
    createdAt: new Date().toISOString(),
  })

  const client = new PeerClientManager(db, () => 'test-client')
  try {
    client.startPeer(peerId)
    await waitFor(() => {
      const state = client.connections.get(peerId)
      return Boolean(state?.connected && sseRes && client.allBoards().length === 1)
    })

    // Send one last SSE event and immediately shut down the HTTP server so the
    // follow-up GET /peer/v1/boards inside syncPeerBoards fails with ECONNREFUSED.
    sseRes.write(sseFrame)
    sseRes.end()
    const closed = new Promise(resolve => server.close(resolve))
    server.closeAllConnections?.()
    await closed

    await waitFor(() => {
      const state = client.connections.get(peerId)
      return Boolean(state && !state.connected && state.lastError && state.reconnectTimer)
    })
    // Allow any microtasks/IO callbacks to settle and verify no unhandledRejection fired.
    await new Promise(resolve => setTimeout(resolve, 50))

    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join('; ')}`)
    const state = client.connections.get(peerId)
    assert.equal(state.connected, false)
    assert.ok(state.lastError)
    assert.ok(state.reconnectTimer)
    assert.equal(client.listPeerViews()[0].status, 'error')
    assert.equal(client.allBoards()[0].remote.connected, false)
  } finally {
    client.stopAll()
    process.off('unhandledRejection', onUnhandled)
    if (server.listening) {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('remote-peer PeerClientManager', () => {
  it('handles peer shutdown right after SSE changed event without unhandledRejection', async () => {
    await runShutdownAfterSseEventTest('event: changed\ndata: {"board":null}\n\n')
  })

  it('handles peer shutdown right after SSE lease-granted and lease-stolen events without unhandledRejection', async () => {
    await runShutdownAfterSseEventTest('event: lease-granted\ndata: {"board":"board-a","holder":"user:alice"}\n\n')
    await runShutdownAfterSseEventTest('event: lease-stolen\ndata: {"board":"board-a","from":"user:alice","by":"user:bob","reason":"urgent"}\n\n')
  })
})

const ORIGIN = { remark: 'team-driver', peerNodeId: 'n_bbbb1111', tokenId: 'tk_1234abcd' }
const SUFFIX = '@team-driver~n_bbbb1111~tk_1234abcd'
const UUID_A = '0f8e4c2a-9b7d-4e61-a3c5-1d2e3f4a5b6c'
const UUID_B = '0f8e4c2a-9b7d-4e61-a3c5-1d2e3f4a5b6d'
const TOO_LONG = `${UUID_A}-${UUID_A}-${UUID_B}`
// What an installed boardd accepts (BoardLab fe191bd).
const INSTALLED_HOLDER = /^(user|claude|codex|dsh|workspace|mcp|agent):[^\s]{1,120}$/

function assertValidHolder(holder) {
  assert.match(holder, INSTALLED_HOLDER, holder)
  assert.match(holder, /^[\x21-\x7e]+$/, `not header-safe: ${holder}`)
}

describe('remote-peer holder kinds', () => {
  it('encodes people as user: and agents as agent: with owner and client', () => {
    assert.equal(encodeRemoteHolder({ caller: 'user:troy', ...ORIGIN }), `user:troy${SUFFIX}`)
    assert.equal(encodeRemoteHolder({ caller: 'agent:troy:codex/s1', ...ORIGIN }), `agent:troy:codex/s1${SUFFIX}`)
    assert.equal(encodeRemoteHolder({ caller: 'agent:troy:nightly', ...ORIGIN }), `agent:troy:nightly${SUFFIX}`)
    assert.equal(encodeRemoteHolder({ caller: 'agent:codex/s1', ...ORIGIN }), `agent:codex/s1${SUFFIX}`)
    // A legacy prefix is the same agent as the owner-less form a newer peer would send.
    assert.equal(encodeRemoteHolder({ caller: 'codex:s1', ...ORIGIN }), encodeRemoteHolder({ caller: 'agent:codex/s1', ...ORIGIN }))
    for (const prefix of ['claude', 'codex', 'mcp', 'dsh', 'workspace']) {
      const holder = encodeRemoteHolder({ caller: `${prefix}:abc`, ...ORIGIN })
      assert.equal(holder, `agent:${prefix}/abc${SUFFIX}`)
      assert.equal(decodeRemoteHolder(holder).kind, 'agent')
    }
    const decoded = decodeRemoteHolder(`agent:troy:codex/s1${SUFFIX}`)
    assert.equal(decoded.kind, 'agent')
    assert.equal(decoded.owner, 'troy')
    assert.equal(decoded.client, 'codex')
    assert.equal(decoded.session, 's1')
  })

  it('never makes an impersonated or unrecognizable caller a person', () => {
    const attempts = ['user:x y', ' user:x', 'user:x ', 'USER:x', 'User:x', 'agent:user:x', 'user:', 'user:a~b', 'agent:codex@lab-b/s1', 'user:x@lab-b~n_bbbb1111~tk_1234abcd', 'x', '', undefined, null, 'user:x\n', 'person:x']
    for (const caller of attempts) {
      const holder = encodeRemoteHolder({ caller, ...ORIGIN })
      assert.ok(holder.startsWith('agent:'), `${JSON.stringify(caller)} became ${holder}`)
      assert.notEqual(decodeRemoteHolder(holder)?.kind, 'user', `${JSON.stringify(caller)} decodes as a person`)
      assertValidHolder(holder)
    }
    // An owner named "user" is still an agent.
    const owned = decodeRemoteHolder(encodeRemoteHolder({ caller: 'agent:user:x', ...ORIGIN }))
    assert.equal(owned.owner, 'user')
    assert.equal(owned.client, 'x')
    // Distinct garbage stays distinct.
    assert.notEqual(
      encodeRemoteHolder({ caller: 'user:x y', ...ORIGIN }),
      encodeRemoteHolder({ caller: 'user:x z', ...ORIGIN }),
    )
  })

  it('keeps @ in a person\'s name and an agent\'s owner without mistaking it for an origin', () => {
    const self = 'n_bbbb1111'
    const person = encodeRemoteHolder({ caller: 'user:a@corp.com', ...ORIGIN })
    const agent = encodeRemoteHolder({ caller: 'agent:a@corp.com:codex/s1', ...ORIGIN })
    const session = encodeRemoteHolder({ caller: 'agent:troy:codex/s@1', ...ORIGIN })
    for (const holder of [person, agent, session]) {
      assertValidHolder(holder)
      assert.equal(holder.split('@').length, 2, holder)
      assert.ok(holder.endsWith(SUFFIX), holder)
    }
    assert.match(person, /^user:a_corp\.com~[0-9a-f]{12}@/)
    assert.equal(decodeRemoteHolder(person).kind, 'user')
    const decoded = decodeRemoteHolder(agent)
    assert.equal(decoded.kind, 'agent')
    assert.match(decoded.owner, /^a_corp\.com~[0-9a-f]{12}$/)
    assert.equal(decoded.client, 'codex')
    assert.equal(decoded.session, 's1')
    // Distinct from the names their characters are replaced with.
    assert.notEqual(person, encodeRemoteHolder({ caller: 'user:a_corp.com', ...ORIGIN }))
    assert.notEqual(agent, encodeRemoteHolder({ caller: 'agent:a_corp.com:codex/s1', ...ORIGIN }))
    assert.notEqual(session, encodeRemoteHolder({ caller: 'agent:troy:codex/s_1', ...ORIGIN }))
    // Back to the exact local strings, from new and from old hosts.
    const known = ['user:a_corp.com', 'user:a@corp.com', 'agent:a@corp.com:codex/s1', 'agent:a_corp.com:codex/s1']
    for (const local of known) {
      assert.equal(mapHolderForLocalView(encodeRemoteHolder({ caller: local, ...ORIGIN }), self, 'lab-a', known), local)
      assert.equal(mapHolderForLocalView(encodeRemoteHolderV1({ caller: legacyCallerFor(local), ...ORIGIN }), self, 'lab-a', known), local)
    }
    // Old hosts keep such a person a person.
    const oldForm = legacyCallerFor('user:a@corp.com')
    assert.match(oldForm, /^user:a_corp\.com-[0-9a-f]{10}$/)
    assert.ok(encodeRemoteHolderV1({ caller: oldForm, ...ORIGIN }).startsWith('user:'))
    assert.ok(legacyCallerFor('agent:a@corp.com:codex/s1').startsWith('claude:a_corp.com.codex.'))
    // The host's own holders: the origin follows the last @.
    assert.equal(mapHolderForLocalView('user:a@corp.com', 'n_cccc2222', 'lab-a'), 'user:a@corp.com@lab-a')
    assert.deepEqual(describeHolder('user:a@corp.com@lab-a'), { kind: 'user', name: 'a@corp.com', origin: 'lab-a' })
    assert.deepEqual(describeHolder('agent:a@corp.com:codex/s1@lab-a'), { kind: 'agent', owner: 'a@corp.com', client: 'codex', session: 's1', origin: 'lab-a' })
    // A holder of this node has no origin.
    assert.deepEqual(describeHolder('user:a@corp.com', { local: true }), { kind: 'user', name: 'a@corp.com', origin: null })
  })

  it('keeps distinct holders distinct, also with long sessions and replaced characters', () => {
    const longName = 'a'.repeat(130)
    const callers = [
      'user:b', 'agent:b:codex/s1', 'agent:b:codex/s2', 'user:a', 'agent:a:codex/s1', 'agent:a:codex',
      'agent:x:codex/s1', 'codex:s1', 'claude:s1',
      `agent:troy:codex/${UUID_A}`, `agent:troy:codex/${UUID_B}`,
      `agent:troy:codex/${UUID_A}-${UUID_A}-${UUID_A}`, `agent:troy:codex/${TOO_LONG}`,
      `user:${longName}`, `user:${longName}b`,
      `agent:${longName}:codex/s1`, `agent:${longName}b:codex/s1`,
      'agent:b:codex/会话 1', 'agent:b:codex/会话 2', 'user:张三', 'user:李四', 'user:a.b', 'user:a_b',
      'user:a@corp.com', 'user:a_corp.com', 'agent:a@corp.com:codex/s1', 'agent:a_corp.com:codex/s1', 'agent:troy:codex/s@1', 'agent:troy:codex/s_1',
    ]
    const origins = [ORIGIN, { remark: 'team-driver', peerNodeId: 'n_cccc2222', tokenId: 'tk_1234abcd' }, { remark: '张三', peerNodeId: 'n_bbbb1111', tokenId: 'tk_9999ffff' }]
    const seen = new Map()
    for (const origin of origins) {
      for (const caller of callers) {
        const holder = encodeRemoteHolder({ caller, ...origin })
        assertValidHolder(holder)
        assert.ok(!seen.has(holder), `${caller} collides with ${seen.get(holder)}: ${holder}`)
        seen.set(holder, caller)
      }
    }
    // A UUID session fits unchanged; a session too long to fit keeps owner and client readable.
    assert.equal(encodeRemoteHolder({ caller: `agent:troy:codex/${UUID_A}`, ...ORIGIN }), `agent:troy:codex/${UUID_A}${SUFFIX}`)
    const long = decodeRemoteHolder(encodeRemoteHolder({ caller: `agent:troy:codex/${TOO_LONG}`, ...ORIGIN }))
    assert.equal(long.owner, 'troy')
    assert.equal(long.client, 'codex')
    assert.match(long.session, /^0f8e4c2a-.*~[0-9a-f]{12}$/)
  })

  it('maps holders from this node back to exactly the local holder, others with owner, client and origin', () => {
    const self = 'n_bbbb1111'
    const longAgent = `agent:troy:codex/${TOO_LONG}`
    const known = ['user:troy', 'agent:troy:codex/s1', longAgent, 'user:张三', 'agent:troy:claude/abc']
    assert.match(encodeRemoteHolder({ caller: longAgent, ...ORIGIN }), /~[0-9a-f]{12}@/)
    for (const local of known) {
      const host = encodeRemoteHolder({ caller: local, ...ORIGIN })
      assert.equal(mapHolderForLocalView(host, self, 'lab-a', known), local)
      // From a host that does not advertise agent holders.
      const oldHost = encodeRemoteHolderV1({ caller: legacyCallerFor(local), ...ORIGIN })
      assert.equal(mapHolderForLocalView(oldHost, self, 'lab-a', known), local)
    }
    // Old forms still held on a host: before boardd gave agents owners this agent was `claude:abc`.
    assert.equal(mapHolderForLocalView(`claude:abc${SUFFIX}`, self, 'lab-a', known), 'agent:troy:claude/abc')
    assert.equal(mapHolderForLocalView(`agent:claude/abc${SUFFIX}`, self, 'lab-a', known), 'agent:troy:claude/abc')
    assert.equal(mapHolderForLocalView(`user:troy${SUFFIX}`, self, 'lab-a', []), 'user:troy')
    assert.equal(mapHolderForLocalView(`claude:abc${SUFFIX}`, self, 'lab-a', []), 'claude:abc')
    // A local person named like an agent's old person form is not confused with that agent.
    const sneaky = ['agent:troy:codex/s1', 'user:agent_troy_codex_s1']
    assert.equal(mapHolderForLocalView(`user:agent_troy_codex_s1${SUFFIX}`, self, 'lab-a', sneaky), 'user:agent_troy_codex_s1')

    // Other peers keep owner, client and the remark.
    assert.equal(mapHolderForLocalView(`agent:a:codex/s2${SUFFIX}`, 'n_cccc2222', 'lab-a'), 'agent:a:codex/s2@team-driver')
    assert.equal(mapHolderForLocalView(`claude:abc${SUFFIX}`, 'n_cccc2222', 'lab-a'), 'agent:claude/abc@team-driver')
    // The host's own holders gain the peer alias.
    assert.equal(mapHolderForLocalView('agent:admin:codex/s9', self, 'lab-a'), 'agent:admin:codex/s9@lab-a')
    assert.equal(mapHolderForLocalView('codex:s9', self, 'lab-a'), 'agent:codex/s9@lab-a')
    assert.equal(mapHolderForLocalView('user:admin', self, 'lab-a'), 'user:admin@lab-a')
  })

  it('sends hosts without agent holders a form they keep apart from people', () => {
    const agent = legacyCallerFor(`agent:troy:codex/${UUID_A}`)
    assert.match(agent, /^claude:troy\.codex\.0f8e4c2a/)
    const other = legacyCallerFor(`agent:troy:codex/${UUID_B}`)
    // 0.1.x hosts keep `claude:` and cut names at 40 characters: both stay agents and distinct.
    const a = encodeRemoteHolderV1({ caller: agent, ...ORIGIN })
    const b = encodeRemoteHolderV1({ caller: other, ...ORIGIN })
    assert.ok(a.startsWith('claude:') && b.startsWith('claude:'))
    assert.notEqual(a, b)
    for (const caller of ['codex:abc', 'mcp:abc', 'agent:user:x', 'user:x y', '']) {
      assert.ok(encodeRemoteHolderV1({ caller: legacyCallerFor(caller), ...ORIGIN }).startsWith('claude:'), caller)
    }
    assert.equal(legacyCallerFor('user:troy'), 'user:troy')
    assert.equal(legacyCallerFor('claude:abc'), 'claude:abc')
  })

  it('describes holders as a person or as an owner\'s client with origin', () => {
    assert.deepEqual(describeHolder('user:troy'), { kind: 'user', name: 'troy', origin: null })
    assert.deepEqual(describeHolder('agent:troy:codex/s1@lab-a'), { kind: 'agent', owner: 'troy', client: 'codex', session: 's1', origin: 'lab-a' })
    assert.deepEqual(describeHolder(`agent:codex/s1${SUFFIX}`), { kind: 'agent', owner: null, client: 'codex', session: 's1', origin: 'team-driver' })
  })
})

/** A boardd stand-in with the lease rules of BoardLab: tokens prove a lease, people may also match by name. */
class FakeBoardd {
  constructor({ normalize = holder => holder } = {}) {
    this.normalize = normalize
    this.lease = null
    this.waiters = []
    this.seen = []
  }

  subscribeEvents() { return () => {} }

  state() {
    return {
      slots: [{ slot: 0, canReset: true, canFastboot: true }],
      boards: [{ name: 'k3', slot: 0, mode: 'booted', chips: [], lease: this.lease?.lease ?? null, waiters: this.waiters.map(holder => ({ board: 'k3', holder })) }],
    }
  }

  grant(holder) {
    const token = `tok-${Math.random().toString(36).slice(2)}`
    this.lease = { lease: { board: 'k3', holder, purpose: 'p' }, token }
    return { lease: this.lease.lease, token, queued: null }
  }

  authorize(holder, token) {
    if (!this.lease) throw new LocalBoarddError(423, 'locked', '请先拿锁')
    const ok = token ? token === this.lease.token : holder.startsWith('user:') && holder === this.lease.lease.holder
    if (!ok) throw new LocalBoarddError(423, 'locked', `正被 ${this.lease.lease.holder} 使用`)
  }

  async call(method, path, body = {}, options = {}) {
    if (path === '/api/state') return this.state()
    const holder = this.normalize(options.holder)
    if (!INSTALLED_HOLDER.test(holder)) throw new LocalBoarddError(400, 'invalid', `持有人格式不对：${holder}`)
    this.seen.push({ path, holder })
    switch (path) {
      case '/api/lock':
        if (this.lease?.lease.holder === holder) return this.grant(holder)
        if (this.lease) {
          if (body.queue === 'join') { this.waiters.push(holder); return { lease: null, token: null, queued: { position: this.waiters.length } } }
          throw new LocalBoarddError(423, 'locked', `正被 ${this.lease.lease.holder} 使用`)
        }
        return this.grant(holder)
      case '/api/steal':
        if (!holder.startsWith('user:')) throw new LocalBoarddError(403, 'forbidden', '只有人可以抢锁')
        return this.grant(holder)
      case '/api/unlock':
      case '/api/reset':
        this.authorize(holder, body.token)
        if (path === '/api/unlock') this.lease = null
        return {}
      case '/api/unqueue': {
        const idx = this.waiters.indexOf(holder)
        if (idx < 0) throw new LocalBoarddError(404, 'not-found', '你没有排队')
        this.waiters.splice(idx, 1)
        return {}
      }
      default:
        throw new LocalBoarddError(404, 'not-found', path)
    }
  }
}

// A newer boardd fills in owners for bare legacy prefixes and leaves holders with an origin alone.
function newBoarddNormalize(holder) {
  if (holder.includes('@')) return holder
  const legacy = holder.match(/^(claude|codex|mcp|dsh|workspace):(\S+)$/)
  if (legacy) return `agent:troy:${legacy[1]}/${legacy[2]}`
  if (!/^(user|agent):/.test(holder)) throw new LocalBoarddError(400, 'invalid', holder)
  return holder
}

function peerCall(port, method, path, { token, caller, nodeId = 'n_client01', leaseToken, body } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        Authorization: `Bearer ${token}`,
        'X-BoardLab-Node-Id': nodeId,
        ...(caller !== undefined ? { 'X-BoardLab-Caller': encodeURIComponent(caller) } : {}),
        ...(leaseToken ? { 'X-BoardLab-Lease-Token': leaseToken } : {}),
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = {}
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, body: json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function withHost(fn, { normalize } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-host-test-'))
  const db = new PeerDb(dir)
  const gen = generateShareToken()
  db.insertShareToken({
    id: 'tk_host0001',
    remark: 'team-b',
    tokenHash: gen.hash,
    tokenPrefix: gen.prefix,
    enabled: true,
    expiresAt: null,
    shareAll: true,
    slots: [],
    boards: [],
    permissions: { consoleRead: true, control: true, ramBoot: true, flash: false, steal: true },
    createdAt: new Date().toISOString(),
  })
  const boardd = new FakeBoardd({ normalize })
  const server = new PeerServer(db, boardd, { listenHost: '127.0.0.1', listenPort: 0, nodeName: 'host-a' })
  await server.start()
  try {
    await fn({ port: server.actualPort, token: gen.token, boardd, db, server })
  } finally {
    await server.stop()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withClient(address, token, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-client-test-'))
  const db = new PeerDb(dir)
  db.insertRemotePeer({
    id: 'pr_host0001',
    alias: 'lab-a',
    remark: null,
    address,
    token,
    enabled: true,
    insecureTls: false,
    createdAt: new Date().toISOString(),
  })
  const client = new PeerClientManager(db, () => 'client-b')
  try {
    client.startPeer('pr_host0001')
    await waitFor(() => client.connections.get('pr_host0001')?.connected && client.allBoards().length === 1)
    await fn({ client, db, state: client.connections.get('pr_host0001') })
  } finally {
    client.stopAll()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('remote-peer host identities', () => {
  it('refuses steal from callers that are not people (old client sending legacy prefixes)', async () => {
    await withHost(async ({ port, token, boardd }) => {
      for (const caller of ['codex:abc', 'claude:abc', 'agent:troy:codex/s1', 'agent:user:x', 'USER:x', ' user:x', 'user:x y', '']) {
        const res = await peerCall(port, 'POST', '/peer/v1/boards/k3/steal', { token, caller, body: { reason: '急用' } })
        assert.equal(res.status, 403, caller)
        assert.match(res.body.error, /只有人可以抢锁/)
      }
      assert.equal(boardd.seen.filter(s => s.path === '/api/steal').length, 0)
      const ok = await peerCall(port, 'POST', '/peer/v1/boards/k3/steal', { token, caller: 'user:troy', body: { reason: '急用' } })
      assert.equal(ok.status, 200)
      assert.equal(ok.body.lease.holder, 'user:troy@team-b~n_client01~tk_host0001')
      // A person whose name contains @ is still a person.
      const mail = await peerCall(port, 'POST', '/peer/v1/boards/k3/steal', { token, caller: 'user:a@corp.com', body: { reason: '急用' } })
      assert.equal(mail.status, 200)
      assert.match(mail.body.lease.holder, /^user:a_corp\.com~[0-9a-f]{12}@team-b~n_client01~tk_host0001$/)
      // And may use its lease by name, without the token.
      const byName = await peerCall(port, 'POST', '/peer/v1/boards/k3/reset', { token, caller: 'user:a@corp.com', body: {} })
      assert.equal(byName.status, 200)
    })
  })

  it('encodes legacy callers of not-yet-upgraded peers as agents without owner', async () => {
    await withHost(async ({ port, token, boardd }) => {
      const res = await peerCall(port, 'POST', '/peer/v1/boards/k3/lock', { token, caller: 'codex:abc', body: { purpose: 'p' } })
      assert.equal(res.status, 200)
      assert.equal(res.body.lease.holder, 'agent:codex/abc@team-b~n_client01~tk_host0001')
      // An agent cannot use the lease by name, only with its token.
      const byName = await peerCall(port, 'POST', '/peer/v1/boards/k3/reset', { token, caller: 'codex:abc', body: {} })
      assert.equal(byName.status, 423)
      const withToken = await peerCall(port, 'POST', '/peer/v1/boards/k3/unlock', { token, caller: 'codex:abc', leaseToken: res.body.token, body: {} })
      assert.equal(withToken.status, 200)
      assert.equal(boardd.lease, null)
    })
  })

  it('lets a person use and release a lease taken before the upgrade by name', async () => {
    await withHost(async ({ port, token, boardd, db }) => {
      const caller = `user:${'p'.repeat(70)}`
      const origin = { remark: 'team-b', peerNodeId: 'n_client01', tokenId: 'tk_host0001' }
      const oldHolder = encodeRemoteHolderV1({ caller, ...origin })
      assert.notEqual(oldHolder, encodeRemoteHolder({ caller, ...origin }))
      const granted = boardd.grant(oldHolder)
      db.setHostLeaseToken('tk_host0001', 'k3', oldHolder, granted.token)
      const reset = await peerCall(port, 'POST', '/peer/v1/boards/k3/reset', { token, caller, body: {} })
      assert.equal(reset.status, 200)
      const unlock = await peerCall(port, 'POST', '/peer/v1/boards/k3/unlock', { token, caller, body: {} })
      assert.equal(unlock.status, 200)
      assert.equal(boardd.lease, null)
      assert.equal(db.getHostLeaseToken('tk_host0001', 'k3', oldHolder), null)
    })
  })

  it('withdraws a queue entry made before the upgrade', async () => {
    await withHost(async ({ port, token, boardd }) => {
      boardd.grant('user:someone')
      boardd.waiters.push(encodeRemoteHolderV1({ caller: 'claude:abc', remark: 'team-b', peerNodeId: 'n_client01', tokenId: 'tk_host0001' }))
      const res = await peerCall(port, 'POST', '/peer/v1/boards/k3/unqueue', { token, caller: 'claude:abc', body: {} })
      assert.equal(res.status, 200)
      assert.deepEqual(boardd.waiters, [])
    })
  })
})

describe('remote-peer mixed versions', () => {
  for (const [label, normalize] of [['an installed boardd', undefined], ['a boardd that normalizes holders', newBoarddNormalize]]) {
    it(`new client to new host keeps agents and people apart on ${label}`, async () => {
      await withHost(async ({ port, token, boardd }) => {
        await withClient(`http://127.0.0.1:${port}`, token, async ({ client, state, db }) => {
          assert.equal(state.agentHolders, true)
          const agent = `agent:troy:codex/${UUID_A}`
          const lock = await client.lockBoard('lab-a-k3', agent, 'p', 'none')
          assert.equal(lock.lease.holder, agent)
          const hostHolder = boardd.lease.lease.holder
          assert.equal(hostHolder, `${agent}@team-b~${db.nodeId}~tk_host0001`)
          await client.syncPeerBoards(state)
          assert.equal(client.allBoards()[0].lease.holder, agent)
          const view = client.listPeerViews()[0].boards[0].holder
          assert.deepEqual(view, { kind: 'agent', owner: 'troy', client: 'codex', session: UUID_A, origin: null, self: true })
          // Another session of the same agent is a different holder and cannot use the lease.
          await assert.rejects(client.resetBoard('lab-a-k3', `agent:troy:codex/${UUID_B}`, null), /正被/)
          await assert.rejects(client.stealBoard('lab-a-k3', agent, '急用'), /只有人可以抢锁/)
          await client.unlockBoard('lab-a-k3', agent, null)
          assert.equal(boardd.lease, null)
          // A person named with @ maps back exactly and is shown without an origin.
          const mail = await client.lockBoard('lab-a-k3', 'user:a@corp.com', 'p', 'none')
          assert.equal(mail.lease.holder, 'user:a@corp.com')
          assert.deepEqual(client.listPeerViews()[0].boards[0].holder, { kind: 'user', name: 'a@corp.com', origin: null, self: true })
          await client.unlockBoard('lab-a-k3', 'user:a@corp.com', null)
        })
      }, { normalize })
    })
  }

  it('old client to new host: legacy prefixes become agents (see host tests); people keep their name', async () => {
    await withHost(async ({ port, token }) => {
      const res = await peerCall(port, 'POST', '/peer/v1/boards/k3/lock', { token, caller: 'user:alice', body: { purpose: 'p' } })
      assert.equal(res.body.lease.holder, 'user:alice@team-b~n_client01~tk_host0001')
      // The same form a 0.1.x host used, so an old client still recognises its own lease.
      assert.equal(res.body.lease.holder, encodeRemoteHolderV1({ caller: 'user:alice', remark: 'team-b', peerNodeId: 'n_client01', tokenId: 'tk_host0001' }))
    })
  })

  it('new client to old host sends agents as non-people and follows a host upgraded while connected', async () => {
    const callers = []
    let modern = false
    let lease = null
    let sse = null
    const server = createServer((req, res) => {
      const json = body => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (req.url === '/peer/v1/handshake') {
        return json({ ok: true, protocolVersion: 1, ...(modern ? { agentHolders: true } : {}), nodeId: 'n_host0001', nodeName: 'host', tokenId: 'tk_host0001', remark: 'team-b', permissions: { control: true } })
      }
      if (req.url === '/peer/v1/boards') {
        return json({ nodeId: 'n_host0001', permissions: { control: true }, boards: [{ board: { name: 'k3', slot: 0, chips: [], lease, waiters: [] }, canReset: true }] })
      }
      if (req.url === '/peer/v1/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`event: hello\ndata: ${JSON.stringify(modern ? { ok: true, agentHolders: true } : { ok: true })}\n\n`)
        sse = res
        return
      }
      if (req.url === '/peer/v1/boards/k3/lock') {
        const caller = decodeURIComponent(String(req.headers['x-boardlab-caller']))
        callers.push(caller)
        const encode = modern ? encodeRemoteHolder : encodeRemoteHolderV1
        lease = { board: 'k3', holder: encode({ caller, remark: 'team-b', peerNodeId: String(req.headers['x-boardlab-node-id']), tokenId: 'tk_host0001' }), purpose: 'p' }
        return json({ lease, token: 'tok' })
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      await withClient(`http://127.0.0.1:${server.address().port}`, 'blp_x', async ({ client, state }) => {
        assert.equal(state.agentHolders, false)
        const agent = `agent:troy:codex/${UUID_A}`
        const locked = await client.lockBoard('lab-a-k3', agent, 'p', 'none')
        assert.match(callers[0], /^claude:troy\.codex\./)
        assert.ok(lease.holder.startsWith('claude:'), lease.holder)
        assert.equal(locked.lease.holder, agent)
        await client.lockBoard('lab-a-k3', 'user:alice', 'p', 'none')
        assert.equal(callers[1], 'user:alice')
        assert.equal(client.allBoards()[0].lease.holder, 'user:alice')

        // The host's module is upgraded: its event stream drops and the client reconnects.
        modern = true
        sse.end()
        await waitFor(() => state.agentHolders === true && state.connected, 8000)
        await client.lockBoard('lab-a-k3', agent, 'p', 'none')
        assert.equal(callers[2], agent)
        assert.ok(lease.holder.startsWith('agent:troy:codex/'))
        assert.equal(client.allBoards()[0].lease.holder, agent)
      })
    } finally {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('finds a lease token cached before boardd gave agents owners', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peer-db-test-'))
    try {
      const db = new PeerDb(dir)
      db.insertRemotePeer({ id: 'pr_x', alias: 'lab-a', remark: null, address: 'http://127.0.0.1:1', token: 't', enabled: true, insecureTls: false, createdAt: new Date().toISOString() })
      db.setPeerLeaseToken('pr_x', 'k3', 'claude:abc', 'old-token')
      const client = new PeerClientManager(db, () => 'client')
      const peer = db.getRemotePeer('pr_x')
      assert.equal(client.resolveLeaseToken(peer, 'k3', 'agent:troy:claude/abc', null), 'old-token')
      assert.equal(client.resolveLeaseToken(peer, 'k3', 'agent:troy:codex/abc', null), null)
      // The holder with a cached token is known, so its old lease maps back to it after a restart.
      assert.ok(client.localHolders.has('claude:abc'))
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

const CLAIM_PURPOSE = '排队自动晋升'

/**
 * A host at the client's RPC boundary. Lock and steal requests wait until the test processes them, and each
 * one processed issues a new token, as boardd does for a holder locking again.
 */
class ScheduledHost {
  constructor() {
    this.lease = null
    this.waiters = []
    this.pending = []
    this.processed = []
    this.issued = 0
    this.arrived = null
  }

  install(client) {
    client.rpcJson = (baseUrl, token, insecureTls, method, path, body, options = {}) => {
      if (method === 'GET') {
        return Promise.resolve({ boards: [{ board: { name: 'k3', slot: 0, chips: [], lease: this.lease?.lease ?? null, waiters: [] }, canReset: true }] })
      }
      const action = path.split('/').pop()
      if (action === 'reset') {
        return this.lease && options.leaseToken === this.lease.token
          ? Promise.resolve({ ok: true })
          : Promise.reject(new PeerRpcError(423, 'locked', `正被 ${this.lease?.lease.holder} 使用`))
      }
      return new Promise((resolve, reject) => {
        this.pending.push({ action, caller: options.caller, body, resolve, reject })
        this.arrived?.()
      })
    }
  }

  grant(holder) {
    const token = `tok-${++this.issued}`
    this.lease = { lease: { board: 'k3', holder, purpose: 'p' }, token }
    return { lease: this.lease.lease, token, queued: null }
  }

  process(req) {
    this.processed.push(req)
    if (req.action === 'steal' || !this.lease || this.lease.lease.holder === req.caller) return req.resolve(this.grant(req.caller))
    if (req.body.queue === 'join' || req.body.queue === 'wait') {
      this.waiters.push({ holder: req.caller, resolve: req.body.queue === 'wait' ? req.resolve : null })
      if (req.body.queue === 'join') req.resolve({ lease: null, token: null, queued: { position: this.waiters.length } })
      return
    }
    req.reject(new PeerRpcError(423, 'locked', `正被 ${this.lease.lease.holder} 使用`))
  }

  /** Processes the requests in flight with a background claim last, the order that would kill a caller's token. */
  flush() {
    const claim = req => (req.body?.purpose === CLAIM_PURPOSE ? 1 : 0)
    for (const req of this.pending.splice(0).sort((a, b) => claim(a) - claim(b))) this.process(req)
  }

  /** The lease ends and boardd gives it to the first waiter; a `wait` call returns its token now. */
  promote() {
    const next = this.waiters.shift()
    const granted = this.grant(next.holder)
    next.resolve?.(granted)
  }

  /** Processes requests as they arrive until `done` settles. */
  async drive(done) {
    let finished = false
    const settled = done.then(() => { finished = true }, () => { finished = true })
    for (;;) {
      this.flush()
      if (finished) return done
      await Promise.race([settled, new Promise(resolve => { this.arrived = resolve })])
      this.arrived = null
    }
  }
}

async function withScheduledHost(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'peer-client-test-'))
  const db = new PeerDb(dir)
  db.insertRemotePeer({ id: 'pr_x', alias: 'lab-a', remark: null, address: 'http://127.0.0.1:1', token: 't', enabled: true, insecureTls: false, createdAt: new Date().toISOString() })
  const client = new PeerClientManager(db, () => 'client')
  client.connections.set('pr_x', { peerId: 'pr_x', connected: true, agentHolders: true, stopped: false, boards: [{ name: 'lab-a-k3', remote: { remoteBoard: 'k3' } }] })
  const host = new ScheduledHost()
  host.install(client)
  try {
    await fn({ client, host, peer: db.getRemotePeer('pr_x') })
  } finally {
    client.stopAll()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const PERSON = 'user:a@corp.com'

async function queueBehindOther(client, host) {
  host.grant('user:other')
  const queued = await host.drive(client.lockBoard('lab-a-k3', PERSON, 'p', 'join'))
  assert.ok(queued.queued)
  assert.equal(queued.token, null)
}

describe('remote-peer promotion of a queued person', () => {
  const orders = {
    'claim, then the person locks': (client, peer) => {
      const claim = client.handleAsyncPromotion(peer, 'k3', PERSON)
      return [client.lockBoard('lab-a-k3', PERSON, 'p', 'none'), claim]
    },
    'the person locks, then the event arrives': (client, peer) => {
      const lock = client.lockBoard('lab-a-k3', PERSON, 'p', 'none')
      return [lock, client.handleAsyncPromotion(peer, 'k3', PERSON)]
    },
    'claim, then the person steals': (client, peer) => {
      const claim = client.handleAsyncPromotion(peer, 'k3', PERSON)
      return [client.stealBoard('lab-a-k3', PERSON, '急用'), claim]
    },
  }
  for (const [label, start] of Object.entries(orders)) {
    it(`keeps the token a caller got valid: ${label}`, async () => {
      await withScheduledHost(async ({ client, host, peer }) => {
        await queueBehindOther(client, host)
        host.promote()
        const [call, claim] = start(client, peer)
        await host.drive(Promise.all([call, claim]))
        const { token } = await call
        assert.equal(token, host.lease.token)
        assert.equal(client.resolveLeaseToken(peer, 'k3', PERSON, null), token)
        await client.resetBoard('lab-a-k3', PERSON, token)
      })
    })
  }

  it('leaves a promoted wait call its token and claims nothing', async () => {
    await withScheduledHost(async ({ client, host, peer }) => {
      host.grant('user:other')
      const wait = client.lockBoard('lab-a-k3', PERSON, 'p', 'wait')
      host.flush()
      const before = host.processed.length
      host.promote()
      const claim = client.handleAsyncPromotion(peer, 'k3', PERSON)
      await host.drive(Promise.all([wait, claim]))
      const { token } = await wait
      assert.equal(host.processed.length, before)
      assert.equal(token, host.lease.token)
      assert.equal(client.resolveLeaseToken(peer, 'k3', PERSON, null), token)
      await client.resetBoard('lab-a-k3', PERSON, token)
    })
  })

  for (const stale of [false, true]) {
    it(`claims a promoted lease once${stale ? ' over a stale token of an earlier lease' : ''}`, async () => {
      await withScheduledHost(async ({ client, host, peer }) => {
        if (stale) {
          await host.drive(client.lockBoard('lab-a-k3', PERSON, 'p', 'none'))
          assert.ok(client.resolveLeaseToken(peer, 'k3', PERSON, null))
        }
        await queueBehindOther(client, host)
        host.promote()
        const before = host.processed.length
        await host.drive(client.handleAsyncPromotion(peer, 'k3', PERSON))
        const claims = host.processed.slice(before)
        assert.deepEqual(claims.map(req => req.body.purpose), [CLAIM_PURPOSE])
        assert.equal(client.resolveLeaseToken(peer, 'k3', PERSON, null), host.lease.token)
        await client.resetBoard('lab-a-k3', PERSON, null)
      })
    })
  }
})

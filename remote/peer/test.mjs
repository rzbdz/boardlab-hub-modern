import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  decodeRemoteHolder,
  encodeRemoteHolder,
  generateShareToken,
  isTokenExpired,
  mapHolderForLocalView,
  normalizePeerAddress,
} from './src/identity.mjs'
import { PeerDb } from './src/db.mjs'
import { PeerClientManager } from './src/peer-client.mjs'

describe('remote-peer identity helpers', () => {
  it('encodes, decodes, and maps remote holders symmetrically across nodes (ASCII header-safe)', () => {
    const canonical = encodeRemoteHolder({
      caller: 'user:alice',
      remark: 'team-driver',
      peerNodeId: 'n_bbbb1111',
      tokenId: 'tk_1234abcd',
    })
    assert.match(canonical, /^(user|claude|dsh|workspace):[\x21-\x7e]{1,120}$/)
    const parsed = decodeRemoteHolder(canonical)
    assert.deepEqual(parsed, {
      kind: 'user',
      localName: 'alice',
      remark: 'team-driver',
      peerNodeId: 'n_bbbb1111',
      tokenId: 'tk_1234abcd',
    })
    // Pure CJK remark falls back to ASCII tokenId so HTTP headers never fail
    const cjkCanonical = encodeRemoteHolder({
      caller: 'user:alice',
      remark: '张三 驱动组',
      peerNodeId: 'n_bbbb1111',
      tokenId: 'tk_1234abcd',
    })
    assert.match(cjkCanonical, /^(user|claude|dsh|workspace):[\x21-\x7e]{1,120}$/)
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

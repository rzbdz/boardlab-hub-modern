import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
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

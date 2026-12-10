/**
 * Entry point for the out-of-process `remote-peer` module.
 * Speaks JSON-RPC 2.0 over stdin/stdout with boardd, emits `$/ipcReady` once its local IPC socket is up,
 * listens for `$/configChanged` / `$/boarddReady`, and runs the Peer HTTP(S) Server + Peer Client Manager.
 */
import { createInterface } from 'node:readline'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PeerDb } from './db.mjs'
import { LocalBoarddClient } from './local-boardd.mjs'
import { PeerServer } from './peer-server.mjs'
import { PeerClientManager } from './peer-client.mjs'
import { IpcServer } from './ipc-server.mjs'

function parseInitialConfig() {
  try {
    return process.env.BOARDS_MODULE_CONFIG ? JSON.parse(process.env.BOARDS_MODULE_CONFIG) : {}
  } catch {
    return {}
  }
}

const dataDir = process.env.BOARDS_MODULE_DATA_DIR || join(tmpdir(), `boardlab-remote-peer-${process.pid}`)
mkdirSync(dataDir, { recursive: true, mode: 0o700 })

const db = new PeerDb(dataDir)
const localBoardd = new LocalBoarddClient(process.env.BOARDS_SOCKET || null)
const initialConfig = parseInitialConfig()
const peerServer = new PeerServer(db, localBoardd, initialConfig)
const peerClient = new PeerClientManager(db, () => peerServer.nodeName)
const ipcSocketPath = join(dataDir, 'ipc.sock')
const ipcServer = new IpcServer(ipcSocketPath, { db, localBoardd, peerServer, peerClient })

function notifyParent(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
}

async function boot() {
  await ipcServer.start()
  await peerServer.start()
  peerClient.startAll()
  notifyParent('$/ipcReady', { ipcSocket: ipcSocketPath })
}

async function handleRequest(msg) {
  const params = msg.params ?? {}
  switch (msg.method) {
    case 'action/status':
      return {
        ok: true,
        server: peerServer.statusSummary(),
        tokens: peerServer.listTokenViews().length,
        connectedTokens: peerServer.listTokenViews().filter(t => t.status === 'connected').length,
        peers: peerClient.listPeerViews().length,
        connectedPeers: peerClient.listPeerViews().filter(p => p.status === 'connected').length,
      }
    case 'action/purge-blobs':
      return { ok: true, ...db.purgeBlobs() }
    case 'ping':
      return { ok: true, pid: process.pid, ipcSocket: ipcSocketPath, listenPort: peerServer.actualPort }
    default:
      throw new Error(`未知方法：${msg.method}`)
  }
}

async function handleNotification(msg) {
  const params = msg.params ?? {}
  if (msg.method === '$/configChanged' && params.config && typeof params.config === 'object') {
    await peerServer.reconfigure(params.config)
  } else if (msg.method === '$/boarddReady' && typeof params.socketPath === 'string' && params.socketPath) {
    localBoardd.setSocketPath(params.socketPath)
  }
}

async function handleLine(line) {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  if (msg.jsonrpc !== '2.0') return
  if (msg.id === undefined) {
    try { await handleNotification(msg) } catch {}
    return
  }
  try {
    const result = await handleRequest(msg)
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n')
  } catch (err) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    }) + '\n')
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  void handleLine(line).catch(err => {
    process.stderr.write(`[remote-peer] stdin line handler error: ${err instanceof Error ? err.message : String(err)}\n`)
  })
})

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  try { peerClient.stopAll() } catch {}
  try { await peerServer.stop() } catch {}
  try { await ipcServer.stop() } catch {}
  try { db.close() } catch {}
  process.exit(0)
}

process.on('unhandledRejection', err => {
  process.stderr.write(`[remote-peer] unhandledRejection: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
})

process.on('SIGTERM', () => { void shutdown().catch(() => process.exit(1)) })
process.on('SIGINT', () => { void shutdown().catch(() => process.exit(1)) })

void boot().catch(err => {
  process.stderr.write(`remote-peer boot failed: ${err instanceof Error ? err.stack : String(err)}\n`)
  process.exit(1)
})

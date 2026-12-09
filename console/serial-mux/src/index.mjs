/**
 * Entry point for the `console-serial-mux` module.
 * Speaks JSON-RPC 2.0 over stdio to BoardLab's ModuleManager and hosts a local Unix socket IPC server
 * implementing the `console-backend` contract.
 */
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DEFAULT_REPO_URL, detectSerialMux, installManagedSerialMux } from './installer.mjs'
import { ConsoleIpcServer } from './ipc-server.mjs'
import { SerialMuxClient } from './mux-client.mjs'

const dataDir = process.env.BOARDS_MODULE_DATA_DIR || join(tmpdir(), 'boardlab-console-serial-mux')
mkdirSync(dataDir, { recursive: true, mode: 0o700 })

let config = {}
try {
  if (process.env.BOARDS_MODULE_CONFIG) config = JSON.parse(process.env.BOARDS_MODULE_CONFIG)
} catch {}

let lastInstallError = null
let installInFlight = null
let detected = detectSerialMux({ config, dataDir })
let muxClient = new SerialMuxClient(detected.serialMuxHome)

function buildDynamicActions(info) {
  const actions = [{ id: 'env-status', label: '检查环境' }]
  if (info.source === 'managed') {
    actions.push({ id: 'install-mux', label: '更新 serial-mux' })
  } else if (info.source === 'none') {
    actions.push({ id: 'install-mux', label: '安装 serial-mux' })
  }
  return actions
}

function emitUiActions(info = detected) {
  sendRpc({ jsonrpc: '2.0', method: '$/uiActions', params: { actions: buildDynamicActions(info) } })
}

function refreshEnv() {
  const prevSource = detected?.source
  detected = detectSerialMux({ config, dataDir })
  if (muxClient.home !== detected.serialMuxHome) {
    muxClient = new SerialMuxClient(detected.serialMuxHome)
  }
  if (prevSource !== undefined && prevSource !== detected.source) {
    emitUiActions(detected)
  }
  return detected
}

function formatEnvSummary(info) {
  const lines = []
  if (info.ok) {
    const sourceLabel = {
      system: '复用系统已安装版本',
      managed: '模块独立托管版本（venv）',
      configured: '手动指定路径',
    }[info.source] || info.source
    lines.push(`serial-mux：${info.binPath}（${sourceLabel}）`)
    lines.push(`smtty：${info.smttyPath || '未找到'}`)
  } else {
    lines.push(`serial-mux：未安装${lastInstallError ? `（自动安装失败：${lastInstallError}）` : ''}`)
  }
  lines.push(`运行目录 (SERIAL_MUX_HOME)：${info.serialMuxHome}`)
  lines.push(`在线串口守护进程：${muxClient.onlineAliases().length} 个`)
  if (!info.pathInfo.inPath && info.source === 'managed') {
    lines.push(`提示：${info.pathInfo.localBinDir} 尚未加入 PATH，如需在终端直接使用 smtty，可执行：`)
    lines.push(info.pathInfo.exportHint)
  }
  return lines.join('\n')
}

async function ensureInstalled({ force = false } = {}) {
  refreshEnv()
  if (!force && detected.ok) {
    return {
      ok: true,
      reused: true,
      ...detected,
      message: formatEnvSummary(detected),
    }
  }
  if (installInFlight) return installInFlight
  installInFlight = (async () => {
    try {
      lastInstallError = null
      const repoUrl = (typeof config.repoUrl === 'string' && config.repoUrl.trim()) || DEFAULT_REPO_URL
      const res = await installManagedSerialMux({ dataDir, repoUrl })
      refreshEnv()
      emitUiActions(detected)
      ipc.broadcastOnline(true)
      const note = res.linked.length ? `已软链到：${res.linked.join('、')}` : ''
      const skipNote = res.skipped.length ? `保留已有文件未覆盖：${res.skipped.join('、')}` : ''
      const msg = [formatEnvSummary(detected), note, skipNote].filter(Boolean).join('\n')
      return { ...res, message: msg }
    } catch (error) {
      lastInstallError = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      installInFlight = null
    }
  })()
  return installInFlight
}

async function requireBinPath() {
  refreshEnv()
  if (detected.ok && detected.binPath) return detected.binPath
  if (config.autoInstall !== false) {
    await ensureInstalled({ force: false })
    if (detected.ok && detected.binPath) return detected.binPath
  }
  throw new Error(detected.error || '未安装 serial-mux，请在模块设置中点击「安装 / 更新 serial-mux」')
}

const ipcSocket = join(dataDir, 'ipc.sock')
const ipc = new ConsoleIpcServer(ipcSocket, {
  onlineAliases: () => {
    refreshEnv()
    return muxClient.onlineAliases()
  },
  envStatus: () => {
    const info = refreshEnv()
    return {
      ...info,
      onlineCount: muxClient.onlineAliases().length,
      installing: Boolean(installInFlight),
      lastInstallError,
    }
  },
  startAlias: async (adapter, alias) => {
    const binPath = await requireBinPath()
    return muxClient.startAlias(binPath, adapter, alias)
  },
  stopAlias: async (alias) => {
    const binPath = await requireBinPath()
    return muxClient.stopAlias(binPath, alias)
  },
  stopAll: async () => {
    const binPath = await requireBinPath()
    return muxClient.stopAll(binPath)
  },
  gate: async (alias, gate) => {
    refreshEnv()
    return muxClient.gate(alias, gate)
  },
  open: async (alias, token) => {
    refreshEnv()
    return muxClient.open(alias, { token })
  },
  send: async (alias, buf, token) => {
    refreshEnv()
    const session = await muxClient.open(alias, { token })
    try {
      session.send(buf)
      await new Promise(r => setTimeout(r, 20))
    } finally {
      session.close()
    }
  },
})

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

async function handleRequest(msg) {
  const { id, method, params } = msg
  const reply = result => { if (id !== undefined) sendRpc({ jsonrpc: '2.0', id, result }) }
  const fail = error => {
    if (id !== undefined) {
      sendRpc({ jsonrpc: '2.0', id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } })
    }
  }

  try {
    if (method === '$/configChanged') {
      if (params?.config && typeof params.config === 'object') {
        config = params.config
        refreshEnv()
        emitUiActions(detected)
        ipc.broadcastOnline(true)
      }
      return
    }
    if (method === '$/boarddReady') {
      return
    }
    if (method === 'action/env-status') {
      const info = refreshEnv()
      return reply({ ok: info.ok, ...info, message: formatEnvSummary(info) })
    }
    if (method === 'action/install-mux') {
      const info = refreshEnv()
      if (info.source === 'system') {
        return reply({
          ok: true,
          reused: true,
          ...info,
          message: `检测到系统已安装 serial-mux（${info.binPath}），将直接复用，无需重复安装。\n${formatEnvSummary(info)}`,
        })
      }
      const res = await ensureInstalled({ force: true })
      return reply(res)
    }
    return reply({ ok: true })
  } catch (error) {
    fail(error)
  }
}

await ipc.start()
sendRpc({ jsonrpc: '2.0', method: '$/ipcReady', params: { ipcSocket } })
emitUiActions(detected)

// Background auto-install if serial-mux is missing and autoInstall is enabled.
if (!detected.ok && config.autoInstall !== false) {
  void ensureInstalled({ force: false }).catch(() => {})
}

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  try {
    const msg = JSON.parse(trimmed)
    void handleRequest(msg)
  } catch {}
})

const shutdown = async () => {
  await ipc.stop().catch(() => {})
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown())
process.on('SIGINT', () => void shutdown())

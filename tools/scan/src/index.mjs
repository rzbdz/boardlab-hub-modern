import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const DEFAULT_CONFIG = {
  usbId: '361c:1001',
  productPattern: 'minor-board-info: product_name=(\\S+).*crc=ok',
  minorMs: 4000,
  windowMs: 4000,
  quietMs: 1200,
  settleMaxMs: 15000,
  bootSettleMaxMs: 60000,
  rounds: 2,
}

function resolveFirmware(config) {
  const customPath = config?.__files?.['minor-board-info']
  const defaultPath = join(MODULE_DIR, 'assets', 'minor-board-info.bin')
  const filePath = typeof customPath === 'string' && customPath && existsSync(customPath) ? customPath : defaultPath
  const isCustom = filePath !== defaultPath
  if (!existsSync(filePath)) {
    throw new Error(`找不到 minor-board-info 固件：${filePath}`)
  }
  const data = readFileSync(filePath)
  const stat = statSync(filePath)
  const sha256 = createHash('sha256').update(data).digest('hex')
  return { path: filePath, sha256, size: stat.size, isCustom }
}

async function handleRequest(msg) {
  const params = msg.params ?? {}
  const config = params.config ?? {}

  switch (msg.method) {
    case 'lab.scan@1/config':
      return { ...DEFAULT_CONFIG, ...config }
    case 'action/inspect': {
      const fw = resolveFirmware(config)
      return {
        ok: true,
        source: fw.isCustom ? '已上传自定义固件' : '模块内置默认固件',
        path: fw.path,
        size: fw.size,
        sha256: fw.sha256,
        usbId: config.usbId || DEFAULT_CONFIG.usbId,
        productPattern: config.productPattern || DEFAULT_CONFIG.productPattern,
      }
    }
    case 'ping':
      return { ok: true, pid: process.pid }
    default:
      throw new Error(`未知方法：${msg.method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }
  if (msg.jsonrpc !== '2.0' || msg.id === undefined) return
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
})

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const DEFAULT_FILES = {
  fsbl: join(MODULE_DIR, 'assets', 'FSBL.bin'),
  'u-boot-opensbi': join(MODULE_DIR, 'assets', 'u-boot-opensbi.itb'),
}

function inspectKey(key, config) {
  const customPath = config?.__files?.[key]
  const defaultPath = DEFAULT_FILES[key]
  const filePath = typeof customPath === 'string' && customPath && existsSync(customPath) ? customPath : defaultPath
  const isCustom = filePath !== defaultPath
  if (!existsSync(filePath)) {
    throw new Error(`找不到固件 ${key}：${filePath}`)
  }
  const data = readFileSync(filePath)
  const stat = statSync(filePath)
  return {
    key,
    source: isCustom ? '已上传自定义固件' : '模块内置默认固件',
    path: filePath,
    size: stat.size,
    sha256: createHash('sha256').update(data).digest('hex'),
  }
}

async function handleRequest(msg) {
  const params = msg.params ?? {}
  const config = params.config ?? {}

  switch (msg.method) {
    case 'lab.firmware@1/list':
    case 'action/verify':
      return {
        ok: true,
        soc: 'k3',
        files: [
          inspectKey('fsbl', config),
          inspectKey('u-boot-opensbi', config),
        ],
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

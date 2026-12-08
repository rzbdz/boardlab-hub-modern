import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const SCRIPT_TIMEOUT_MS = 120_000
const SCRIPT_OUTPUT_LIMIT = 16_000

function runScript(script, env, timeoutMs = SCRIPT_TIMEOUT_MS) {
  const dir = mkdtempSync(join(tmpdir(), 'boards-script-'))
  const file = join(dir, 'run')
  writeFileSync(file, script.endsWith('\n') ? script : `${script}\n`, { mode: 0o700 })
  chmodSync(file, 0o700)
  const child = script.startsWith('#!')
    ? spawn(file, [], { env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn('bash', [file], { env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })

  let output = ''
  const collect = chunk => { output = (output + chunk.toString('utf8')).slice(-SCRIPT_OUTPUT_LIMIT) }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)

  return new Promise(resolve => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { process.kill(-child.pid, 'SIGKILL') } catch {
        try { child.kill('SIGKILL') } catch {}
      }
    }, timeoutMs)
    const done = code => {
      clearTimeout(timer)
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      resolve({ code, output: output.trim(), timedOut })
    }
    child.on('error', err => {
      output = `${output}\n${err.message}`.trim()
      done(null)
    })
    child.on('close', code => done(code))
  })
}

async function executePowerScript(config, fastboot) {
  const slot = config.slot ?? {}
  const script = fastboot
    ? (config.fastbootScript ?? slot.fastbootScript)
    : (config.resetScript ?? slot.resetScript)
  if (!script || !String(script).trim()) {
    throw new Error(fastboot ? '缺少 fastboot 脚本' : '缺少复位脚本')
  }
  const timeoutMs = typeof config.timeoutMs === 'number' && config.timeoutMs > 0 ? config.timeoutMs : SCRIPT_TIMEOUT_MS
  const result = await runScript(String(script), {
    BOARDS_SLOT: String(slot.slot ?? config.slotNumber ?? ''),
    BOARDS_ACTION: fastboot ? 'fastboot' : 'reset',
    BOARDS_BOARD: String(config.board ?? ''),
  }, timeoutMs)
  const tail = result.output.split('\n').slice(-5).join('\n').slice(-500)
  if (result.timedOut) {
    throw new Error(`脚本超过 ${timeoutMs / 1000} 秒没有结束，已终止${tail ? `：${tail}` : ''}`)
  }
  if (result.code !== 0) {
    throw new Error(`脚本退出码 ${result.code ?? '未知'}${tail ? `：${tail}` : ''}`)
  }
  return { message: tail || null }
}

async function handleRequest(msg) {
  const params = msg.params ?? {}
  const config = params.config ?? {}

  switch (msg.method) {
    case 'lab.power@1/reset':
      return executePowerScript(config, false)
    case 'lab.power@1/enter-download':
      return executePowerScript(config, true)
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

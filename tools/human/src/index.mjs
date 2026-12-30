/**
 * Out-of-process `human-requests` module.
 * Speaks JSON-RPC 2.0 over stdin/stdout with boardd. It asks boardd to create
 * `module.request-answer@1` requests for physical actions, keeps the request ids
 * (persisting open ones across restarts), waits for `$/moduleRequestChanged`,
 * and exposes MCP tools an agent can call to ask a person and read the answer.
 */
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CONTRACT = 'module.request-answer@1'
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000
// boardd times out an MCP tool call after 30 seconds, so a blocking wait must stay below it.
const MAX_WAIT_MS = 25_000
const DEFAULT_WAIT_MS = 20_000

function config() {
  try {
    return process.env.BOARDS_MODULE_CONFIG ? JSON.parse(process.env.BOARDS_MODULE_CONFIG) : {}
  } catch {
    return {}
  }
}

function limits() {
  const cfg = config()
  const maxWait = Number.isInteger(cfg.maxWaitMs) && cfg.maxWaitMs >= 0 ? Math.min(cfg.maxWaitMs, MAX_WAIT_MS) : MAX_WAIT_MS
  const wait = Number.isInteger(cfg.defaultWaitMs) && cfg.defaultWaitMs >= 0 ? Math.min(cfg.defaultWaitMs, maxWait) : Math.min(DEFAULT_WAIT_MS, maxWait)
  return { maxWait, defaultWait: wait }
}
const TERMINAL = new Set(['answered', 'cancelled', 'expired'])
// Keep only the most recent terminal requests so `tracked` and requests.json stay bounded.
const MAX_TERMINAL = 64

const dataDir = process.env.BOARDS_MODULE_DATA_DIR || join(tmpdir(), `boardlab-human-${process.pid}`)
mkdirSync(dataDir, { recursive: true, mode: 0o700 })
const storeFile = join(dataDir, 'requests.json')

let nextId = 1
const outgoing = new Map()
/** Tracked requests by id: { request, waiters: Set<fn>, timer }. */
const tracked = new Map()
/** Notifications that arrived before the create response, bounded. */
const earlyChanged = new Map()

function log(message) {
  process.stderr.write(`[human-requests] ${message}\n`)
}

function sendRequest(method, input) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    outgoing.set(id, { resolve, reject })
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { input } }) + '\n')
  })
}

function pruneTerminal() {
  const terminal = []
  for (const [id, entry] of tracked) {
    if (entry.request && TERMINAL.has(entry.request.status) && entry.waiters.size === 0) {
      terminal.push([id, entry])
    }
  }
  if (terminal.length <= MAX_TERMINAL) return
  const endedAt = entry => {
    const updated = Date.parse(entry.request.updatedAt ?? '')
    if (!Number.isNaN(updated)) return updated
    const created = Date.parse(entry.request.createdAt ?? '')
    return Number.isNaN(created) ? 0 : created
  }
  terminal.sort((a, b) => endedAt(a[1]) - endedAt(b[1]))
  for (let i = 0; i < terminal.length - MAX_TERMINAL; i++) tracked.delete(terminal[i][0])
}

function persist() {
  pruneTerminal()
  const records = []
  for (const entry of tracked.values()) {
    if (entry.request) records.push(entry.request)
  }
  const tmp = `${storeFile}.tmp`
  writeFileSync(tmp, JSON.stringify({ requests: records }, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, storeFile)
}

function loadPersisted() {
  if (!existsSync(storeFile)) return []
  try {
    const parsed = JSON.parse(readFileSync(storeFile, 'utf8'))
    return Array.isArray(parsed?.requests) ? parsed.requests : []
  } catch {
    return []
  }
}

function clearTimer(entry) {
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
}

function settleWaiters(entry) {
  if (!entry.request || !TERMINAL.has(entry.request.status)) return
  clearTimer(entry)
  for (const resolve of entry.waiters) resolve(entry.request)
  entry.waiters.clear()
}

function scheduleExpiry(entry) {
  clearTimer(entry)
  const request = entry.request
  if (!request || request.status !== 'pending' || !request.expiresAt) return
  const delay = Math.max(0, Date.parse(request.expiresAt) - Date.now()) + 250
  // The deadline can be far away (up to a day); re-check in bounded steps so the timer stays small.
  const step = Math.min(delay, 60_000)
  entry.timer = setTimeout(() => {
    entry.timer = null
    if (Date.parse(request.expiresAt) - Date.now() <= 0) {
      void reconcile(request.id).catch(error => log(`reconcile failed: ${error.message}`))
    } else {
      scheduleExpiry(entry)
    }
  }, step)
  entry.timer.unref?.()
}

function track(request) {
  if (!request || typeof request.id !== 'string') return null
  let entry = tracked.get(request.id)
  if (!entry) {
    entry = { request: null, waiters: new Set(), timer: null }
    tracked.set(request.id, entry)
  }
  entry.request = request
  if (TERMINAL.has(request.status)) settleWaiters(entry)
  else scheduleExpiry(entry)
  return entry
}

/** Ask boardd for the authoritative state of a tracked request. */
async function reconcile(id) {
  const latest = await sendRequest(`${CONTRACT}/read`, { id })
  if (!latest) {
    const entry = tracked.get(id)
    if (entry) {
      clearTimer(entry)
      tracked.delete(id)
      persist()
    }
    return null
  }
  const entry = track(latest)
  settleWaiters(entry)
  persist()
  return latest
}

async function createRequest(input) {
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  if (!prompt) throw new Error('prompt 必须是非空字符串')
  const choices = Array.isArray(input.choices)
    ? input.choices.filter(choice => typeof choice === 'string' && choice.trim()).map(choice => choice.trim())
    : []
  const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(input.timeoutMs)
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error('timeoutMs 必须是 1000 到 86400000 之间的整数')
  }
  const body = { prompt, timeoutMs }
  if (choices.length) body.choices = choices
  const request = await sendRequest(`${CONTRACT}/create`, body)
  if (!request || typeof request.id !== 'string') throw new Error('boardd 没有返回请求 ID')
  const entry = track(request)
  const early = earlyChanged.get(request.id)
  if (early) {
    earlyChanged.delete(request.id)
    if (entry) {
      entry.request = early
      if (TERMINAL.has(early.status)) settleWaiters(entry)
      else scheduleExpiry(entry)
    }
  }
  persist()
  return entry.request
}

function waitForTerminal(id, waitMs) {
  const entry = tracked.get(id)
  if (!entry) return Promise.resolve(null)
  if (entry.request && TERMINAL.has(entry.request.status)) return Promise.resolve(entry.request)
  if (waitMs <= 0) return Promise.resolve(entry.request)
  return new Promise(resolve => {
    let done = false
    const finish = value => {
      if (done) return
      done = true
      clearTimeout(timer)
      entry.waiters.delete(onSettled)
      resolve(value)
    }
    const onSettled = value => finish(value)
    entry.waiters.add(onSettled)
    const timer = setTimeout(() => finish(entry.request), waitMs)
    timer.unref?.()
  })
}

function summarize(request, waited) {
  if (!request) return { ok: false, message: '请求不存在' }
  const view = {
    id: request.id,
    prompt: request.prompt,
    choices: request.choices ?? [],
    status: request.status,
    answer: request.answer ?? null,
    answeredBy: request.answeredBy ?? null,
    cancelledBy: request.cancelledBy ?? null,
    expiresAt: request.expiresAt ?? null,
    createdAt: request.createdAt ?? null,
    updatedAt: request.updatedAt ?? null,
  }
  if (request.status === 'pending' && waited) {
    return {
      ...view,
      message: '等待超时，请求仍在等待人工处理；请稍后用 human_request_status 查询同一个 id。',
    }
  }
  if (request.status === 'answered') return { ...view, message: `已收到回答：${request.answer ?? ''}` }
  if (request.status === 'cancelled') return { ...view, message: '请求已被取消。' }
  if (request.status === 'expired') return { ...view, message: '请求已过期，没有收到回答。' }
  return view
}

async function handleMcpCall(params) {
  const name = params.name
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
  if (name === 'human_request_action') {
    const { maxWait, defaultWait } = limits()
    const waitMs = args.waitMs === undefined ? defaultWait : Number(args.waitMs)
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > maxWait) {
      throw new Error(`waitMs 必须是 0 到 ${maxWait} 之间的整数`)
    }
    const request = await createRequest(args)
    const settled = await waitForTerminal(request.id, waitMs)
    const stillPending = waitMs > 0 && settled?.status === 'pending'
    return summarize(settled ?? request, stillPending)
  }
  if (name === 'human_request_status') {
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    if (!id) throw new Error('id 必须是非空字符串')
    let request = await reconcile(id)
    if (!request) request = tracked.get(id)?.request ?? null
    return summarize(request, false)
  }
  throw new Error(`未知工具：${name}`)
}

async function handleRequest(message) {
  const params = message.params ?? {}
  switch (message.method) {
    case 'mcp/call':
      return handleMcpCall(params)
    case 'action/list': {
      const requests = [...tracked.values()]
        .map(entry => entry.request)
        .filter(Boolean)
        .map(request => summarize(request, false))
      return { requests }
    }
    case 'ping':
      return { ok: true, pid: process.pid }
    default:
      throw new Error(`未知方法：${message.method}`)
  }
}

function handleNotification(message) {
  const params = message.params ?? {}
  if (message.method !== '$/moduleRequestChanged') return
  const request = params.request
  if (!request || typeof request.id !== 'string') return
  const entry = tracked.get(request.id)
  if (!entry) {
    // A notification can arrive before the create response is processed.
    if (earlyChanged.size > 100) earlyChanged.delete(earlyChanged.keys().next().value)
    earlyChanged.set(request.id, request)
    return
  }
  entry.request = request
  if (TERMINAL.has(request.status)) settleWaiters(entry)
  else scheduleExpiry(entry)
  persist()
}

async function boot() {
  const persisted = loadPersisted()
  for (const record of persisted) {
    if (record && typeof record.id === 'string') track(record)
  }
  const pendingIds = persisted
    .filter(record => record && typeof record.id === 'string' && !TERMINAL.has(record.status))
    .map(record => record.id)
  const before = tracked.size
  pruneTerminal()
  if (tracked.size !== before) persist()
  for (const id of pendingIds) {
    try {
      const latest = await reconcile(id)
      if (latest) log(`re-read request ${id}: ${latest.status}`)
    } catch (error) {
      // Keep the persisted id when boardd cannot be reached; the next persist still includes it.
      log(`could not re-read request ${id}: ${error.message}`)
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let message
  try { message = JSON.parse(trimmed) } catch { return }
  if (message.jsonrpc !== '2.0') return
  if (message.id === undefined) {
    try { handleNotification(message) } catch (error) { log(`notification error: ${error.message}`) }
    return
  }
  if (message.method === undefined) {
    const pending = outgoing.get(message.id)
    if (!pending) return
    outgoing.delete(message.id)
    if (message.error) pending.reject(new Error(message.error.message ?? 'boardd 调用失败'))
    else pending.resolve(message.result)
    return
  }
  void handleRequest(message).then(result => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n')
  }).catch(error => {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: message.id,
      error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
    }) + '\n')
  })
})

void boot().catch(error => log(`boot re-read failed: ${error.message}`))

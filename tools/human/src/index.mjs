/**
 * Out-of-process `human-requests` module.
 * Speaks JSON-RPC 2.0 over stdin/stdout with boardd. It asks boardd to create
 * `module.request-answer@1` requests for physical actions, keeps the request ids
 * (persisting open ones across restarts), waits for `$/moduleRequestChanged`,
 * and exposes MCP tools an agent can call to ask a person, read the answer,
 * find its own open requests again and withdraw them.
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
/** MCP calls from boardd still being answered, by JSON-RPC id: { stop } ends a wait early. */
const inflight = new Map()
// Whether boardd takes `requester` on create; a boardd from before it refuses the field, which we learn once.
let requesterSupported = true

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
    if (entry.request) records.push(entry.requester ? { ...entry.request, requester: entry.requester } : entry.request)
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

/**
 * Who asked for a request: boardd's `requester`, or the caller this module recorded itself when boardd does not
 * store one (a boardd from before `requester`).
 */
function ownerOf(request, entry) {
  if (request && typeof request.requester === 'string' && request.requester) return request.requester
  return entry?.requester ?? null
}

function track(request, requester) {
  if (!request || typeof request.id !== 'string') return null
  let entry = tracked.get(request.id)
  if (!entry) {
    entry = { request: null, requester: null, waiters: new Set(), timer: null }
    tracked.set(request.id, entry)
  }
  const owner = requester ?? ownerOf(request, entry)
  if (owner) entry.requester = owner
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

/** A boardd from before `requester` refuses the unknown field in its schema check. */
function refusesRequester(error) {
  return /requester/.test(error?.message ?? '') && /额外的字段|additional|unknown/i.test(error.message)
}

async function sendCreate(body, requester) {
  if (requester && requesterSupported) {
    try {
      return await sendRequest(`${CONTRACT}/create`, { ...body, requester })
    } catch (error) {
      if (!refusesRequester(error)) throw error
      requesterSupported = false
      log('boardd does not take requester; asking without it, so the page shows only the module name')
    }
  }
  return sendRequest(`${CONTRACT}/create`, body)
}

async function createRequest(input, requester) {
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
  const request = await sendCreate(body, requester)
  if (!request || typeof request.id !== 'string') throw new Error('boardd 没有返回请求 ID')
  const entry = track(request, requester)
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

function waitForTerminal(id, waitMs, call) {
  const entry = tracked.get(id)
  if (!entry) return Promise.resolve(null)
  if (entry.request && TERMINAL.has(entry.request.status)) return Promise.resolve(entry.request)
  if (waitMs <= 0 || call?.cancelled) return Promise.resolve(entry.request)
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
    if (call) call.stop = () => finish(entry.request)
    const timer = setTimeout(() => finish(entry.request), waitMs)
    timer.unref?.()
  })
}

const ENDED_TEXT = { answered: '已被回答', cancelled: '已被取消', expired: '已过期' }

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
    requester: ownerOf(request, tracked.get(request.id)),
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
  if (request.status === 'cancelled') {
    // A person cancels as `user:<name>`; the module itself (a withdrawal, or being disabled) as its module id.
    const byPerson = typeof request.cancelledBy === 'string' && request.cancelledBy.startsWith('user:')
    return { ...view, message: byPerson ? '请求已被取消。' : '请求已撤回。' }
  }
  if (request.status === 'expired') return { ...view, message: '请求已过期，没有收到回答。' }
  return view
}

function callerOf(params) {
  const holder = params.caller?.holder
  return typeof holder === 'string' && holder.trim() ? holder : null
}

/**
 * A request of `caller`, read from boardd. Somebody else's request and an unknown id give the same error, so an agent
 * cannot learn about other agents' requests by guessing ids.
 */
async function ownRequest(id, caller) {
  const notYours = () => new Error(`找不到你发起的人工请求：${id}。只能撤回自己用 human_request_action 发起的请求。`)
  if (!caller) throw notYours()
  const latest = await sendRequest(`${CONTRACT}/read`, { id })
  if (!latest || ownerOf(latest, tracked.get(id)) !== caller) throw notYours()
  const entry = track(latest)
  settleWaiters(entry)
  persist()
  return latest
}

async function withdraw(id, caller) {
  const request = await ownRequest(id, caller)
  if (TERMINAL.has(request.status)) {
    return { ...summarize(request, false), withdrawn: false, message: `请求${ENDED_TEXT[request.status]}，不需要撤回。` }
  }
  let ended
  try {
    ended = await sendRequest(`${CONTRACT}/cancel`, { id })
  } catch (error) {
    // The person answered or the request expired between the read and the cancel: report what happened.
    const latest = await reconcile(id)
    if (!latest || !TERMINAL.has(latest.status)) throw error
    return { ...summarize(latest, false), withdrawn: false, message: `请求${ENDED_TEXT[latest.status]}，不需要撤回。` }
  }
  const entry = track(ended)
  settleWaiters(entry)
  persist()
  if (ended.status !== 'cancelled') {
    return { ...summarize(ended, false), withdrawn: false, message: `请求${ENDED_TEXT[ended.status] ?? '已结束'}，不需要撤回。` }
  }
  return { ...summarize(ended, false), withdrawn: true, message: '已撤回请求，BoardLab 页面上不再显示它。' }
}

/** The caller's open requests, re-read from boardd so ones that ended meanwhile drop out. */
async function ownOpen(caller) {
  const ids = [...tracked.entries()]
    .filter(([, entry]) => entry.request && !TERMINAL.has(entry.request.status) && ownerOf(entry.request, entry) === caller)
    .map(([id]) => id)
  const open = []
  for (const id of ids) {
    let request = tracked.get(id)?.request ?? null
    try {
      request = await reconcile(id)
    } catch (error) {
      log(`could not re-read request ${id}: ${error.message}`)
    }
    if (request && !TERMINAL.has(request.status)) open.push(summarize(request, false))
  }
  open.sort((a, b) => Date.parse(a.expiresAt ?? '') - Date.parse(b.expiresAt ?? ''))
  return {
    requests: open,
    message: open.length ? `你有 ${open.length} 条未结束的人工请求；用 human_request_status 加 id 等待结果，或用 human_request_cancel 撤回。` : '你没有未结束的人工请求。',
  }
}

async function handleMcpCall(params, call) {
  const name = params.name
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
  const caller = callerOf(params)
  if (name === 'human_request_action') {
    const { maxWait, defaultWait } = limits()
    const waitMs = args.waitMs === undefined ? defaultWait : Number(args.waitMs)
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > maxWait) {
      throw new Error(`waitMs 必须是 0 到 ${maxWait} 之间的整数`)
    }
    const request = await createRequest(args, caller)
    const settled = await waitForTerminal(request.id, waitMs, call)
    const stillPending = waitMs > 0 && settled?.status === 'pending'
    return summarize(settled ?? request, stillPending)
  }
  if (name === 'human_request_status') {
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    if (!id) {
      if (!caller) throw new Error('id 必须是非空字符串（不知道调用方时无法列出你的请求）')
      return ownOpen(caller)
    }
    let request = await reconcile(id)
    if (!request) request = tracked.get(id)?.request ?? null
    return summarize(request, false)
  }
  if (name === 'human_request_cancel') {
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    if (!id) throw new Error('id 必须是非空字符串')
    return withdraw(id, caller)
  }
  throw new Error(`未知工具：${name}`)
}

async function handleRequest(message) {
  const params = message.params ?? {}
  switch (message.method) {
    case 'mcp/call': {
      const call = { stop: null, cancelled: false }
      inflight.set(message.id, call)
      try {
        return await handleMcpCall(params, call)
      } finally {
        inflight.delete(message.id)
      }
    }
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
  if (message.method === '$/cancelRequest') {
    // The agent stopped waiting (its MCP call was aborted). Its request stays open for the person and can be found
    // again with human_request_status; only this wait ends.
    const call = inflight.get(params.id)
    if (call) {
      call.cancelled = true
      call.stop?.()
    }
    return
  }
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

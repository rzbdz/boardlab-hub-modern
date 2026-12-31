import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const entry = join(root, 'src/index.mjs')

/** Spawn the module and act as boardd on the other end of stdio. */
function startModule(t, { dataDir } = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'human-module-test-'))
  const child = spawn(process.execPath, [entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, BOARDS_MODULE_DATA_DIR: dir },
  })
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGTERM')
    if (!dataDir) rmSync(dir, { recursive: true, force: true })
  })

  const lines = []
  const waiters = []
  let stderr = ''
  let nextIncoming = 1
  const pendingOutgoing = new Map()
  const consumed = new Set()
  let buffer = ''

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      const message = JSON.parse(line)
      lines.push(message)
      if (message.id !== undefined && message.method === undefined) {
        const pending = pendingOutgoing.get(message.id)
        if (pending) {
          pendingOutgoing.delete(message.id)
          message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result)
        }
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(message)) {
          const [waiter] = waiters.splice(i, 1)
          clearTimeout(waiter.timer)
          waiter.resolve(message)
        }
      }
    }
  })

  function waitFor(predicate, description, timeoutMs = 5000) {
    const found = lines.find(message => !consumed.has(message) && predicate(message))
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          reject(new Error(`timed out waiting for ${description}; stderr=${stderr}`))
        }, timeoutMs),
      }
      waiters.push(waiter)
    })
  }

  /** Wait for a module request (module -> boardd), then answer it with boardd's result. */
  async function nextRequest(method, timeoutMs = 5000) {
    const message = await waitFor(
      m => m.method === method && m.id !== undefined,
      `${method} request`,
      timeoutMs,
    )
    consumed.add(message)
    return message
  }

  function reply(message, result) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n')
  }

  function replyError(message, text) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: text } }) + '\n')
  }

  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  function call(method, params = {}) {
    const id = `boardd-${nextIncoming++}`
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    const promise = new Promise((resolve, reject) => {
      pendingOutgoing.set(id, { resolve, reject })
      setTimeout(() => {
        if (!pendingOutgoing.has(id)) return
        pendingOutgoing.delete(id)
        reject(new Error(`timed out waiting for reply to ${method}; stderr=${stderr}`))
      }, 8000).unref()
    })
    child.stdin.write(line + '\n')
    // The JSON-RPC id, for a `$/cancelRequest` about this call.
    promise.id = id
    return promise
  }

  /** Answer one module request with a request object carrying the given id. */
  async function handleCreate(request, overrides = {}) {
    const now = Date.now()
    const created = {
      id: overrides.id ?? `req-${request.params.input.prompt.length}`,
      moduleId: 'human-requests',
      prompt: request.params.input.prompt,
      choices: request.params.input.choices ?? [],
      status: 'pending',
      answer: null,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + (request.params.input.timeoutMs ?? 300_000)).toISOString(),
      answeredBy: null,
      cancelledBy: null,
      updatedAt: new Date(now).toISOString(),
      ...overrides,
    }
    reply(request, created)
    return created
  }

  return {
    child,
    lines,
    waitFor,
    nextRequest,
    reply,
    replyError,
    notify,
    call,
    handleCreate,
    dir,
    get stderr() { return stderr },
    get alive() { return child.exitCode === null },
  }
}

test('module asks boardd for a request, keeps the id, and returns an answer to the caller', async t => {
  const mod = startModule(t)
  const busy = mod.call('mcp/call', {
    name: 'human_request_action',
    arguments: { prompt: '请按下板子上的 RESET 键，然后选择结果', choices: ['已按下', '没有按键'], timeoutMs: 60000, waitMs: 5000 },
  })
  const create = await mod.nextRequest('module.request-answer@1/create')
  assert.deepEqual(create.params, {
    input: { prompt: '请按下板子上的 RESET 键，然后选择结果', choices: ['已按下', '没有按键'], timeoutMs: 60000 },
  })
  const created = await mod.handleCreate(create, { id: 'req-answer' })

  mod.notify('$/moduleRequestChanged', {
    request: { ...created, status: 'answered', answer: '已按下', answeredBy: 'user:alice', updatedAt: new Date().toISOString() },
  })
  const result = await busy
  assert.equal(result.id, 'req-answer')
  assert.equal(result.status, 'answered')
  assert.equal(result.answer, '已按下')
  assert.equal(result.answeredBy, 'user:alice')

  // The id survives in the store for a later status query.
  const store = JSON.parse(readFileSync(join(mod.dir, 'requests.json'), 'utf8'))
  assert.equal(store.requests.find(r => r.id === 'req-answer').status, 'answered')
})

test('module handles cancelled and expired notifications and reports them on status calls', async t => {
  const mod = startModule(t)
  const first = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '插入串口线', waitMs: 5000 } })
  const create = await mod.nextRequest('module.request-answer@1/create')
  const created = await mod.handleCreate(create, { id: 'req-cancel' })
  mod.notify('$/moduleRequestChanged', { request: { ...created, status: 'cancelled', cancelledBy: 'user:bob' } })
  const cancelled = await first
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.cancelledBy, 'user:bob')

  const second = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '按住 BOOT 键', waitMs: 5000 } })
  const create2 = await mod.nextRequest('module.request-answer@1/create')
  const created2 = await mod.handleCreate(create2, { id: 'req-expire' })
  mod.notify('$/moduleRequestChanged', { request: { ...created2, status: 'expired' } })
  const expired = await second
  assert.equal(expired.status, 'expired')
  assert.equal(expired.answer, null)
})

test('a pending request stays tracked when waitMs elapses and a later status call reads boardd', async t => {
  const mod = startModule(t)
  const created = mod.call('mcp/call', {
    name: 'human_request_action',
    arguments: { prompt: '拔掉电源线', waitMs: 0 },
  })
  const create = await mod.nextRequest('module.request-answer@1/create')
  const request = await mod.handleCreate(create, { id: 'req-pending' })
  const immediate = await created
  assert.equal(immediate.status, 'pending')
  assert.equal(immediate.id, 'req-pending')

  // The tool wait times out (waitMs=30), leaving the request pending for a later poll.
  const waiting = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '再试一次', waitMs: 30 } })
  const create2 = await mod.nextRequest('module.request-answer@1/create')
  await mod.handleCreate(create2, { id: 'req-pending-2' })
  const timedOut = await waiting
  assert.equal(timedOut.id, 'req-pending-2')
  assert.equal(timedOut.status, 'pending')

  mod.notify('$/moduleRequestChanged', { request: { ...request, status: 'answered', answer: '已拔掉', answeredBy: 'user:carol' } })
  // Wait for the notification to be processed before asking for status.
  await new Promise(resolve => setTimeout(resolve, 0))
  const status = mod.call('mcp/call', { name: 'human_request_status', arguments: { id: 'req-pending' } })
  const read = await mod.nextRequest('module.request-answer@1/read')
  assert.deepEqual(read.params, { input: { id: 'req-pending' } })
  mod.reply(read, { ...request, status: 'answered', answer: '已拔掉', answeredBy: 'user:carol' })
  const resolvedStatus = await status
  assert.equal(resolvedStatus.status, 'answered')
  assert.equal(resolvedStatus.answer, '已拔掉')
  assert.equal(resolvedStatus.answeredBy, 'user:carol')

  // Status for a request the module never created is not invented.
  const unknownCall = mod.call('mcp/call', { name: 'human_request_status', arguments: { id: 'not-here' } })
  const unknownRead = await mod.nextRequest('module.request-answer@1/read')
  assert.deepEqual(unknownRead.params, { input: { id: 'not-here' } })
  mod.reply(unknownRead, null)
  const unknown = await unknownCall
  assert.equal(unknown.ok, false)
})

test('module re-reads open requests after a restart and handles expiry from the read result', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'human-module-restart-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const first = startModule(t, { dataDir: dir })
  const waiting = first.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '复位板子', waitMs: 0 } })
  const create = await first.nextRequest('module.request-answer@1/create')
  await first.handleCreate(create, { id: 'req-restart', expiresAt: new Date(Date.now() + 60_000).toISOString() })
  assert.equal((await waiting).id, 'req-restart')
  first.child.kill('SIGTERM')
  await new Promise(resolve => first.child.once('exit', resolve))

  const second = startModule(t, { dataDir: dir })
  // On boot the module asks boardd what happened to its open request.
  const read = await second.nextRequest('module.request-answer@1/read')
  assert.deepEqual(read.params, { input: { id: 'req-restart' } })
  second.reply(read, {
    id: 'req-restart', moduleId: 'human-requests', prompt: '复位板子', choices: [], status: 'expired',
    answer: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString(),
    answeredBy: null, cancelledBy: null, updatedAt: new Date().toISOString(),
  })
  const statusCall = second.call('mcp/call', { name: 'human_request_status', arguments: { id: 'req-restart' } })
  const statusRead = await second.nextRequest('module.request-answer@1/read')
  assert.deepEqual(statusRead.params, { input: { id: 'req-restart' } })
  second.reply(statusRead, {
    id: 'req-restart', moduleId: 'human-requests', prompt: '复位板子', choices: [], status: 'expired',
    answer: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString(),
    answeredBy: null, cancelledBy: null, updatedAt: new Date().toISOString(),
  })
  const status = await statusCall
  assert.equal(status.status, 'expired')
  assert.match(second.stderr, /re-read request req-restart: expired/)
})

test('module keeps persisted open requests when a read fails or returns pending', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'human-module-open-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = {
    requests: [
      {
        id: 'req-fail', moduleId: 'human-requests', prompt: '插好串口线', choices: [], status: 'pending',
        answer: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        answeredBy: null, cancelledBy: null, updatedAt: new Date().toISOString(),
      },
      {
        id: 'req-still-pending', moduleId: 'human-requests', prompt: '按下 RESET', choices: [], status: 'pending',
        answer: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        answeredBy: null, cancelledBy: null, updatedAt: new Date().toISOString(),
      },
    ],
  }
  writeFileSync(join(dir, 'requests.json'), JSON.stringify(store, null, 2) + '\n', { mode: 0o600 })

  const mod = startModule(t, { dataDir: dir })
  const firstRead = await mod.nextRequest('module.request-answer@1/read')
  assert.deepEqual(firstRead.params, { input: { id: 'req-fail' } })
  mod.replyError(firstRead, 'boardd is restarting')
  const secondRead = await mod.nextRequest('module.request-answer@1/read')
  assert.deepEqual(secondRead.params, { input: { id: 'req-still-pending' } })
  mod.reply(secondRead, { ...store.requests[1] })

  const waitDeadline = Date.now() + 2000
  while (!mod.stderr.includes('could not re-read request req-fail')) {
    if (Date.now() > waitDeadline) throw new Error(`boot read failure not logged; stderr=${mod.stderr}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const saved = JSON.parse(readFileSync(join(dir, 'requests.json'), 'utf8'))
  assert.deepEqual(saved.requests.map(r => r.id).sort(), ['req-fail', 'req-still-pending'])
  assert.equal(saved.requests.find(r => r.id === 'req-fail').status, 'pending')
  assert.equal(saved.requests.find(r => r.id === 'req-still-pending').status, 'pending')

  // The request whose read failed is still tracked for a later status call.
  const statusCall = mod.call('mcp/call', { name: 'human_request_status', arguments: { id: 'req-fail' } })
  const statusRead = await mod.nextRequest('module.request-answer@1/read')
  assert.deepEqual(statusRead.params, { input: { id: 'req-fail' } })
  mod.reply(statusRead, { ...store.requests[0], status: 'answered', answer: '已插好', answeredBy: 'user:alice' })
  const status = await statusCall
  assert.equal(status.status, 'answered')
  assert.equal(status.answer, '已插好')
})

test('module drops old ended requests and keeps requests.json bounded', async t => {
  const mod = startModule(t)
  const total = 70
  let created = null
  for (let i = 0; i < total; i++) {
    const call = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: `操作 ${i}`, waitMs: 0 } })
    const create = await mod.nextRequest('module.request-answer@1/create')
    created = await mod.handleCreate(create, { id: `req-${i}` })
    await call
    const at = new Date(Date.now() + i).toISOString()
    mod.notify('$/moduleRequestChanged', {
      request: { ...created, status: 'answered', answer: `完成 ${i}`, answeredBy: 'user:alice', updatedAt: at },
    })
    // Wait until the notification has been persisted before creating the next one.
    const deadline = Date.now() + 2000
    for (;;) {
      const store = JSON.parse(readFileSync(join(mod.dir, 'requests.json'), 'utf8'))
      if (store.requests.some(r => r.id === `req-${i}` && r.status === 'answered')) break
      if (Date.now() > deadline) throw new Error(`req-${i} was not persisted; stderr=${mod.stderr}`)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  const listed = await mod.call('action/list')
  assert.equal(listed.requests.length, 64)
  assert.ok(!listed.requests.some(r => r.id === 'req-0'))
  assert.ok(listed.requests.some(r => r.id === `req-${total - 1}`))

  const saved = JSON.parse(readFileSync(join(mod.dir, 'requests.json'), 'utf8'))
  assert.equal(saved.requests.length, 64)
  assert.ok(!saved.requests.some(r => r.id === 'req-0'))
  assert.deepEqual(
    saved.requests.map(r => r.id).sort(),
    listed.requests.map(r => r.id).sort(),
  )
})

test('module reports boardd errors and validates its inputs', async t => {
  const mod = startModule(t)
  const rejected = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '按一下按键', waitMs: 0 } })
  const create = await mod.nextRequest('module.request-answer@1/create')
  mod.replyError(create, 'module pending request quota exceeded')
  await assert.rejects(rejected, /quota exceeded/)

  await assert.rejects(
    mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '   ' } }),
    /prompt 必须是非空字符串/,
  )
  await assert.rejects(
    mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: 'x', timeoutMs: 10 } }),
    /timeoutMs/,
  )
  await assert.rejects(
    mod.call('mcp/call', { name: 'human_request_status', arguments: {} }),
    /id 必须是非空字符串/,
  )
  await assert.rejects(mod.call('action/unknown'), /未知方法/)
})

test('module reports the action list from tracked requests', async t => {
  const mod = startModule(t)
  const waiting = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '插好线后确认', choices: ['好'], waitMs: 0 } })
  const create = await mod.nextRequest('module.request-answer@1/create')
  await mod.handleCreate(create, { id: 'req-list' })
  await waiting
  const listed = await mod.call('action/list')
  assert.equal(listed.requests.length, 1)
  assert.equal(listed.requests[0].id, 'req-list')
  assert.equal(listed.requests[0].status, 'pending')
  assert.equal(mod.alive, true)
})

test('module expires locally when the deadline passes without a notification', async t => {
  const mod = startModule(t)
  const waiting = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '马上到期', timeoutMs: 1000, waitMs: 0 } })
  const create = await mod.nextRequest('module.request-answer@1/create')
  await mod.handleCreate(create, { id: 'req-local-expire', expiresAt: new Date(Date.now() + 1000).toISOString() })
  await waiting
  // The local timer fires just after expiresAt and asks boardd for the final state.
  const read = await mod.nextRequest('module.request-answer@1/read', 4000)
  assert.deepEqual(read.params, { input: { id: 'req-local-expire' } })
  const final = {
    id: 'req-local-expire', moduleId: 'human-requests', prompt: '马上到期', choices: [], status: 'expired',
    answer: null, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() - 10).toISOString(),
    answeredBy: null, cancelledBy: null, updatedAt: new Date().toISOString(),
  }
  mod.reply(read, final)
  const statusCall = mod.call('mcp/call', { name: 'human_request_status', arguments: { id: 'req-local-expire' } })
  const statusRead = await mod.nextRequest('module.request-answer@1/read')
  assert.deepEqual(statusRead.params, { input: { id: 'req-local-expire' } })
  mod.reply(statusRead, final)
  const status = await statusCall
  assert.equal(status.status, 'expired')
})

const ALICE = 'agent:alice:claude/s1'
const BOB = 'agent:bob:codex/s2'

/** A request boardd stores, as `read` and `cancel` return it. */
function stored(id, overrides = {}) {
  const now = Date.now()
  return {
    id, moduleId: 'human-requests', prompt: '按下 RESET', choices: [], status: 'pending', answer: null,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString(),
    answeredBy: null, cancelledBy: null, updatedAt: new Date(now).toISOString(), requester: null, ...overrides,
  }
}

/** Has `holder` ask through human_request_action with waitMs 0; boardd stores the requester it was given. */
async function ask(mod, holder, id, prompt = '按下 RESET') {
  const call = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt, waitMs: 0 }, caller: { holder } })
  const create = await mod.nextRequest('module.request-answer@1/create')
  await mod.handleCreate(create, { id, requester: create.params.input.requester ?? null })
  await call
  return create
}

test('module names the calling agent as the requester', async t => {
  const mod = startModule(t)
  const create = await ask(mod, ALICE, 'req-alice', '插好串口线')
  assert.deepEqual(create.params, { input: { prompt: '插好串口线', timeoutMs: 300000, requester: ALICE } })
  const listed = await mod.call('action/list')
  assert.equal(listed.requests[0].requester, ALICE)
})

test('module asks without requester once an old boardd refuses the field, and still knows who asked', async t => {
  const mod = startModule(t)
  const first = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '复位', waitMs: 0 }, caller: { holder: ALICE } })
  const refused = await mod.nextRequest('module.request-answer@1/create')
  assert.equal(refused.params.input.requester, ALICE)
  mod.replyError(refused, '$ 不允许有额外的字段：requester')
  const retried = await mod.nextRequest('module.request-answer@1/create')
  assert.deepEqual(retried.params, { input: { prompt: '复位', timeoutMs: 300000 } })
  const created = await mod.handleCreate(retried, { id: 'req-old' })
  assert.equal((await first).id, 'req-old')
  assert.match(mod.stderr, /does not take requester/)

  // Later requests go straight to the old form.
  const second = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '再复位', waitMs: 0 }, caller: { holder: ALICE } })
  const next = await mod.nextRequest('module.request-answer@1/create')
  assert.deepEqual(next.params, { input: { prompt: '再复位', timeoutMs: 300000 } })
  await mod.handleCreate(next, { id: 'req-old-2' })
  await second

  // An old boardd stores no requester; the module remembers it and still lets Alice withdraw her own request.
  const withdraw = mod.call('mcp/call', { name: 'human_request_cancel', arguments: { id: 'req-old' }, caller: { holder: ALICE } })
  const read = await mod.nextRequest('module.request-answer@1/read')
  const { requester: _, ...old } = stored('req-old', { prompt: created.prompt })
  mod.reply(read, old)
  const cancel = await mod.nextRequest('module.request-answer@1/cancel')
  assert.deepEqual(cancel.params, { input: { id: 'req-old' } })
  mod.reply(cancel, { ...old, status: 'cancelled', cancelledBy: 'human-requests' })
  const result = await withdraw
  assert.equal(result.withdrawn, true)
  assert.equal(result.requester, ALICE)

  // Bob cannot withdraw it, and the remembered requester survives in requests.json.
  const foreign = mod.call('mcp/call', { name: 'human_request_cancel', arguments: { id: 'req-old-2' }, caller: { holder: BOB } })
  const foreignRead = await mod.nextRequest('module.request-answer@1/read')
  const { requester: __, ...old2 } = stored('req-old-2')
  mod.reply(foreignRead, old2)
  await assert.rejects(foreign, /找不到你发起的人工请求：req-old-2/)
  const saved = JSON.parse(readFileSync(join(mod.dir, 'requests.json'), 'utf8'))
  assert.equal(saved.requests.find(r => r.id === 'req-old-2').requester, ALICE)
})

test('an agent withdraws its own request, and nobody else\'s or an unknown one', async t => {
  const mod = startModule(t)
  await ask(mod, ALICE, 'req-a')
  await ask(mod, BOB, 'req-b')

  // Alice's waiting call ends with the withdrawal.
  const waiting = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '拔线', waitMs: 5000 }, caller: { holder: ALICE } })
  const create = await mod.nextRequest('module.request-answer@1/create')
  await mod.handleCreate(create, { id: 'req-wait', requester: ALICE })

  const own = mod.call('mcp/call', { name: 'human_request_cancel', arguments: { id: 'req-wait' }, caller: { holder: ALICE } })
  const read = await mod.nextRequest('module.request-answer@1/read')
  assert.deepEqual(read.params, { input: { id: 'req-wait' } })
  mod.reply(read, stored('req-wait', { requester: ALICE }))
  const cancel = await mod.nextRequest('module.request-answer@1/cancel')
  assert.deepEqual(cancel.params, { input: { id: 'req-wait' } })
  const ended = stored('req-wait', { requester: ALICE, status: 'cancelled', cancelledBy: 'human-requests' })
  mod.reply(cancel, ended)
  mod.notify('$/moduleRequestChanged', { request: ended })
  const withdrawn = await own
  assert.equal(withdrawn.withdrawn, true)
  assert.equal(withdrawn.status, 'cancelled')
  assert.match(withdrawn.message, /已撤回/)
  const waited = await waiting
  assert.equal(waited.status, 'cancelled')
  assert.equal(waited.message, '请求已撤回。')

  // Bob's request and an unknown id give the same answer, and nothing is cancelled.
  const foreign = mod.call('mcp/call', { name: 'human_request_cancel', arguments: { id: 'req-b' }, caller: { holder: ALICE } })
  mod.reply(await mod.nextRequest('module.request-answer@1/read'), stored('req-b', { requester: BOB }))
  const foreignError = await foreign.then(() => null, error => error.message)
  const unknown = mod.call('mcp/call', { name: 'human_request_cancel', arguments: { id: 'req-b' }, caller: { holder: ALICE } })
  mod.reply(await mod.nextRequest('module.request-answer@1/read'), null)
  const unknownError = await unknown.then(() => null, error => error.message)
  assert.match(foreignError, /找不到你发起的人工请求：req-b/)
  assert.equal(unknownError, foreignError)

  // Without a caller nothing is anybody's own.
  await assert.rejects(mod.call('mcp/call', { name: 'human_request_cancel', arguments: { id: 'req-a' } }), /找不到你发起的人工请求/)
  await assert.rejects(mod.call('mcp/call', { name: 'human_request_cancel', arguments: {}, caller: { holder: ALICE } }), /id 必须是非空字符串/)
  assert.ok(!mod.lines.some(message => message.method === 'module.request-answer@1/cancel' && message.params.input.id !== 'req-wait'))
})

test('withdrawing a request that already ended reports how it ended', async t => {
  const mod = startModule(t)
  await ask(mod, ALICE, 'req-done')
  const call = mod.call('mcp/call', { name: 'human_request_cancel', arguments: { id: 'req-done' }, caller: { holder: ALICE } })
  mod.reply(await mod.nextRequest('module.request-answer@1/read'), stored('req-done', { requester: ALICE, status: 'answered', answer: '好了', answeredBy: 'user:carol' }))
  const result = await call
  assert.equal(result.withdrawn, false)
  assert.equal(result.status, 'answered')
  assert.equal(result.message, '请求已被回答，不需要撤回。')

  // Answered between the read and the cancel: boardd refuses, the module reads again and says so.
  await ask(mod, ALICE, 'req-race')
  const raced = mod.call('mcp/call', { name: 'human_request_cancel', arguments: { id: 'req-race' }, caller: { holder: ALICE } })
  mod.reply(await mod.nextRequest('module.request-answer@1/read'), stored('req-race', { requester: ALICE }))
  mod.replyError(await mod.nextRequest('module.request-answer@1/cancel'), '请求已过期，不能再回答或取消')
  mod.reply(await mod.nextRequest('module.request-answer@1/read'), stored('req-race', { requester: ALICE, status: 'expired' }))
  const late = await raced
  assert.equal(late.withdrawn, false)
  assert.equal(late.message, '请求已过期，不需要撤回。')
})

test('human_request_status without an id lists only the caller\'s open requests', async t => {
  const mod = startModule(t)
  await ask(mod, ALICE, 'req-1', '第一件')
  await ask(mod, BOB, 'req-2', '别人的')
  await ask(mod, ALICE, 'req-3', '第二件')
  await ask(mod, ALICE, 'req-4', '已经回答')
  mod.notify('$/moduleRequestChanged', { request: stored('req-4', { requester: ALICE, status: 'answered', answer: '好' }) })

  const call = mod.call('mcp/call', { name: 'human_request_status', arguments: {}, caller: { holder: ALICE } })
  const reads = []
  for (let i = 0; i < 2; i++) {
    const read = await mod.nextRequest('module.request-answer@1/read')
    reads.push(read.params.input.id)
    // req-3 ended while the agent was away; boardd's answer drops it from the list.
    mod.reply(read, read.params.input.id === 'req-3'
      ? stored('req-3', { requester: ALICE, prompt: '第二件', status: 'expired' })
      : stored(read.params.input.id, { requester: ALICE, prompt: '第一件' }))
  }
  assert.deepEqual(reads.sort(), ['req-1', 'req-3'])
  const listed = await call
  assert.deepEqual(listed.requests.map(r => [r.id, r.status, r.requester]), [['req-1', 'pending', ALICE]])
  assert.match(listed.message, /1 条未结束/)

  const none = await mod.call('mcp/call', { name: 'human_request_status', arguments: {}, caller: { holder: 'agent:carol:codex/s3' } })
  assert.deepEqual(none.requests, [])
  assert.equal(none.message, '你没有未结束的人工请求。')
})

test('an aborted wait leaves the request open, and the agent finds it again after a restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'human-module-abort-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const mod = startModule(t, { dataDir: dir })
  const waiting = mod.call('mcp/call', { name: 'human_request_action', arguments: { prompt: '按住 BOOT', waitMs: 20000 }, caller: { holder: ALICE } })
  const create = await mod.nextRequest('module.request-answer@1/create')
  await mod.handleCreate(create, { id: 'req-abort', requester: ALICE, expiresAt: new Date(Date.now() + 60_000).toISOString() })
  const startedAt = Date.now()
  mod.notify('$/cancelRequest', { id: waiting.id })
  const ended = await waiting
  assert.ok(Date.now() - startedAt < 5000, 'the wait ended on $/cancelRequest')
  assert.equal(ended.status, 'pending')
  assert.ok(!mod.lines.some(message => message.method === 'module.request-answer@1/cancel'))

  // The module is killed; the new process re-reads the request, and Alice lists it as hers.
  mod.child.kill('SIGKILL')
  await new Promise(resolve => mod.child.once('exit', resolve))
  const again = startModule(t, { dataDir: dir })
  again.reply(await again.nextRequest('module.request-answer@1/read'), stored('req-abort', { requester: ALICE, prompt: '按住 BOOT' }))
  const call = again.call('mcp/call', { name: 'human_request_status', arguments: {}, caller: { holder: ALICE } })
  again.reply(await again.nextRequest('module.request-answer@1/read'), stored('req-abort', { requester: ALICE, prompt: '按住 BOOT' }))
  const listed = await call
  assert.deepEqual(listed.requests.map(r => r.id), ['req-abort'])
})

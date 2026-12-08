import { createInterface } from 'node:readline'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const TIMEOUT_MS = 8000
const SERVICE_TIMEOUT_MS = 15000

function apiUrl(baseUrl, path) {
  const normalized = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return new URL(path, normalized).toString()
}

function haRequest(config, path, init = {}, timeoutMs = TIMEOUT_MS) {
  if (!config?.url || !config?.token) {
    return Promise.reject(new Error('还没有配置 Home Assistant 地址或令牌'))
  }
  const url = new URL(apiUrl(config.url, path))
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = send(url, {
      method: init.method ?? 'GET',
      agent: false,
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        Connection: 'close',
      },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        clearTimeout(timer)
        if (response.statusCode === 401) return reject(new Error('Home Assistant 拒绝了令牌（401）'))
        if ((response.statusCode ?? 500) >= 400) return reject(new Error(`Home Assistant 返回 ${response.statusCode}`))
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(new Error('Home Assistant 返回的不是 JSON'))
        }
      })
    })
    const timer = setTimeout(() => req.destroy(new Error('Home Assistant 请求超时')), timeoutMs)
    req.on('error', err => {
      clearTimeout(timer)
      reject(new Error(`无法连接 Home Assistant：${err.message}`))
    })
    req.end(init.body)
  })
}

function serviceFor(entity) {
  const domain = entity.split('.')[0]
  if (domain === 'switch') return 'switch/turn_on'
  if (domain === 'button') return 'button/press'
  throw new Error(`不支持的实体类型：${entity}`)
}

function websocketCommands(config, commands) {
  const url = apiUrl(config.url, 'api/websocket').replace(/^http/, 'ws')
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const results = []
    const timer = setTimeout(() => { socket.close(); reject(new Error('Home Assistant WebSocket 超时')) }, TIMEOUT_MS)
    const finish = (err) => { clearTimeout(timer); socket.close(); err ? reject(err) : resolve(results) }
    socket.onerror = () => finish(new Error('无法连接 Home Assistant WebSocket'))
    socket.onmessage = event => {
      const message = JSON.parse(String(event.data))
      if (message.type === 'auth_required') {
        socket.send(JSON.stringify({ type: 'auth', access_token: config.token }))
      } else if (message.type === 'auth_invalid') {
        finish(new Error('Home Assistant 拒绝了令牌'))
      } else if (message.type === 'auth_ok') {
        commands.forEach((type, idx) => socket.send(JSON.stringify({ id: idx + 1, type })))
      } else if (message.type === 'result') {
        if (!message.success) return finish(new Error(`Home Assistant 命令失败：${message.error?.message ?? commands[message.id - 1]}`))
        results[message.id - 1] = message.result
        if (results.filter(item => item !== undefined).length === commands.length) finish()
      }
    }
  })
}

function groupEntities(entities, devices) {
  const slots = new Map()
  const unassigned = []
  for (const entity of entities) {
    const id = entity.entity_id
    const match = id.match(/board_(\d+)_(reset|fastboot_mode)$/)
    if (!match || !/^(switch|button)\./.test(id)) {
      if (/^(switch|button)\./.test(id)) unassigned.push(id)
      continue
    }
    const slot = Number(match[1])
    const entry = slots.get(slot) ?? { slot, resetEntity: null, fastbootEntity: null, device: null }
    if (match[2] === 'reset') entry.resetEntity = id
    else entry.fastbootEntity = id
    entry.device ??= entity.device_id ? devices.get(entity.device_id) ?? null : null
    slots.set(slot, entry)
  }
  return {
    devices: [...devices].map(([id, name]) => ({ id, name })),
    slots: [...slots.values()].sort((a, b) => a.slot - b.slot),
    unassigned: unassigned.sort(),
  }
}

async function verifyHa(config) {
  const root = await haRequest(config, 'api/')
  const info = await haRequest(config, 'api/config')
  return `${root.message ?? 'API running'}；${info.location_name ?? '未命名'} ${info.version ?? ''}`.trim()
}

async function discoverHa(config) {
  const commands = ['config/device_registry/list', 'config/entity_registry/list']
  const [[deviceList, entityList], states] = await Promise.all([
    websocketCommands(config, commands).catch(() => websocketCommands(config, commands)),
    haRequest(config, 'api/states'),
  ])
  const accessible = new Set(
    Array.isArray(states) ? states.map(item => item.entity_id).filter(id => typeof id === 'string') : [],
  )
  const visibleEntities = entityList.filter(entity => accessible.has(entity.entity_id))
  const controllers = new Map(
    deviceList
      .filter(device => visibleEntities.some(entity => entity.device_id === device.id && entity.platform === 'esphome' && /board_\d+_(reset|fastboot_mode)$/.test(entity.entity_id)))
      .map(device => [device.id, device.name_by_user ?? device.name ?? device.id]),
  )
  return groupEntities(visibleEntities.filter(entity => entity.device_id && controllers.has(entity.device_id)), controllers)
}

async function handleRequest(msg) {
  const params = msg.params ?? {}
  const config = params.config ?? {}

  switch (msg.method) {
    case 'lab.power@1/reset': {
      const entity = config.resetEntity ?? config.entity ?? config.slot?.resetEntity
      if (!entity) throw new Error('缺少复位实体配置（resetEntity）')
      await haRequest(config, `api/services/${serviceFor(entity)}`, {
        method: 'POST',
        body: JSON.stringify({ entity_id: entity }),
      }, SERVICE_TIMEOUT_MS)
      return { message: null }
    }
    case 'lab.power@1/enter-download': {
      const entity = config.fastbootEntity ?? config.entity ?? config.slot?.fastbootEntity
      if (!entity) throw new Error('缺少下载模式实体配置（fastbootEntity）')
      await haRequest(config, `api/services/${serviceFor(entity)}`, {
        method: 'POST',
        body: JSON.stringify({ entity_id: entity }),
      }, SERVICE_TIMEOUT_MS)
      if (config.settleMs && Number(config.settleMs) > 0) {
        await new Promise(resolve => setTimeout(resolve, Number(config.settleMs)))
      }
      return { message: null }
    }
    case 'action/test': {
      const message = await verifyHa(config)
      return { ok: true, message }
    }
    case 'action/discover': {
      const discovery = await discoverHa(config)
      return { ok: true, ...discovery }
    }
    case 'ping': {
      return { ok: true, pid: process.pid }
    }
    default:
      throw new Error(`未知方法：${msg.method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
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

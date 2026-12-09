/**
 * Serial-Mux protocol client: 4-byte big-endian length-prefixed JSON over `$SERIAL_MUX_HOME/sock/<alias>.sock`.
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'

const MAX_MSG_SIZE = 1024 * 1024

export function encodeMessage(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length)
  return Buffer.concat([header, body])
}

export class FrameDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0)
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    const messages = []
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0)
      if (length > MAX_MSG_SIZE) throw new Error(`serial-mux 消息过大：${length}`)
      if (this.buffer.length < 4 + length) break
      messages.push(JSON.parse(this.buffer.subarray(4, 4 + length).toString('utf8')))
      this.buffer = this.buffer.subarray(4 + length)
    }
    return messages
  }
}

function currentBootId() {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null } catch { return null }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

export class SerialMuxClient {
  constructor(homeDir, { bootId = currentBootId } = {}) {
    this.home = homeDir
    this.bootId = bootId
  }

  socketPath(alias) {
    return join(this.home, 'sock', `${alias}.sock`)
  }

  records() {
    const dir = join(this.home, 'run')
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter(name => name.endsWith('.json')).flatMap(name => {
      try {
        const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        return [{
          alias: record.alias,
          device: record.device ?? null,
          baud: record.baud ?? 115200,
          pid: record.pid,
          socket: record.socket,
          usbPort: record.usb_port ?? null,
        }]
      } catch {
        return []
      }
    })
  }

  daemons() {
    const dir = join(this.home, 'run')
    if (!existsSync(dir)) return []
    const boot = this.bootId()
    return readdirSync(dir).filter(name => name.endsWith('.json')).flatMap(name => {
      try {
        const record = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        if (boot && record.boot_id && record.boot_id !== boot) return []
        if (!pidAlive(record.pid)) return []
        return [{
          alias: record.alias,
          device: record.device ?? null,
          baud: record.baud ?? 115200,
          pid: record.pid,
          socket: record.socket,
          usbPort: record.usb_port ?? null,
        }]
      } catch {
        return []
      }
    })
  }

  onlineAliases() {
    return this.daemons().filter(d => Boolean(d.device)).map(d => d.alias)
  }

  open(alias, { token = null, timeoutMs = 5000 } = {}) {
    const path = this.socketPath(alias)
    if (!existsSync(path)) return Promise.reject(new Error(`serial-mux 没有运行 ${alias}`))
    return new Promise((resolve, reject) => {
      const socket = connect(path)
      const decoder = new FrameDecoder()
      const outputs = new Set()
      const closes = new Set()
      let settled = false
      let hello = null
      let history = []
      const fail = error => {
        if (!settled) { settled = true; clearTimeout(timer); socket.destroy(); reject(error) }
      }
      const timer = setTimeout(() => fail(new Error(`serial-mux ${alias} 握手超时`)), timeoutMs)
      socket.on('connect', () => socket.write(encodeMessage({ type: 'hello', interactive: false, ...(token ? { token } : {}) })))
      socket.on('error', error => fail(new Error(`serial-mux ${alias}：${error.message}`)))
      socket.on('close', () => {
        fail(new Error(`serial-mux ${alias} 关闭了连接`))
        for (const fn of closes) fn('closed')
      })
      socket.on('data', chunk => {
        let messages
        try { messages = decoder.push(chunk) } catch (error) { socket.destroy(); return fail(error) }
        for (const message of messages) {
          if (message.type === 'hello_ack') {
            hello = {
              alias: String(message.alias ?? alias),
              device: message.device ? String(message.device) : null,
              baud: Number(message.baud ?? 115200),
              transport: String(message.transport ?? 'serial'),
            }
          } else if (message.type === 'history') {
            history = Array.isArray(message.lines) ? message.lines.map(String) : []
            if (!settled && hello) {
              settled = true
              clearTimeout(timer)
              resolve({
                hello,
                history,
                send: data => {
                  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
                  socket.write(encodeMessage({ type: 'input', data: buf.toString('base64') }))
                },
                onOutput: fn => { outputs.add(fn); return () => outputs.delete(fn) },
                onClose: fn => { closes.add(fn) },
                close: () => socket.end(),
              })
            }
          } else if (message.type === 'output' && typeof message.data === 'string') {
            const data = Buffer.from(message.data, 'base64')
            for (const fn of outputs) fn(data)
          } else if (message.type === 'error' && !settled) {
            fail(new Error(`serial-mux ${alias}：${message.message}`))
          } else if (message.type === 'serial_lost') {
            for (const fn of closes) fn(`serial lost: ${message.reason}`)
          }
        }
      })
    })
  }

  gate(alias, gate, timeoutMs = 5000) {
    const path = this.socketPath(alias)
    if (!existsSync(path)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const socket = connect(path)
      const decoder = new FrameDecoder()
      let settled = false
      const finish = error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.end()
        if (error) reject(error)
        else resolve()
      }
      const timer = setTimeout(() => finish(new Error(`serial-mux ${alias} 没有回应闸门请求`)), timeoutMs)
      socket.on('connect', () => socket.write(encodeMessage({ type: 'hello', interactive: false })))
      socket.on('error', error => finish(new Error(`serial-mux ${alias}：${error.message}`)))
      socket.on('close', () => finish(new Error(`serial-mux ${alias} 关闭了连接`)))
      socket.on('data', chunk => {
        let messages
        try { messages = decoder.push(chunk) } catch (error) { return finish(error) }
        for (const message of messages) {
          if (message.type === 'hello_ack') {
            const caps = Array.isArray(message.capabilities) ? message.capabilities : []
            if (!caps.includes('input-gate')) {
              return finish(gate ? new Error(`serial-mux ${alias} 版本太旧，不支持输入闸门；请升级 serial-mux 后重启守护进程`) : undefined)
            }
            socket.write(encodeMessage(gate ? { type: 'gate_set', token: gate.token, note: gate.note } : { type: 'gate_clear' }))
          } else if (message.type === 'gate_ack') {
            finish(message.enabled === Boolean(gate) ? undefined : new Error(`serial-mux ${alias} 的闸门没有${gate ? '打开' : '关闭'}`))
          } else if (message.type === 'error') {
            finish(new Error(`serial-mux ${alias}：${message.message}`))
          }
        }
      })
    })
  }

  runBin(binPath, args) {
    return new Promise((resolve, reject) => {
      execFile(binPath, args, {
        timeout: 15_000,
        env: { ...process.env, SERIAL_MUX_HOME: this.home },
      }, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`serial-mux ${args[0]} 失败：${`${stdout}${stderr}`.trim() || error.message}`))
          return
        }
        resolve()
      })
    })
  }

  async startAlias(binPath, adapter, alias) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(alias)) throw new Error(`serial-mux 名字不合法：${alias}`)
    const device = typeof adapter === 'string' ? adapter : adapter?.device
    if (!device) throw new Error('缺少串口设备路径')
    const usbPort = typeof adapter === 'object' && adapter?.usbPath
      ? `usb-${adapter.usbPath.split('-').slice(1).join('-')}:${adapter.usbInterface ?? ''}`
      : null
    const existing = this.daemons().find(d => d.alias === alias)
    if (existing && (existing.device === device || (usbPort && existing.usbPort === usbPort))) return alias
    await this.runBin(binPath, ['stop', alias]).catch(() => {})
    await this.runBin(binPath, ['rm', alias]).catch(() => {})
    await this.runBin(binPath, ['start', device, '--alias', alias])
    for (let i = 0; i < 40; i++) {
      if (existsSync(this.socketPath(alias))) return alias
      await new Promise(r => setTimeout(r, 100))
    }
    throw new Error(`serial-mux ${alias} 启动后没有出现 socket`)
  }

  async stopAlias(binPath, alias) {
    await this.runBin(binPath, ['stop', alias]).catch(() => {})
    await this.runBin(binPath, ['rm', alias]).catch(() => {})
  }

  async stopAll(binPath) {
    const running = this.daemons().map(d => d.alias)
    for (const alias of running) await this.runBin(binPath, ['stop', alias]).catch(() => {})
    return running
  }
}

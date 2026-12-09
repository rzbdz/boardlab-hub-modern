import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  checkPathExposure,
  cleanupManagedSymlinks,
  detectSerialMux,
  linkIntoLocalBin,
  managedDirs,
} from './src/installer.mjs'
import { ConsoleIpcServer } from './src/ipc-server.mjs'
import { encodeMessage, FrameDecoder, SerialMuxClient } from './src/mux-client.mjs'
import { prepareHistoryLines, sanitizeHistoryLine } from './ui/terminal.js'

function makeFakeExecutable(filePath, content = '#!/bin/sh\nexit 0\n') {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, { mode: 0o755 })
  chmodSync(filePath, 0o755)
}

test('installer reuses system serial-mux first, falls back to managed venv, and never overwrites user binaries', () => {
  const root = mkdtempSync(join(tmpdir(), 'console-mux-installer-'))
  try {
    const homeDir = join(root, 'home')
    const dataDir = join(root, 'data')
    const sysBinDir = join(root, 'sysbin')
    const managed = managedDirs(dataDir)
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })

    // 1. Neither system nor managed exists -> status missing
    const missing = detectSerialMux({
      config: {},
      dataDir,
      homeDir,
      env: { PATH: sysBinDir },
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.source, 'none')

    // 2. Managed binary exists -> detected as managed
    makeFakeExecutable(join(managed.binDir, 'serial-mux'))
    makeFakeExecutable(join(managed.binDir, 'smtty'))
    const fromManaged = detectSerialMux({
      config: {},
      dataDir,
      homeDir,
      env: { PATH: sysBinDir },
    })
    assert.equal(fromManaged.ok, true)
    assert.equal(fromManaged.source, 'managed')
    assert.equal(fromManaged.binPath, join(managed.binDir, 'serial-mux'))
    assert.equal(fromManaged.smttyPath, join(managed.binDir, 'smtty'))

    // 3. Safe symlinks into ~/.local/bin preserve pre-existing user files
    const localBin = join(homeDir, '.local', 'bin')
    makeFakeExecutable(join(localBin, 'smtty'), '#!/bin/sh\necho user-smtty\n')
    const linkRes = linkIntoLocalBin(managed.binDir, { homeDir })
    assert.deepEqual(linkRes.linked, [join(localBin, 'serial-mux')])
    assert.deepEqual(linkRes.skipped, [join(localBin, 'smtty')])
    assert.equal(readFileSync(join(localBin, 'smtty'), 'utf8').includes('user-smtty'), true)
    assert.equal(lstatSync(join(localBin, 'serial-mux')).isSymbolicLink(), true)

    // 4. PATH containing ~/.local/bin with our managed symlink still reports source='managed'
    const stillManaged = detectSerialMux({
      config: {},
      dataDir,
      homeDir,
      env: { PATH: `${localBin}:${sysBinDir}` },
    })
    assert.equal(stillManaged.source, 'managed')
    assert.equal(checkPathExposure({ homeDir, env: { PATH: localBin } }).inPath, true)
    assert.equal(checkPathExposure({ homeDir, env: { PATH: sysBinDir } }).inPath, false)

    // 5. System binary in PATH takes priority over managed binary
    makeFakeExecutable(join(sysBinDir, 'serial-mux'))
    makeFakeExecutable(join(sysBinDir, 'smtty'))
    const fromSystem = detectSerialMux({
      config: {},
      dataDir,
      homeDir,
      env: { PATH: `${sysBinDir}:${localBin}` },
    })
    assert.equal(fromSystem.ok, true)
    assert.equal(fromSystem.source, 'system')
    assert.equal(fromSystem.binPath, join(sysBinDir, 'serial-mux'))

    // 6. Cleanup removes only symlinks pointing into managed venv, keeping user's smtty intact
    const removed = cleanupManagedSymlinks(managed.binDir, { homeDir })
    assert.deepEqual(removed, [join(localBin, 'serial-mux')])
    assert.equal(existsSync(join(localBin, 'serial-mux')), false)
    assert.equal(existsSync(join(localBin, 'smtty')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SerialMuxClient and ConsoleIpcServer stream ANSI output, input, and gate controls over Unix sockets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'console-mux-ipc-'))
  const muxHome = join(root, '.serial-mux')
  mkdirSync(join(muxHome, 'run'), { recursive: true })
  mkdirSync(join(muxHome, 'sock'), { recursive: true })

  const alias = 'board-alpha'
  const muxSock = join(muxHome, 'sock', `${alias}.sock`)
  const receivedInputs = []
  let activeGate = null

  const fakeMuxServer = createNetServer(socket => {
    const decoder = new FrameDecoder()
    socket.on('data', chunk => {
      for (const msg of decoder.push(chunk)) {
        if (msg.type === 'hello') {
          socket.write(encodeMessage({ type: 'hello_ack', alias, device: '/dev/ttyUSB0', baud: 115200, transport: 'serial', capabilities: ['input-gate'] }))
          socket.write(encodeMessage({ type: 'history', lines: ['\x1b[32mboot ok\x1b[0m'] }))
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(encodeMessage({ type: 'output', data: Buffer.from('\x1b[33mlive line\n\x1b[0m').toString('base64') }))
            }
          }, 25)
        } else if (msg.type === 'input') {
          receivedInputs.push(Buffer.from(msg.data, 'base64').toString('utf8'))
        } else if (msg.type === 'gate_set') {
          activeGate = { token: msg.token, note: msg.note }
          socket.write(encodeMessage({ type: 'gate_ack', enabled: true }))
        } else if (msg.type === 'gate_clear') {
          activeGate = null
          socket.write(encodeMessage({ type: 'gate_ack', enabled: false }))
        }
      }
    })
  })

  await new Promise(resolve => fakeMuxServer.listen(muxSock, resolve))
  writeFileSync(join(muxHome, 'run', `${alias}.json`), JSON.stringify({
    alias,
    device: '/dev/ttyUSB0',
    baud: 115200,
    pid: process.pid,
    socket: muxSock,
  }))

  const client = new SerialMuxClient(muxHome, { bootId: () => null })
  const ipcSock = join(root, 'ipc.sock')
  const ipc = new ConsoleIpcServer(ipcSock, {
    onlineAliases: () => client.onlineAliases(),
    envStatus: () => ({ ok: true }),
    startAlias: async () => alias,
    stopAlias: async () => {},
    stopAll: async () => [alias],
    gate: async (a, g) => client.gate(a, g),
    open: async (a, t) => client.open(a, { token: t }),
    send: async (a, buf, t) => {
      const s = await client.open(a, { token: t })
      s.send(buf)
      await new Promise(r => setTimeout(r, 20))
      s.close()
    },
  })

  await ipc.start()

  try {
    assert.deepEqual(client.onlineAliases(), [alias])

    // Gate over IPC
    await new Promise((resolve, reject) => {
      const body = JSON.stringify({ alias, gate: { token: 'tok-1', note: 'user:troy' } })
      const req = httpRequest({
        socketPath: ipcSock,
        path: '/console/gate',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, res => {
        res.resume()
        res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(`status ${res.statusCode}`))))
      })
      req.on('error', reject)
      req.end(body)
    })
    assert.deepEqual(activeGate, { token: 'tok-1', note: 'user:troy' })

    // Stream SSE over IPC preserves raw ANSI bytes
    const events = await new Promise((resolve, reject) => {
      const got = []
      const req = httpRequest({
        socketPath: ipcSock,
        path: `/console/stream?alias=${encodeURIComponent(alias)}`,
        method: 'GET',
      }, res => {
        res.setEncoding('utf8')
        let buf = ''
        let ev = ''
        res.on('data', chunk => {
          buf += chunk
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) {
            if (line.startsWith('event:')) ev = line.slice(6).trim()
            else if (line.startsWith('data:')) {
              got.push({ ev, data: JSON.parse(line.slice(5).trim()) })
              if (ev === 'output') {
                req.destroy()
                resolve(got)
              }
            }
          }
        })
      })
      req.on('error', reject)
      req.end()
    })

    const hist = events.find(e => e.ev === 'history')
    const out = events.find(e => e.ev === 'output')
    assert.deepEqual(hist?.data, ['\x1b[32mboot ok\x1b[0m'])
    assert.equal(Buffer.from(out?.data?.dataBase64, 'base64').toString('utf8'), '\x1b[33mlive line\n\x1b[0m')

    // Send input over IPC
    await new Promise((resolve, reject) => {
      const body = JSON.stringify({ alias, dataBase64: Buffer.from('uname -a\r').toString('base64'), token: 'tok-1' })
      const req = httpRequest({
        socketPath: ipcSock,
        path: '/console/send',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, res => {
        res.resume()
        res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(`status ${res.statusCode}`))))
      })
      req.on('error', reject)
      req.end(body)
    })
    assert.equal(receivedInputs.includes('uname -a\r'), true)
  } finally {
    await ipc.stop()
    await new Promise(resolve => fakeMuxServer.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
})

test('history sanitization strips serial-mux timestamps, embedded CR, DCS queries, and deduplicates repeated prompts', () => {
  const raw = [
    '[2026-12-09 01:33:11] [  \x1b[32mOK\x1b[0m  ] Reached target getty.target - Login Prompts.',
    '[2026-12-09 01:33:17] \x1bP+q6E616D65\x1b\\',
    '[2026-12-09 01:33:17] Bianbu 4.0.7 k3 ttyS0',
    '[2026-12-09 13:01:12] root@k3:~# ',
    '[2026-12-09 13:01:13] \rroot@k3:~# ',
    '[2026-12-09 13:01:14] \rroot@k3:~# ls',
    '[2026-12-09 13:01:24] \rroot@k3:~# ',
    '[2026-12-09 13:01:25] \rroot@k3:~# ',
  ]
  assert.equal(sanitizeHistoryLine(raw[1]), '')
  assert.equal(sanitizeHistoryLine(raw[4]), 'root@k3:~# ')
  assert.equal(sanitizeHistoryLine(raw[5]), 'root@k3:~# ls')

  const prepared = prepareHistoryLines(raw)
  assert.deepEqual(prepared, [
    '[  \x1b[32mOK\x1b[0m  ] Reached target getty.target - Login Prompts.',
    'Bianbu 4.0.7 k3 ttyS0',
    'root@k3:~# ',
    'root@k3:~# ls',
  ])
})

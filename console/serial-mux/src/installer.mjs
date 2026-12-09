/**
 * Detects an existing system `serial-mux` installation (preferred) or manages an isolated
 * user-space Python venv install under module data dir with safe `~/.local/bin` symlinks.
 */
import { execFile } from 'node:child_process'
import {
  accessSync, constants, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync,
  symlinkSync, unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const DEFAULT_REPO_URL = 'https://github.com/TroyMitchell911/serial-mux.git'

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function safeRealpath(filePath) {
  try { return realpathSync(filePath) } catch { return resolve(filePath) }
}

function isInsideDir(targetPath, parentDir) {
  const realTarget = safeRealpath(targetPath)
  const realParent = safeRealpath(parentDir)
  return realTarget === realParent || realTarget.startsWith(`${realParent}/`)
}

function runCmd(cmd, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(cmd, args, { timeout: 180_000, ...options }, (error, stdout, stderr) => {
      if (error) {
        const detail = `${stderr || stdout || error.message}`.trim()
        rejectPromise(new Error(`${cmd} ${args.join(' ')} 失败：${detail}`))
        return
      }
      resolvePromise({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

export function expandHome(rawPath, homeDir = homedir()) {
  if (!rawPath) return rawPath
  if (rawPath === '~') return homeDir
  if (rawPath.startsWith('~/')) return join(homeDir, rawPath.slice(2))
  return rawPath
}

export function managedDirs(dataDir) {
  const root = join(dataDir, 'serial-mux')
  return {
    root,
    repoDir: join(root, 'repo'),
    venvDir: join(root, '.venv'),
    binDir: join(root, '.venv', 'bin'),
  }
}

/** Find an executable in PATH, optionally skipping files whose realpath lives inside skipDir. */
export function findInPath(cmdName, { env = process.env, skipDir = null } = {}) {
  const pathVar = env.PATH || ''
  for (const entry of pathVar.split(':')) {
    if (!entry) continue
    const candidate = join(entry, cmdName)
    if (!isExecutable(candidate)) continue
    if (skipDir && isInsideDir(candidate, skipDir)) continue
    return candidate
  }
  return null
}

export function checkPathExposure({ homeDir = homedir(), env = process.env } = {}) {
  const localBinDir = join(homeDir, '.local', 'bin')
  const normalized = resolve(localBinDir)
  const entries = (env.PATH || '').split(':').filter(Boolean).map(p => resolve(expandHome(p, homeDir)))
  const inPath = entries.includes(normalized)
  return {
    localBinDir,
    inPath,
    exportHint: `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc`,
  }
}

/**
 * Resolve which `serial-mux` binary to use:
 * 1. Explicit config `serialMuxBin`
 * 2. System `PATH` (reused directly without reinstalling!)
 * 3. Module-managed `.venv/bin/serial-mux`
 */
export function detectSerialMux({ config = {}, dataDir, env = process.env, homeDir = homedir() }) {
  const managed = managedDirs(dataDir)
  const serialMuxHome = resolve(expandHome(
    (typeof config.serialMuxHome === 'string' && config.serialMuxHome.trim())
      || env.SERIAL_MUX_HOME
      || join(homeDir, '.serial-mux'),
    homeDir,
  ))

  const configured = typeof config.serialMuxBin === 'string' ? config.serialMuxBin.trim() : ''
  if (configured) {
    const abs = resolve(expandHome(configured, homeDir))
    const ok = isExecutable(abs)
    const siblingSmtty = join(dirname(abs), 'smtty')
    return {
      ok,
      source: 'configured',
      binPath: ok ? abs : null,
      smttyPath: isExecutable(siblingSmtty) ? siblingSmtty : findInPath('smtty', { env }),
      serialMuxHome,
      error: ok ? null : `配置的 serial-mux 不可执行：${abs}`,
      pathInfo: checkPathExposure({ homeDir, env }),
    }
  }

  const systemBin = findInPath('serial-mux', { env, skipDir: managed.root })
  if (systemBin) {
    const systemSmtty = findInPath('smtty', { env, skipDir: managed.root })
      || (isExecutable(join(dirname(systemBin), 'smtty')) ? join(dirname(systemBin), 'smtty') : null)
    return {
      ok: true,
      source: 'system',
      binPath: systemBin,
      smttyPath: systemSmtty,
      serialMuxHome,
      error: null,
      pathInfo: checkPathExposure({ homeDir, env }),
    }
  }

  const managedBin = join(managed.binDir, 'serial-mux')
  if (isExecutable(managedBin)) {
    const managedSmtty = join(managed.binDir, 'smtty')
    return {
      ok: true,
      source: 'managed',
      binPath: managedBin,
      smttyPath: isExecutable(managedSmtty) ? managedSmtty : null,
      serialMuxHome,
      error: null,
      pathInfo: checkPathExposure({ homeDir, env }),
    }
  }

  return {
    ok: false,
    source: 'none',
    binPath: null,
    smttyPath: null,
    serialMuxHome,
    error: '未找到 serial-mux（系统未安装且模块托管目录尚未安装）',
    pathInfo: checkPathExposure({ homeDir, env }),
  }
}

/** Safely link `serial-mux` and `smtty` into `~/.local/bin` without overwriting existing user binaries. */
export function linkIntoLocalBin(managedBinDir, { homeDir = homedir() } = {}) {
  const localBinDir = join(homeDir, '.local', 'bin')
  mkdirSync(localBinDir, { recursive: true })
  const linked = []
  const skipped = []

  for (const name of ['serial-mux', 'smtty']) {
    const src = join(managedBinDir, name)
    if (!existsSync(src)) continue
    const dst = join(localBinDir, name)
    let dstExists = false
    let ownedByUs = false
    try {
      const st = lstatSync(dst)
      dstExists = true
      if (st.isSymbolicLink()) {
        const target = readlinkSync(dst)
        const absTarget = resolve(dirname(dst), target)
        if (absTarget === resolve(src) || isInsideDir(absTarget, managedBinDir)) {
          ownedByUs = true
        }
      }
    } catch {
      dstExists = false
    }

    if (dstExists && !ownedByUs) {
      skipped.push(dst)
      continue
    }
    if (dstExists && ownedByUs) {
      try { unlinkSync(dst) } catch {}
    }
    symlinkSync(src, dst)
    linked.push(dst)
  }
  return { localBinDir, linked, skipped }
}

/** Remove only `~/.local/bin` symlinks that point into this module's managed venv. */
export function cleanupManagedSymlinks(managedBinDir, { homeDir = homedir() } = {}) {
  const localBinDir = join(homeDir, '.local', 'bin')
  const removed = []
  for (const name of ['serial-mux', 'smtty']) {
    const dst = join(localBinDir, name)
    try {
      const st = lstatSync(dst)
      if (!st.isSymbolicLink()) continue
      const target = readlinkSync(dst)
      const absTarget = resolve(dirname(dst), target)
      if (isInsideDir(absTarget, managedBinDir)) {
        unlinkSync(dst)
        removed.push(dst)
      }
    } catch {}
  }
  return removed
}

/** Install or update serial-mux in user space (isolated Python venv under dataDir, no sudo). */
export async function installManagedSerialMux({
  dataDir,
  repoUrl = DEFAULT_REPO_URL,
  homeDir = homedir(),
  env = process.env,
}) {
  const gitBin = findInPath('git', { env })
  if (!gitBin) throw new Error('系统缺少 git，无法自动安装 serial-mux')
  const pyBin = findInPath('python3', { env })
  if (!pyBin) throw new Error('系统缺少 python3，无法自动安装 serial-mux')

  const managed = managedDirs(dataDir)
  mkdirSync(managed.root, { recursive: true })

  if (existsSync(join(managed.repoDir, '.git'))) {
    await runCmd(gitBin, ['-C', managed.repoDir, 'pull', '--ff-only'], { env })
  } else {
    await runCmd(gitBin, ['clone', '--depth', '1', repoUrl || DEFAULT_REPO_URL, managed.repoDir], { env })
  }

  const venvPip = join(managed.binDir, 'pip')
  if (!existsSync(venvPip)) {
    await runCmd(pyBin, ['-m', 'venv', managed.venvDir], { env })
  }

  await runCmd(venvPip, ['install', '--upgrade', managed.repoDir], { env })

  const binPath = join(managed.binDir, 'serial-mux')
  if (!isExecutable(binPath)) {
    throw new Error(`安装完成但未生成可执行文件：${binPath}`)
  }
  const smttyPath = join(managed.binDir, 'smtty')
  const linkRes = linkIntoLocalBin(managed.binDir, { homeDir })
  const pathInfo = checkPathExposure({ homeDir, env })

  return {
    ok: true,
    source: 'managed',
    binPath,
    smttyPath: isExecutable(smttyPath) ? smttyPath : null,
    ...linkRes,
    pathInfo,
  }
}

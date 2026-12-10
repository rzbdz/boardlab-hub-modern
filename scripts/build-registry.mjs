#!/usr/bin/env node
/**
 * Build BoardLab module hub artifacts (.tgz packages + registry.json).
 *
 * Usage:
 *   node scripts/build-registry.mjs [--out dist] [--base-url https://gitlab.dc.com:8443/ai-tools/boardlab-hub/-/raw/main/dist/packages] [--name "BoardLab 官方源"]
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

function parseArgs(argv) {
  const flags = new Map()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        flags.set(key, next)
        i++
      } else {
        flags.set(key, 'true')
      }
    }
  }
  return flags
}

const ROOT = resolve(process.cwd())
const flags = parseArgs(process.argv.slice(2))
const outDir = resolve(ROOT, flags.get('out') ?? 'dist')
const packagesDir = join(outDir, 'packages')
const hubName = flags.get('name') ?? process.env.BOARDLAB_HUB_NAME ?? 'BoardLab 官方源 (boardlab-hub)'
const defaultBaseUrl = process.env.CI_API_V4_URL && process.env.CI_PROJECT_ID
  ? `${process.env.CI_API_V4_URL}/projects/${process.env.CI_PROJECT_ID}/packages/generic`
  : 'https://gitlab.dc.com:8443/ai-tools/boardlab-hub/-/raw/main/dist/packages'
const baseUrl = (flags.get('base-url') ?? process.env.BOARDLAB_HUB_BASE_URL ?? defaultBaseUrl).replace(/\/$/, '')
const useGitlabGeneric = baseUrl.includes('/packages/generic')

const SKIP_DIRS = new Set(['.git', 'dist', 'scripts', 'node_modules', '.gitlab'])

function discoverModuleDirs(root) {
  const found = []
  for (const entry of readdirSync(root).sort()) {
    if (SKIP_DIRS.has(entry) || entry.startsWith('.')) continue
    const full = join(root, entry)
    if (!statSync(full).isDirectory()) continue
    if (existsSync(join(full, 'manifest.json'))) {
      found.push(full)
      continue
    }
    for (const sub of readdirSync(full).sort()) {
      if (sub.startsWith('.')) continue
      const subFull = join(full, sub)
      if (statSync(subFull).isDirectory() && existsSync(join(subFull, 'manifest.json'))) {
        found.push(subFull)
      }
    }
  }
  return found
}

function validateManifest(manifest, dir) {
  for (const key of ['id', 'name', 'category', 'version', 'entry']) {
    if (typeof manifest[key] !== 'string' || !manifest[key].trim()) {
      throw new Error(`${dir}/manifest.json 缺少合法字段: ${key}`)
    }
  }
  if (!Array.isArray(manifest.contracts)) {
    throw new Error(`${dir}/manifest.json 的 contracts 必须是数组`)
  }
}

rmSync(outDir, { recursive: true, force: true })
mkdirSync(packagesDir, { recursive: true })

const now = new Date().toISOString()
const modules = []
const seenIds = new Set()

for (const dir of discoverModuleDirs(ROOT)) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  validateManifest(manifest, dir)
  if (seenIds.has(manifest.id)) {
    throw new Error(`重复的模块 ID: ${manifest.id}`)
  }
  seenIds.add(manifest.id)

  const filename = `${manifest.id}-${manifest.version}.tgz`
  const archivePath = join(packagesDir, filename)
  execFileSync('tar', [
    '-czf', archivePath,
    '--exclude=.git',
    '--exclude=node_modules',
    '--exclude=.DS_Store',
    '-C', dir,
    '.',
  ])

  const sha256 = createHash('sha256').update(readFileSync(archivePath)).digest('hex')
  const downloadUrl = useGitlabGeneric
    ? `${baseUrl}/${encodeURIComponent(manifest.id)}/${encodeURIComponent(manifest.version)}/${encodeURIComponent(filename)}`
    : `${baseUrl}/${encodeURIComponent(filename)}`

  modules.push({
    id: manifest.id,
    name: manifest.name,
    category: manifest.category,
    description: manifest.description ?? '',
    author: manifest.author ?? 'BoardLab Official',
    contracts: manifest.contracts,
    versions: [
      {
        version: manifest.version,
        minBoardlabVersion: manifest.minBoardlabVersion ?? '0.1.0',
        downloadUrl,
        sha256,
        publishedAt: now,
      },
    ],
  })
}

const registry = {
  schemaVersion: 1,
  name: hubName,
  updatedAt: now,
  modules,
}

writeFileSync(join(outDir, 'registry.json'), JSON.stringify(registry, null, 2) + '\n')
console.log(`Built ${modules.length} module package(s) into ${outDir}`)
for (const m of modules) {
  const v = m.versions[0]
  console.log(`  - ${m.id}@${v.version} (${v.sha256.slice(0, 12)}…) -> ${v.downloadUrl}`)
}

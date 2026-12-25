// Generic pure-fs scanner for local Apollo client `app.id` configuration files
// (META-INF/app.properties, application.properties/.yml, bootstrap.properties/.yml).
// Strictly reads ONLY non-secret Apollo AppId identifiers and never persists file contents.
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { sanitizeApolloAppId } from './url.ts'

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'build',
  'dist',
  'out',
  '.idea',
  '.vscode',
  '.gradle',
  '.mvn',
  'docs',
  'test',
  'tests'
])

const MAX_MODULE_DEPTH = 3

export type LocalApolloEntry = {
  appId: string
  /** Relative module directory name (e.g. 'encloud-courseware-bank-api' or '' for root). */
  moduleName: string
  /** Lower number = higher precedence (1 = META-INF/app.properties, 2 = application/bootstrap.properties, 3 = yaml). */
  priority: number
}

export type LocalApolloScanResult = {
  entries: LocalApolloEntry[]
  /** Set when all highest-precedence local entries agree on one Apollo AppId. */
  uniqueAppId: string | null
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim()
  }
  const commentIdx = trimmed.indexOf(' #')
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim()
}

/**
 * Extracts `app.id` or `apollo.app.id` from a Java `.properties` file.
 * Ignores comments, placeholders (`${...}`), and all other properties.
 */
export function parseApolloAppIdFromProperties(content: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith('!')) continue
    const match = /^(?:app\.id|apollo\.app\.id)\s*[:=]\s*(.+)$/.exec(line)
    if (!match) continue
    const candidate = sanitizeApolloAppId(unquoteScalar(match[1]))
    if (candidate) return candidate
  }
  return null
}

/**
 * Extracts `app.id` (nested `app:\n  id: ...` or flat `app.id: ...`) or `apollo.app.id`
 * from Spring Boot YAML configuration files (`application.yml`, `bootstrap.yml`).
 */
export function parseApolloAppIdFromYaml(content: string): string | null {
  const lines = content.split(/\r?\n/)
  const stack: Array<{ indent: number; key: string }> = []

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed === '---' || trimmed === '...') {
      stack.length = 0
      continue
    }

    let indent = 0
    while (indent < rawLine.length && rawLine[indent] === ' ') indent++

    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) continue
    const rawKey = trimmed.slice(0, colonIdx).trim()
    if (!/^[a-zA-Z0-9._-]+$/.test(rawKey)) continue
    const rawVal = trimmed.slice(colonIdx + 1).trim()

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop()
    }

    const fullPath = [...stack.map((s) => s.key), rawKey].join('.')
    if (rawVal === '') {
      stack.push({ indent, key: rawKey })
      continue
    }

    if (fullPath === 'app.id' || fullPath === 'apollo.app.id') {
      const candidate = sanitizeApolloAppId(unquoteScalar(rawVal))
      if (candidate) return candidate
    }
  }
  return null
}

async function readIfFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

async function inspectResourcesDir(
  resourcesDir: string,
  moduleName: string
): Promise<LocalApolloEntry | null> {
  // 1. Official Apollo META-INF/app.properties (highest local priority)
  const metaInf = await readIfFile(path.join(resourcesDir, 'META-INF', 'app.properties'))
  if (metaInf !== null) {
    const appId = parseApolloAppIdFromProperties(metaInf)
    if (appId) return { appId, moduleName, priority: 1 }
  }

  // 2. Spring Boot properties files
  for (const name of ['app.properties', 'bootstrap.properties', 'application.properties']) {
    const content = await readIfFile(path.join(resourcesDir, name))
    if (content !== null) {
      const appId = parseApolloAppIdFromProperties(content)
      if (appId) return { appId, moduleName, priority: 2 }
    }
  }

  // 3. Spring Boot YAML files
  for (const name of ['bootstrap.yml', 'bootstrap.yaml', 'application.yml', 'application.yaml']) {
    const content = await readIfFile(path.join(resourcesDir, name))
    if (content !== null) {
      const appId = parseApolloAppIdFromYaml(content)
      if (appId) return { appId, moduleName, priority: 3 }
    }
  }

  return null
}

/**
 * Walks up to `MAX_MODULE_DEPTH` directory levels looking for `src/main/resources`
 * directories and extracts any declared Apollo `app.id`. Pure fs, 0 CLI spawns.
 */
export async function scanLocalApolloConfig(repoPath: string): Promise<LocalApolloScanResult> {
  const entries: LocalApolloEntry[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    const moduleName = path.relative(repoPath, dir) === '' ? '' : path.basename(dir)
    const resourcesDir = path.join(dir, 'src', 'main', 'resources')
    const found = await inspectResourcesDir(resourcesDir, moduleName)
    if (found) {
      entries.push(found)
    }

    if (depth >= MAX_MODULE_DEPTH) return

    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    const subdirs: string[] = []
    for (const d of dirents) {
      if (!d.isDirectory()) continue
      if (d.name.startsWith('.') || SKIP_DIRS.has(d.name) || d.name === 'src') continue
      subdirs.push(path.join(dir, d.name))
    }

    await Promise.all(subdirs.map((sub) => walk(sub, depth + 1)))
  }

  await walk(repoPath, 0)

  if (entries.length === 0) {
    return { entries: [], uniqueAppId: null }
  }

  const bestPriority = Math.min(...entries.map((e) => e.priority))
  const topIds = new Set(entries.filter((e) => e.priority === bestPriority).map((e) => e.appId))
  const allIds = new Set(entries.map((e) => e.appId))

  return {
    entries,
    uniqueAppId: topIds.size === 1 ? [...topIds][0] : allIds.size === 1 ? [...allIds][0] : null
  }
}

function normalizeAppToken(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[-_](?:test|dev|fat|fatone|uat|pre|pro|prod)$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Resolves the local repository Apollo AppId for a specific CCloud app.
 * Prefers a module-name match when multiple distinct modules exist; otherwise
 * uses the repository's single agreed-upon `uniqueAppId`.
 */
export function resolveLocalApolloAppId(
  scan: LocalApolloScanResult | null | undefined,
  appName: string
): string | null {
  if (!scan || scan.entries.length === 0) return null

  const normalizedApp = normalizeAppToken(appName)
  if (normalizedApp) {
    const matched = scan.entries
      .filter((e) => {
        if (!e.moduleName) return false
        const mod = normalizeAppToken(e.moduleName)
        return (
          mod === normalizedApp ||
          normalizedApp.endsWith(`-${mod}`) ||
          mod.endsWith(`-${normalizedApp}`)
        )
      })
      .sort((a, b) => a.priority - b.priority)

    if (matched.length > 0) {
      return matched[0].appId
    }
  }

  return scan.uniqueAppId
}

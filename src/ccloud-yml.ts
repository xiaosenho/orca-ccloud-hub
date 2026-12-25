// Zero-dependency local `.ccloud.yml` parser with mtimeMs/size caching and environment grouping.
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { CCloudApp, CCloudConfigStatus, EnvCategory } from './protocol.ts'
import { sanitizeExternalUrl } from './url.ts'

const PROD_ENV_SET = new Set(['pro', 'prod', 'production'])

const TEST_ENV_ORDER: Record<string, number> = {
  dev: 1,
  test: 2,
  sit: 3,
  fat: 4,
  fatone: 5,
  uat: 6,
  pre: 7
}

export function classifyEnvCategory(envType: string, envName: string): EnvCategory {
  const t = envType.trim().toLowerCase()
  const n = envName.trim().toLowerCase()
  if (PROD_ENV_SET.has(t) || PROD_ENV_SET.has(n)) {
    return 'prod'
  }
  return 'test'
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  // Strip inline YAML comments preceded by whitespace (` # ...`), preserving URL fragments.
  const commentIdx = trimmed.indexOf(' #')
  const withoutComment = commentIdx >= 0 ? trimmed.slice(0, commentIdx).trim() : trimmed
  if (withoutComment === 'null' || withoutComment === '~') return ''
  return withoutComment
}

function parseKeyValue(segment: string): { key: string; value: string } | null {
  const colonIdx = segment.indexOf(':')
  if (colonIdx <= 0) return null
  const key = segment.slice(0, colonIdx).trim()
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key)) return null
  const value = segment.slice(colonIdx + 1)
  return { key, value: unquoteYamlScalar(value) }
}

function countIndent(line: string): number {
  let i = 0
  while (i < line.length && line[i] === ' ') i++
  return i
}

function finalizeApp(raw: Record<string, string>): CCloudApp | null {
  const appId = raw.appId?.trim() || ''
  const appName = raw.appName?.trim() || ''
  const clusterNum = Number(raw.clusterId)
  if (!appId || !appName || !Number.isFinite(clusterNum)) return null

  const envType = raw.envType?.trim() || raw.envName?.trim() || 'unknown'
  const envName = raw.envName?.trim() || envType
  const displayName = raw.displayName?.trim() || envName

  return {
    appId,
    appName,
    clusterId: clusterNum,
    teamId: raw.teamId?.trim() || null,
    teamName: raw.teamName?.trim() || null,
    projectId: raw.projectId?.trim() || null,
    projectName: raw.projectName?.trim() || null,
    envName,
    envType,
    displayName,
    envCategory: classifyEnvCategory(envType, envName),
    appUrl: sanitizeExternalUrl(raw.appUrl)
  }
}

export function sortCCloudApps(apps: CCloudApp[]): CCloudApp[] {
  return [...apps].sort((a, b) => {
    // Test environments first, then prod (panel groups them separately anyway).
    if (a.envCategory !== b.envCategory) {
      return a.envCategory === 'test' ? -1 : 1
    }
    const orderA = TEST_ENV_ORDER[a.envName.toLowerCase()] ?? TEST_ENV_ORDER[a.envType.toLowerCase()] ?? 50
    const orderB = TEST_ENV_ORDER[b.envName.toLowerCase()] ?? TEST_ENV_ORDER[b.envType.toLowerCase()] ?? 50
    if (orderA !== orderB) return orderA - orderB
    const envCmp = a.envName.localeCompare(b.envName)
    if (envCmp !== 0) return envCmp
    return a.appName.localeCompare(b.appName)
  })
}

/**
 * Parses the `apps:` list from a `.ccloud.yml` file without external YAML dependencies.
 * Strictly ignores nested sub-blocks (e.g. `resources:`) and sibling top-level keys
 * (`buildTemplates:`, `clusters:`, etc.) so nested fields never overwrite app properties.
 */
export function parseCCloudYaml(content: string): CCloudApp[] {
  const lines = content.split(/\r?\n/)
  const apps: CCloudApp[] = []

  let inApps = false
  let appsKeyIndent = -1
  let itemIndent: number | null = null
  let propIndent: number | null = null
  let current: Record<string, string> | null = null
  let skippingNestedIndent: number | null = null

  const flushCurrent = () => {
    if (current) {
      const finalized = finalizeApp(current)
      if (finalized) apps.push(finalized)
      current = null
    }
    skippingNestedIndent = null
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const indent = countIndent(rawLine)

    if (!inApps) {
      if (indent === 0 && /^apps\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(':') + 1).trim()
        if (rest === '[]' || rest === 'null' || rest === '~') {
          return []
        }
        inApps = true
        appsKeyIndent = indent
      }
      continue
    }

    // Any top-level key at or below `apps:` indent ends the `apps:` block
    // (unless it is a zero-indented `- ` list item belonging to `apps:`).
    if (indent <= appsKeyIndent && !trimmed.startsWith('-')) {
      flushCurrent()
      break
    }

    // If we are inside a nested structure (like `resources:` under an app), skip until dedented.
    if (skippingNestedIndent !== null) {
      if (indent > skippingNestedIndent) {
        continue
      }
      // Also skip `- ` items that sit at the exact same indent as the nested key (YAML sequence under mapping).
      if (indent === skippingNestedIndent && trimmed.startsWith('-')) {
        continue
      }
      skippingNestedIndent = null
    }

    // Check for new list item belonging to `apps:`
    if (trimmed.startsWith('- ') || trimmed === '-') {
      if (itemIndent === null) {
        itemIndent = indent
      }
      if (indent === itemIndent) {
        flushCurrent()
        current = {}
        propIndent = null
        const afterDash = trimmed.slice(1).trim()
        if (afterDash) {
          const kv = parseKeyValue(afterDash)
          if (kv) {
            current[kv.key] = kv.value
          }
        }
        continue
      }
      // Nested list item at deeper indent -> ignore
      if (indent > itemIndent) {
        continue
      }
    }

    if (!current || itemIndent === null) continue

    if (indent <= itemIndent) {
      // Dedented outside current list item.
      flushCurrent()
      break
    }

    if (propIndent === null) {
      propIndent = indent
    }

    if (indent > propIndent) {
      // Deeper nested property -> ignore.
      continue
    }

    if (indent === propIndent) {
      const kv = parseKeyValue(trimmed)
      if (!kv) continue
      if (kv.value === '' && trimmed.endsWith(':')) {
        // Starts a nested object/list (e.g. `resources:`), skip its children.
        skippingNestedIndent = indent
      } else {
        current[kv.key] = kv.value
      }
    }
  }

  flushCurrent()
  return sortCCloudApps(apps)
}

export type ParsedCCloudFile = {
  status: CCloudConfigStatus
  apps: CCloudApp[]
  error: string | null
  fromCache: boolean
}

type CacheEntry = {
  mtimeMs: number
  size: number
  apps: CCloudApp[]
}

export class CCloudYamlCache {
  private readonly cache = new Map<string, CacheEntry>()

  async readProject(projectPath: string): Promise<ParsedCCloudFile> {
    const filePath = path.join(projectPath, '.ccloud.yml')
    let st
    try {
      st = await stat(filePath)
    } catch (err) {
      this.cache.delete(filePath)
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { status: 'missing', apps: [], error: null, fromCache: false }
      }
      return {
        status: 'error',
        apps: [],
        error: `无法读取 .ccloud.yml: ${err instanceof Error ? err.message : String(err)}`,
        fromCache: false
      }
    }

    if (!st.isFile()) {
      this.cache.delete(filePath)
      return { status: 'missing', apps: [], error: null, fromCache: false }
    }

    const cached = this.cache.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return {
        status: cached.apps.length > 0 ? 'ok' : 'empty',
        apps: cached.apps,
        error: null,
        fromCache: true
      }
    }

    try {
      const content = await readFile(filePath, 'utf8')
      const apps = parseCCloudYaml(content)
      this.cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, apps })
      return {
        status: apps.length > 0 ? 'ok' : 'empty',
        apps,
        error: null,
        fromCache: false
      }
    } catch (err) {
      return {
        status: 'error',
        apps: [],
        error: `解析 .ccloud.yml 失败: ${err instanceof Error ? err.message : String(err)}`,
        fromCache: false
      }
    }
  }

  invalidate(projectPath: string): void {
    this.cache.delete(path.join(projectPath, '.ccloud.yml'))
  }

  clear(): void {
    this.cache.clear()
  }
}

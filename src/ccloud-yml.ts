// Zero-dependency local `.ccloud.yml` parser (apps, clusters, resources) with mtimeMs/size caching,
// environment grouping, cluster-name enrichment, and generic per-environment DB matching.
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type {
  AppDatabaseInfo,
  CCloudApp,
  CCloudConfigStatus,
  DatabaseEngine,
  EnvCategory
} from './protocol.ts'
import { buildCCloudFastQueryUrl, sanitizeExternalUrl } from './url.ts'

const PROD_ENV_SET = new Set(['pro', 'prod', 'production'])

const TEST_ENV_ORDER: Record<string, number> = {
  dev: 1,
  test: 2,
  test1: 3,
  sit: 4,
  fat: 5,
  fatone: 6,
  uat: 7,
  pre: 8
}

const GENERIC_SLUG_SUFFIXES = new Set([
  'server',
  'service',
  'svc',
  'api',
  'app',
  'backend',
  'schedule',
  'dubbo',
  'provider',
  'mq',
  'consumer',
  'worker',
  'job',
  'test',
  'dev',
  'fat',
  'fatone',
  'sit',
  'uat',
  'pre',
  'pro',
  'prod'
])

const GENERIC_TOKENS = new Set([
  ...GENERIC_SLUG_SUFFIXES,
  'cloud',
  'web',
  'node',
  'java',
  'go',
  'python',
  'core',
  'common',
  'base',
  'main',
  'admin',
  'manage',
  'manager',
  'platform',
  'system',
  'center',
  'gateway',
  'client',
  'front',
  'frontend',
  'inner',
  'outer',
  'public',
  'private',
  'global',
  'local',
  'default',
  'online',
  'offline'
])

const KNOWN_ENV_SUFFIXES = new Set([
  'dev',
  'test',
  'test1',
  'fat',
  'fatone',
  'sit',
  'uat',
  'pre',
  'pro',
  'prod',
  'eur',
  'eus',
  'usa',
  'sgp',
  'aus',
  'jpn'
])

const FRONTEND_APP_SUFFIX_RE = /(?:^|[-_])(front|frontend|h5|web-ui|ui|portal|static)$/i
const BACKEND_APP_HINT_RE = /(?:^|[-_])(server|service|api|backend|provider|consumer|schedule|worker|job)(?:$|[-_])/i

export type CCloudYamlResource = {
  engine: DatabaseEngine
  clusterId: number
  instanceId: number | null
  resourceId: number | null
  name: string
  identity: string
  masterHost: string | null
  slaveHost: string | null
  teamId: string | null
}

export type ParsedCCloudDocument = {
  apps: CCloudApp[]
  clusters: Record<number, string>
  resources: CCloudYamlResource[]
}

export function normalizeDatabaseEngine(raw: string | null | undefined): DatabaseEngine | null {
  if (!raw) return null
  const lower = raw.trim().toLowerCase()
  if (lower === 'mysql' || lower === 'tidb') return 'MySQL'
  if (lower === 'polardb') return 'PolarDB'
  if (lower === 'oceanbase') return 'Oceanbase'
  if (lower === 'edgemysql') return 'EdgeMySQL'
  if (lower === 'postgresql' || lower === 'postgres' || lower === 'pg') return 'PostgreSQL'
  if (lower === 'redis') return 'Redis'
  return null
}

export function databaseEngineOrder(engine: DatabaseEngine): number {
  switch (engine) {
    case 'MySQL':
      return 1
    case 'PolarDB':
      return 2
    case 'Oceanbase':
      return 3
    case 'PostgreSQL':
      return 4
    case 'EdgeMySQL':
      return 5
    case 'Redis':
      return 10
  }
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

function parseOptionalInt(raw: string | undefined): number | null {
  if (!raw) return null
  const n = Number(raw.trim())
  return Number.isInteger(n) && n > 0 ? n : null
}

function sanitizeHostname(raw: string | undefined): string | null {
  const trimmed = raw?.trim() || ''
  if (!trimmed || /[\s/\\:?&#]/.test(trimmed)) return null
  // Strip user@ prefix if an OceanBase proxy host looks like `tenant@host` (keep host only).
  const atIdx = trimmed.lastIndexOf('@')
  const host = atIdx >= 0 ? trimmed.slice(atIdx + 1).trim() : trimmed
  if (!host || host.length > 253) return null
  return host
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
    clusterName: null,
    teamId: raw.teamId?.trim() || null,
    teamName: raw.teamName?.trim() || null,
    projectId: raw.projectId?.trim() || null,
    projectName: raw.projectName?.trim() || null,
    envName,
    envType,
    displayName,
    envCategory: classifyEnvCategory(envType, envName),
    appUrl: sanitizeExternalUrl(raw.appUrl),
    databases: []
  }
}

function finalizeResource(
  raw: Record<string, string>,
  groupType: string
): CCloudYamlResource | null {
  const engine = normalizeDatabaseEngine(raw.resourceType || groupType)
  if (!engine) return null

  const clusterId = parseOptionalInt(raw.clusterId)
  if (!clusterId) return null

  const identity = raw.identity?.trim() || ''
  const name = raw.name?.trim() || identity
  if (!identity && !name) return null

  return {
    engine,
    clusterId,
    instanceId: parseOptionalInt(raw.instanceId),
    resourceId: parseOptionalInt(raw.resourceId),
    name,
    identity: identity || name,
    masterHost: sanitizeHostname(raw.masterHost),
    slaveHost: sanitizeHostname(raw.slaveHost),
    teamId: raw.teamId?.trim() || null
  }
}

export function sortCCloudApps(apps: CCloudApp[]): CCloudApp[] {
  return [...apps].sort((a, b) => {
    // Test environments first, then prod (panel groups them separately anyway).
    if (a.envCategory !== b.envCategory) {
      return a.envCategory === 'test' ? -1 : 1
    }
    const orderA =
      TEST_ENV_ORDER[a.envName.toLowerCase()] ?? TEST_ENV_ORDER[a.envType.toLowerCase()] ?? 50
    const orderB =
      TEST_ENV_ORDER[b.envName.toLowerCase()] ?? TEST_ENV_ORDER[b.envType.toLowerCase()] ?? 50
    if (orderA !== orderB) return orderA - orderB

    const displayCmp = a.displayName.localeCompare(b.displayName)
    if (displayCmp !== 0) return displayCmp

    if (a.clusterId !== b.clusterId) return a.clusterId - b.clusterId

    const nameCmp = a.appName.localeCompare(b.appName)
    if (nameCmp !== 0) return nameCmp

    return a.appId.localeCompare(b.appId)
  })
}

export function normalizeSlug(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function expandAppEnvTokens(app: Pick<CCloudApp, 'envName' | 'displayName' | 'envType'>): Set<string> {
  const tokens = new Set<string>()
  for (const raw of [app.envName, app.displayName, app.envType]) {
    if (!raw) continue
    for (const part of normalizeSlug(raw).split('_')) {
      if (!part) continue
      tokens.add(part)
      if (part === 'fat' || part === 'fatone' || part === 'test' || part === 'test1') {
        tokens.add('fat')
        tokens.add('test')
      }
      if (part === 'eur' || part === 'eus') {
        tokens.add('eur')
        tokens.add('eus')
      }
      if (part === 'pro' || part === 'prod' || part === 'production') {
        tokens.add('pro')
        tokens.add('prod')
      }
    }
  }
  return tokens
}

function isLikelyFrontendAppName(appName: string): boolean {
  const trimmed = appName.trim()
  if (!trimmed) return false
  if (BACKEND_APP_HINT_RE.test(trimmed)) return false
  return FRONTEND_APP_SUFFIX_RE.test(trimmed)
}

function buildCandidateStems(inputs: Array<string | null | undefined>): {
  fullStems: Set<string>
  compactStems: Set<string>
  distinctiveTokens: Set<string>
} {
  const fullStems = new Set<string>()
  const compactStems = new Set<string>()
  const distinctiveTokens = new Set<string>()

  for (const raw of inputs) {
    if (!raw) continue
    const norm = normalizeSlug(raw)
    if (!norm || norm.length < 3) continue
    fullStems.add(norm)
    compactStems.add(norm.replace(/_/g, ''))

    const parts = norm.split('_').filter(Boolean)
    // Strip trailing generic role/env suffixes iteratively while preserving at least 2 tokens
    // (or a single distinctive token of length >= 7) so `class_pro_server` reduces to `class_pro`
    // and never over-reduces to a bare generic word like `class`.
    const trimmedParts = [...parts]
    while (trimmedParts.length > 1 && GENERIC_SLUG_SUFFIXES.has(trimmedParts[trimmedParts.length - 1])) {
      const nextLen = trimmedParts.length - 1
      const candidate = trimmedParts.slice(0, nextLen).join('_')
      if (nextLen === 1 && (candidate.length < 7 || GENERIC_TOKENS.has(candidate))) {
        break
      }
      trimmedParts.pop()
      if (candidate.length >= 4) {
        fullStems.add(candidate)
        compactStems.add(candidate.replace(/_/g, ''))
      }
    }

    // Distinctive trailing domain token (len >= 7, e.g. `seewo_easygraph` -> `easygraph`)
    if (parts.length >= 2) {
      const last = parts[parts.length - 1]
      if (last.length >= 7 && !GENERIC_TOKENS.has(last)) {
        distinctiveTokens.add(last)
      }
    }
  }

  return { fullStems, compactStems, distinctiveTokens }
}

/**
 * Matches team-wide `.ccloud.yml` resources to a specific app/environment cleanly without
 * pulling in unrelated databases from the same team.
 */
export function matchYamlResourcesForApp(
  app: Pick<
    CCloudApp,
    'appName' | 'clusterId' | 'teamId' | 'projectName' | 'envName' | 'displayName' | 'envType' | 'appUrl'
  >,
  resources: readonly CCloudYamlResource[],
  options?: {
    repoName?: string | null
    apolloAppId?: string | null
    skipFrontendHeuristic?: boolean
  }
): AppDatabaseInfo[] {
  if (resources.length === 0) return []
  if (!options?.skipFrontendHeuristic && isLikelyFrontendAppName(app.appName)) {
    return []
  }

  const sameCluster = resources.filter((r) => {
    if (r.clusterId !== app.clusterId) return false
    if (app.teamId && r.teamId && app.teamId !== r.teamId) return false
    return true
  })
  if (sameCluster.length === 0) return []

  const { fullStems, compactStems, distinctiveTokens } = buildCandidateStems([
    app.projectName,
    options?.apolloAppId,
    app.appName,
    options?.repoName
  ])
  if (fullStems.size === 0 && distinctiveTokens.size === 0) return []

  const appEnvTokens = expandAppEnvTokens(app)
  const matched: Array<{ resource: CCloudYamlResource; score: number }> = []

  for (const res of sameCluster) {
    const idNorm = normalizeSlug(res.identity)
    const idCompact = idNorm.replace(/_/g, '')
    if (!idNorm) continue

    const idParts = idNorm.split('_').filter(Boolean)
    const trailingToken = idParts[idParts.length - 1] ?? ''
    const isExactAppStem = fullStems.has(idNorm) || compactStems.has(idCompact)
    if (!isExactAppStem && KNOWN_ENV_SUFFIXES.has(trailingToken) && !appEnvTokens.has(trailingToken)) {
      // Resource explicitly belongs to a different environment suffix on this cluster (e.g. *_dev vs fat).
      continue
    }

    let score = 0
    for (const stem of fullStems) {
      if (idNorm === stem) {
        score = Math.max(score, 100)
      } else if (idNorm.startsWith(`${stem}_`)) {
        // Ensure the remaining suffix is an env/region qualifier rather than a completely different service
        // (e.g. `class_pro_server_eur` matches `class_pro_server`, while `bytello_class_mars_node` is skipped for SQL/unrelated suffix).
        const rest = idNorm.slice(stem.length + 1)
        const restParts = rest.split('_').filter(Boolean)
        const allEnvLike = restParts.every((p) => KNOWN_ENV_SUFFIXES.has(p) || appEnvTokens.has(p))
        if (allEnvLike) {
          score = Math.max(score, 95)
        }
      } else if (idNorm.endsWith(`_${stem}`)) {
        score = Math.max(score, 85)
      }
    }

    if (score === 0 && res.engine === 'Redis' && idCompact.length >= 5) {
      if (compactStems.has(idCompact)) {
        score = 80
      }
    }

    if (score === 0 && distinctiveTokens.size > 0) {
      for (const tok of distinctiveTokens) {
        if (idNorm === tok || idNorm.endsWith(`_${tok}`) || idNorm.startsWith(`${tok}_`)) {
          score = Math.max(score, 75)
        }
      }
    }

    if (score > 0) {
      if (KNOWN_ENV_SUFFIXES.has(trailingToken) && appEnvTokens.has(trailingToken)) {
        score += 10
      }
      matched.push({ resource: res, score })
    }
  }

  matched.sort((a, b) => {
    const engDiff = databaseEngineOrder(a.resource.engine) - databaseEngineOrder(b.resource.engine)
    if (engDiff !== 0) return engDiff
    if (b.score !== a.score) return b.score - a.score
    return a.resource.identity.localeCompare(b.resource.identity)
  })

  const seen = new Set<string>()
  const result: AppDatabaseInfo[] = []
  for (const { resource } of matched) {
    const dedupeKey = `${resource.engine}|${resource.identity.toLowerCase()}|${resource.instanceId ?? resource.masterHost ?? ''}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    const fq = buildCCloudFastQueryUrl({
      appUrl: app.appUrl,
      clusterId: resource.clusterId,
      teamId: resource.teamId ?? app.teamId,
      engine: resource.engine,
      instanceId: resource.instanceId,
      identity: resource.identity
    })

    result.push({
      engine: resource.engine,
      name: resource.name,
      identity: resource.identity,
      host: resource.masterHost ?? resource.slaveHost,
      clusterId: resource.clusterId,
      instanceId: resource.instanceId,
      resourceId: resource.resourceId,
      fastQueryUrl: fq.fastQueryUrl,
      consoleUrl: fq.consoleUrl,
      linkKind: fq.linkKind,
      exactDeepLink: fq.exactDeepLink,
      source: 'config'
    })
  }

  return result
}

/**
 * Parses `apps:`, `clusters:`, and `resources:` from `.ccloud.yml` without external YAML dependencies.
 * Strictly ignores nested sub-blocks inside `apps:` (e.g. per-app `resources:`) so nested fields
 * never overwrite app properties.
 */
export function parseCCloudYamlDocument(
  content: string,
  options?: { repoName?: string | null; apolloAppId?: string | null }
): ParsedCCloudDocument {
  const lines = content.split(/\r?\n/)
  const apps: CCloudApp[] = []
  const clusters: Record<number, string> = {}
  const resources: CCloudYamlResource[] = []

  type Section = 'none' | 'apps' | 'clusters' | 'resources'
  let section: Section = 'none'

  // State for `apps:`
  let appItemIndent: number | null = null
  let appPropIndent: number | null = null
  let currentApp: Record<string, string> | null = null
  let skippingNestedIndent: number | null = null

  // State for `clusters:`
  let clusterItemIndent: number | null = null
  let currentCluster: Record<string, string> | null = null

  // State for `resources:`
  let resourceGroupIndent: number | null = null
  let currentResourceGroup: string | null = null
  let resourceItemIndent: number | null = null
  let resourcePropIndent: number | null = null
  let currentResource: Record<string, string> | null = null

  const flushApp = () => {
    if (currentApp) {
      const finalized = finalizeApp(currentApp)
      if (finalized) apps.push(finalized)
      currentApp = null
    }
    skippingNestedIndent = null
  }

  const flushCluster = () => {
    if (currentCluster) {
      const id = parseOptionalInt(currentCluster.id)
      const name = currentCluster.name?.trim()
      if (id && name) {
        clusters[id] = name
      }
      currentCluster = null
    }
  }

  const flushResource = () => {
    if (currentResource && currentResourceGroup) {
      const finalized = finalizeResource(currentResource, currentResourceGroup)
      if (finalized) resources.push(finalized)
      currentResource = null
    }
  }

  const flushAll = () => {
    flushApp()
    flushCluster()
    flushResource()
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const indent = countIndent(rawLine)

    // Detect top-level section transitions (indent === 0 and not a list item)
    if (indent === 0 && !trimmed.startsWith('-')) {
      flushAll()
      if (/^apps\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(':') + 1).trim()
        section = rest === '[]' || rest === 'null' || rest === '~' ? 'none' : 'apps'
        appItemIndent = null
        appPropIndent = null
      } else if (/^clusters\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(':') + 1).trim()
        section = rest === '[]' || rest === 'null' || rest === '~' ? 'none' : 'clusters'
        clusterItemIndent = null
      } else if (/^resources\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(':') + 1).trim()
        section = rest === '{}' || rest === '[]' || rest === 'null' || rest === '~' ? 'none' : 'resources'
        resourceGroupIndent = null
        currentResourceGroup = null
        resourceItemIndent = null
        resourcePropIndent = null
      } else {
        section = 'none'
      }
      continue
    }

    if (section === 'apps') {
      if (skippingNestedIndent !== null) {
        if (indent > skippingNestedIndent) continue
        if (indent === skippingNestedIndent && trimmed.startsWith('-')) continue
        skippingNestedIndent = null
      }

      if (trimmed.startsWith('- ') || trimmed === '-') {
        if (appItemIndent === null) appItemIndent = indent
        if (indent === appItemIndent) {
          flushApp()
          currentApp = {}
          appPropIndent = null
          const afterDash = trimmed.slice(1).trim()
          if (afterDash) {
            const kv = parseKeyValue(afterDash)
            if (kv) currentApp[kv.key] = kv.value
          }
          continue
        }
        if (indent > appItemIndent) continue
      }

      if (!currentApp || appItemIndent === null) continue
      if (indent <= appItemIndent) {
        flushApp()
        section = 'none'
        continue
      }

      if (appPropIndent === null) appPropIndent = indent
      if (indent > appPropIndent) continue
      if (indent === appPropIndent) {
        const kv = parseKeyValue(trimmed)
        if (!kv) continue
        if (kv.value === '' && trimmed.endsWith(':')) {
          skippingNestedIndent = indent
        } else {
          currentApp[kv.key] = kv.value
        }
      }
      continue
    }

    if (section === 'clusters') {
      if (trimmed.startsWith('- ') || trimmed === '-') {
        if (clusterItemIndent === null) clusterItemIndent = indent
        if (indent === clusterItemIndent) {
          flushCluster()
          currentCluster = {}
          const afterDash = trimmed.slice(1).trim()
          if (afterDash) {
            const kv = parseKeyValue(afterDash)
            if (kv) currentCluster[kv.key] = kv.value
          }
          continue
        }
      }
      if (!currentCluster || clusterItemIndent === null) continue
      if (indent > clusterItemIndent) {
        const kv = parseKeyValue(trimmed)
        if (kv && kv.value !== '') {
          currentCluster[kv.key] = kv.value
        }
      }
      continue
    }

    if (section === 'resources') {
      if (resourceGroupIndent === null) {
        resourceGroupIndent = indent
      }

      // Group header line like `  MySQL:` or `  Redis:`
      if (indent === resourceGroupIndent && !trimmed.startsWith('-')) {
        flushResource()
        const kv = parseKeyValue(trimmed)
        if (kv && kv.value === '') {
          currentResourceGroup = kv.key
          resourceItemIndent = null
          resourcePropIndent = null
        } else {
          currentResourceGroup = null
        }
        continue
      }

      if (!currentResourceGroup) continue

      if (trimmed.startsWith('- ') || trimmed === '-') {
        if (resourceItemIndent === null) resourceItemIndent = indent
        if (indent === resourceItemIndent) {
          flushResource()
          currentResource = {}
          resourcePropIndent = null
          const afterDash = trimmed.slice(1).trim()
          if (afterDash) {
            const kv = parseKeyValue(afterDash)
            if (kv) currentResource[kv.key] = kv.value
          }
          continue
        }
        if (indent > resourceItemIndent) continue
      }

      if (!currentResource || resourceItemIndent === null) continue
      if (indent <= resourceItemIndent) continue

      if (resourcePropIndent === null) resourcePropIndent = indent
      if (indent === resourcePropIndent) {
        const kv = parseKeyValue(trimmed)
        if (kv && kv.value !== '') {
          currentResource[kv.key] = kv.value
        }
      }
    }
  }

  flushAll()

  const enrichedApps = apps.map((app) => {
    const clusterName = clusters[app.clusterId] ?? null
    const databases = matchYamlResourcesForApp(app, resources, options)
    return {
      ...app,
      clusterName,
      databases
    }
  })

  return {
    apps: sortCCloudApps(enrichedApps),
    clusters,
    resources
  }
}

/**
 * Convenience wrapper returning sorted, cluster-name & DB-enriched `CCloudApp[]`.
 */
export function parseCCloudYaml(
  content: string,
  options?: { repoName?: string | null; apolloAppId?: string | null }
): CCloudApp[] {
  return parseCCloudYamlDocument(content, options).apps
}

export type ParsedCCloudFile = {
  status: CCloudConfigStatus
  apps: CCloudApp[]
  clusters: Record<number, string>
  resources: CCloudYamlResource[]
  error: string | null
  fromCache: boolean
}

type CacheEntry = {
  mtimeMs: number
  size: number
  doc: ParsedCCloudDocument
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
        return {
          status: 'missing',
          apps: [],
          clusters: {},
          resources: [],
          error: null,
          fromCache: false
        }
      }
      return {
        status: 'error',
        apps: [],
        clusters: {},
        resources: [],
        error: `无法读取 .ccloud.yml: ${err instanceof Error ? err.message : String(err)}`,
        fromCache: false
      }
    }

    if (!st.isFile()) {
      this.cache.delete(filePath)
      return {
        status: 'missing',
        apps: [],
        clusters: {},
        resources: [],
        error: null,
        fromCache: false
      }
    }

    const cached = this.cache.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return {
        status: cached.doc.apps.length > 0 ? 'ok' : 'empty',
        apps: cached.doc.apps,
        clusters: cached.doc.clusters,
        resources: cached.doc.resources,
        error: null,
        fromCache: true
      }
    }

    try {
      const content = await readFile(filePath, 'utf8')
      const doc = parseCCloudYamlDocument(content, { repoName: path.basename(projectPath) })
      this.cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, doc })
      return {
        status: doc.apps.length > 0 ? 'ok' : 'empty',
        apps: doc.apps,
        clusters: doc.clusters,
        resources: doc.resources,
        error: null,
        fromCache: false
      }
    } catch (err) {
      return {
        status: 'error',
        apps: [],
        clusters: {},
        resources: [],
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

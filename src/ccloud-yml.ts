// Zero-dependency local `.ccloud.yml` parser (apps, buildTemplates, clusters, resources)
// with mtimeMs/size caching, environment grouping, cluster-name enrichment,
// template-to-app association, and per-environment DB host/port matching.
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type {
  AppDatabaseInfo,
  CCloudApp,
  CCloudBuildTemplate,
  CCloudConfigStatus,
  DatabaseEngine,
  EnvCategory
} from './protocol.ts'
import {
  buildCCloudTemplateUrls,
  DEFAULT_CCLOUD_BUILD_ORIGIN,
  extractUrlOrigin,
  formatDatabaseAddress,
  formatDatabaseCopyTarget,
  parseValidPort,
  sanitizeExternalUrl
} from './url.ts'

export { formatDatabaseAddress, formatDatabaseCopyTarget, parseValidPort }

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

export const KNOWN_ENV_SUFFIXES = new Set([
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
const BACKEND_APP_HINT_RE =
  /(?:^|[-_])(server|service|api|backend|provider|consumer|schedule|worker|job)(?:$|[-_])/i
const PAAS_PORT_AFTER_ROLE_RE = /-(?:master|slave|ap|ro|rw)-(\d{4,5})\.(?:[^.]+\.)*paas\.cvtecs\.com$/i
const PAAS_PORT_BEFORE_ROLE_RE = /-(\d{4,5})-(?:master|slave|ap|ro|rw)\.(?:[^.]+\.)*paas\.cvtecs\.com$/i
const TEMPLATE_NOISE_SUFFIX_RE =
  /(?:的模[板版]|[-_](?:nginx|maven|node|npm|go|golang|python|java|rust|docker)?[-_]?build|[-_](?:obm|dev|test|fat|fatone|uat|sit|pre|pro|prod))+$/i

export type CCloudYamlResource = {
  engine: DatabaseEngine
  clusterId: number
  instanceId: number | null
  resourceId: number | null
  name: string
  identity: string
  masterHost: string | null
  slaveHost: string | null
  port: number | null
  teamId: string | null
}

export type ParsedCCloudDocument = {
  apps: CCloudApp[]
  buildTemplates: CCloudBuildTemplate[]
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

/**
 * Splits a raw host value like `tenant@host.example.com:3306` into a clean hostname (never credentials)
 * and optional explicit port.
 */
export function parseHostAndPort(raw: string | undefined): {
  host: string | null
  port: number | null
} {
  const trimmed = raw?.trim() || ''
  if (!trimmed || /[\s/\\?&#]/.test(trimmed)) return { host: null, port: null }
  // Strip user@ / tenant@ prefix if present (e.g., OceanBase `tenant@host`).
  const atIdx = trimmed.lastIndexOf('@')
  const hostPart = atIdx >= 0 ? trimmed.slice(atIdx + 1).trim() : trimmed
  if (!hostPart) return { host: null, port: null }

  const colonIdx = hostPart.lastIndexOf(':')
  if (colonIdx > 0 && hostPart.indexOf(':') === colonIdx) {
    const candidateHost = hostPart.slice(0, colonIdx).trim()
    const candidatePort = parseValidPort(hostPart.slice(colonIdx + 1))
    if (candidateHost && candidateHost.length <= 253 && candidatePort !== null) {
      return { host: candidateHost, port: candidatePort }
    }
    return { host: null, port: null }
  }

  if (hostPart.includes(':') || hostPart.length > 253) {
    return { host: null, port: null }
  }
  return { host: hostPart, port: null }
}

/**
 * Infers a verified TCP port ONLY for known CVTE PaaS host naming conventions
 * (`*-master-<port>.*.paas.cvtecs.com` / `*-<port>-master.paas.cvtecs.com`, verified against live APM)
 * and standard managed cloud RDS hosts (`*.rds.aliyuncs.com`, `*.oceanbase.aliyuncs.com`,
 * `mysql-rds-*.azure.*`). Never guesses ports on custom private domains.
 */
export function inferPortFromHost(host: string | null, engine: DatabaseEngine): number | null {
  if (!host) return null
  const lower = host.trim().toLowerCase()
  if (!lower) return null

  const paasAfter = PAAS_PORT_AFTER_ROLE_RE.exec(lower)
  if (paasAfter) {
    const port = parseValidPort(paasAfter[1])
    if (port && port >= 1024) return port
  }
  const paasBefore = PAAS_PORT_BEFORE_ROLE_RE.exec(lower)
  if (paasBefore) {
    const port = parseValidPort(paasBefore[1])
    if (port && port >= 1024) return port
  }

  if (engine === 'PostgreSQL') {
    if (lower.endsWith('.rds.aliyuncs.com') || lower.includes('postgres-rds-')) {
      return 5432
    }
    return null
  }

  if (engine === 'MySQL' || engine === 'PolarDB' || engine === 'Oceanbase' || engine === 'EdgeMySQL') {
    if (
      lower.endsWith('.rds.aliyuncs.com') ||
      lower.endsWith('.polardb.rds.aliyuncs.com') ||
      lower.endsWith('.oceanbase.aliyuncs.com') ||
      /^mysql-rds-\d+\.azure\./.test(lower)
    ) {
      return 3306
    }
  }

  return null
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

function finalizeBuildTemplate(
  raw: Record<string, string>,
  fallbackOrigin: string
): CCloudBuildTemplate | null {
  const templateId = parseOptionalInt(raw.templateId ?? raw.tplId ?? raw.id)
  if (!templateId) return null

  const name = raw.name?.trim() || `Template #${templateId}`
  const buildName = (raw.buildName ?? raw.buildType)?.trim() || null
  const taskCode = raw.taskCode?.trim() || null
  const branch = raw.branch?.trim() || null
  const imageRepo = raw.imageRepo?.trim() || null
  const imageName = raw.imageName?.trim() || null
  const gitlabUrl = raw.gitlabUrl?.trim() || null

  const urls = buildCCloudTemplateUrls({
    templateId,
    ccloudOrigin: fallbackOrigin,
    editUrl: raw.editUrl,
    buildHistoryUrl: raw.buildHistoryUrl,
    taskCode,
    imageRepo,
    imageName
  })

  return {
    templateId,
    name,
    teamId: raw.teamId?.trim() || null,
    teamName: raw.teamName?.trim() || null,
    buildName,
    taskCode,
    branch,
    imageRepo,
    imageName,
    gitlabUrl,
    templateUrl: urls.templateUrl,
    buildHistoryUrl: urls.buildHistoryUrl,
    artifactUrl: urls.artifactUrl,
    artifactKind: urls.artifactKind,
    artifactLabel: urls.artifactLabel,
    matchedAppId: null,
    matchedAppName: null,
    matchedAppUrl: null,
    source: 'config'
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

  const master = parseHostAndPort(raw.masterHost)
  const slave = parseHostAndPort(raw.slaveHost)
  const explicitPort =
    parseValidPort(raw.port) ??
    parseValidPort(raw.masterPort) ??
    parseValidPort(raw.slavePort) ??
    master.port ??
    slave.port
  const primaryHost = master.host ?? slave.host
  const port = explicitPort ?? inferPortFromHost(primaryHost, engine)

  return {
    engine,
    clusterId,
    instanceId: parseOptionalInt(raw.instanceId),
    resourceId: parseOptionalInt(raw.resourceId),
    name,
    identity: identity || name,
    masterHost: master.host,
    slaveHost: slave.host,
    port,
    teamId: raw.teamId?.trim() || null
  }
}

export function sortCCloudApps(apps: CCloudApp[]): CCloudApp[] {
  return [...apps].sort((a, b) => {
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

function normalizeTemplateMatchKey(raw: string): string {
  const cleaned = raw.trim().replace(TEMPLATE_NOISE_SUFFIX_RE, '').trim()
  const slug = normalizeSlug(cleaned || raw)
  return slug || (cleaned || raw).trim().toLowerCase()
}

function appPreferenceScore(app: CCloudApp): number {
  // Build templates live on the inner/test CCloud (cluster 50 / ccloud.gz.cvte.cn),
  // so prefer matching test apps on cluster 50 first for `build history` & app-bound builds.
  let score = 0
  if (app.clusterId === 50) score += 20
  if (app.envCategory === 'test') score += 10
  if (app.envName.toLowerCase() === 'dev') score += 4
  if (app.envName.toLowerCase() === 'fat' || app.envName.toLowerCase() === 'test') score += 3
  return score
}

/**
 * Matches a build template to its best corresponding CCloud app in the same repository
 * (preferring test/inner cluster 50 apps where CCloud builds execute).
 * Returns `null` when no confident match exists (standalone template build).
 */
export function matchAppForBuildTemplate(
  template: Pick<CCloudBuildTemplate, 'name' | 'imageName' | 'teamId'>,
  apps: readonly CCloudApp[]
): CCloudApp | null {
  if (apps.length === 0) return null

  const tplKeys = new Set<string>()
  for (const candidate of [template.name, template.imageName]) {
    if (!candidate?.trim()) continue
    tplKeys.add(candidate.trim().toLowerCase())
    tplKeys.add(normalizeTemplateMatchKey(candidate))
  }
  const tplTokens = new Set(
    [...tplKeys]
      .flatMap((k) => k.split('_'))
      .filter((t) => t.length >= 2 && !GENERIC_TOKENS.has(t))
  )

  let best: { app: CCloudApp; score: number } | null = null

  for (const app of apps) {
    const rawAppName = app.appName.trim().toLowerCase()
    const appKey = normalizeTemplateMatchKey(app.appName)
    let score = 0

    if (tplKeys.has(rawAppName) || tplKeys.has(appKey)) {
      score = 100
    } else {
      for (const k of tplKeys) {
        if (k.length < 4 || appKey.length < 4) continue
        if (k.startsWith(`${appKey}_`) || appKey.startsWith(`${k}_`)) {
          score = Math.max(score, 85)
        } else if (k.includes(appKey) || appKey.includes(k)) {
          score = Math.max(score, 75)
        }
      }
    }

    if (score === 0 && tplTokens.size > 0) {
      const appTokens = appKey.split('_').filter((t) => t.length >= 2 && !GENERIC_TOKENS.has(t))
      let overlap = 0
      for (const t of appTokens) {
        if (tplTokens.has(t)) overlap++
      }
      if (overlap >= 2 || (overlap === 1 && appTokens.length === 1 && tplTokens.size === 1)) {
        score = 60 + overlap * 5
      }
    }

    if (score > 0) {
      if (template.teamId && app.teamId && template.teamId === app.teamId) {
        score += 12
      }
      score += appPreferenceScore(app)
      if (!best || score > best.score) {
        best = { app, score }
      }
    }
  }

  return best ? best.app : null
}

export function expandAppEnvTokens(
  app: Pick<CCloudApp, 'envName' | 'displayName' | 'envType'>
): Set<string> {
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

export function isLikelyFrontendAppName(appName: string): boolean {
  const trimmed = appName.trim()
  if (!trimmed) return false
  if (BACKEND_APP_HINT_RE.test(trimmed)) return false
  return FRONTEND_APP_SUFFIX_RE.test(trimmed)
}

/**
 * Strips a trailing known environment suffix from a normalized DB identity slug
 * (e.g. `class_pro_server_test` -> `class_pro_server`), keeping identities without an env suffix intact.
 */
export function stripDatabaseEnvSuffix(identity: string): string {
  const norm = normalizeSlug(identity)
  if (!norm) return ''
  const parts = norm.split('_').filter(Boolean)
  if (parts.length >= 2 && KNOWN_ENV_SUFFIXES.has(parts[parts.length - 1])) {
    return parts.slice(0, -1).join('_')
  }
  return norm
}

/**
 * Checks whether a database identity's trailing environment suffix (if any) is compatible
 * with the target application's environment tokens.
 */
export function isDatabaseIdentityEnvCompatible(
  identity: string,
  appEnvTokens: ReadonlySet<string>
): boolean {
  const norm = normalizeSlug(identity)
  if (!norm) return false
  const parts = norm.split('_').filter(Boolean)
  const trailing = parts[parts.length - 1] ?? ''
  if (KNOWN_ENV_SUFFIXES.has(trailing) && !appEnvTokens.has(trailing)) {
    return false
  }
  return true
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
    const trimmedParts = [...parts]
    while (
      trimmedParts.length > 1 &&
      GENERIC_SLUG_SUFFIXES.has(trimmedParts[trimmedParts.length - 1])
    ) {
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
      continue
    }

    let score = 0
    for (const stem of fullStems) {
      if (idNorm === stem) {
        score = Math.max(score, 100)
      } else if (idNorm.startsWith(`${stem}_`)) {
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

    const host = resource.masterHost ?? resource.slaveHost
    const port = resource.port ?? inferPortFromHost(host, resource.engine)

    result.push({
      engine: resource.engine,
      name: resource.name,
      identity: resource.identity,
      host,
      port,
      clusterId: resource.clusterId,
      instanceId: resource.instanceId,
      resourceId: resource.resourceId,
      source: 'config'
    })
  }

  return result
}

/**
 * Parses `apps:`, `buildTemplates:`, `clusters:`, and `resources:` from `.ccloud.yml`
 * without external YAML dependencies.
 */
export function parseCCloudYamlDocument(
  content: string,
  options?: { repoName?: string | null; apolloAppId?: string | null }
): ParsedCCloudDocument {
  const lines = content.split(/\r?\n/)
  const apps: CCloudApp[] = []
  const rawTemplates: Record<string, string>[] = []
  const clusters: Record<number, string> = {}
  const resources: CCloudYamlResource[] = []

  type Section = 'none' | 'apps' | 'buildTemplates' | 'clusters' | 'resources'
  let section: Section = 'none'

  // State for `apps:`
  let appItemIndent: number | null = null
  let appPropIndent: number | null = null
  let currentApp: Record<string, string> | null = null
  let skippingNestedIndent: number | null = null

  // State for `buildTemplates:`
  let tplItemIndent: number | null = null
  let tplPropIndent: number | null = null
  let currentTpl: Record<string, string> | null = null
  let skippingTplNestedIndent: number | null = null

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

  const flushTpl = () => {
    if (currentTpl) {
      rawTemplates.push(currentTpl)
      currentTpl = null
    }
    skippingTplNestedIndent = null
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
    flushTpl()
    flushCluster()
    flushResource()
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const indent = countIndent(rawLine)

    if (indent === 0 && !trimmed.startsWith('-')) {
      flushAll()
      if (/^apps\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(':') + 1).trim()
        section = rest === '[]' || rest === 'null' || rest === '~' ? 'none' : 'apps'
        appItemIndent = null
        appPropIndent = null
      } else if (/^buildTemplates\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(':') + 1).trim()
        section = rest === '[]' || rest === 'null' || rest === '~' ? 'none' : 'buildTemplates'
        tplItemIndent = null
        tplPropIndent = null
      } else if (/^clusters\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(':') + 1).trim()
        section = rest === '[]' || rest === 'null' || rest === '~' ? 'none' : 'clusters'
        clusterItemIndent = null
      } else if (/^resources\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(':') + 1).trim()
        section =
          rest === '{}' || rest === '[]' || rest === 'null' || rest === '~' ? 'none' : 'resources'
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

    if (section === 'buildTemplates') {
      if (skippingTplNestedIndent !== null) {
        if (indent > skippingTplNestedIndent) continue
        if (indent === skippingTplNestedIndent && trimmed.startsWith('-')) continue
        skippingTplNestedIndent = null
      }

      if (trimmed.startsWith('- ') || trimmed === '-') {
        if (tplItemIndent === null) tplItemIndent = indent
        if (indent === tplItemIndent) {
          flushTpl()
          currentTpl = {}
          tplPropIndent = null
          const afterDash = trimmed.slice(1).trim()
          if (afterDash) {
            const kv = parseKeyValue(afterDash)
            if (kv) currentTpl[kv.key] = kv.value
          }
          continue
        }
        if (indent > tplItemIndent) continue
      }

      if (!currentTpl || tplItemIndent === null) continue
      if (indent <= tplItemIndent) {
        flushTpl()
        section = 'none'
        continue
      }

      if (tplPropIndent === null) tplPropIndent = indent
      if (indent > tplPropIndent) continue
      if (indent === tplPropIndent) {
        const kv = parseKeyValue(trimmed)
        if (!kv) continue
        if (kv.value === '' && trimmed.endsWith(':')) {
          skippingTplNestedIndent = indent
        } else {
          currentTpl[kv.key] = kv.value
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

  const enrichedApps = sortCCloudApps(
    apps.map((app) => {
      const clusterName = clusters[app.clusterId] ?? null
      const databases = matchYamlResourcesForApp(app, resources, options)
      return {
        ...app,
        clusterName,
        databases
      }
    })
  )

  const fallbackOrigin =
    enrichedApps.find((a) => a.envCategory === 'test' && a.appUrl)?.appUrl ??
    enrichedApps.find((a) => a.appUrl)?.appUrl ??
    DEFAULT_CCLOUD_BUILD_ORIGIN
  const resolvedOrigin = extractUrlOrigin(fallbackOrigin) ?? DEFAULT_CCLOUD_BUILD_ORIGIN

  const seenTplIds = new Set<number>()
  const buildTemplates: CCloudBuildTemplate[] = []
  for (const rawTpl of rawTemplates) {
    const finalized = finalizeBuildTemplate(rawTpl, resolvedOrigin)
    if (!finalized || seenTplIds.has(finalized.templateId)) continue
    seenTplIds.add(finalized.templateId)
    const matchedApp = matchAppForBuildTemplate(finalized, enrichedApps)
    buildTemplates.push({
      ...finalized,
      matchedAppId: matchedApp?.appId ?? null,
      matchedAppName: matchedApp?.appName ?? null,
      matchedAppUrl: matchedApp?.appUrl ?? null
    })
  }
  buildTemplates.sort((a, b) => a.name.localeCompare(b.name) || a.templateId - b.templateId)

  return {
    apps: enrichedApps,
    buildTemplates,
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
  buildTemplates: CCloudBuildTemplate[]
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
          buildTemplates: [],
          clusters: {},
          resources: [],
          error: null,
          fromCache: false
        }
      }
      return {
        status: 'error',
        apps: [],
        buildTemplates: [],
        clusters: {},
        resources: [],
        error: `无法读取 .ccloud.yml: ${err instanceof Error ? err.message : String(err)}`,
        fromCache: false
      }
    }

    const hit = this.cache.get(filePath)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      const hasAny = hit.doc.apps.length > 0 || hit.doc.buildTemplates.length > 0
      return {
        status: hasAny ? 'ok' : 'empty',
        apps: hit.doc.apps,
        buildTemplates: hit.doc.buildTemplates,
        clusters: hit.doc.clusters,
        resources: hit.doc.resources,
        error: null,
        fromCache: true
      }
    }

    try {
      const content = await readFile(filePath, 'utf8')
      const doc = parseCCloudYamlDocument(content)
      this.cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, doc })
      const hasAny = doc.apps.length > 0 || doc.buildTemplates.length > 0
      return {
        status: hasAny ? 'ok' : 'empty',
        apps: doc.apps,
        buildTemplates: doc.buildTemplates,
        clusters: doc.clusters,
        resources: doc.resources,
        error: null,
        fromCache: false
      }
    } catch (err) {
      this.cache.delete(filePath)
      return {
        status: 'error',
        apps: [],
        buildTemplates: [],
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
}

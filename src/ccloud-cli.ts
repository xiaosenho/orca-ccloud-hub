// Safe `ccloud-cli` discovery, environment probe, `app comprehensive` allowlist parser,
// `observe dependencies` DB host/port discovery, build-template detail/search/history,
// build trigger/status/log/cancel, `config init`, and bounded-concurrency runner.
// Never uses shell interpolation and NEVER persists, logs, or forwards secrets or shell commands.
import { execFile } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  databaseEngineOrder,
  expandAppEnvTokens,
  getNonProCandidateAppsForBuildTemplate,
  inferPortFromHost,
  isDatabaseIdentityEnvCompatible,
  isLikelyFrontendAppName,
  matchAppForBuildTemplate,
  normalizeDatabaseEngine,
  normalizeSlug,
  parseValidPort,
  stripDatabaseEnvSuffix,
  type CCloudYamlResource
} from './ccloud-yml.ts'
import type {
  ApolloIdSource,
  AppComprehensiveSummary,
  AppDatabaseInfo,
  BuildImageArtifact,
  BuildLogArtifacts,
  BuildTaskKind,
  BuildTaskPhase,
  BuildTaskSummary,
  BuildTemplateDetailSummary,
  CCloudApp,
  CCloudBuildTemplate,
  CliEnvironmentStatus,
  DatabaseEngine,
  GetBuildLogResult,
  PushImageTaskMeta
} from './protocol.ts'
import {
  buildApolloUrlWithAppId,
  buildCCloudBuildTaskUrl,
  buildCCloudTemplateUrls,
  buildFullImageRef,
  DEFAULT_CCLOUD_BUILD_ORIGIN,
  extractUrlOrigin,
  isNoImageScriptTaskCode,
  resolveExternalUrl,
  sanitizeApolloAppId,
  sanitizeExternalUrl
} from './url.ts'

export const DEFAULT_COMPREHENSIVE_TIMEOUT_MS = 15_000
export const DEFAULT_DEPENDENCIES_TIMEOUT_MS = 12_000
export const DEFAULT_BUILD_DETAIL_TIMEOUT_MS = 14_000
export const DEFAULT_BUILD_ACTION_TIMEOUT_MS = 30_000
export const DEFAULT_PROBE_TIMEOUT_MS = 8_000
export const DEFAULT_CONFIG_INIT_TIMEOUT_MS = 60_000
export const DEFAULT_CONCURRENCY = 2
export const DEFAULT_DEPENDENCIES_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000 // 7 days (captures low-traffic dev/fat/test envs)

export const SAFE_APP_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/
const INVALID_BRANCH_CHARS_RE = /[\s~^:?*[\]\\]/
const AUTH_REQUIRED_RE =
  /\[AUTH_REQUIRED\]|\bAUTH_REQUIRED\b|请先执行\s+ccloud-cli\s+auth\s+login|当前未登录/i
const IMAGE_REGISTRY_155003_RE = /\b155003\b/
const IMAGE_REGISTRY_155004_RE = /\b155004\b/

const DIRECT_APOLLO_ENV_KEYS = new Set(['APOLLO_APP_ID', 'APP_ID', 'app.id'])
const JVM_OPTS_ENV_KEYS = new Set([
  'JAVA_OPTS',
  'JAVA_TOOL_OPTIONS',
  'JVM_OPTS',
  'CATALINA_OPTS',
  'JDK_JAVA_OPTIONS'
])
const NON_JAVA_FRONTEND_APP_TYPES = new Set([
  'nodejs',
  'node',
  'nginx',
  'static',
  'web',
  'frontend',
  'h5'
])
const JVM_APP_ID_FLAG_RE = /-D(?:app\.id|apollo\.app\.id)=([^\s"']+)/i

export type ExecFileResult = {
  stdout: string
  stderr: string
  exitCode: number
  timedOut?: boolean
  aborted?: boolean
  errorMessage?: string
}

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: {
    cwd?: string
    timeoutMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }
) => Promise<ExecFileResult>

export type BinaryResolver = () => Promise<string | null>

export function isValidBranchName(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 200) return false
  if (CONTROL_CHARS_RE.test(trimmed) || INVALID_BRANCH_CHARS_RE.test(trimmed)) return false
  if (trimmed.startsWith('-') || trimmed.startsWith('/') || trimmed.endsWith('/')) return false
  if (trimmed.includes('..') || trimmed.includes('@{') || trimmed.endsWith('.lock')) return false
  return true
}

export function isPositiveIntId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export function detectImageRegistryErrorCode(text: string): '155003' | '155004' | null {
  if (IMAGE_REGISTRY_155003_RE.test(text)) return '155003'
  if (IMAGE_REGISTRY_155004_RE.test(text)) return '155004'
  return null
}

export function formatImageRegistryErrorMessage(
  code: '155003' | '155004',
  templateId?: number | null
): string {
  const tplHint = templateId ? `模板 #${templateId}` : '该构建模板'
  if (code === '155003') {
    return `[155003] 构建镜像未通过平台登记校验，构建任务未创建。请先核对 ${tplHint} 的 buildImage 与 taskCode 登记配置，切勿直接重试。`
  }
  return `[155004] 基础镜像未通过平台登记校验，构建任务未创建。请先核对 ${tplHint} 的 baseImage 与 validBaseImage 登记配置，切勿直接重试。`
}

export function classifyBuildState(
  state: number | null,
  stateDesc: string | null | undefined
): { phase: BuildTaskPhase; terminal: boolean } {
  const desc = stateDesc?.trim() || ''
  if (desc.includes('取消') || desc.toLowerCase().includes('cancel')) {
    return { phase: 'cancelled', terminal: true }
  }
  if (state !== null && Number.isFinite(state)) {
    if (state < 50) {
      return { phase: 'running', terminal: false }
    }
    if (state === 50) {
      return { phase: 'succeeded', terminal: true }
    }
    if (state === 100 || state === 10000) {
      return { phase: 'cancelled', terminal: true }
    }
    return { phase: 'failed', terminal: true }
  }

  if (desc.includes('成功') || desc.toLowerCase().includes('success')) {
    return { phase: 'succeeded', terminal: true }
  }
  if (
    desc.includes('失败') ||
    desc.includes('超时') ||
    desc.includes('异常') ||
    desc.includes('错误') ||
    desc.toLowerCase().includes('fail')
  ) {
    return { phase: 'failed', terminal: true }
  }
  if (
    desc.includes('调度') ||
    desc.includes('执行') ||
    desc.includes('排队') ||
    desc.includes('等待') ||
    desc.includes('构建中') ||
    desc.includes('运行') ||
    desc.toLowerCase().includes('running') ||
    desc.toLowerCase().includes('pending')
  ) {
    return { phase: 'running', terminal: false }
  }
  return { phase: 'unknown', terminal: false }
}

export function buildCommonBinDirs(homeDir = os.homedir()): string[] {
  const dirs: string[] = [
    path.join(homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, 'Library', 'pnpm'),
    path.join(homeDir, '.local', 'share', 'pnpm'),
    path.join(homeDir, '.pnpm-global', 'bin'),
    '/usr/bin'
  ]
  if (process.execPath) {
    dirs.unshift(path.dirname(process.execPath))
  }
  return dirs
}

export function buildAugmentedEnv(
  cliPath?: string | null,
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): NodeJS.ProcessEnv {
  const currentPath = baseEnv.PATH ?? ''
  const parts = currentPath ? currentPath.split(path.delimiter) : []
  const extras = [...buildCommonBinDirs(homeDir)]
  if (cliPath) {
    extras.unshift(path.dirname(cliPath))
  }
  const seen = new Set<string>()
  const merged: string[] = []
  for (const dir of [...parts, ...extras]) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    merged.push(dir)
  }
  return {
    ...baseEnv,
    PATH: merged.join(path.delimiter)
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function findCCloudCliBinary(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  checkExecutable: (candidate: string) => Promise<boolean> = isExecutableFile
): Promise<string | null> {
  const pathDirs = (env.PATH ?? '')
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean)
  const searchDirs = Array.from(new Set([...pathDirs, ...buildCommonBinDirs(homeDir)]))
  const names =
    process.platform === 'win32'
      ? ['ccloud-cli.cmd', 'ccloud-cli.exe', 'ccloud-cli']
      : ['ccloud-cli']

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (await checkExecutable(candidate)) {
        return candidate
      }
    }
  }
  return null
}

export const defaultExecFileRunner: ExecFileRunner = (file, args, options) => {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ stdout: '', stderr: '', exitCode: 1, aborted: true, errorMessage: 'aborted' })
      return
    }

    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        signal: options.signal,
        env: options.env,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 })
          return
        }
        const errObj = err as NodeJS.ErrnoException & {
          killed?: boolean
          signal?: string | null
          code?: string | number
        }
        const aborted = Boolean(options.signal?.aborted) || errObj.code === 'ABORT_ERR'
        const timedOut = !aborted && (errObj.killed === true || errObj.code === 'ETIMEDOUT')
        const exitCode = typeof errObj.code === 'number' ? errObj.code : 1
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode,
          timedOut,
          aborted,
          errorMessage: err.message
        })
      }
    )
  })
}

export function isAuthRequiredError(text: string): boolean {
  return AUTH_REQUIRED_RE.test(text)
}

export function sanitizeCliErrorMessage(stderr: string, stdout: string, fallback: string): string {
  const combined = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('⚡') && !l.startsWith('执行 `ccloud-cli update`'))
  const firstLine = combined[0] ?? fallback
  return firstLine.length > 220 ? `${firstLine.slice(0, 217)}...` : firstLine
}

export function extractJsonObject(rawStdout: string): Record<string, unknown> | null {
  const trimmed = rawStdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
}

function asNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

function asFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}

/**
 * Inspects container envConfigList IN-MEMORY strictly to extract non-secret Apollo AppId overrides.
 * NEVER returns, logs, persists, or copies any other env var value.
 */
function extractSafeApolloIdFromEnvList(rawEnvList: unknown): string | null {
  if (!Array.isArray(rawEnvList)) return null

  let jvmFallback: string | null = null
  for (const item of rawEnvList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const key =
      typeof rec.key === 'string'
        ? rec.key.trim()
        : typeof rec.name === 'string'
          ? rec.name.trim()
          : ''
    const value = typeof rec.value === 'string' ? rec.value.trim() : ''
    if (!key || !value) continue

    if (DIRECT_APOLLO_ENV_KEYS.has(key) || DIRECT_APOLLO_ENV_KEYS.has(key.toUpperCase())) {
      const safe = sanitizeApolloAppId(value)
      if (safe) return safe
      continue
    }

    if (!jvmFallback && JVM_OPTS_ENV_KEYS.has(key.toUpperCase())) {
      const m = JVM_APP_ID_FLAG_RE.exec(value)
      if (m) {
        const safe = sanitizeApolloAppId(m[1])
        if (safe) jvmFallback = safe
      }
    }
  }

  return jvmFallback
}

export function parseAppComprehensiveOutput(
  rawStdout: string,
  appId: string,
  clusterId: number,
  appUrl: string | null,
  now = Date.now(),
  options?: {
    localApolloAppId?: string | null
    fallbackClusterName?: string | null
    fallbackDatabases?: AppDatabaseInfo[]
  }
): AppComprehensiveSummary | null {
  const root = extractJsonObject(rawStdout)
  if (!root) return null

  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const appOtherConfig =
    data.appOtherConfig &&
    typeof data.appOtherConfig === 'object' &&
    !Array.isArray(data.appOtherConfig)
      ? (data.appOtherConfig as Record<string, unknown>)
      : null

  const appConfig =
    data.appConfig && typeof data.appConfig === 'object' && !Array.isArray(data.appConfig)
      ? (data.appConfig as Record<string, unknown>)
      : null

  const lastVersionConfig =
    data.lastAppVersionConfig &&
    typeof data.lastAppVersionConfig === 'object' &&
    !Array.isArray(data.lastAppVersionConfig)
      ? (data.lastAppVersionConfig as Record<string, unknown>)
      : null

  const accessInfo =
    data.accessInfo && typeof data.accessInfo === 'object' && !Array.isArray(data.accessInfo)
      ? (data.accessInfo as Record<string, unknown>)
      : null

  const monitorDetailInfo =
    accessInfo?.monitorDetailInfo &&
    typeof accessInfo.monitorDetailInfo === 'object' &&
    !Array.isArray(accessInfo.monitorDetailInfo)
      ? (accessInfo.monitorDetailInfo as Record<string, unknown>)
      : null

  const namespace = asNonEmptyString(data.namespace) ?? asNonEmptyString(appConfig?.namespace)
  const clusterName =
    asNonEmptyString(data.deployK8sDcName) ??
    asNonEmptyString(data.clusterName) ??
    options?.fallbackClusterName ??
    null
  const appType = asNonEmptyString(data.appType) ?? asNonEmptyString(appConfig?.appType)

  const envApolloAppId =
    extractSafeApolloIdFromEnvList(appConfig?.envConfigList) ??
    extractSafeApolloIdFromEnvList(lastVersionConfig?.envConfigList)
  const ccloudApolloAppId = sanitizeApolloAppId(appOtherConfig?.apolloAppId)

  const isNonJavaFrontend =
    Boolean(appType) && NON_JAVA_FRONTEND_APP_TYPES.has(appType!.toLowerCase())
  const localApolloAppId =
    !isNonJavaFrontend || ccloudApolloAppId
      ? sanitizeApolloAppId(options?.localApolloAppId)
      : null

  let apolloAppId: string | null = null
  let apolloSource: ApolloIdSource | null = null
  if (envApolloAppId) {
    apolloAppId = envApolloAppId
    apolloSource = 'env'
  } else if (localApolloAppId) {
    apolloAppId = localApolloAppId
    apolloSource = 'local'
  } else if (ccloudApolloAppId) {
    apolloAppId = ccloudApolloAppId
    apolloSource = 'ccloud'
  }

  const apolloUrl = buildApolloUrlWithAppId(accessInfo?.apolloUrl, apolloAppId, appUrl)

  return {
    appId,
    clusterId,
    namespace,
    clusterName,
    appType,
    apolloAppId,
    apolloSource,
    apolloUrl,
    logSystemUrl: resolveExternalUrl(accessInfo?.logSystemUrl, appUrl),
    apmUrl: resolveExternalUrl(accessInfo?.apmUrl, appUrl),
    containerMonitorUrl: resolveExternalUrl(accessInfo?.containerMonitorUrl, appUrl),
    grafanaContainerMonitorUrl: resolveExternalUrl(
      monitorDetailInfo?.containerMonitorUrl,
      appUrl
    ),
    nginxAccessLogUrl: resolveExternalUrl(accessInfo?.nginxAccessLogUrl, appUrl),
    databases: options?.fallbackDatabases ? [...options.fallbackDatabases] : [],
    fetchedAt: now,
    fromCache: false,
    error: null
  }
}

export type ApmObservedDatabase = {
  engine: DatabaseEngine
  dbName: string | null
  host: string | null
  port: number | null
}

function sanitizeObservedHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /[\s/\\:?&#]/.test(trimmed) || trimmed.length > 253) return null
  const atIdx = trimmed.lastIndexOf('@')
  const host = atIdx >= 0 ? trimmed.slice(atIdx + 1).trim() : trimmed
  return host || null
}

/**
 * Extracts ONLY non-secret database & Redis dependency records (engine, dbName, host, port)
 * from `ccloud-cli observe dependencies` JSON output.
 */
export function parseObserveDependenciesOutput(rawStdout: string): ApmObservedDatabase[] {
  const root = extractJsonObject(rawStdout)
  if (!root) return []
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const deps = Array.isArray(data.dependencies) ? data.dependencies : []
  const seen = new Set<string>()
  const result: ApmObservedDatabase[] = []

  for (const item of deps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const meta =
      rec.calleeMetadata &&
      typeof rec.calleeMetadata === 'object' &&
      !Array.isArray(rec.calleeMetadata)
        ? (rec.calleeMetadata as Record<string, unknown>)
        : null

    const callTypeName = typeof rec.callTypeName === 'string' ? rec.callTypeName.trim() : ''
    let engine = normalizeDatabaseEngine(callTypeName)

    const rawDb =
      (typeof rec.db === 'string' && rec.db.trim()) ||
      (typeof meta?.db === 'string' && meta.db.trim()) ||
      ''
    const host = sanitizeObservedHost(rec.calleeHost) ?? sanitizeObservedHost(meta?.host)
    const port = parseValidPort(meta?.port ?? rec.port)

    if (!engine && rawDb && host) {
      const lowerHost = host.toLowerCase()
      if (lowerHost.includes('polardb')) engine = 'PolarDB'
      else if (lowerHost.includes('oceanbase') || lowerHost.includes('ob-proxy')) engine = 'Oceanbase'
      else if (lowerHost.includes('postgres') || lowerHost.includes('pgsql')) engine = 'PostgreSQL'
      else if (
        lowerHost.includes('mysql') ||
        lowerHost.includes('tidb') ||
        lowerHost.includes('rds')
      ) {
        engine = 'MySQL'
      }
    }

    if (!engine) continue
    if (!rawDb && !host) continue

    const dbName = rawDb || null
    const key = `${engine}|${(dbName ?? '').toLowerCase()}|${(host ?? '').toLowerCase()}|${port ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)

    result.push({ engine, dbName, host, port })
  }

  return result
}

function hostSimilarityScore(hostA: string | null, hostB: string | null): number {
  if (!hostA || !hostB) return 0
  const a = hostA.toLowerCase()
  const b = hostB.toLowerCase()
  if (a === b) return 100

  const headA = a.split('.')[0] ?? ''
  const headB = b.split('.')[0] ?? ''
  const tokensA = new Set(headA.split(/[-_]+/).filter((t) => t.length >= 2))
  const tokensB = new Set(headB.split(/[-_]+/).filter((t) => t.length >= 2))
  let overlap = 0
  for (const t of tokensA) {
    if (tokensB.has(t)) overlap++
  }
  return overlap * 10
}

/**
 * Merges pure-fs `.ccloud.yml` matched DBs with APM-observed runtime DB dependencies,
 * always keeping `host` and `port` paired from the SAME endpoint (preferring live APM
 * `calleeMetadata.host` + `calleeMetadata.port` when observed).
 */
export function mergeAppDatabases(params: {
  app: Pick<CCloudApp, 'clusterId' | 'teamId' | 'databases'>
  yamlResources: readonly CCloudYamlResource[]
  apmDatabases: readonly ApmObservedDatabase[]
}): AppDatabaseInfo[] {
  const { app, yamlResources, apmDatabases } = params
  const merged = new Map<string, AppDatabaseInfo>()

  const makeKey = (db: Pick<AppDatabaseInfo, 'engine' | 'identity' | 'instanceId' | 'host'>) =>
    `${db.engine}|${db.identity.toLowerCase()}|${db.instanceId ?? (db.host ?? '').toLowerCase()}`

  for (const cfgDb of app.databases) {
    merged.set(makeKey(cfgDb), { ...cfgDb })
  }

  const sameClusterYaml = yamlResources.filter((r) => {
    if (r.clusterId !== app.clusterId) return false
    if (app.teamId && r.teamId && app.teamId !== r.teamId) return false
    return true
  })

  for (const obs of apmDatabases) {
    let matchedYaml: CCloudYamlResource | null = null

    if (obs.dbName) {
      const targetNorm = normalizeSlug(obs.dbName)
      const candidates = sameClusterYaml.filter((r) => {
        if (r.engine === 'Redis' && obs.engine !== 'Redis') return false
        return normalizeSlug(r.identity) === targetNorm || normalizeSlug(r.name) === targetNorm
      })
      if (candidates.length === 1) {
        matchedYaml = candidates[0]
      } else if (candidates.length > 1) {
        candidates.sort((a, b) => {
          const scoreA =
            hostSimilarityScore(obs.host, a.masterHost) +
            hostSimilarityScore(obs.host, a.slaveHost) +
            (a.engine === obs.engine ? 5 : 0)
          const scoreB =
            hostSimilarityScore(obs.host, b.masterHost) +
            hostSimilarityScore(obs.host, b.slaveHost) +
            (b.engine === obs.engine ? 5 : 0)
          return scoreB - scoreA
        })
        matchedYaml = candidates[0]
      }
    } else if (obs.engine === 'Redis' && obs.host) {
      const existingRedis = [...merged.values()].find(
        (d) => d.engine === 'Redis' && d.host?.toLowerCase() === obs.host?.toLowerCase()
      )
      if (existingRedis) {
        existingRedis.source = 'both'
        if (obs.port !== null) {
          existingRedis.port = obs.port
        }
        continue
      }
    }

    if (matchedYaml) {
      // Keep host and port paired from the same source endpoint so we never pair a PaaS host with an RDS port.
      const useObservedEndpoint = Boolean(obs.host)
      const host = useObservedEndpoint
        ? obs.host
        : (matchedYaml.masterHost ?? matchedYaml.slaveHost)
      const port = useObservedEndpoint
        ? (obs.port ?? inferPortFromHost(obs.host, matchedYaml.engine))
        : (matchedYaml.port ?? inferPortFromHost(host, matchedYaml.engine))

      const entry: AppDatabaseInfo = {
        engine: matchedYaml.engine,
        name: matchedYaml.name,
        identity: matchedYaml.identity,
        host,
        port,
        clusterId: matchedYaml.clusterId,
        instanceId: matchedYaml.instanceId,
        resourceId: matchedYaml.resourceId,
        source: 'apm'
      }
      const key = makeKey(entry)
      const prev = merged.get(key)
      if (prev) {
        merged.set(key, { ...entry, source: 'both' })
      } else {
        merged.set(key, entry)
      }
      continue
    }

    const identity = obs.dbName ?? obs.host ?? obs.engine
    const apmOnly: AppDatabaseInfo = {
      engine: obs.engine,
      name: identity,
      identity,
      host: obs.host,
      port: obs.port ?? inferPortFromHost(obs.host, obs.engine),
      clusterId: app.clusterId,
      instanceId: null,
      resourceId: null,
      source: 'apm'
    }
    const key = makeKey(apmOnly)
    if (!merged.has(key)) {
      merged.set(key, apmOnly)
    }
  }

  return [...merged.values()]
    .sort((a, b) => {
      const engDiff = databaseEngineOrder(a.engine) - databaseEngineOrder(b.engine)
      if (engDiff !== 0) return engDiff
      const srcScore = (s: AppDatabaseInfo['source']) => (s === 'both' ? 0 : s === 'apm' ? 1 : 2)
      const srcDiff = srcScore(a.source) - srcScore(b.source)
      if (srcDiff !== 0) return srcDiff
      return a.identity.localeCompare(b.identity)
    })
    .slice(0, 8)
}

const RECONCILE_APP_ENV_SUFFIX_RE =
  /(?:[-_](?:test|dev|fat|fatone|uat|sit|pre|pro|prod|staging))+$/i

function reconcileServiceKey(appName: string): string {
  const trimmed = appName.trim()
  const stripped = trimmed.replace(RECONCILE_APP_ENV_SUFFIX_RE, '').trim()
  return (stripped || trimmed).toLowerCase()
}

function makeDbReconcileKey(db: Pick<AppDatabaseInfo, 'engine' | 'identity' | 'instanceId' | 'host'>): string {
  return `${db.engine}|${db.identity.toLowerCase()}|${db.instanceId ?? (db.host ?? '').toLowerCase()}`
}

function isSqlDb(db: Pick<AppDatabaseInfo, 'engine'>): boolean {
  return db.engine !== 'Redis'
}

function yamlResourceToAppDatabase(resource: CCloudYamlResource): AppDatabaseInfo {
  const host = resource.masterHost ?? resource.slaveHost
  const port = resource.port ?? inferPortFromHost(host, resource.engine)
  return {
    engine: resource.engine,
    name: resource.name,
    identity: resource.identity,
    host,
    port,
    clusterId: resource.clusterId,
    instanceId: resource.instanceId,
    resourceId: resource.resourceId,
    source: 'config'
  }
}

function resolveYamlSqlForAppByIdentities(params: {
  app: Pick<CCloudApp, 'clusterId' | 'teamId' | 'envName' | 'displayName' | 'envType'>
  exactIdentities: ReadonlySet<string>
  baseIdentities: ReadonlySet<string>
  yamlResources: readonly CCloudYamlResource[]
}): AppDatabaseInfo[] {
  const { app, exactIdentities, baseIdentities, yamlResources } = params
  if (exactIdentities.size === 0 && baseIdentities.size === 0) return []

  const appEnvTokens = expandAppEnvTokens(app)
  const sameClusterSql = yamlResources.filter((r) => {
    if (r.engine === 'Redis') return false
    if (r.clusterId !== app.clusterId) return false
    if (app.teamId && r.teamId && app.teamId !== r.teamId) return false
    return isDatabaseIdentityEnvCompatible(r.identity, appEnvTokens)
  })

  // Deduplicate by normalized identity when multiple cluster entries share one DB schema
  // (e.g. legacy MySQL + newer PolarDB), preferring exact identity match, then newer resourceId.
  const bestByIdentity = new Map<
    string,
    { resource: CCloudYamlResource; exact: boolean; envMatched: boolean }
  >()

  for (const res of sameClusterSql) {
    const idNorm = normalizeSlug(res.identity)
    const baseNorm = stripDatabaseEnvSuffix(res.identity)
    if (!idNorm) continue
    const isExact = exactIdentities.has(idNorm)
    const isBase = baseNorm ? baseIdentities.has(baseNorm) : false
    if (!isExact && !isBase) continue

    const parts = idNorm.split('_').filter(Boolean)
    const envMatched = parts.length >= 2 && appEnvTokens.has(parts[parts.length - 1])
    const prev = bestByIdentity.get(idNorm)
    if (!prev) {
      bestByIdentity.set(idNorm, { resource: res, exact: isExact, envMatched })
      continue
    }
    const curScore =
      (isExact ? 1000 : 0) +
      (envMatched ? 100 : 0) +
      (res.engine === 'PolarDB' ? 20 : res.engine === 'Oceanbase' ? 15 : 10) +
      (res.resourceId ?? 0) / 1_000_000
    const prevScore =
      (prev.exact ? 1000 : 0) +
      (prev.envMatched ? 100 : 0) +
      (prev.resource.engine === 'PolarDB' ? 20 : prev.resource.engine === 'Oceanbase' ? 15 : 10) +
      (prev.resource.resourceId ?? 0) / 1_000_000
    if (curScore > prevScore) {
      bestByIdentity.set(idNorm, { resource: res, exact: isExact, envMatched })
    }
  }

  return [...bestByIdentity.values()]
    .map((x) => yamlResourceToAppDatabase(x.resource))
    .sort((a, b) => {
      const engDiff = databaseEngineOrder(a.engine) - databaseEngineOrder(b.engine)
      if (engDiff !== 0) return engDiff
      return a.identity.localeCompare(b.identity)
    })
    .slice(0, 6)
}

/**
 * Pure, read-only project-wide database reconciliation (0 CLI calls):
 * When a low-traffic / idle environment (such as `dev` or `fatone` sharing cluster 50 with `fat`)
 * has no APM dependencies of its own, safely resolves its databases without ever leaking PRO
 * endpoints into non-PRO apps or conflicting environment suffixes:
 *   1. Same logical service + same `(clusterId, teamId)` + same `envCategory` sibling DBs
 *   2. Same repo + same `(clusterId, teamId)` + same `envCategory` sibling SQL DBs
 *   3. Cross-environment DB identity bridge strictly resolved against `.ccloud.yml` within the
 *      target app's OWN `(clusterId, teamId)` and environment suffix rules.
 *
 * Returns a map of `detailKey -> updated AppComprehensiveSummary` for entries whose `databases` changed.
 */
export function reconcileProjectDatabases(params: {
  apps: readonly CCloudApp[]
  detailsByKey: Readonly<Record<string, AppComprehensiveSummary>>
  yamlResources: readonly CCloudYamlResource[]
}): Record<string, AppComprehensiveSummary> {
  const { apps, detailsByKey, yamlResources } = params
  if (apps.length === 0) return {}

  const keyFor = (app: Pick<CCloudApp, 'clusterId' | 'appId'>) => `${app.clusterId}:${app.appId}`
  const currentDbsByKey = new Map<string, AppDatabaseInfo[]>()
  for (const app of apps) {
    const key = keyFor(app)
    const detail = detailsByKey[key]
    currentDbsByKey.set(key, detail ? [...detail.databases] : [...app.databases])
  }

  const collectCompatibleSiblingDbs = (
    targetApp: CCloudApp,
    siblings: readonly CCloudApp[],
    options: { includeRedis: boolean; requireResourceIdForSql: boolean }
  ): AppDatabaseInfo[] => {
    const targetEnvTokens = expandAppEnvTokens(targetApp)
    const collected = new Map<string, AppDatabaseInfo>()
    const mismatchedBases = new Set<string>()

    for (const sib of siblings) {
      const sibDbs = currentDbsByKey.get(keyFor(sib)) ?? []
      for (const db of sibDbs) {
        if (!options.includeRedis && !isSqlDb(db)) continue
        if (db.clusterId !== targetApp.clusterId) continue
        if (isSqlDb(db) && options.requireResourceIdForSql && !db.resourceId) continue

        if (isSqlDb(db)) {
          if (!isDatabaseIdentityEnvCompatible(db.identity, targetEnvTokens)) {
            const base = stripDatabaseEnvSuffix(db.identity)
            if (base) mismatchedBases.add(base)
            continue
          }
        }

        const k = makeDbReconcileKey(db)
        if (!collected.has(k)) {
          collected.set(k, {
            ...db,
            source: db.resourceId ? 'config' : db.source
          })
        }
      }
    }

    // If a sibling had an env-suffixed DB (e.g. `foo_fat`), check if `.ccloud.yml` has target's own variant (`foo_dev`).
    if (mismatchedBases.size > 0) {
      const envMatched = resolveYamlSqlForAppByIdentities({
        app: targetApp,
        exactIdentities: new Set<string>(),
        baseIdentities: mismatchedBases,
        yamlResources
      })
      for (const db of envMatched) {
        const k = makeDbReconcileKey(db)
        if (!collected.has(k)) {
          collected.set(k, db)
        }
      }
    }

    return [...collected.values()]
  }

  // Collect all observed SQL identities across the whole repo for Tier 3 `.ccloud.yml` bridging.
  const repoExactSqlIdentities = new Set<string>()
  const repoBaseSqlIdentities = new Set<string>()
  for (const app of apps) {
    const dbs = currentDbsByKey.get(keyFor(app)) ?? []
    for (const db of dbs) {
      if (!isSqlDb(db)) continue
      const norm = normalizeSlug(db.identity)
      if (!norm) continue
      repoExactSqlIdentities.add(norm)
      const base = stripDatabaseEnvSuffix(db.identity)
      if (base) repoBaseSqlIdentities.add(base)
    }
  }

  const updated: Record<string, AppComprehensiveSummary> = {}

  for (const app of apps) {
    if (isLikelyFrontendAppName(app.appName)) continue
    const key = keyFor(app)
    const detail = detailsByKey[key]
    if (!detail) continue

    const existing = currentDbsByKey.get(key) ?? []
    const existingSql = existing.filter(isSqlDb)
    const existingRedis = existing.filter((d) => !isSqlDb(d))

    if (existingSql.length > 0 && existingRedis.length > 0) continue

    const svcKey = reconcileServiceKey(app.appName)
    const sameClusterSiblings = apps.filter(
      (other) =>
        keyFor(other) !== key &&
        other.clusterId === app.clusterId &&
        other.envCategory === app.envCategory &&
        (!app.teamId || !other.teamId || app.teamId === other.teamId)
    )
    const sameServiceSiblings = sameClusterSiblings.filter(
      (other) => reconcileServiceKey(other.appName) === svcKey
    )

    const additions = new Map<string, AppDatabaseInfo>()
    for (const db of existing) {
      additions.set(makeDbReconcileKey(db), db)
    }

    let hasSql = existingSql.length > 0
    let hasRedis = existingRedis.length > 0

    // Tier 1: Same logical service + same (clusterId, teamId, envCategory)
    if (sameServiceSiblings.length > 0 && (!hasSql || !hasRedis)) {
      const tier1 = collectCompatibleSiblingDbs(app, sameServiceSiblings, {
        includeRedis: !hasRedis,
        requireResourceIdForSql: false
      })
      for (const db of tier1) {
        if (isSqlDb(db) && hasSql) continue
        if (!isSqlDb(db) && hasRedis) continue
        additions.set(makeDbReconcileKey(db), db)
      }
      hasSql = [...additions.values()].some(isSqlDb)
      hasRedis = [...additions.values()].some((d) => !isSqlDb(d))
    }

    // Tier 2: Same repo + same (clusterId, teamId, envCategory) SQL DBs (with valid resourceId)
    if (!hasSql && sameClusterSiblings.length > 0) {
      const tier2 = collectCompatibleSiblingDbs(app, sameClusterSiblings, {
        includeRedis: false,
        requireResourceIdForSql: true
      })
      for (const db of tier2) {
        additions.set(makeDbReconcileKey(db), db)
      }
      hasSql = [...additions.values()].some(isSqlDb)
    }

    // Tier 3: Cross-env DB identity bridge strictly via `.ccloud.yml` under target's OWN (clusterId, teamId)
    if (!hasSql && (repoExactSqlIdentities.size > 0 || repoBaseSqlIdentities.size > 0)) {
      const tier3 = resolveYamlSqlForAppByIdentities({
        app,
        exactIdentities: repoExactSqlIdentities,
        baseIdentities: repoBaseSqlIdentities,
        yamlResources
      })
      for (const db of tier3) {
        additions.set(makeDbReconcileKey(db), db)
      }
    }

    const nextList = [...additions.values()]
      .sort((a, b) => {
        const engDiff = databaseEngineOrder(a.engine) - databaseEngineOrder(b.engine)
        if (engDiff !== 0) return engDiff
        const srcScore = (s: AppDatabaseInfo['source']) => (s === 'both' ? 0 : s === 'apm' ? 1 : 2)
        const srcDiff = srcScore(a.source) - srcScore(b.source)
        if (srcDiff !== 0) return srcDiff
        return a.identity.localeCompare(b.identity)
      })
      .slice(0, 8)

    if (nextList.length > existing.length) {
      updated[key] = {
        ...detail,
        databases: nextList
      }
    }
  }

  return updated
}

/**
 * Strictly allowlist-extracts non-secret metadata from `ccloud-cli build-template detail`.
 * NEVER extracts, caches, or logs `buildCommand` / `runCommand` / shell hook scripts.
 */
export function parseBuildTemplateDetailOutput(
  rawStdout: string,
  options?: {
    fallbackTemplateId?: number
    ccloudOrigin?: string | null
    editUrl?: string | null
    buildHistoryUrl?: string | null
    apps?: readonly CCloudApp[]
    appImageNamesByAppId?: ReadonlyMap<string, string>
    now?: number
  }
): BuildTemplateDetailSummary | null {
  const root = extractJsonObject(rawStdout)
  if (!root) return null
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const rawId = asFiniteNumber(data.templateId ?? data.tplId ?? data.id) ?? options?.fallbackTemplateId
  if (!isPositiveIntId(rawId)) return null

  const name = asNonEmptyString(data.name) ?? `Template #${rawId}`
  const teamId = asNonEmptyString(data.teamId)
  const gitlabUrl = asNonEmptyString(data.gitlabUrl)
  const buildName = asNonEmptyString(data.buildName) ?? asNonEmptyString(data.buildType)
  const taskCode = asNonEmptyString(data.taskCode)
  const branch = asNonEmptyString(data.branch)
  const imageRepo = asNonEmptyString(data.imageRepo)
  const imageName = asNonEmptyString(data.imageName)
  const enableIncrementalBuild = Boolean(data.enableIncrementalBuild)

  const urls = buildCCloudTemplateUrls({
    templateId: rawId,
    ccloudOrigin: options?.ccloudOrigin,
    editUrl: options?.editUrl,
    buildHistoryUrl: options?.buildHistoryUrl,
    taskCode,
    imageRepo,
    imageName
  })

  const matchInput = { name, imageName, imageRepo, teamId }
  const matchOpts = { appImageNamesByAppId: options?.appImageNamesByAppId }
  const matchedApp = options?.apps
    ? matchAppForBuildTemplate(matchInput, options.apps, matchOpts)
    : null
  const candidateApps = options?.apps
    ? getNonProCandidateAppsForBuildTemplate(matchInput, options.apps, matchOpts)
    : []

  return {
    templateId: rawId,
    teamId,
    name,
    gitlabUrl,
    buildName,
    taskCode,
    branch,
    imageRepo,
    imageName,
    enableIncrementalBuild,
    templateUrl: urls.templateUrl,
    buildHistoryUrl: urls.buildHistoryUrl,
    artifactUrl: urls.artifactUrl,
    artifactKind: urls.artifactKind,
    artifactLabel: urls.artifactLabel,
    matchedAppId: matchedApp?.appId ?? null,
    matchedAppName: matchedApp?.appName ?? null,
    matchedAppEnvName: matchedApp ? matchedApp.displayName || matchedApp.envName : null,
    candidateAppIds: candidateApps.map((a) => a.appId),
    latestBuild: null,
    fetchedAt: options?.now ?? Date.now(),
    fromCache: false,
    error: null
  }
}

export function parseBuildHistoryLatestTask(
  rawStdout: string,
  options?: {
    templateId?: number | null
    ccloudOrigin?: string | null
    taskCode?: string | null
    imageRepo?: string | null
    imageName?: string | null
  }
): BuildTaskSummary | null {
  const root = extractJsonObject(rawStdout)
  if (!root) return null
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const tasks = Array.isArray(data.tasks) ? data.tasks : []
  const first = tasks[0]
  if (!first || typeof first !== 'object' || Array.isArray(first)) return null
  const rec = first as Record<string, unknown>

  const taskId = asFiniteNumber(rec.taskId)
  if (!isPositiveIntId(taskId)) return null

  const state = asFiniteNumber(rec.state)
  const stateDesc = asNonEmptyString(rec.stateDesc) ?? '未知状态'
  const { phase, terminal } = classifyBuildState(state, stateDesc)
  const tplId = asFiniteNumber(data.tplId) ?? options?.templateId ?? null
  const origin = extractUrlOrigin(options?.ccloudOrigin) ?? DEFAULT_CCLOUD_BUILD_ORIGIN
  const urls = tplId
    ? buildCCloudTemplateUrls({
        templateId: tplId,
        ccloudOrigin: origin,
        taskCode: options?.taskCode,
        imageRepo: options?.imageRepo,
        imageName: options?.imageName,
        latestTaskId: taskId
      })
    : null

  return {
    taskId,
    templateId: tplId,
    appId: asNonEmptyString(rec.appId) ?? asNonEmptyString(data.appId),
    branch: asNonEmptyString(rec.branch),
    state,
    stateDesc,
    phase,
    terminal,
    triggerTime: asFiniteNumber(rec.triggerTime),
    caller: asNonEmptyString(rec.caller),
    image: null,
    error: null,
    taskUrl: buildCCloudBuildTaskUrl({ templateId: tplId, taskId, ccloudOrigin: origin }),
    artifactUrl: urls?.artifactUrl ?? null
  }
}

export function parseSearchBuildTemplatesOutput(
  rawStdout: string,
  options?: {
    gitRepoPath?: string | null
    ccloudOrigin?: string | null
    apps?: readonly CCloudApp[]
  }
): CCloudBuildTemplate[] {
  const root = extractJsonObject(rawStdout)
  if (!root) return []
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const items = Array.isArray(data.result) ? data.result : []
  const normalizedTargetRepo = options?.gitRepoPath?.trim().toLowerCase().replace(/\.git$/, '') || ''
  const origin = extractUrlOrigin(options?.ccloudOrigin) ?? DEFAULT_CCLOUD_BUILD_ORIGIN

  const scored: Array<{ tpl: CCloudBuildTemplate; matchScore: number }> = []
  const seen = new Set<number>()

  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const templateId = asFiniteNumber(rec.templateId ?? rec.tplId ?? rec.id)
    if (!isPositiveIntId(templateId) || seen.has(templateId)) continue
    seen.add(templateId)

    const name = asNonEmptyString(rec.name) ?? `Template #${templateId}`
    const teamId = asNonEmptyString(rec.teamId)
    const teamName = asNonEmptyString(rec.teamName)
    const buildName = asNonEmptyString(rec.buildName) ?? asNonEmptyString(rec.buildType)
    const taskCode = asNonEmptyString(rec.taskCode)
    const branch = asNonEmptyString(rec.branch)
    const repoPath = asNonEmptyString(rec.repositoryPath)
    const imageRepo = asNonEmptyString(rec.imageRepo)
    const imageName = asNonEmptyString(rec.imageName)

    const urls = buildCCloudTemplateUrls({
      templateId,
      ccloudOrigin: origin,
      taskCode,
      imageRepo,
      imageName
    })

    const matchedApp = options?.apps
      ? matchAppForBuildTemplate({ name, imageName, imageRepo, teamId }, options.apps)
      : null

    let matchScore = 0
    if (normalizedTargetRepo && repoPath) {
      const candidateRepo = repoPath.toLowerCase().replace(/\.git$/, '')
      if (candidateRepo === normalizedTargetRepo) matchScore = 100
      else if (candidateRepo.endsWith(`/${normalizedTargetRepo.split('/').pop() ?? ''}`)) {
        matchScore = 50
      }
    }

    scored.push({
      matchScore,
      tpl: {
        templateId,
        name,
        teamId,
        teamName,
        buildName,
        taskCode,
        branch,
        imageRepo,
        imageName,
        gitlabUrl: repoPath,
        templateUrl: urls.templateUrl,
        buildHistoryUrl: urls.buildHistoryUrl,
        artifactUrl: urls.artifactUrl,
        artifactKind: urls.artifactKind,
        artifactLabel: urls.artifactLabel,
        matchedAppId: matchedApp?.appId ?? null,
        matchedAppName: matchedApp?.appName ?? null,
        matchedAppUrl: matchedApp?.appUrl ?? null,
        source: 'search'
      }
    })
  }

  scored.sort(
    (a, b) =>
      b.matchScore - a.matchScore ||
      a.tpl.name.localeCompare(b.tpl.name) ||
      a.tpl.templateId - b.tpl.templateId
  )
  return scored.map((s) => s.tpl)
}

function parseBuildImageObject(
  rawImage: unknown,
  fallbackRepo?: string | null,
  fallbackName?: string | null
): BuildImageArtifact | null {
  if (!rawImage || typeof rawImage !== 'object' || Array.isArray(rawImage)) return null
  const rec = rawImage as Record<string, unknown>
  const imageRepo = asNonEmptyString(rec.imageRepo) ?? fallbackRepo ?? null
  const imageName = asNonEmptyString(rec.imageName) ?? fallbackName ?? null
  const imageTag = asNonEmptyString(rec.imageTag)
  const imageDigest = asNonEmptyString(rec.imageDigest)
  if (!imageTag && !imageRepo && !imageName) return null

  return {
    imageRepo,
    imageName,
    imageTag,
    imageDigest,
    fullImageRef: buildFullImageRef({ imageRepo, imageName, imageTag })
  }
}

export function parseBuildTriggerOutput(
  rawStdout: string,
  options: {
    templateId: number
    appId?: string | null
    branch: string
    ccloudOrigin?: string | null
    taskCode?: string | null
    imageRepo?: string | null
    imageName?: string | null
  }
): BuildTaskSummary | null {
  const root = extractJsonObject(rawStdout)
  if (!root) return null
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const taskId = asFiniteNumber(data.taskId ?? data.id)
  if (!isPositiveIntId(taskId)) return null

  const state = asFiniteNumber(data.state)
  const stateDesc = asNonEmptyString(data.stateDesc) ?? '调度中'
  const { phase, terminal } = classifyBuildState(state ?? 0, stateDesc)
  const origin = extractUrlOrigin(options.ccloudOrigin) ?? DEFAULT_CCLOUD_BUILD_ORIGIN
  const urls = buildCCloudTemplateUrls({
    templateId: options.templateId,
    ccloudOrigin: origin,
    taskCode: options.taskCode,
    imageRepo: options.imageRepo,
    imageName: options.imageName,
    latestTaskId: taskId
  })

  return {
    taskId,
    templateId: asFiniteNumber(data.tplId) ?? options.templateId,
    appId: asNonEmptyString(data.appId) ?? options.appId ?? null,
    branch: asNonEmptyString(data.branch) ?? options.branch,
    state: state ?? 0,
    stateDesc,
    phase,
    terminal,
    triggerTime: asFiniteNumber(data.triggerTime) ?? Date.now(),
    caller: asNonEmptyString(data.caller),
    image: parseBuildImageObject(data.image, options.imageRepo, options.imageName),
    error: null,
    taskUrl: buildCCloudBuildTaskUrl({
      templateId: options.templateId,
      taskId,
      ccloudOrigin: origin
    }),
    artifactUrl: urls.artifactUrl
  }
}

export function parseBuildStatusOutput(
  rawStdout: string,
  options: {
    taskId: number
    kind?: BuildTaskKind
    templateId?: number | null
    appId?: string | null
    branch?: string | null
    ccloudOrigin?: string | null
    taskCode?: string | null
    imageRepo?: string | null
    imageName?: string | null
    pushMeta?: PushImageTaskMeta | null
  }
): BuildTaskSummary | null {
  const root = extractJsonObject(rawStdout)
  if (!root) return null
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const taskId = asFiniteNumber(data.taskId) ?? options.taskId
  if (!isPositiveIntId(taskId)) return null

  const state = asFiniteNumber(data.state)
  const stateDesc = asNonEmptyString(data.stateDesc) ?? '未知状态'
  const { phase, terminal } = classifyBuildState(state, stateDesc)
  const image = parseBuildImageObject(data.image, options.imageRepo, options.imageName)

  let errorMsg: string | null = null
  if (typeof data.error === 'string' && data.error.trim()) {
    errorMsg = data.error.trim()
  } else if (data.error && typeof data.error === 'object' && !Array.isArray(data.error)) {
    const errRec = data.error as Record<string, unknown>
    errorMsg =
      asNonEmptyString(errRec.summary) ??
      asNonEmptyString(errRec.message) ??
      asNonEmptyString(errRec.detail)
  }

  const origin = extractUrlOrigin(options.ccloudOrigin) ?? DEFAULT_CCLOUD_BUILD_ORIGIN
  const tplId = options.templateId ?? asFiniteNumber(data.tplId) ?? null
  const urls = tplId
    ? buildCCloudTemplateUrls({
        templateId: tplId,
        ccloudOrigin: origin,
        taskCode: options.taskCode,
        imageRepo: image?.imageRepo ?? options.imageRepo,
        imageName: image?.imageName ?? options.imageName,
        latestTaskId: taskId
      })
    : null

  return {
    taskId,
    ...(options.kind ? { kind: options.kind } : {}),
    templateId: tplId,
    appId: asNonEmptyString(data.appId) ?? options.appId ?? null,
    branch: asNonEmptyString(data.branch) ?? options.branch ?? null,
    state,
    stateDesc,
    phase,
    terminal,
    triggerTime: asFiniteNumber(data.triggerTime),
    caller: asNonEmptyString(data.caller),
    image,
    ...(options.pushMeta ? { pushMeta: options.pushMeta } : {}),
    error: errorMsg,
    taskUrl: buildCCloudBuildTaskUrl({ templateId: tplId, taskId, ccloudOrigin: origin }),
    artifactUrl: urls?.artifactUrl ?? null
  }
}

export const NO_IMAGE_BUILD_NOTICE =
  '无镜像构建已完成，产物由构建脚本发布，可查看构建日志'

function extractLastCallbackOutputPayload(text: string): string | null {
  const marker = 'callbackOutput['
  const idx = text.lastIndexOf(marker)
  if (idx < 0) return null
  const start = idx + marker.length
  let depth = 1
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '[') {
      depth++
    } else if (ch === ']') {
      depth--
      if (depth === 0) {
        return text.slice(start, i).trim()
      }
    }
  }
  return null
}

/**
 * Parses build log tail for non-image / Android artifacts:
 * - Extracts `callbackOutput[...]` (Android JFrog `downloadUrl` + `apkList`, or Artifactory/npm URLs)
 * - Falls back to scanning log tail for verified Artifactory/JFrog/npm publish URLs
 * - Attaches explicit no-image notice for `BUILD_NPM_JS_IMAGE` / `BUILD_WITHOUT_IMAGE_*`
 */
export function parseBuildLogArtifacts(
  logContent: string,
  options?: { taskCode?: string | null }
): BuildLogArtifacts | null {
  const tail = logContent.length > 65_536 ? logContent.slice(logContent.length - 65_536) : logContent
  let downloadUrl: string | null = null
  const apkSet = new Set<string>()
  const publishUrlSet = new Set<string>()

  const addApk = (raw: unknown) => {
    if (typeof raw === 'string' && raw.trim()) {
      apkSet.add(raw.trim().slice(0, 200))
      const maybeUrl = sanitizeExternalUrl(raw.trim())
      if (maybeUrl && !downloadUrl) {
        downloadUrl = maybeUrl
      }
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>
      const name =
        asNonEmptyString(rec.name) ??
        asNonEmptyString(rec.fileName) ??
        asNonEmptyString(rec.apkName) ??
        asNonEmptyString(rec.url) ??
        asNonEmptyString(rec.downloadUrl)
      if (name) apkSet.add(name.slice(0, 200))
      const u = sanitizeExternalUrl(rec.downloadUrl ?? rec.url)
      if (u) {
        if (!downloadUrl) downloadUrl = u
        else publishUrlSet.add(u)
      }
    }
  }

  const addPublishUrl = (raw: unknown) => {
    const safe = sanitizeExternalUrl(raw)
    if (safe) publishUrlSet.add(safe)
  }

  const payload = extractLastCallbackOutputPayload(tail)
  if (payload) {
    let parsedJson: unknown = null
    try {
      parsedJson = JSON.parse(payload)
    } catch {
      parsedJson = null
    }

    if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      const rec = parsedJson as Record<string, unknown>
      downloadUrl =
        sanitizeExternalUrl(rec.downloadUrl) ??
        sanitizeExternalUrl(rec.download_url) ??
        sanitizeExternalUrl(rec.jfrogUrl) ??
        sanitizeExternalUrl(rec.artifactUrl) ??
        sanitizeExternalUrl(rec.url)

      const rawApks = rec.apkList ?? rec.apks ?? rec.apkFiles
      if (Array.isArray(rawApks)) {
        for (const item of rawApks) addApk(item)
      } else if (typeof rawApks === 'string' && rawApks.trim()) {
        for (const part of rawApks.split(',')) addApk(part)
      }

      for (const field of ['npmUrl', 'packageUrl', 'artifactoryUrl', 'publishUrl', 'artifactUrl']) {
        const u = sanitizeExternalUrl(rec[field])
        if (u && u !== downloadUrl) publishUrlSet.add(u)
      }
    } else {
      const dlMatch = /(?:downloadUrl|download_url|jfrogUrl)\s*[:=]\s*["']?(https?:\/\/[^\s"',}\]]+)/i.exec(
        payload
      )
      if (dlMatch) {
        downloadUrl = sanitizeExternalUrl(dlMatch[1])
      }
      const apkMatch = /(?:apkList|apks)\s*[:=]\s*\[([^\]]+)\]/i.exec(payload)
      if (apkMatch) {
        for (const rawPart of apkMatch[1].split(',')) {
          const cleaned = rawPart.trim().replace(/^["']|["']$/g, '')
          if (cleaned) addApk(cleaned)
        }
      }
      const urlMatches = payload.match(/https?:\/\/[^\s"',}\]]+/gi) ?? []
      for (const u of urlMatches) {
        const safe = sanitizeExternalUrl(u.replace(/[.,;)]+$/, ''))
        if (safe && safe !== downloadUrl) publishUrlSet.add(safe)
      }
    }
  }

  // Fallback scan of log tail for Artifactory / JFrog / npm / APK publish links
  const tailUrlMatches =
    tail.match(/https?:\/\/[^\s"'<>)\]]+(?:artifactory|jfrog|\.apk|\.tgz|\/npm[-_/])[^\s"'<>)\]]*/gi) ??
    []
  for (const rawUrl of tailUrlMatches) {
    const cleaned = rawUrl.replace(/[.,;:\])}]+$/, '')
    const safe = sanitizeExternalUrl(cleaned)
    if (!safe) continue
    if (safe === downloadUrl) continue
    addPublishUrl(safe)
  }

  const noImageNotice = isNoImageScriptTaskCode(options?.taskCode) ? NO_IMAGE_BUILD_NOTICE : null
  const apkList = [...apkSet].slice(0, 12)
  const publishUrls = [...publishUrlSet].slice(0, 6)

  if (!downloadUrl && apkList.length === 0 && publishUrls.length === 0 && !noImageNotice) {
    return null
  }

  return {
    downloadUrl,
    apkList,
    publishUrls,
    noImageNotice
  }
}

export function parseBuildLogOutput(
  rawStdout: string,
  taskId: number,
  fallbackPosition: number
): GetBuildLogResult | null {
  const root = extractJsonObject(rawStdout)
  if (!root) return null
  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const state = asFiniteNumber(data.state)
  const stateDesc = asNonEmptyString(data.stateDesc) ?? '执行中'
  const { phase, terminal } = classifyBuildState(state, stateDesc)
  const posRaw = asFiniteNumber(data.position)
  const position = posRaw !== null && posRaw >= 0 ? Math.floor(posRaw) : fallbackPosition
  const content = typeof data.content === 'string' ? data.content : ''

  return {
    ok: true,
    taskId,
    state,
    stateDesc,
    phase,
    terminal,
    position,
    content
  }
}

export async function probeCCloudCliEnvironment(options?: {
  findBinary?: BinaryResolver
  execFileRunner?: ExecFileRunner
  signal?: AbortSignal
  now?: () => number
}): Promise<CliEnvironmentStatus> {
  const findBinary = options?.findBinary ?? (() => findCCloudCliBinary())
  const runner = options?.execFileRunner ?? defaultExecFileRunner
  const now = options?.now ?? Date.now

  const cliPath = await findBinary()
  if (!cliPath) {
    return {
      state: 'missing',
      cliPath: null,
      version: null,
      message: '未在 PATH 或常见安装目录中找到 ccloud-cli',
      checkedAt: now()
    }
  }

  const env = buildAugmentedEnv(cliPath)
  const versionRes = await runner(cliPath, ['--version'], {
    timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    signal: options?.signal,
    env
  })
  const version =
    versionRes.exitCode === 0
      ? versionRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) ?? null
      : null

  const authRes = await runner(cliPath, ['team', 'list', '--request-timeout', '6'], {
    timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    signal: options?.signal,
    env
  })

  if (authRes.exitCode === 0) {
    return {
      state: 'ready',
      cliPath,
      version,
      message: null,
      checkedAt: now()
    }
  }

  const combined = `${authRes.stderr}\n${authRes.stdout}`
  if (isAuthRequiredError(combined)) {
    return {
      state: 'unauthenticated',
      cliPath,
      version,
      message: 'ccloud-cli 尚未登录，请先执行 ccloud-cli auth login',
      checkedAt: now()
    }
  }

  if (versionRes.aborted || authRes.aborted || options?.signal?.aborted) {
    return {
      state: 'checking',
      cliPath,
      version,
      message: null,
      checkedAt: now()
    }
  }

  return {
    state: 'error',
    cliPath,
    version,
    message: authRes.timedOut
      ? 'ccloud-cli 环境检测超时，请检查内网/VPN 连接'
      : sanitizeCliErrorMessage(authRes.stderr, authRes.stdout, authRes.errorMessage ?? '检测失败'),
    checkedAt: now()
  }
}

export type ComprehensiveFetchOutcome =
  | { kind: 'ok'; summary: AppComprehensiveSummary }
  | { kind: 'auth_required'; message: string }
  | { kind: 'aborted' }
  | { kind: 'error'; summary: AppComprehensiveSummary }

export async function fetchAppComprehensive(params: {
  cliPath: string
  appId: string
  clusterId: number
  appUrl: string | null
  localApolloAppId?: string | null
  fallbackClusterName?: string | null
  fallbackDatabases?: AppDatabaseInfo[]
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
  now?: () => number
}): Promise<ComprehensiveFetchOutcome> {
  const now = params.now ?? Date.now
  const runner = params.execFileRunner ?? defaultExecFileRunner

  if (
    !SAFE_APP_ID_RE.test(params.appId) ||
    !Number.isInteger(params.clusterId) ||
    params.clusterId <= 0
  ) {
    return {
      kind: 'error',
      summary: emptyErrorSummary(
        params.appId,
        params.clusterId,
        '无效的 appId 或 clusterId',
        now(),
        params.fallbackClusterName ?? null,
        params.fallbackDatabases ?? []
      )
    }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'comprehensive',
      '--cluster-id',
      String(params.clusterId),
      '--app-id',
      params.appId,
      '--request-timeout',
      '12'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_COMPREHENSIVE_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { kind: 'aborted' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      kind: 'auth_required',
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    const msg = res.timedOut
      ? '拉取超时（15s），可稍后点击刷新详情'
      : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '拉取应用详情失败')
    return {
      kind: 'error',
      summary: emptyErrorSummary(
        params.appId,
        params.clusterId,
        msg,
        now(),
        params.fallbackClusterName ?? null,
        params.fallbackDatabases ?? []
      )
    }
  }

  const summary = parseAppComprehensiveOutput(
    res.stdout,
    params.appId,
    params.clusterId,
    params.appUrl,
    now(),
    {
      localApolloAppId: params.localApolloAppId,
      fallbackClusterName: params.fallbackClusterName,
      fallbackDatabases: params.fallbackDatabases
    }
  )
  if (!summary) {
    return {
      kind: 'error',
      summary: emptyErrorSummary(
        params.appId,
        params.clusterId,
        '无法解析应用详情返回数据',
        now(),
        params.fallbackClusterName ?? null,
        params.fallbackDatabases ?? []
      )
    }
  }

  return { kind: 'ok', summary }
}

export async function fetchAppDependencies(params: {
  cliPath: string
  appId: string
  clusterId: number
  signal?: AbortSignal
  timeoutMs?: number
  lookbackMs?: number
  execFileRunner?: ExecFileRunner
  now?: () => number
}): Promise<{ aborted: boolean; ok: boolean; databases: ApmObservedDatabase[] }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const nowFn = params.now ?? Date.now
  const lookbackMs = params.lookbackMs ?? DEFAULT_DEPENDENCIES_LOOKBACK_MS

  if (
    !SAFE_APP_ID_RE.test(params.appId) ||
    !Number.isInteger(params.clusterId) ||
    params.clusterId <= 0
  ) {
    return { aborted: false, ok: false, databases: [] }
  }

  const endMs = nowFn()
  const startIso = new Date(endMs - lookbackMs).toISOString()
  const endIso = new Date(endMs).toISOString()

  const res = await runner(
    params.cliPath,
    [
      'observe',
      'dependencies',
      '--cluster-id',
      String(params.clusterId),
      '--app-id',
      params.appId,
      '--start-time',
      startIso,
      '--end-time',
      endIso,
      '--request-timeout',
      '10'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_DEPENDENCIES_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { aborted: true, ok: false, databases: [] }
  }
  if (res.exitCode !== 0) {
    return { aborted: false, ok: false, databases: [] }
  }

  return {
    aborted: false,
    ok: true,
    databases: parseObserveDependenciesOutput(res.stdout)
  }
}

export type BuildTemplateDetailOutcome =
  | { kind: 'ok'; detail: BuildTemplateDetailSummary }
  | { kind: 'auth_required'; message: string }
  | { kind: 'aborted' }
  | { kind: 'error'; detail: BuildTemplateDetailSummary }

export async function fetchBuildTemplateDetail(params: {
  cliPath: string
  templateId: number
  fallbackName?: string
  ccloudOrigin?: string | null
  editUrl?: string | null
  buildHistoryUrl?: string | null
  apps?: readonly CCloudApp[]
  appImageNamesByAppId?: ReadonlyMap<string, string>
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
  now?: () => number
}): Promise<BuildTemplateDetailOutcome> {
  const now = params.now ?? Date.now
  const runner = params.execFileRunner ?? defaultExecFileRunner

  if (!isPositiveIntId(params.templateId)) {
    return {
      kind: 'error',
      detail: emptyErrorTemplateDetail(
        params.templateId,
        params.fallbackName ?? '未知模板',
        '无效的 templateId',
        now(),
        params.ccloudOrigin
      )
    }
  }

  const res = await runner(
    params.cliPath,
    ['build-template', 'detail', '--tpl-id', String(params.templateId), '--request-timeout', '12'],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_BUILD_DETAIL_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { kind: 'aborted' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      kind: 'auth_required',
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    const msg = res.timedOut
      ? '拉取模板详情超时'
      : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '拉取构建模板详情失败')
    return {
      kind: 'error',
      detail: emptyErrorTemplateDetail(
        params.templateId,
        params.fallbackName ?? `Template #${params.templateId}`,
        msg,
        now(),
        params.ccloudOrigin
      )
    }
  }

  const parsed = parseBuildTemplateDetailOutput(res.stdout, {
    fallbackTemplateId: params.templateId,
    ccloudOrigin: params.ccloudOrigin,
    editUrl: params.editUrl,
    buildHistoryUrl: params.buildHistoryUrl,
    apps: params.apps,
    appImageNamesByAppId: params.appImageNamesByAppId,
    now: now()
  })
  if (!parsed) {
    return {
      kind: 'error',
      detail: emptyErrorTemplateDetail(
        params.templateId,
        params.fallbackName ?? `Template #${params.templateId}`,
        '无法解析构建模板详情返回数据',
        now(),
        params.ccloudOrigin
      )
    }
  }

  return { kind: 'ok', detail: parsed }
}

export async function fetchBuildHistoryLatest(params: {
  cliPath: string
  appId: string
  templateId: number
  ccloudOrigin?: string | null
  taskCode?: string | null
  imageRepo?: string | null
  imageName?: string | null
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{ aborted: boolean; authRequired?: boolean; task: BuildTaskSummary | null }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.templateId)) {
    return { aborted: false, task: null }
  }

  const res = await runner(
    params.cliPath,
    [
      'build',
      'history',
      '--app-id',
      params.appId,
      '--tpl-id',
      String(params.templateId),
      '--from',
      '0',
      '--size',
      '1',
      '--request-timeout',
      '10'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_BUILD_DETAIL_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { aborted: true, task: null }
  }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return { aborted: false, authRequired: true, task: null }
  }
  if (res.exitCode !== 0) {
    return { aborted: false, task: null }
  }

  return {
    aborted: false,
    task: parseBuildHistoryLatestTask(res.stdout, {
      templateId: params.templateId,
      ccloudOrigin: params.ccloudOrigin,
      taskCode: params.taskCode,
      imageRepo: params.imageRepo,
      imageName: params.imageName
    })
  }
}

export async function searchBuildTemplatesCli(params: {
  cliPath: string
  keyword: string
  gitRepoPath?: string | null
  ccloudOrigin?: string | null
  apps?: readonly CCloudApp[]
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  authRequired?: boolean
  templates: CCloudBuildTemplate[]
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const cleanKeyword = params.keyword.trim()
  if (!cleanKeyword || cleanKeyword.length > 128 || CONTROL_CHARS_RE.test(cleanKeyword)) {
    return { ok: false, templates: [], error: '搜索关键词无效' }
  }

  const res = await runner(
    params.cliPath,
    [
      'search',
      'build-template',
      '--keyword',
      cleanKeyword,
      '--from',
      '0',
      '--size',
      '10',
      '--request-timeout',
      '12'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_BUILD_DETAIL_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, templates: [], error: '搜索已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      templates: [],
      error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    return {
      ok: false,
      templates: [],
      error: res.timedOut
        ? '搜索构建模板超时'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '搜索构建模板失败')
    }
  }

  return {
    ok: true,
    templates: parseSearchBuildTemplatesOutput(res.stdout, {
      gitRepoPath: params.gitRepoPath,
      ccloudOrigin: params.ccloudOrigin,
      apps: params.apps
    })
  }
}

export async function runTriggerBuild(params: {
  cliPath: string
  templateId: number
  branch: string
  appId?: string | null
  incremental?: boolean
  ccloudOrigin?: string | null
  taskCode?: string | null
  imageRepo?: string | null
  imageName?: string | null
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  task: BuildTaskSummary | null
  message: string
  errorCode?: '155003' | '155004' | null
  authRequired?: boolean
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const branch = params.branch.trim()

  if (!isPositiveIntId(params.templateId)) {
    return { ok: false, task: null, message: '无效的构建模板 ID' }
  }
  if (!isValidBranchName(branch)) {
    return { ok: false, task: null, message: '分支名称不合法，请检查后重试' }
  }
  const cleanAppId = params.appId?.trim() || null
  if (cleanAppId && !SAFE_APP_ID_RE.test(cleanAppId)) {
    return { ok: false, task: null, message: '无效的应用 ID' }
  }

  const args: string[] = [
    'build',
    'trigger-build',
    '--branch',
    branch,
    '--tpl-id',
    String(params.templateId)
  ]
  if (cleanAppId) {
    args.push('--app-id', cleanAppId)
  }
  if (params.incremental) {
    args.push('--incremental')
  }
  args.push('--request-timeout', '25')

  const res = await runner(params.cliPath, args, {
    timeoutMs: params.timeoutMs ?? DEFAULT_BUILD_ACTION_TIMEOUT_MS,
    signal: params.signal,
    env: buildAugmentedEnv(params.cliPath)
  })

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, task: null, message: '触发构建已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      task: null,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  const registryErrCode = detectImageRegistryErrorCode(combined)
  if (res.exitCode !== 0 && registryErrCode) {
    return {
      ok: false,
      task: null,
      errorCode: registryErrCode,
      message: formatImageRegistryErrorMessage(registryErrCode, params.templateId)
    }
  }

  if (res.exitCode !== 0) {
    const msg = res.timedOut
      ? '触发构建请求超时，请到鲸云构建记录确认任务是否已创建（勿盲目重试）'
      : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '触发构建失败')
    return { ok: false, task: null, message: msg }
  }

  const task = parseBuildTriggerOutput(res.stdout, {
    templateId: params.templateId,
    appId: cleanAppId,
    branch,
    ccloudOrigin: params.ccloudOrigin,
    taskCode: params.taskCode,
    imageRepo: params.imageRepo,
    imageName: params.imageName
  })
  if (!task) {
    return { ok: false, task: null, message: '构建已触发但未解析到 taskId，请查看鲸云构建记录' }
  }

  return {
    ok: true,
    task,
    message: `已触发构建 #${task.taskId}（${branch}）`
  }
}

export async function fetchBuildStatus(params: {
  cliPath: string
  taskId: number
  kind?: BuildTaskKind
  templateId?: number | null
  appId?: string | null
  branch?: string | null
  ccloudOrigin?: string | null
  taskCode?: string | null
  imageRepo?: string | null
  imageName?: string | null
  pushMeta?: PushImageTaskMeta | null
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  transient?: boolean
  task: BuildTaskSummary | null
  errorCode?: '155003' | '155004' | null
  authRequired?: boolean
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  if (!isPositiveIntId(params.taskId)) {
    return { ok: false, task: null, error: '无效的构建任务 ID' }
  }

  const res = await runner(
    params.cliPath,
    ['build', 'status', '--task-id', String(params.taskId), '--request-timeout', '12'],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_BUILD_DETAIL_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, transient: true, task: null, error: '查询已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      task: null,
      error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  const registryErrCode = detectImageRegistryErrorCode(combined)
  if (res.exitCode !== 0 && registryErrCode) {
    return {
      ok: false,
      transient: false,
      task: null,
      errorCode: registryErrCode,
      error: formatImageRegistryErrorMessage(registryErrCode, params.templateId)
    }
  }

  if (res.exitCode !== 0) {
    return {
      ok: false,
      transient: true,
      task: null,
      error: res.timedOut
        ? '查询构建状态超时，将保留任务 ID 继续重试'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '查询构建状态失败')
    }
  }

  const task = parseBuildStatusOutput(res.stdout, {
    taskId: params.taskId,
    kind: params.kind,
    templateId: params.templateId,
    appId: params.appId,
    branch: params.branch,
    ccloudOrigin: params.ccloudOrigin,
    taskCode: params.taskCode,
    imageRepo: params.imageRepo,
    imageName: params.imageName,
    pushMeta: params.pushMeta
  })
  if (!task) {
    return {
      ok: false,
      transient: true,
      task: null,
      error: '无法解析构建状态返回数据'
    }
  }

  const embeddedRegistryErr = task.error ? detectImageRegistryErrorCode(task.error) : null
  return {
    ok: true,
    task,
    errorCode: embeddedRegistryErr
  }
}

export async function fetchBuildLog(params: {
  cliPath: string
  taskId: number
  position?: number
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<GetBuildLogResult> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const safePos =
    typeof params.position === 'number' && Number.isFinite(params.position) && params.position >= 0
      ? Math.floor(params.position)
      : 0

  if (!isPositiveIntId(params.taskId)) {
    return {
      ok: false,
      taskId: params.taskId,
      state: null,
      stateDesc: '错误',
      phase: 'unknown',
      terminal: false,
      position: safePos,
      content: '',
      error: '无效的构建任务 ID'
    }
  }

  const res = await runner(
    params.cliPath,
    [
      'build',
      'log',
      '--task-id',
      String(params.taskId),
      '--position',
      String(safePos),
      '--request-timeout',
      '12'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_BUILD_DETAIL_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return {
      ok: false,
      taskId: params.taskId,
      state: null,
      stateDesc: '已中止',
      phase: 'unknown',
      terminal: false,
      position: safePos,
      content: '',
      error: '读取日志已中止'
    }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      taskId: params.taskId,
      state: null,
      stateDesc: '未登录',
      phase: 'unknown',
      terminal: false,
      position: safePos,
      content: '',
      authRequired: true,
      error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    return {
      ok: false,
      taskId: params.taskId,
      state: null,
      stateDesc: '读取失败',
      phase: 'unknown',
      terminal: false,
      position: safePos,
      content: '',
      error: res.timedOut
        ? '拉取构建日志超时'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '拉取构建日志失败')
    }
  }

  const parsed = parseBuildLogOutput(res.stdout, params.taskId, safePos)
  if (!parsed) {
    return {
      ok: false,
      taskId: params.taskId,
      state: null,
      stateDesc: '解析失败',
      phase: 'unknown',
      terminal: false,
      position: safePos,
      content: '',
      error: '无法解析构建日志返回数据'
    }
  }
  return parsed
}

export async function runCancelBuild(params: {
  cliPath: string
  taskId: number
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{ ok: boolean; taskId: number; message: string; authRequired?: boolean }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  if (!isPositiveIntId(params.taskId)) {
    return { ok: false, taskId: params.taskId, message: '无效的构建任务 ID' }
  }

  const res = await runner(
    params.cliPath,
    ['build', 'cancel', '--task-id', String(params.taskId), '--request-timeout', '12'],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_BUILD_DETAIL_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, taskId: params.taskId, message: '取消操作已中止' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      taskId: params.taskId,
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    return {
      ok: false,
      taskId: params.taskId,
      message: res.timedOut
        ? '取消构建超时'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '取消构建失败')
    }
  }

  return {
    ok: true,
    taskId: params.taskId,
    message: `已请求取消构建 #${params.taskId}`
  }
}

function emptyErrorSummary(
  appId: string,
  clusterId: number,
  error: string,
  fetchedAt: number,
  clusterName: string | null,
  databases: AppDatabaseInfo[]
): AppComprehensiveSummary {
  return {
    appId,
    clusterId,
    namespace: null,
    clusterName,
    appType: null,
    apolloAppId: null,
    apolloSource: null,
    apolloUrl: null,
    logSystemUrl: null,
    apmUrl: null,
    containerMonitorUrl: null,
    grafanaContainerMonitorUrl: null,
    nginxAccessLogUrl: null,
    databases: [...databases],
    fetchedAt,
    fromCache: false,
    error
  }
}

function emptyErrorTemplateDetail(
  templateId: number,
  name: string,
  error: string,
  fetchedAt: number,
  ccloudOrigin?: string | null
): BuildTemplateDetailSummary {
  const urls = buildCCloudTemplateUrls({ templateId, ccloudOrigin })
  return {
    templateId,
    teamId: null,
    name,
    gitlabUrl: null,
    buildName: null,
    taskCode: null,
    branch: null,
    imageRepo: null,
    imageName: null,
    enableIncrementalBuild: false,
    templateUrl: urls.templateUrl,
    buildHistoryUrl: urls.buildHistoryUrl,
    artifactUrl: urls.artifactUrl,
    artifactKind: urls.artifactKind,
    artifactLabel: urls.artifactLabel,
    matchedAppId: null,
    matchedAppName: null,
    latestBuild: null,
    fetchedAt,
    fromCache: false,
    error
  }
}

export async function runCCloudConfigInit(params: {
  cliPath: string
  projectPath: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{ ok: boolean; authRequired?: boolean; message: string }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const res = await runner(params.cliPath, ['config', 'init'], {
    cwd: params.projectPath,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_INIT_TIMEOUT_MS,
    signal: params.signal,
    env: buildAugmentedEnv(params.cliPath)
  })

  if (res.aborted) {
    return { ok: false, message: '初始化已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      message: 'ccloud-cli 未登录，请先执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    const msg = res.timedOut
      ? '初始化 .ccloud.yml 超时，请检查网络或在终端手动执行 ccloud-cli config init'
      : sanitizeCliErrorMessage(
          res.stderr,
          res.stdout,
          res.errorMessage ?? '初始化 .ccloud.yml 失败'
        )
    return { ok: false, message: msg }
  }

  return { ok: true, message: '已初始化 .ccloud.yml' }
}

/**
 * Runs async tasks with a strict concurrency cap and AbortSignal support.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  workerFn: (item: T) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))
  let nextIndex = 0

  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      if (signal?.aborted) return
      const idx = nextIndex++
      await workerFn(items[idx])
    }
  })

  await Promise.all(runners)
}

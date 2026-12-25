// Safe `ccloud-cli` discovery, environment probe, `app comprehensive` allowlist parser,
// `observe dependencies` DB discovery, `config init`, and bounded-concurrency runner.
// Never uses shell interpolation and NEVER persists, logs, or forwards envConfigList secrets.
import { execFile } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  databaseEngineOrder,
  normalizeDatabaseEngine,
  normalizeSlug,
  type CCloudYamlResource
} from './ccloud-yml.ts'
import type {
  ApolloIdSource,
  AppComprehensiveSummary,
  AppDatabaseInfo,
  CCloudApp,
  CliEnvironmentStatus,
  DatabaseEngine
} from './protocol.ts'
import {
  buildApolloUrlWithAppId,
  buildCCloudFastQueryUrl,
  resolveExternalUrl,
  sanitizeApolloAppId
} from './url.ts'

export const DEFAULT_COMPREHENSIVE_TIMEOUT_MS = 15_000
export const DEFAULT_DEPENDENCIES_TIMEOUT_MS = 12_000
export const DEFAULT_PROBE_TIMEOUT_MS = 8_000
export const DEFAULT_CONFIG_INIT_TIMEOUT_MS = 60_000
export const DEFAULT_CONCURRENCY = 2
export const DEFAULT_DEPENDENCIES_LOOKBACK_MS = 6 * 60 * 60 * 1000 // 6 hours

const SAFE_APP_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/
const AUTH_REQUIRED_RE =
  /\[AUTH_REQUIRED\]|\bAUTH_REQUIRED\b|请先执行\s+ccloud-cli\s+auth\s+login|当前未登录/i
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
    // Fallback if CLI prepended/appended non-JSON banner lines.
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

/**
 * Inspects container envConfigList IN-MEMORY strictly to extract non-secret Apollo AppId overrides
 * (`APOLLO_APP_ID`, `APP_ID`, `app.id`, or `-Dapp.id=...` / `-Dapollo.app.id=...` in `JAVA_OPTS`).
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

function asNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

/**
 * Strictly allowlist-extracts safe navigation links, non-secret runtime metadata
 * (`namespace`, `clusterName`, `appType`), and resolves Apollo AppId using generic priority:
 *   1. Container env / JVM `-Dapp.id` override (only non-secret Apollo ID tokens)
 *   2. Local repository `app.id` (`META-INF/app.properties` > `application.properties`/`.yml`),
 *      skipped for clearly non-Java frontend apps that have no Apollo configured in CCloud
 *   3. CCloud `appOtherConfig.apolloAppId`
 *
 * NEVER stores, logs, or forwards `envConfigList` or any credential fields.
 */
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

  // Generic Apollo AppId resolution priority (zero hardcoding):
  // 1. Runtime container env/JVM override (`APOLLO_APP_ID`, `APP_ID`, `-Dapp.id=...`)
  const envApolloAppId =
    extractSafeApolloIdFromEnvList(appConfig?.envConfigList) ??
    extractSafeApolloIdFromEnvList(lastVersionConfig?.envConfigList)

  // 2. CCloud `appOtherConfig.apolloAppId` (validated & placeholder-filtered)
  const ccloudApolloAppId = sanitizeApolloAppId(appOtherConfig?.apolloAppId)

  // 3. Local repository `app.id` (`META-INF/app.properties` / `application.properties` / `.yml`),
  //    guarded so non-Java frontend apps without CCloud Apollo config don't inherit a sibling Java module's ID.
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
}

function sanitizeObservedHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /[\s/\\:?&#]/.test(trimmed) || trimmed.length > 253) return null
  return trimmed
}

/**
 * Extracts ONLY non-secret database & Redis dependency records from
 * `ccloud-cli observe dependencies` JSON output.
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

    // Infer engine from host/db if callTypeName is generic (e.g. JDBC / DB)
    if (!engine && rawDb && host) {
      const lowerHost = host.toLowerCase()
      if (lowerHost.includes('polardb')) engine = 'PolarDB'
      else if (lowerHost.includes('oceanbase') || lowerHost.includes('ob-proxy')) engine = 'Oceanbase'
      else if (lowerHost.includes('postgres') || lowerHost.includes('pgsql')) engine = 'PostgreSQL'
      else if (lowerHost.includes('mysql') || lowerHost.includes('tidb') || lowerHost.includes('rds')) {
        engine = 'MySQL'
      }
    }

    if (!engine) continue
    if (!rawDb && !host) continue

    const dbName = rawDb || null
    const key = `${engine}|${(dbName ?? '').toLowerCase()}|${(host ?? '').toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)

    result.push({ engine, dbName, host })
  }

  return result
}

function hostSimilarityScore(hostA: string | null, hostB: string | null): number {
  if (!hostA || !hostB) return 0
  const a = hostA.toLowerCase()
  const b = hostB.toLowerCase()
  if (a === b) return 100

  // Compare leading subdomain tokens (e.g. `encloud-resource-library-rwsplit` vs `encloud-resource-library-mysql-master-3561`)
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
 * enriching APM discoveries with `.ccloud.yml` `instanceId`/`resourceId`/`teamId` to synthesize
 * verified CCloud `/coop/fast-query` deep-links whenever possible.
 */
export function mergeAppDatabases(params: {
  app: Pick<CCloudApp, 'clusterId' | 'teamId' | 'appUrl' | 'databases'>
  yamlResources: readonly CCloudYamlResource[]
  apmDatabases: readonly ApmObservedDatabase[]
}): AppDatabaseInfo[] {
  const { app, yamlResources, apmDatabases } = params
  const merged = new Map<string, AppDatabaseInfo>()

  const makeKey = (db: Pick<AppDatabaseInfo, 'engine' | 'identity' | 'instanceId' | 'host'>) =>
    `${db.engine}|${db.identity.toLowerCase()}|${db.instanceId ?? (db.host ?? '').toLowerCase()}`

  // 1. Seed with pure-fs `.ccloud.yml` matched databases
  for (const cfgDb of app.databases) {
    merged.set(makeKey(cfgDb), { ...cfgDb })
  }

  const sameClusterYaml = yamlResources.filter((r) => {
    if (r.clusterId !== app.clusterId) return false
    if (app.teamId && r.teamId && app.teamId !== r.teamId) return false
    return true
  })

  // 2. Merge APM-discovered databases and enrich with `.ccloud.yml` instance metadata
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
      // If an already-matched config Redis shares this exact host, upgrade it to `source: 'both'`
      const existingRedis = [...merged.values()].find(
        (d) => d.engine === 'Redis' && d.host?.toLowerCase() === obs.host?.toLowerCase()
      )
      if (existingRedis) {
        existingRedis.source = 'both'
        continue
      }
    }

    if (matchedYaml) {
      const fq = buildCCloudFastQueryUrl({
        appUrl: app.appUrl,
        clusterId: matchedYaml.clusterId,
        teamId: matchedYaml.teamId ?? app.teamId,
        engine: matchedYaml.engine,
        instanceId: matchedYaml.instanceId,
        identity: matchedYaml.identity
      })
      const entry: AppDatabaseInfo = {
        engine: matchedYaml.engine,
        name: matchedYaml.name,
        identity: matchedYaml.identity,
        host: matchedYaml.masterHost ?? obs.host ?? matchedYaml.slaveHost,
        clusterId: matchedYaml.clusterId,
        instanceId: matchedYaml.instanceId,
        resourceId: matchedYaml.resourceId,
        fastQueryUrl: fq.fastQueryUrl,
        consoleUrl: fq.consoleUrl,
        linkKind: fq.linkKind,
        exactDeepLink: fq.exactDeepLink,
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

    // APM-only discovery without matching `.ccloud.yml` resource entry
    const identity = obs.dbName ?? obs.host ?? obs.engine
    const fq = buildCCloudFastQueryUrl({
      appUrl: app.appUrl,
      clusterId: app.clusterId,
      teamId: app.teamId,
      engine: obs.engine,
      instanceId: null,
      identity
    })
    const apmOnly: AppDatabaseInfo = {
      engine: obs.engine,
      name: identity,
      identity,
      host: obs.host,
      clusterId: app.clusterId,
      instanceId: null,
      resourceId: null,
      fastQueryUrl: fq.fastQueryUrl,
      consoleUrl: fq.consoleUrl,
      linkKind: fq.linkKind,
      exactDeepLink: fq.exactDeepLink,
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
      // Confirmed/APM-observed entries slightly ahead of config-only within same engine
      const srcScore = (s: AppDatabaseInfo['source']) => (s === 'both' ? 0 : s === 'apm' ? 1 : 2)
      const srcDiff = srcScore(a.source) - srcScore(b.source)
      if (srcDiff !== 0) return srcDiff
      return a.identity.localeCompare(b.identity)
    })
    .slice(0, 8)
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

  // Lightweight read-only auth check.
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

/**
 * Non-fatal read-only APM dependency fetch (`ccloud-cli observe dependencies`)
 * for runtime DB/Redis discovery. Respects AbortSignal and timeout cleanly.
 */
export async function fetchAppDependencies(params: {
  cliPath: string
  appId: string
  clusterId: number
  signal?: AbortSignal
  timeoutMs?: number
  lookbackMs?: number
  execFileRunner?: ExecFileRunner
  now?: () => number
}): Promise<{ aborted: boolean; databases: ApmObservedDatabase[] }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const nowFn = params.now ?? Date.now
  const lookbackMs = params.lookbackMs ?? DEFAULT_DEPENDENCIES_LOOKBACK_MS

  if (
    !SAFE_APP_ID_RE.test(params.appId) ||
    !Number.isInteger(params.clusterId) ||
    params.clusterId <= 0
  ) {
    return { aborted: false, databases: [] }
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
    return { aborted: true, databases: [] }
  }
  if (res.exitCode !== 0) {
    return { aborted: false, databases: [] }
  }

  return {
    aborted: false,
    databases: parseObserveDependenciesOutput(res.stdout)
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

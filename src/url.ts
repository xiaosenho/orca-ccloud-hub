// URL safety validation, relative URL resolution, Git remote normalization,
// Apollo portal URL synthesis, verified CCloud Build Template / Task / Artifact / Pipeline URL builders,
// environment & SQL guards, and browser-safe DB endpoint formatting helpers (ZERO node:* imports).
import type {
  AppDatabaseInfo,
  BuildArtifactKind,
  CCloudApp,
  DatabaseEngine,
  EnvCategory
} from './protocol.ts'

export function parseValidPort(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!/^\d{1,5}$/.test(trimmed)) return null
    const n = Number(trimmed)
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
  }
  return null
}

/**
 * Formats the complete copyable database endpoint string:
 * - SQL engines: `<host>:<port>/<database>` (gracefully omits port/host if unknown)
 * - Redis: `<host>:<port>` (or `<host>` / `<identity>` fallback)
 */
export function formatDatabaseCopyTarget(
  db: Pick<AppDatabaseInfo, 'engine' | 'host' | 'port' | 'identity'>
): string {
  const host = db.host?.trim() || ''
  const port = parseValidPort(db.port)
  const identity = db.identity?.trim() || ''
  const endpoint = host ? (port ? `${host}:${port}` : host) : ''

  if (db.engine === 'Redis') {
    return endpoint || identity
  }

  if (endpoint && identity) {
    return `${endpoint}/${identity}`
  }
  return endpoint || identity
}

/**
 * Formats a concise host[:port] subtitle for display in the 300px DB row.
 */
export function formatDatabaseAddress(
  db: Pick<AppDatabaseInfo, 'host' | 'port' | 'instanceId'>
): string | null {
  const host = db.host?.trim() || ''
  const port = parseValidPort(db.port)
  if (host) {
    return port ? `${host}:${port}` : host
  }
  if (db.instanceId) {
    return `#${db.instanceId}`
  }
  return null
}

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/
const SCP_SSH_REMOTE_RE = /^git@([a-zA-Z0-9.-]+):([^/\s][^:\s]*)$/
const STRICT_SCP_SSH_REMOTE_RE = /^git@([a-zA-Z0-9.-]+):([^/\s][^:\s]*\.git)$/
export const SAFE_APOLLO_APP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

/** Verified default CCloud UAT/inner origin where build templates live. */
export const DEFAULT_CCLOUD_BUILD_ORIGIN = 'http://ccloud.gz.cvte.cn'
/** Verified live CVTE Harbor v2.5.3 container image registry console. */
export const HARBOR_REGISTRY_HOST = 'registry.gz.cvte.cn'
export const HARBOR_PROJECTS_URL = 'https://registry.gz.cvte.cn/harbor/projects'
/** Verified live CVTE Artifactory portal for npm / package builds. */
export const ARTIFACTORY_HOME_URL = 'https://artifactory.gz.cvte.cn/'

const NO_IMAGE_TASK_CODES = new Set([
  'BUILD_WITHOUT_IMAGE_AMD64',
  'BUILD_WITHOUT_IMAGE_ARM64',
  'BUILD_WITHOUT_IMAGE_LOONGARCH64',
  'BUILD_ANDROID_IMAGE'
])

/**
 * Returns true for script-based no-image builds (`BUILD_NPM_JS_IMAGE`, `BUILD_WITHOUT_IMAGE_*`).
 */
export function isNoImageScriptTaskCode(taskCode: string | null | undefined): boolean {
  const code = taskCode?.trim().toUpperCase() || ''
  if (!code) return false
  return code === 'BUILD_NPM_JS_IMAGE' || code.startsWith('BUILD_WITHOUT_IMAGE_')
}

/**
 * Returns false for non-Docker-image templates (`BUILD_NPM_JS_IMAGE`, `BUILD_WITHOUT_IMAGE_*`, `BUILD_ANDROID_IMAGE`).
 */
export function isDockerImageTaskCode(taskCode: string | null | undefined): boolean {
  const code = taskCode?.trim().toUpperCase() || ''
  if (!code) return true
  if (code === 'BUILD_NPM_JS_IMAGE' || code === 'BUILD_ANDROID_IMAGE') return false
  if (code.startsWith('BUILD_WITHOUT_IMAGE_')) return false
  return true
}

/**
 * Formats a compact image digest (e.g. `sha256:be6b8e121d5c...` -> `sha256:be6b8e121d5c`).
 */
export function formatShortImageDigest(digest: string | null | undefined): string | null {
  const trimmed = digest?.trim() || ''
  if (!trimmed) return null
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx > 0) {
    const algo = trimmed.slice(0, colonIdx)
    const hash = trimmed.slice(colonIdx + 1)
    if (hash.length > 12) {
      return `${algo}:${hash.slice(0, 12)}`
    }
    return trimmed
  }
  return trimmed.length > 16 ? trimmed.slice(0, 16) : trimmed
}

/**
 * Validates that a URL is strictly http: or https:, free of control characters and
 * embedded credentials. Returns a normalized URL string or null if unsafe/invalid.
 */
export function sanitizeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  if (!parsed.hostname) {
    return null
  }
  if (parsed.username || parsed.password) {
    return null
  }

  return parsed.toString()
}

/**
 * Extracts a safe `http(s)://host[:port]` origin from any candidate URL.
 */
export function extractUrlOrigin(raw: unknown): string | null {
  const safe = sanitizeExternalUrl(raw)
  if (!safe) return null
  try {
    return new URL(safe).origin
  } catch {
    return null
  }
}

/**
 * Resolves either an absolute http(s) URL or a single-slash relative path (e.g. `/cloud/api/...`)
 * against the origin of `baseAppUrl`. Rejects protocol-relative (`//...`) and non-http(s) URLs.
 */
export function resolveExternalUrl(raw: unknown, baseAppUrl?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null

  if (/^https?:\/\//i.test(trimmed)) {
    return sanitizeExternalUrl(trimmed)
  }

  // Only resolve root-relative single-slash paths against the app's own origin.
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    const safeBase = sanitizeExternalUrl(baseAppUrl)
    if (!safeBase) return null
    try {
      const origin = new URL(safeBase).origin
      return sanitizeExternalUrl(new URL(trimmed, origin).toString())
    } catch {
      return null
    }
  }

  return null
}

/**
 * Validates a candidate Apollo AppId string, rejecting empty values, placeholders (`${...}`, `@...@`),
 * and control characters.
 */
export function sanitizeApolloAppId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.includes('${') || trimmed.includes('%24%7B') || trimmed.startsWith('@')) return null
  const lower = trimmed.toLowerCase()
  if (lower === 'null' || lower === 'undefined' || lower === 'none') return null
  if (!SAFE_APOLLO_APP_ID_RE.test(trimmed)) return null
  return trimmed
}

/**
 * Builds a clean Apollo Portal URL from CCloud's `accessInfo.apolloUrl` and the resolved Apollo AppId.
 * - Replaces stale or empty `?appid=` values with `resolvedApolloAppId` when provided.
 * - Rejects placeholder URLs (`${app.appOtherConfig.apolloAppId}`) and empty `?appid=` links
 *   when no valid Apollo AppId is known.
 */
export function buildApolloUrlWithAppId(
  rawApolloUrl: unknown,
  resolvedApolloAppId: string | null,
  baseAppUrl?: string | null
): string | null {
  const safeBase = resolveExternalUrl(rawApolloUrl, baseAppUrl)
  if (!safeBase) return null

  let parsed: URL
  try {
    parsed = new URL(safeBase)
  } catch {
    return null
  }

  const cleanAppId = sanitizeApolloAppId(resolvedApolloAppId)
  if (cleanAppId) {
    // Only synthesize/rewrite if the URL has an appid query parameter or is a standard Apollo config page.
    if (parsed.searchParams.has('appid') || /\/config\.html$/i.test(parsed.pathname)) {
      parsed.searchParams.set('appid', cleanAppId)
    }
    const candidate = parsed.toString()
    if (candidate.includes('${') || candidate.includes('%24%7B')) return null
    return sanitizeExternalUrl(candidate)
  }

  // No resolved Apollo AppId: reject unresolved placeholders and empty `appid=` query params.
  if (safeBase.includes('${') || safeBase.includes('%24%7B')) return null
  if (parsed.searchParams.has('appid')) {
    const existingAppId = sanitizeApolloAppId(parsed.searchParams.get('appid'))
    if (!existingAppId) return null
  }
  return safeBase
}

export type BuiltTemplateUrls = {
  /** Verified `/coop/build-template/detail/edit/:templateId` page URL. */
  templateUrl: string | null
  /** Verified `/coop/build-template?templateId=:templateId` build history & log modal URL. */
  buildHistoryUrl: string | null
  /** Verified Artifact console URL (Harbor / Artifactory / build history). */
  artifactUrl: string | null
  artifactKind: BuildArtifactKind
  artifactLabel: string
}

/**
 * Builds verified CCloud build-template, build-task, and artifact URLs.
 *
 * All routes verified directly against live CCloud SPA chunks (`BuildTemplate/index.tsx`,
 * `BuildTemplate/TemplateDetail/index.tsx`, `ShortcutTaskModal/Modal.tsx`) and live
 * Harbor v2.5.3 (`registry.gz.cvte.cn`) / Artifactory (`artifactory.gz.cvte.cn`):
 * - Template detail (edit): `${origin}/coop/build-template/detail/edit/${templateId}`
 * - Template build history (auto-opens ShortcutTaskModal): `${origin}/coop/build-template?templateId=${templateId}`
 * - Build task / log deep-link (auto-selects exact taskId): `${origin}/coop/build-template?templateId=${templateId}&taskId=${taskId}`
 * - Container image artifact console: `https://registry.gz.cvte.cn/harbor/projects`
 *   (Harbor v2.5.3 `ArtifactModule` casts `:id` via `+projectId` so string project names cannot be used in `/harbor/projects/:id/repositories/:repo`.)
 * - NPM package build (`BUILD_NPM_JS_IMAGE`): `https://artifactory.gz.cvte.cn/`
 * - No-image / Android / unknown artifact: falls back honestly to the verified build task/history URL.
 */
export function buildCCloudTemplateUrls(params: {
  templateId: number
  ccloudOrigin?: string | null
  editUrl?: string | null
  buildHistoryUrl?: string | null
  taskCode?: string | null
  imageRepo?: string | null
  imageName?: string | null
  latestTaskId?: number | null
}): BuiltTemplateUrls {
  if (!Number.isInteger(params.templateId) || params.templateId <= 0) {
    return {
      templateUrl: null,
      buildHistoryUrl: null,
      artifactUrl: null,
      artifactKind: 'build-log',
      artifactLabel: '构建记录'
    }
  }

  const origin =
    extractUrlOrigin(params.ccloudOrigin) ??
    extractUrlOrigin(params.editUrl) ??
    extractUrlOrigin(params.buildHistoryUrl) ??
    DEFAULT_CCLOUD_BUILD_ORIGIN

  const templateUrl =
    sanitizeExternalUrl(params.editUrl) ??
    sanitizeExternalUrl(`${origin}/coop/build-template/detail/edit/${params.templateId}`)

  const buildHistoryUrl =
    sanitizeExternalUrl(params.buildHistoryUrl) ??
    sanitizeExternalUrl(`${origin}/coop/build-template?templateId=${params.templateId}`)

  const cleanTaskCode = params.taskCode?.trim().toUpperCase() || ''
  const hasImageTarget = Boolean(params.imageRepo?.trim() && params.imageName?.trim())

  if (cleanTaskCode === 'BUILD_NPM_JS_IMAGE') {
    return {
      templateUrl,
      buildHistoryUrl,
      artifactUrl: sanitizeExternalUrl(ARTIFACTORY_HOME_URL),
      artifactKind: 'npm',
      artifactLabel: 'Artifactory'
    }
  }

  if (hasImageTarget && !NO_IMAGE_TASK_CODES.has(cleanTaskCode)) {
    return {
      templateUrl,
      buildHistoryUrl,
      artifactUrl: sanitizeExternalUrl(HARBOR_PROJECTS_URL),
      artifactKind: 'image',
      artifactLabel: 'Harbor'
    }
  }

  const fallbackArtifactUrl =
    params.latestTaskId && Number.isInteger(params.latestTaskId) && params.latestTaskId > 0
      ? buildCCloudBuildTaskUrl({
          ccloudOrigin: origin,
          templateId: params.templateId,
          taskId: params.latestTaskId
        })
      : buildHistoryUrl

  return {
    templateUrl,
    buildHistoryUrl,
    artifactUrl: fallbackArtifactUrl,
    artifactKind: 'build-log',
    artifactLabel: '构建记录'
  }
}

/**
 * Builds the verified CCloud build-task deep-link that auto-opens `ShortcutTaskModal`
 * and highlights the exact `taskId` (`BuildTemplate/index.tsx` + `ShortcutTaskModal/Modal.tsx`).
 */
export function buildCCloudBuildTaskUrl(params: {
  templateId?: number | null
  taskId: number
  ccloudOrigin?: string | null
}): string | null {
  if (!Number.isInteger(params.taskId) || params.taskId <= 0) return null
  const origin = extractUrlOrigin(params.ccloudOrigin) ?? DEFAULT_CCLOUD_BUILD_ORIGIN
  const url = new URL('/coop/build-template', origin)
  if (params.templateId && Number.isInteger(params.templateId) && params.templateId > 0) {
    url.searchParams.set('templateId', String(params.templateId))
  }
  url.searchParams.set('taskId', String(params.taskId))
  return sanitizeExternalUrl(url.toString())
}

/**
 * Formats a clean pullable Docker image reference (`registry.gz.cvte.cn/<repo>/<name>:<tag>`).
 */
export function buildFullImageRef(params: {
  imageRepo: string | null | undefined
  imageName: string | null | undefined
  imageTag?: string | null | undefined
  registryHost?: string | null | undefined
}): string | null {
  const repo = params.imageRepo?.trim() || ''
  const name = params.imageName?.trim() || ''
  if (!repo || !name) return null
  const host = params.registryHost?.trim() || HARBOR_REGISTRY_HOST
  const tag = params.imageTag?.trim() || ''
  return tag ? `${host}/${repo}/${name}:${tag}` : `${host}/${repo}/${name}`
}

export type NormalizedGitRemote = {
  host: string
  repoPath: string
  webUrl: string
  mergeRequestsUrl: string
  pipelinesUrl: string
}

function cleanRepoPath(rawPath: string): string | null {
  let cleaned = rawPath.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (cleaned.endsWith('.git')) {
    cleaned = cleaned.slice(0, -4)
  }
  cleaned = cleaned.replace(/\/+$/, '')
  if (!cleaned || CONTROL_CHARS_RE.test(cleaned)) return null
  return cleaned
}

/**
 * Normalizes Git remote URLs into HTTPS/HTTP web URLs plus MR & Pipeline shortcuts.
 * Supports:
 * - SCP-style SSH: `git@host:group/repo.git`
 * - SSH URL: `ssh://git@host:2222/group/repo.git`
 * - HTTPS / HTTP URL: `https://host/group/repo(.git)` (strips any embedded userinfo)
 */
export function normalizeGitRemoteUrl(rawRemote: unknown): NormalizedGitRemote | null {
  if (typeof rawRemote !== 'string') return null
  const trimmed = rawRemote.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null

  // 1. SCP-style SSH: git@host:path(.git)
  const scpMatch = SCP_SSH_REMOTE_RE.exec(trimmed)
  if (scpMatch) {
    const host = scpMatch[1]
    const repoPath = cleanRepoPath(scpMatch[2])
    if (!host || !repoPath) return null
    return buildGitLinks('https:', host, host, repoPath)
  }

  // 2. ssh:// URL
  if (/^ssh:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return null
    }
    const host = parsed.hostname
    const repoPath = cleanRepoPath(parsed.pathname)
    if (!host || !repoPath) return null
    // SSH port (e.g. :2222) is not the web port; use hostname directly on https.
    return buildGitLinks('https:', host, host, repoPath)
  }

  // 3. http(s):// URL
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return null
    }
    const host = parsed.hostname
    const hostWithPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
    const repoPath = cleanRepoPath(parsed.pathname)
    if (!host || !repoPath) return null
    return buildGitLinks(parsed.protocol, host, hostWithPort, repoPath)
  }

  return null
}

function buildGitLinks(
  protocol: string,
  host: string,
  hostWithPort: string,
  repoPath: string
): NormalizedGitRemote | null {
  const webUrl = sanitizeExternalUrl(`${protocol}//${hostWithPort}/${repoPath}`)
  const mergeRequestsUrl = webUrl ? sanitizeExternalUrl(`${webUrl}/-/merge_requests`) : null
  const pipelinesUrl = webUrl ? sanitizeExternalUrl(`${webUrl}/-/pipelines`) : null
  if (!webUrl || !mergeRequestsUrl || !pipelinesUrl) return null
  return {
    host,
    repoPath,
    webUrl,
    mergeRequestsUrl,
    pipelinesUrl
  }
}

/**
 * Checks whether a remote URL is a standard SCP-style SSH remote like
 * `git@gitlab.gz.cvte.cn:<path>.git` required by `ccloud-cli config init`.
 */
export function isStandardScpSshRemote(rawRemote: unknown): boolean {
  if (typeof rawRemote !== 'string') return false
  return STRICT_SCP_SSH_REMOTE_RE.test(rawRemote.trim())
}

export function buildSuggestedCcloudRemoteCommand(host: string, repoPath: string): string {
  const cleanHost = host.trim()
  const cleanPath = cleanRepoPath(repoPath) ?? repoPath.trim()
  return `git remote add ccloud git@${cleanHost}:${cleanPath}.git`
}

const PRO_ENV_EXACT = new Set(['pro', 'prod', 'production'])
const PRO_ENV_PREFIX_RE = /^(?:pro|prod|production)(?:[-_.\s]|$)/i
const CREATE_INDEX_RE = /\bcreate\s+(?:unique\s+|fulltext\s+|spatial\s+)?index\b/i
const DB_CHANGE_ELIGIBLE_ENGINES = new Set<DatabaseEngine>(['MySQL', 'Oceanbase', 'PolarDB'])
const DB_STUDIO_ELIGIBLE_ENGINES = new Set<DatabaseEngine>([
  'MySQL',
  'PolarDB',
  'Oceanbase',
  'EdgeMySQL',
  'PostgreSQL'
])
const INTERNAL_CCLOUD_HOSTS = new Set(['ccloud.gz.cvte.cn'])
const DEFAULT_CCLOUD_PROD_ORIGIN = 'http://ccloud.cvte.com'

/**
 * Strict PRO environment guard shared between UI and worker.
 * Treats `envCategory === 'prod'` or any `pro`/`prod`/`production` envType/envName/displayName as PRO.
 */
export function isProEnvironment(app: {
  envCategory?: EnvCategory | null
  envType?: string | null
  envName?: string | null
  displayName?: string | null
}): boolean {
  if (app.envCategory === 'prod') return true
  for (const candidate of [app.envType, app.envName, app.displayName]) {
    const clean = candidate?.trim().toLowerCase() ?? ''
    if (!clean) continue
    if (PRO_ENV_EXACT.has(clean) || PRO_ENV_PREFIX_RE.test(clean)) {
      return true
    }
  }
  return false
}

/**
 * Checks whether an app belongs to the internal cloud (e.g. cluster 50 / ccloud.gz.cvte.cn)
 * where `local-debug-config` is supported for non-PRO environments.
 */
export function isInternalCloudApp(
  app: Pick<CCloudApp, 'clusterId' | 'envCategory' | 'envType' | 'envName' | 'displayName' | 'appUrl'>
): boolean {
  if (isProEnvironment(app)) return false
  if (app.appUrl) {
    try {
      const host = new URL(app.appUrl).hostname.toLowerCase()
      return INTERNAL_CCLOUD_HOSTS.has(host)
    } catch {
      return false
    }
  }
  return app.clusterId === 50
}

/**
 * Eligible for `pipeline sql-audit` & `pipeline database-change`:
 * ONLY MySQL, Oceanbase, PolarDB with valid positive clusterId and resourceId.
 * Strictly excludes EdgeMySQL, Redis, PostgreSQL, RocketMQ.
 */
export function isEligibleDatabaseChangeRow(
  db: Pick<AppDatabaseInfo, 'engine' | 'clusterId' | 'resourceId'>
): boolean {
  return (
    DB_CHANGE_ELIGIBLE_ENGINES.has(db.engine) &&
    Number.isInteger(db.clusterId) &&
    db.clusterId > 0 &&
    typeof db.resourceId === 'number' &&
    Number.isInteger(db.resourceId) &&
    db.resourceId > 0
  )
}

/**
 * Eligible for DB Studio `.dbstudio` handoff:
 * SQL engines (`MySQL`, `PolarDB`, `Oceanbase`, `EdgeMySQL`, `PostgreSQL`)
 * with valid positive clusterId, resourceId, and non-empty database identity when provided.
 */
export function isEligibleDbStudioRow(
  db: Pick<AppDatabaseInfo, 'engine' | 'clusterId' | 'resourceId'> & { identity?: string }
): boolean {
  if (typeof db.identity === 'string' && !db.identity.trim()) {
    return false
  }
  return (
    DB_STUDIO_ELIGIBLE_ENGINES.has(db.engine) &&
    Number.isInteger(db.clusterId) &&
    db.clusterId > 0 &&
    typeof db.resourceId === 'number' &&
    Number.isInteger(db.resourceId) &&
    db.resourceId > 0
  )
}

/**
 * Detects `CREATE [UNIQUE|FULLTEXT|SPATIAL] INDEX` in SQL text (ignoring line/block comments),
 * which CCloud database-change rejects in favor of `ALTER TABLE ... ADD INDEX`.
 */
export function containsCreateIndexStatement(sql: string): boolean {
  if (!sql) return false
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .replace(/#[^\r\n]*/g, ' ')
  return CREATE_INDEX_RE.test(stripped)
}

/**
 * Builds a validated http(s) URL for an L5 HTTP route from `hostName`, `requestPath`, and `ssl`.
 */
export function buildL5RouteUrl(
  hostName: string | null | undefined,
  requestPath: string | null | undefined,
  ssl = false
): string | null {
  const cleanHost = hostName?.trim() || ''
  if (!cleanHost || /[\s/\\:?&#]/.test(cleanHost) || CONTROL_CHARS_RE.test(cleanHost)) {
    return null
  }
  const rawPath = requestPath?.trim() || '/'
  if (CONTROL_CHARS_RE.test(rawPath)) return null
  const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  const scheme = ssl ? 'https' : 'http'
  return sanitizeExternalUrl(`${scheme}://${cleanHost}${normalizedPath}`)
}

/**
 * Builds a verified CCloud Pipeline detail URL.
 * Prefers server-returned `pipelineUrl` when valid http(s); otherwise uses verified SPA route
 * `${origin}/coop/pipeline/detail/${pipelineId}` derived from `psdcloudId`.
 */
export function buildCCloudPipelineUrl(params: {
  psdcloudId?: number | null
  pipelineId: number
  pipelineUrl?: string | null
  ccloudOrigin?: string | null
  apps?: readonly Pick<CCloudApp, 'clusterId' | 'appUrl'>[]
}): string | null {
  const explicit = sanitizeExternalUrl(params.pipelineUrl)
  if (explicit) return explicit

  if (!Number.isInteger(params.pipelineId) || params.pipelineId <= 0) return null

  let origin: string | null = null
  if (params.psdcloudId && params.apps) {
    const matched = params.apps.find((a) => a.clusterId === params.psdcloudId && a.appUrl)
    if (matched?.appUrl) {
      origin = extractUrlOrigin(matched.appUrl)
    }
  }
  if (!origin) {
    if (params.psdcloudId === 50) {
      origin = DEFAULT_CCLOUD_BUILD_ORIGIN
    } else if (params.psdcloudId && params.psdcloudId > 0) {
      origin = extractUrlOrigin(params.ccloudOrigin) ?? DEFAULT_CCLOUD_PROD_ORIGIN
    } else {
      origin = extractUrlOrigin(params.ccloudOrigin) ?? DEFAULT_CCLOUD_BUILD_ORIGIN
    }
  }

  return sanitizeExternalUrl(`${origin}/coop/pipeline/detail/${params.pipelineId}`)
}

/**
 * Sanitizes a single filename component for `.dbstudio` handoff files (no traversal, no control chars).
 */
export function sanitizeDbStudioFileSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.{2,}/g, '-')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

/**
 * Builds the deterministic `.dbstudio` handoff filename:
 * `<sanitized-db>-<env>-r<resourceId>.dbstudio`
 */
export function buildDbStudioFileName(database: string, env: string, resourceId: number): string {
  const dbPart = sanitizeDbStudioFileSegment(database, 'db')
  const envPart = sanitizeDbStudioFileSegment(env, 'env')
  return `${dbPart}-${envPart}-r${resourceId}.dbstudio`
}

// URL safety validation, relative URL resolution, Git remote normalization,
// Apollo portal URL synthesis, and verified CCloud FastQuery URL builder.
import type { DatabaseEngine, DatabaseLinkKind } from './protocol.ts'

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/
const SCP_SSH_REMOTE_RE = /^git@([a-zA-Z0-9.-]+):([^/\s][^:\s]*)$/
const STRICT_SCP_SSH_REMOTE_RE = /^git@([a-zA-Z0-9.-]+):([^/\s][^:\s]*\.git)$/
export const SAFE_APOLLO_APP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

/**
 * SQL engines supported by CCloud `/coop/fast-query` URL query-parameter auto-selection
 * (verified against CCloud FastQuery SPA `componentDidMount`).
 */
export const FAST_QUERY_SQL_ENGINES: ReadonlySet<DatabaseEngine> = new Set<DatabaseEngine>([
  'MySQL',
  'PolarDB',
  'Oceanbase',
  'EdgeMySQL',
  'PostgreSQL'
])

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

export type BuiltDatabaseLink = {
  /** Convenience primary URL (same as `fastQueryUrl` when exact, else `consoleUrl`). */
  url: string | null
  /** Strictly the verified exact SQL `/coop/fast-query?...` deep-link, or null when unavailable. */
  fastQueryUrl: string | null
  /** Real CCloud console URL (exact FastQuery, team Resource Manage for Redis, or FastQuery home). */
  consoleUrl: string | null
  exactDeepLink: boolean
  linkKind: DatabaseLinkKind
}

/**
 * Builds verified CCloud database/cache console links on the same origin as `appUrl`.
 *
 * Verified directly against CCloud prod (`ccloud.cvte.com`) and UAT (`ccloud.gz.cvte.cn`)
 * `FastQuery/index.tsx` (`componentDidMount`) and `ResourceManage/index.tsx`:
 * - SQL engines (`MySQL`, `PolarDB`, `Oceanbase`, `EdgeMySQL`, `PostgreSQL`) with valid
 *   `clusterId`, `teamId`, `instanceId`, and `identity`:
 *   `${origin}/coop/fast-query?clusterId=<clusterId>&teamId=<teamId>&resourceType=<SQLType>&instanceId=<instanceId>&identity=<dbName>`
 *   (`exactDeepLink: true`, `linkKind: 'fast-query'`).
 * - `Redis`: CCloud `/coop/fast-query` `componentDidMount` explicitly excludes Redis from URL
 *   query-param auto-selection (passing query params triggers a false permission error toast).
 *   Therefore Redis NEVER receives a generic `/coop/fast-query` link disguised as quick-query;
 *   instead it links honestly to `${origin}/product/resource-manage?tid=<teamId>`
 *   (`exactDeepLink: false`, `linkKind: 'resource-manage'`) when `teamId` is known.
 * - SQL resources lacking `instanceId`/`teamId` (e.g. APM-only discoveries not in `.ccloud.yml`):
 *   omits deep-link query params and returns `${origin}/coop/fast-query` as `consoleUrl`
 *   (`fastQueryUrl: null`, `exactDeepLink: false`, `linkKind: 'fast-query-home'`).
 */
export function buildCCloudFastQueryUrl(params: {
  appUrl: string | null | undefined
  clusterId: number
  teamId: string | null | undefined
  engine: DatabaseEngine
  instanceId: number | null | undefined
  identity: string | null | undefined
}): BuiltDatabaseLink {
  const safeAppUrl = sanitizeExternalUrl(params.appUrl)
  if (!safeAppUrl) {
    return {
      url: null,
      fastQueryUrl: null,
      consoleUrl: null,
      exactDeepLink: false,
      linkKind: 'none'
    }
  }

  let origin: string
  try {
    origin = new URL(safeAppUrl).origin
  } catch {
    return {
      url: null,
      fastQueryUrl: null,
      consoleUrl: null,
      exactDeepLink: false,
      linkKind: 'none'
    }
  }

  const cleanTeamId = params.teamId?.trim() || ''
  const cleanIdentity = params.identity?.trim() || ''
  const hasValidInstance =
    typeof params.instanceId === 'number' &&
    Number.isInteger(params.instanceId) &&
    params.instanceId > 0
  const hasValidCluster = Number.isInteger(params.clusterId) && params.clusterId > 0

  if (params.engine === 'Redis') {
    if (!cleanTeamId) {
      return {
        url: null,
        fastQueryUrl: null,
        consoleUrl: null,
        exactDeepLink: false,
        linkKind: 'none'
      }
    }
    const rmUrl = new URL('/product/resource-manage', origin)
    rmUrl.searchParams.set('tid', cleanTeamId)
    const safeRmUrl = sanitizeExternalUrl(rmUrl.toString())
    return {
      url: safeRmUrl,
      fastQueryUrl: null,
      consoleUrl: safeRmUrl,
      exactDeepLink: false,
      linkKind: safeRmUrl ? 'resource-manage' : 'none'
    }
  }

  const baseUrl = new URL('/coop/fast-query', origin)
  if (
    FAST_QUERY_SQL_ENGINES.has(params.engine) &&
    hasValidCluster &&
    hasValidInstance &&
    cleanTeamId &&
    cleanIdentity
  ) {
    baseUrl.searchParams.set('clusterId', String(params.clusterId))
    baseUrl.searchParams.set('teamId', cleanTeamId)
    baseUrl.searchParams.set('resourceType', params.engine)
    baseUrl.searchParams.set('instanceId', String(params.instanceId))
    baseUrl.searchParams.set('identity', cleanIdentity)
    const exactUrl = sanitizeExternalUrl(baseUrl.toString())
    return {
      url: exactUrl,
      fastQueryUrl: exactUrl,
      consoleUrl: exactUrl,
      exactDeepLink: Boolean(exactUrl),
      linkKind: exactUrl ? 'fast-query' : 'none'
    }
  }

  const fallbackHome = sanitizeExternalUrl(baseUrl.toString())
  return {
    url: fallbackHome,
    fastQueryUrl: null,
    consoleUrl: fallbackHome,
    exactDeepLink: false,
    linkKind: fallbackHome ? 'fast-query-home' : 'none'
  }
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

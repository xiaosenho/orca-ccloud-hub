// URL safety validation, relative URL resolution, and Git remote normalization.

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/
const SCP_SSH_REMOTE_RE = /^git@([a-zA-Z0-9.-]+):([^/\s][^:\s]*)$/
const STRICT_SCP_SSH_REMOTE_RE = /^git@([a-zA-Z0-9.-]+):([^/\s][^:\s]*\.git)$/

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

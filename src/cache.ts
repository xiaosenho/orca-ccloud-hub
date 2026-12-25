// Two-level TTL cache (memory + orca.storage) for sanitized AppComprehensiveSummary items.
// Strictly allowlists non-secret fields; never persists envConfigList, tokens, or DB credentials.
import type { JsonValue, StorageApi } from 'orca/host'
import { normalizeDatabaseEngine } from './ccloud-yml.ts'
import type {
  ApolloIdSource,
  AppComprehensiveSummary,
  AppDatabaseInfo,
  DatabaseLinkKind
} from './protocol.ts'
import { sanitizeApolloAppId, sanitizeExternalUrl } from './url.ts'

export const DEFAULT_DETAILS_TTL_MS = 20 * 60 * 1000 // 20 minutes
export const DETAILS_STORAGE_KEY = 'ccloud-hub:comprehensive-v3'
const CACHE_SCHEMA_VERSION = 3
const MAX_CACHED_ENTRIES = 120

export function appDetailKey(clusterId: number, appId: string): string {
  return `${clusterId}:${appId}`
}

type StoredEnvelope = {
  v: 3
  entries: Record<string, AppComprehensiveSummary>
}

function sanitizeStoredDatabase(raw: unknown): AppDatabaseInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const engine = typeof r.engine === 'string' ? normalizeDatabaseEngine(r.engine) : null
  const identity = typeof r.identity === 'string' ? r.identity.trim() : ''
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : identity
  if (!engine || !identity || typeof r.clusterId !== 'number') return null

  const host =
    typeof r.host === 'string' && r.host.trim() && !/[\s/\\:?&#]/.test(r.host.trim())
      ? r.host.trim()
      : null
  const instanceId =
    typeof r.instanceId === 'number' && Number.isInteger(r.instanceId) && r.instanceId > 0
      ? r.instanceId
      : null
  const resourceId =
    typeof r.resourceId === 'number' && Number.isInteger(r.resourceId) && r.resourceId > 0
      ? r.resourceId
      : null
  const source =
    r.source === 'config' || r.source === 'apm' || r.source === 'both' ? r.source : 'config'
  const fastQueryUrl = sanitizeExternalUrl(r.fastQueryUrl)
  const consoleUrl = sanitizeExternalUrl(r.consoleUrl) ?? fastQueryUrl
  const exactDeepLink = Boolean(fastQueryUrl && r.exactDeepLink === true)
  const linkKind: DatabaseLinkKind =
    r.linkKind === 'fast-query' ||
    r.linkKind === 'resource-manage' ||
    r.linkKind === 'fast-query-home' ||
    r.linkKind === 'none'
      ? r.linkKind
      : exactDeepLink
        ? 'fast-query'
        : consoleUrl
          ? engine === 'Redis'
            ? 'resource-manage'
            : 'fast-query-home'
          : 'none'

  return {
    engine,
    name,
    identity,
    host,
    clusterId: r.clusterId,
    instanceId,
    resourceId,
    fastQueryUrl: exactDeepLink ? fastQueryUrl : null,
    consoleUrl,
    linkKind,
    exactDeepLink,
    source
  }
}

function sanitizeApolloSource(raw: unknown): ApolloIdSource | null {
  if (raw === 'env' || raw === 'local' || raw === 'ccloud') return raw
  return null
}

function sanitizeStoredSummary(raw: unknown): AppComprehensiveSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.appId !== 'string' ||
    typeof r.clusterId !== 'number' ||
    typeof r.fetchedAt !== 'number'
  ) {
    return null
  }

  const rawDbs = Array.isArray(r.databases) ? r.databases : []
  const databases: AppDatabaseInfo[] = []
  for (const item of rawDbs) {
    const cleanDb = sanitizeStoredDatabase(item)
    if (cleanDb) databases.push(cleanDb)
  }

  return {
    appId: r.appId,
    clusterId: r.clusterId,
    namespace: typeof r.namespace === 'string' && r.namespace.trim() ? r.namespace.trim() : null,
    clusterName:
      typeof r.clusterName === 'string' && r.clusterName.trim() ? r.clusterName.trim() : null,
    appType: typeof r.appType === 'string' && r.appType.trim() ? r.appType.trim() : null,
    apolloAppId: sanitizeApolloAppId(r.apolloAppId),
    apolloSource: sanitizeApolloSource(r.apolloSource),
    apolloUrl: sanitizeExternalUrl(r.apolloUrl),
    logSystemUrl: sanitizeExternalUrl(r.logSystemUrl),
    apmUrl: sanitizeExternalUrl(r.apmUrl),
    containerMonitorUrl: sanitizeExternalUrl(r.containerMonitorUrl),
    grafanaContainerMonitorUrl: sanitizeExternalUrl(r.grafanaContainerMonitorUrl),
    nginxAccessLogUrl: sanitizeExternalUrl(r.nginxAccessLogUrl),
    databases,
    fetchedAt: r.fetchedAt,
    fromCache: true,
    error: null
  }
}

export class ComprehensiveDetailsCache {
  private readonly memory = new Map<string, AppComprehensiveSummary>()
  private hydrated = false
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly storage: StorageApi

  constructor(storage: StorageApi, options?: { ttlMs?: number; now?: () => number }) {
    this.storage = storage
    this.ttlMs = options?.ttlMs ?? DEFAULT_DETAILS_TTL_MS
    this.now = options?.now ?? Date.now
  }

  async hydrate(): Promise<void> {
    if (this.hydrated) return
    this.hydrated = true
    try {
      const raw = await this.storage.get(DETAILS_STORAGE_KEY)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
      const env = raw as Partial<StoredEnvelope>
      if (env.v !== CACHE_SCHEMA_VERSION || !env.entries || typeof env.entries !== 'object') return

      const currentTime = this.now()
      for (const [key, item] of Object.entries(env.entries)) {
        const clean = sanitizeStoredSummary(item)
        if (!clean) continue
        if (currentTime - clean.fetchedAt <= this.ttlMs) {
          this.memory.set(key, clean)
        }
      }
    } catch {
      // Ignore corrupt/unavailable storage and proceed with empty cache.
    }
  }

  getValid(clusterId: number, appId: string): AppComprehensiveSummary | null {
    const key = appDetailKey(clusterId, appId)
    const entry = this.memory.get(key)
    if (!entry) return null
    if (this.now() - entry.fetchedAt > this.ttlMs) {
      this.memory.delete(key)
      return null
    }
    return { ...entry, databases: entry.databases.map((d) => ({ ...d })), fromCache: true }
  }

  set(summary: AppComprehensiveSummary): void {
    // Only cache successful, error-free summaries.
    if (summary.error) return
    const key = appDetailKey(summary.clusterId, summary.appId)
    const clean = sanitizeStoredSummary({ ...summary, fromCache: false })
    if (!clean) return
    this.memory.set(key, { ...clean, fromCache: false })
    this.prune()
  }

  async persist(): Promise<void> {
    this.prune()
    const entries: Record<string, AppComprehensiveSummary> = {}
    for (const [key, value] of this.memory.entries()) {
      entries[key] = { ...value, fromCache: true }
    }
    const payload: StoredEnvelope = { v: CACHE_SCHEMA_VERSION, entries }
    try {
      await this.storage.set(DETAILS_STORAGE_KEY, payload as unknown as JsonValue)
    } catch {
      // Storage persistence is best-effort; memory cache stays intact.
    }
  }

  private prune(): void {
    const currentTime = this.now()
    for (const [key, entry] of this.memory.entries()) {
      if (currentTime - entry.fetchedAt > this.ttlMs) {
        this.memory.delete(key)
      }
    }
    if (this.memory.size <= MAX_CACHED_ENTRIES) return
    const sorted = [...this.memory.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)
    const excess = this.memory.size - MAX_CACHED_ENTRIES
    for (let i = 0; i < excess; i++) {
      this.memory.delete(sorted[i][0])
    }
  }
}

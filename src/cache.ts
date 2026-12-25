// Two-level TTL caches (memory + orca.storage) for sanitized AppComprehensiveSummary
// and BuildTemplateDetailSummary items.
// Strictly allowlists non-secret fields; never persists envConfigList, buildCommand, tokens, or credentials.
import type { JsonValue, StorageApi } from 'orca/host'
import { normalizeDatabaseEngine, parseValidPort } from './ccloud-yml.ts'
import type {
  ApolloIdSource,
  AppComprehensiveSummary,
  AppDatabaseInfo,
  BuildArtifactKind,
  BuildImageArtifact,
  BuildTaskPhase,
  BuildTaskSummary,
  BuildTemplateDetailSummary
} from './protocol.ts'
import { buildFullImageRef, sanitizeApolloAppId, sanitizeExternalUrl } from './url.ts'

export const DEFAULT_DETAILS_TTL_MS = 20 * 60 * 1000 // 20 minutes
export const DETAILS_STORAGE_KEY = 'ccloud-hub:comprehensive-v4'
const CACHE_SCHEMA_VERSION = 4
const MAX_CACHED_ENTRIES = 120

export const DEFAULT_BUILD_TEMPLATES_TTL_MS = 10 * 60 * 1000 // 10 minutes
export const BUILD_TEMPLATES_STORAGE_KEY = 'ccloud-hub:build-templates-v1'
const TEMPLATE_CACHE_SCHEMA_VERSION = 1
const MAX_CACHED_TEMPLATES = 80

export function appDetailKey(clusterId: number, appId: string): string {
  return `${clusterId}:${appId}`
}

export function buildTemplateKey(templateId: number): string {
  return String(templateId)
}

type StoredEnvelope = {
  v: 4
  entries: Record<string, AppComprehensiveSummary>
}

type StoredTemplatesEnvelope = {
  v: 1
  entries: Record<string, BuildTemplateDetailSummary>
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
  const port = parseValidPort(r.port)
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

  return {
    engine,
    name,
    identity,
    host,
    port,
    clusterId: r.clusterId,
    instanceId,
    resourceId,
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

function sanitizeStoredBuildImage(raw: unknown): BuildImageArtifact | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const imageRepo = typeof r.imageRepo === 'string' && r.imageRepo.trim() ? r.imageRepo.trim() : null
  const imageName = typeof r.imageName === 'string' && r.imageName.trim() ? r.imageName.trim() : null
  const imageTag = typeof r.imageTag === 'string' && r.imageTag.trim() ? r.imageTag.trim() : null
  const imageDigest =
    typeof r.imageDigest === 'string' && r.imageDigest.trim() ? r.imageDigest.trim() : null
  if (!imageRepo && !imageName && !imageTag) return null
  return {
    imageRepo,
    imageName,
    imageTag,
    imageDigest,
    fullImageRef: buildFullImageRef({ imageRepo, imageName, imageTag })
  }
}

function sanitizeStoredPhase(raw: unknown): BuildTaskPhase {
  if (
    raw === 'running' ||
    raw === 'succeeded' ||
    raw === 'failed' ||
    raw === 'cancelled' ||
    raw === 'unknown'
  ) {
    return raw
  }
  return 'unknown'
}

function sanitizeStoredBuildTask(raw: unknown): BuildTaskSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.taskId !== 'number' || !Number.isInteger(r.taskId) || r.taskId <= 0) return null
  return {
    taskId: r.taskId,
    templateId:
      typeof r.templateId === 'number' && Number.isInteger(r.templateId) && r.templateId > 0
        ? r.templateId
        : null,
    appId: typeof r.appId === 'string' && r.appId.trim() ? r.appId.trim() : null,
    branch: typeof r.branch === 'string' && r.branch.trim() ? r.branch.trim() : null,
    state: typeof r.state === 'number' && Number.isFinite(r.state) ? r.state : null,
    stateDesc: typeof r.stateDesc === 'string' && r.stateDesc.trim() ? r.stateDesc.trim() : '未知',
    phase: sanitizeStoredPhase(r.phase),
    terminal: Boolean(r.terminal),
    triggerTime:
      typeof r.triggerTime === 'number' && Number.isFinite(r.triggerTime) ? r.triggerTime : null,
    caller: typeof r.caller === 'string' && r.caller.trim() ? r.caller.trim() : null,
    image: sanitizeStoredBuildImage(r.image),
    error: typeof r.error === 'string' && r.error.trim() ? r.error.trim().slice(0, 220) : null,
    taskUrl: sanitizeExternalUrl(r.taskUrl),
    artifactUrl: sanitizeExternalUrl(r.artifactUrl)
  }
}

function sanitizeArtifactKind(raw: unknown): BuildArtifactKind {
  if (raw === 'image' || raw === 'npm' || raw === 'build-log') return raw
  return 'build-log'
}

function sanitizeStoredTemplateDetail(raw: unknown): BuildTemplateDetailSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.templateId !== 'number' ||
    !Number.isInteger(r.templateId) ||
    r.templateId <= 0 ||
    typeof r.name !== 'string' ||
    !r.name.trim() ||
    typeof r.fetchedAt !== 'number'
  ) {
    return null
  }

  return {
    templateId: r.templateId,
    teamId: typeof r.teamId === 'string' && r.teamId.trim() ? r.teamId.trim() : null,
    name: r.name.trim(),
    gitlabUrl: typeof r.gitlabUrl === 'string' && r.gitlabUrl.trim() ? r.gitlabUrl.trim() : null,
    buildName: typeof r.buildName === 'string' && r.buildName.trim() ? r.buildName.trim() : null,
    taskCode: typeof r.taskCode === 'string' && r.taskCode.trim() ? r.taskCode.trim() : null,
    branch: typeof r.branch === 'string' && r.branch.trim() ? r.branch.trim() : null,
    imageRepo: typeof r.imageRepo === 'string' && r.imageRepo.trim() ? r.imageRepo.trim() : null,
    imageName: typeof r.imageName === 'string' && r.imageName.trim() ? r.imageName.trim() : null,
    enableIncrementalBuild: Boolean(r.enableIncrementalBuild),
    templateUrl: sanitizeExternalUrl(r.templateUrl),
    buildHistoryUrl: sanitizeExternalUrl(r.buildHistoryUrl),
    artifactUrl: sanitizeExternalUrl(r.artifactUrl),
    artifactKind: sanitizeArtifactKind(r.artifactKind),
    artifactLabel:
      typeof r.artifactLabel === 'string' && r.artifactLabel.trim()
        ? r.artifactLabel.trim()
        : '构建记录',
    matchedAppId:
      typeof r.matchedAppId === 'string' && r.matchedAppId.trim() ? r.matchedAppId.trim() : null,
    matchedAppName:
      typeof r.matchedAppName === 'string' && r.matchedAppName.trim()
        ? r.matchedAppName.trim()
        : null,
    latestBuild: sanitizeStoredBuildTask(r.latestBuild),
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
      // Storage persistence is best-effort.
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

export class BuildTemplatesCache {
  private readonly memory = new Map<string, BuildTemplateDetailSummary>()
  private hydrated = false
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly storage: StorageApi

  constructor(storage: StorageApi, options?: { ttlMs?: number; now?: () => number }) {
    this.storage = storage
    this.ttlMs = options?.ttlMs ?? DEFAULT_BUILD_TEMPLATES_TTL_MS
    this.now = options?.now ?? Date.now
  }

  async hydrate(): Promise<void> {
    if (this.hydrated) return
    this.hydrated = true
    try {
      const raw = await this.storage.get(BUILD_TEMPLATES_STORAGE_KEY)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
      const env = raw as Partial<StoredTemplatesEnvelope>
      if (
        env.v !== TEMPLATE_CACHE_SCHEMA_VERSION ||
        !env.entries ||
        typeof env.entries !== 'object'
      ) {
        return
      }
      const currentTime = this.now()
      for (const [key, item] of Object.entries(env.entries)) {
        const clean = sanitizeStoredTemplateDetail(item)
        if (!clean) continue
        if (currentTime - clean.fetchedAt <= this.ttlMs) {
          this.memory.set(key, clean)
        }
      }
    } catch {
      // Ignore corrupt/unavailable storage.
    }
  }

  getValid(templateId: number): BuildTemplateDetailSummary | null {
    const key = buildTemplateKey(templateId)
    const entry = this.memory.get(key)
    if (!entry) return null
    if (this.now() - entry.fetchedAt > this.ttlMs) {
      this.memory.delete(key)
      return null
    }
    return {
      ...entry,
      latestBuild: entry.latestBuild ? { ...entry.latestBuild } : null,
      fromCache: true
    }
  }

  set(detail: BuildTemplateDetailSummary): void {
    if (detail.error) return
    const key = buildTemplateKey(detail.templateId)
    const clean = sanitizeStoredTemplateDetail({ ...detail, fromCache: false })
    if (!clean) return
    this.memory.set(key, { ...clean, fromCache: false })
    this.prune()
  }

  async persist(): Promise<void> {
    this.prune()
    const entries: Record<string, BuildTemplateDetailSummary> = {}
    for (const [key, value] of this.memory.entries()) {
      entries[key] = { ...value, fromCache: true }
    }
    const payload: StoredTemplatesEnvelope = { v: TEMPLATE_CACHE_SCHEMA_VERSION, entries }
    try {
      await this.storage.set(BUILD_TEMPLATES_STORAGE_KEY, payload as unknown as JsonValue)
    } catch {
      // Best-effort persistence.
    }
  }

  private prune(): void {
    const currentTime = this.now()
    for (const [key, entry] of this.memory.entries()) {
      if (currentTime - entry.fetchedAt > this.ttlMs) {
        this.memory.delete(key)
      }
    }
    if (this.memory.size <= MAX_CACHED_TEMPLATES) return
    const sorted = [...this.memory.entries()].sort((a, b) => a[1].fetchedAt - b[1].fetchedAt)
    const excess = this.memory.size - MAX_CACHED_TEMPLATES
    for (let i = 0; i < excess; i++) {
      this.memory.delete(sorted[i][0])
    }
  }
}

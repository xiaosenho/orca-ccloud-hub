// CCloud Hub trusted worker:
// - Aggregates local Orca projects/workspaces (repo-name-only primary title)
// - Pure local fs reads for .git/config, .git/HEAD, .ccloud.yml (apps + buildTemplates + resources),
//   and local Apollo app.id (0 CLI spawns, 0 disk writes on switch)
// - On-demand async ccloud-cli app comprehensive + observe dependencies (bounded concurrency,
//   timeout, cancellation & TTL allowlisted cache)
// - On-demand async build-template detail/history/search + one-click build trigger/status/log/cancel
// - On-demand runtime health, non-PRO deploy, internal-cloud local debug routing, L5/L4 routes,
//   active release pipelines, SQL audit + database-change pipeline, and DB Studio `.dbstudio` handoff
// - Explicit user-triggered `ccloud-cli config init` & environment detection
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  resolveLocalApolloAppId,
  scanLocalApolloConfig,
  type LocalApolloScanResult
} from './apollo-local.ts'
import {
  appDetailKey,
  BuildTemplatesCache,
  buildTemplateKey,
  ComprehensiveDetailsCache,
  DEFAULT_BUILD_TEMPLATES_TTL_MS,
  DEFAULT_DETAILS_TTL_MS,
  LocalBuildHistoryStore
} from './cache.ts'
import {
  DEFAULT_BUILD_ACTION_TIMEOUT_MS,
  DEFAULT_BUILD_DETAIL_TIMEOUT_MS,
  DEFAULT_COMPREHENSIVE_TIMEOUT_MS,
  DEFAULT_CONCURRENCY,
  DEFAULT_DEPENDENCIES_TIMEOUT_MS,
  defaultExecFileRunner,
  fetchAppComprehensive,
  fetchAppDependencies,
  fetchBuildHistoryLatest,
  fetchBuildLog,
  fetchBuildStatus,
  fetchBuildTemplateDetail,
  findCCloudCliBinary,
  isPositiveIntId,
  mergeAppDatabases,
  parseBuildLogArtifacts,
  probeCCloudCliEnvironment,
  reconcileProjectDatabases,
  runCancelBuild,
  runCCloudConfigInit,
  runTriggerBuild,
  runWithConcurrency,
  searchBuildTemplatesCli,
  type BinaryResolver,
  type ExecFileRunner
} from './ccloud-cli.ts'
import {
  DEFAULT_DB_CHANGE_TIMEOUT_MS,
  DEFAULT_DEPLOY_TIMEOUT_MS,
  DEFAULT_IMAGE_PUSH_TIMEOUT_MS,
  DEFAULT_LOCAL_DEBUG_TIMEOUT_MS,
  DEFAULT_PIPELINE_TIMEOUT_MS,
  DEFAULT_ROUTES_TIMEOUT_MS,
  DEFAULT_RUNTIME_TIMEOUT_MS,
  detectLocalLanIpv4,
  fetchAppRoutes,
  fetchAppRuntimeHealth,
  fetchCanaryStatus,
  fetchImagePushParameter,
  fetchLocalDebugConfig,
  fetchPipelineSearch,
  fetchPipelineSummary,
  runAddLocalDebugConfig,
  runAppDeploy,
  runControlCanary,
  runCreateAppVersion,
  runDeleteAppVersion,
  runDisableLocalDebugConfig,
  runPipelineDatabaseChange,
  runPipelineSqlAudit,
  runPushAppImage,
  runSetAppTraffic,
  runStartCanary,
  SAFE_IMAGE_TAG_RE
} from './ccloud-ops.ts'
import {
  CCloudYamlCache,
  computeImagePushTargetClusters,
  getNonProCandidateAppsForBuildTemplate,
  matchYamlResourcesForApp,
  type CCloudYamlResource
} from './ccloud-yml.ts'
import { defaultClipboardWriter, type ClipboardWriter } from './clipboard.ts'
import { checkLocalGitBuildHint, readLocalGitBranches, readLocalGitInfo } from './git.ts'
import {
  fetchLocalProjectCatalog,
  validateAllowedProjectPath,
  type LocalProjectCatalog,
  type RealpathFn
} from './projects.ts'
import type {
  AppComprehensiveSummary,
  AppRoutesSummary,
  AppRuntimeHealth,
  BuildTaskSummary,
  BuildTemplateDetailSummary,
  CCloudApp,
  CCloudBuildTemplate,
  CliEnvironmentStatus,
  GetAppRuntimeResult,
  ProjectOption,
  ProjectSnapshot,
  PushImageTaskMeta
} from './protocol.ts'
import {
  buildDbStudioFileName,
  DEFAULT_CCLOUD_BUILD_ORIGIN,
  extractUrlOrigin,
  isEligibleDatabaseChangeRow,
  isEligibleDbStudioRow,
  isProEnvironment,
  parseValidPort
} from './url.ts'

export type WorkerDependencies = {
  findBinary?: BinaryResolver
  execFileRunner?: ExecFileRunner
  clipboardWriter?: ClipboardWriter
  realpathFn?: RealpathFn
  networkInterfacesFn?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
  now?: () => number
  detailsTtlMs?: number
  buildTemplatesTtlMs?: number
  runtimeTtlMs?: number
  routesTtlMs?: number
  detailsConcurrency?: number
  comprehensiveTimeoutMs?: number
  dependenciesTimeoutMs?: number
  buildDetailTimeoutMs?: number
  buildActionTimeoutMs?: number
  runtimeTimeoutMs?: number
  deployTimeoutMs?: number
  localDebugTimeoutMs?: number
  routesTimeoutMs?: number
  pipelineTimeoutMs?: number
  dbChangeTimeoutMs?: number
  imagePushTimeoutMs?: number
}

let activeDeactivate: (() => void) | null = null

export function activateWithDeps(orca: OrcaWorkerApi, deps: WorkerDependencies = {}): () => void {
  const findBinary = deps.findBinary ?? (() => findCCloudCliBinary())
  const execFileRunner = deps.execFileRunner ?? defaultExecFileRunner
  const clipboardWriter = deps.clipboardWriter ?? defaultClipboardWriter
  const realpathFn = deps.realpathFn ?? realpath
  const networkInterfacesFn = deps.networkInterfacesFn ?? (() => os.networkInterfaces())
  const now = deps.now ?? Date.now
  const concurrency = deps.detailsConcurrency ?? DEFAULT_CONCURRENCY
  const comprehensiveTimeoutMs = deps.comprehensiveTimeoutMs ?? DEFAULT_COMPREHENSIVE_TIMEOUT_MS
  const dependenciesTimeoutMs = deps.dependenciesTimeoutMs ?? DEFAULT_DEPENDENCIES_TIMEOUT_MS
  const buildDetailTimeoutMs = deps.buildDetailTimeoutMs ?? DEFAULT_BUILD_DETAIL_TIMEOUT_MS
  const buildActionTimeoutMs = deps.buildActionTimeoutMs ?? DEFAULT_BUILD_ACTION_TIMEOUT_MS
  const runtimeTimeoutMs = deps.runtimeTimeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS
  const deployTimeoutMs = deps.deployTimeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS
  const localDebugTimeoutMs = deps.localDebugTimeoutMs ?? DEFAULT_LOCAL_DEBUG_TIMEOUT_MS
  const routesTimeoutMs = deps.routesTimeoutMs ?? DEFAULT_ROUTES_TIMEOUT_MS
  const pipelineTimeoutMs = deps.pipelineTimeoutMs ?? DEFAULT_PIPELINE_TIMEOUT_MS
  const dbChangeTimeoutMs = deps.dbChangeTimeoutMs ?? DEFAULT_DB_CHANGE_TIMEOUT_MS
  const imagePushTimeoutMs = deps.imagePushTimeoutMs ?? DEFAULT_IMAGE_PUSH_TIMEOUT_MS
  const runtimeTtlMs = deps.runtimeTtlMs ?? 60_000
  const routesTtlMs = deps.routesTtlMs ?? 5 * 60_000

  const yamlCache = new CCloudYamlCache()
  const detailsCache = new ComprehensiveDetailsCache(orca.storage, {
    ttlMs: deps.detailsTtlMs ?? DEFAULT_DETAILS_TTL_MS,
    now
  })
  const buildTemplatesCache = new BuildTemplatesCache(orca.storage, {
    ttlMs: deps.buildTemplatesTtlMs ?? DEFAULT_BUILD_TEMPLATES_TTL_MS,
    now
  })
  const localBuildHistory = new LocalBuildHistoryStore(orca.storage)
  const localApolloCache = new Map<string, { scannedAt: number; result: LocalApolloScanResult }>()
  const LOCAL_APOLLO_CACHE_TTL_MS = 60_000
  const runtimeCache = new Map<string, AppRuntimeHealth>()
  const runtimeInFlight = new Map<string, Promise<GetAppRuntimeResult>>()
  const routesCache = new Map<string, AppRoutesSummary>()
  const ENV_ERROR_RETRY_COOLDOWN_MS = 3_000
  const workerAbort = new AbortController()

  let cliStatus: CliEnvironmentStatus | null = null
  let envProbeInFlight: Promise<CliEnvironmentStatus> | null = null
  let activeDetailsAbort: AbortController | null = null
  let activeDetailsToken: string | null = null
  let activeTemplatesAbort: AbortController | null = null
  let activeTemplatesToken: string | null = null
  const activeBuildAborts = new Set<AbortController>()
  let workspaceBroadcastTimer: ReturnType<typeof setTimeout> | null = null
  let lastBroadcastWorkspaceKey: string | null = null

  async function getLocalApolloScan(repoPath: string): Promise<LocalApolloScanResult> {
    const cached = localApolloCache.get(repoPath)
    if (cached && now() - cached.scannedAt <= LOCAL_APOLLO_CACHE_TTL_MS) {
      return cached.result
    }
    const result = await scanLocalApolloConfig(repoPath)
    localApolloCache.set(repoPath, { scannedAt: now(), result })
    return result
  }

  function enrichAppsWithLocalContext(
    apps: readonly CCloudApp[],
    resources: readonly CCloudYamlResource[],
    repoName: string,
    localApolloScan: LocalApolloScanResult
  ): CCloudApp[] {
    return apps.map((app) => {
      const localApolloAppId = resolveLocalApolloAppId(localApolloScan, app.appName)
      const databases = matchYamlResourcesForApp(app, resources, {
        repoName,
        apolloAppId: localApolloAppId
      })
      return {
        ...app,
        databases
      }
    })
  }

  function resolveCCloudBuildOrigin(
    apps: readonly CCloudApp[],
    templates: readonly CCloudBuildTemplate[]
  ): string {
    for (const tpl of templates) {
      const origin = extractUrlOrigin(tpl.templateUrl) ?? extractUrlOrigin(tpl.buildHistoryUrl)
      if (origin) return origin
    }
    const testApp = apps.find((a) => a.envCategory === 'test' && a.appUrl)
    if (testApp?.appUrl) {
      const origin = extractUrlOrigin(testApp.appUrl)
      if (origin) return origin
    }
    const anyApp = apps.find((a) => a.appUrl)
    if (anyApp?.appUrl) {
      const origin = extractUrlOrigin(anyApp.appUrl)
      if (origin) return origin
    }
    return DEFAULT_CCLOUD_BUILD_ORIGIN
  }

  async function ensureEnvStatus(
    force = false,
    _signal?: AbortSignal
  ): Promise<CliEnvironmentStatus> {
    if (!force && cliStatus && cliStatus.state !== 'checking') {
      const staleTransientError =
        cliStatus.state === 'error' && now() - cliStatus.checkedAt >= ENV_ERROR_RETRY_COOLDOWN_MS
      if (!staleTransientError) {
        return cliStatus
      }
    }
    if (!force && envProbeInFlight) {
      return envProbeInFlight
    }
    // Never tie the shared singleton env probe to an individual request's abort signal;
    // a cancelled details batch must never poison `cliStatus` into a cached `'error'` state.
    const probePromise = probeCCloudCliEnvironment({
      findBinary,
      execFileRunner,
      signal: workerAbort.signal,
      now
    }).then((status) => {
      if (status.state !== 'checking' && !workerAbort.signal.aborted) {
        cliStatus = status
        orca.panels.post('hub.envChanged', status)
      }
      return status
    })
    envProbeInFlight = probePromise
    try {
      return await probePromise
    } finally {
      if (envProbeInFlight === probePromise) {
        envProbeInFlight = null
      }
    }
  }

  async function resolveReadyCliPath(signal?: AbortSignal): Promise<{
    cliPath: string | null
    authRequired?: boolean
    error?: string
  }> {
    let env = cliStatus
    if (
      !env ||
      env.state === 'checking' ||
      (env.state === 'error' && now() - env.checkedAt >= ENV_ERROR_RETRY_COOLDOWN_MS)
    ) {
      env = await ensureEnvStatus(false, signal)
    }
    if (env.state === 'missing') {
      return { cliPath: null, error: '未检测到 ccloud-cli，请先完成安装' }
    }
    if (env.state === 'unauthenticated') {
      return {
        cliPath: null,
        authRequired: true,
        error: 'ccloud-cli 尚未登录，请先执行 ccloud-cli auth login'
      }
    }
    if (env.state !== 'ready') {
      return { cliPath: null, error: env.message ?? 'ccloud-cli 环境不可用' }
    }
    if (env.cliPath) {
      return { cliPath: env.cliPath }
    }
    const found = await findBinary()
    if (!found) {
      cliStatus = {
        state: 'missing',
        cliPath: null,
        version: null,
        message: '未找到 ccloud-cli',
        checkedAt: now()
      }
      orca.panels.post('hub.envChanged', cliStatus)
      return { cliPath: null, error: '未找到 ccloud-cli' }
    }
    return { cliPath: found }
  }

  function markUnauthenticated(cliPath: string | null, message: string): void {
    cliStatus = {
      state: 'unauthenticated',
      cliPath,
      version: cliStatus?.version ?? null,
      message,
      checkedAt: now()
    }
    orca.panels.post('hub.envChanged', cliStatus)
  }

  function trackBuildAbort(callerSignal?: AbortSignal): {
    controller: AbortController
    release: () => void
  } {
    const controller = new AbortController()
    activeBuildAborts.add(controller)
    const onCallerAbort = () => controller.abort()
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    return {
      controller,
      release: () => {
        callerSignal?.removeEventListener('abort', onCallerAbort)
        activeBuildAborts.delete(controller)
      }
    }
  }

  async function readProjectCCloud(canonical: string, catalog: LocalProjectCatalog) {
    let parsed = await yamlCache.readProject(canonical)
    const projectOption = catalog.projectByRealPath.get(canonical)
    if (
      parsed.status === 'missing' &&
      projectOption &&
      projectOption.path !== canonical &&
      catalog.allowedRealPaths.has(projectOption.path)
    ) {
      parsed = await yamlCache.readProject(projectOption.path)
    }
    return parsed
  }

  function checkProGuard(params: {
    apps: readonly CCloudApp[]
    appId: string
    clusterId?: number
    envCategory?: 'test' | 'prod'
    envType?: string
    envName?: string
    actionLabel: string
  }): { blocked: boolean; message: string; matchedApp: CCloudApp | null } {
    if (
      isProEnvironment({
        envCategory: params.envCategory,
        envType: params.envType,
        envName: params.envName
      })
    ) {
      return {
        blocked: true,
        message: `安全拦截：生产环境（PRO）禁止${params.actionLabel}`,
        matchedApp: null
      }
    }

    const matchedApp =
      params.apps.find(
        (a) =>
          a.appId === params.appId &&
          (params.clusterId === undefined || a.clusterId === params.clusterId)
      ) ?? null

    if (!matchedApp) {
      return {
        blocked: true,
        message: `安全拦截：未在当前仓库 .ccloud.yml 中核验到非生产应用 ${params.appId}，拒绝${params.actionLabel}`,
        matchedApp: null
      }
    }

    if (isProEnvironment(matchedApp)) {
      return {
        blocked: true,
        message: `安全拦截：生产环境（PRO · ${matchedApp.displayName}）禁止${params.actionLabel}`,
        matchedApp
      }
    }

    return { blocked: false, message: '', matchedApp }
  }

  function pickNewerBuildTask(
    primary: BuildTaskSummary | null,
    secondary: BuildTaskSummary | null
  ): BuildTaskSummary | null {
    if (!primary) return secondary
    if (!secondary) return primary
    if (secondary.taskId > primary.taskId) return secondary
    if (primary.taskId > secondary.taskId) return primary
    return (secondary.triggerTime ?? 0) > (primary.triggerTime ?? 0) ? secondary : primary
  }

  function collectCachedAppImageNames(apps: readonly CCloudApp[]): Map<string, string> {
    const map = new Map<string, string>()
    for (const app of apps) {
      const rt = runtimeCache.get(appDetailKey(app.clusterId, app.appId))
      const imgName = rt?.primaryVersion?.imageName?.trim()
      if (imgName) {
        map.set(app.appId, imgName)
      }
    }
    return map
  }

  async function enrichTaskLogArtifactsIfNeeded(params: {
    cliPath: string
    task: BuildTaskSummary
    taskCode?: string | null
    signal?: AbortSignal
  }): Promise<BuildTaskSummary> {
    const { task } = params
    if (
      task.kind === 'push-image' ||
      task.phase !== 'succeeded' ||
      task.image !== null ||
      task.logArtifacts
    ) {
      return task
    }
    try {
      const logRes = await fetchBuildLog({
        cliPath: params.cliPath,
        taskId: task.taskId,
        position: 0,
        signal: params.signal,
        timeoutMs: buildDetailTimeoutMs,
        execFileRunner
      })
      const content = logRes.ok ? logRes.content : ''
      const logArtifacts = parseBuildLogArtifacts(content, { taskCode: params.taskCode })
      if (!logArtifacts) return task
      return {
        ...task,
        logArtifacts,
        artifactUrl: logArtifacts.downloadUrl ?? task.artifactUrl
      }
    } catch {
      const fallback = parseBuildLogArtifacts('', { taskCode: params.taskCode })
      return fallback ? { ...task, logArtifacts: fallback } : task
    }
  }

  /**
   * Pure local read of a project (0 CLI spawns, 0 disk writes).
   */
  async function buildProjectSnapshot(params: {
    catalog: LocalProjectCatalog
    project: ProjectOption | null
    gitTargetPath: string | null
    ccloudTargetPath: string | null
    mode: 'auto' | 'manual'
    focusedWorkspaceId: string | null
    focusedBranch: string | null
  }): Promise<ProjectSnapshot> {
    await Promise.all([
      detailsCache.hydrate(),
      buildTemplatesCache.hydrate(),
      localBuildHistory.hydrate()
    ])

    if (!params.project || !params.gitTargetPath || !params.ccloudTargetPath) {
      return {
        project: null,
        mode: params.mode,
        focusedWorkspaceId: params.focusedWorkspaceId,
        focusedBranch: params.focusedBranch,
        git: null,
        ccloudStatus: 'missing',
        ccloudError: null,
        apps: [],
        buildTemplates: [],
        details: {},
        templateDetails: {},
        localLatestBuilds: {},
        loadedAt: now()
      }
    }

    const [gitInfo, primaryCCloud, localApolloScan] = await Promise.all([
      readLocalGitInfo(params.gitTargetPath, params.focusedBranch ?? params.project.branch),
      yamlCache.readProject(params.ccloudTargetPath),
      getLocalApolloScan(params.gitTargetPath)
    ])

    let ccloudResult = primaryCCloud
    if (
      primaryCCloud.status === 'missing' &&
      params.project.path !== params.ccloudTargetPath &&
      params.catalog.allowedRealPaths.has(params.project.path)
    ) {
      const parentCCloud = await yamlCache.readProject(params.project.path)
      if (parentCCloud.status !== 'missing') {
        ccloudResult = parentCCloud
      }
    }

    const enrichedApps = enrichAppsWithLocalContext(
      ccloudResult.apps,
      ccloudResult.resources,
      params.project.name || path.basename(params.project.path),
      localApolloScan
    )

    const cachedDetails: Record<string, AppComprehensiveSummary> = {}
    for (const app of enrichedApps) {
      const hit = detailsCache.getValid(app.clusterId, app.appId)
      if (hit) {
        cachedDetails[appDetailKey(app.clusterId, app.appId)] = hit
      }
    }

    // Pure in-memory reconciliation on cached snapshot (0 CLI spawns, 0 disk writes):
    // guarantees idle test/dev/FATONE envs immediately reflect sibling/YAML-bridged DBs on load.
    const reconciledCached = reconcileProjectDatabases({
      apps: enrichedApps,
      detailsByKey: cachedDetails,
      yamlResources: ccloudResult.resources
    })
    for (const [k, updatedSummary] of Object.entries(reconciledCached)) {
      cachedDetails[k] = { ...updatedSummary, fromCache: true }
    }

    const cachedTemplateDetails: Record<string, BuildTemplateDetailSummary> = {}
    const localLatestBuilds: Record<string, BuildTaskSummary> = {}
    for (const tpl of ccloudResult.buildTemplates) {
      const key = buildTemplateKey(tpl.templateId)
      const localLatest = localBuildHistory.get(tpl.templateId)
      if (localLatest) {
        localLatestBuilds[key] = localLatest
      }
      const hit = buildTemplatesCache.getValid(tpl.templateId)
      if (hit) {
        const mergedLatest = pickNewerBuildTask(hit.latestBuild, localLatest)
        cachedTemplateDetails[key] =
          mergedLatest !== hit.latestBuild ? { ...hit, latestBuild: mergedLatest } : hit
      }
    }

    return {
      project: params.project,
      mode: params.mode,
      focusedWorkspaceId: params.focusedWorkspaceId,
      focusedBranch: gitInfo.branch ?? params.focusedBranch ?? params.project.branch,
      git: gitInfo,
      ccloudStatus: ccloudResult.status,
      ccloudError: ccloudResult.error,
      apps: enrichedApps,
      buildTemplates: ccloudResult.buildTemplates,
      details: cachedDetails,
      templateDetails: cachedTemplateDetails,
      localLatestBuilds,
      loadedAt: now()
    }
  }

  function resolveAutoTarget(
    catalog: LocalProjectCatalog,
    focusedWorkspaceId: string | null,
    focusedDisplayName?: string | null
  ): { project: ProjectOption | null; worktreePath: string | null } {
    if (focusedWorkspaceId) {
      const ws = catalog.workspacesById.get(focusedWorkspaceId)
      if (ws) {
        const project =
          (ws.projectId ? catalog.projectById.get(ws.projectId) : undefined) ??
          catalog.projectByRealPath.get(ws.realPath) ??
          null
        return { project, worktreePath: ws.realPath }
      }

      if (focusedWorkspaceId.startsWith('project:')) {
        const pid = focusedWorkspaceId.slice('project:'.length)
        const proj = catalog.projectById.get(pid)
        if (proj) {
          return { project: proj, worktreePath: proj.path }
        }
      }

      const directProj = catalog.projectById.get(focusedWorkspaceId)
      if (directProj) {
        return { project: directProj, worktreePath: directProj.path }
      }
    }

    const cleanDisplay = focusedDisplayName?.trim()
    if (cleanDisplay) {
      for (const ws of catalog.workspacesById.values()) {
        if (ws.name === cleanDisplay || ws.projectName === cleanDisplay) {
          const project =
            (ws.projectId ? catalog.projectById.get(ws.projectId) : undefined) ??
            catalog.projectByRealPath.get(ws.realPath) ??
            null
          if (project) return { project, worktreePath: ws.realPath }
        }
      }
      const projByName = catalog.projects.find((p) => p.name === cleanDisplay)
      if (projByName) {
        return { project: projByName, worktreePath: projByName.path }
      }
    }

    const fallback = catalog.projects[0] ?? null
    return { project: fallback, worktreePath: fallback?.path ?? null }
  }

  const eventDisposables = [
    orca.events.on('workspace.changed', (payload) => {
      const wsId = payload?.context?.workspaceId?.trim() || null
      const branch = payload?.context?.branch?.trim() || null
      const displayName = payload?.context?.displayName?.trim() || null
      const key = `${wsId ?? ''}|${branch ?? ''}|${displayName ?? ''}`
      if (key === lastBroadcastWorkspaceKey) return
      lastBroadcastWorkspaceKey = key

      if (workspaceBroadcastTimer) {
        clearTimeout(workspaceBroadcastTimer)
      }
      workspaceBroadcastTimer = setTimeout(() => {
        workspaceBroadcastTimer = null
        orca.panels.post('hub.workspaceChanged', {
          workspaceId: wsId,
          branch,
          displayName
        })
      }, 80)
      if (typeof workspaceBroadcastTimer.unref === 'function') {
        workspaceBroadcastTimer.unref()
      }
    }),
    orca.events.on('workspace.created', () => {
      orca.panels.post('hub.projectsChanged', { reason: 'created' })
    }),
    orca.events.on('workspace.removed', () => {
      orca.panels.post('hub.projectsChanged', { reason: 'removed' })
    })
  ]

  const disposables = [
    ...eventDisposables,
    orca.panels.handle('hub.listProjects', async () => {
      const { catalog, focusedWorkspaceId, focusedBranch } = await fetchLocalProjectCatalog(
        orca,
        realpathFn
      )
      return {
        projects: catalog.projects,
        focusedWorkspaceId,
        focusedBranch,
        cliStatus
      }
    }),

    orca.panels.handle('hub.checkEnvironment', async (input, ctx) => {
      return await ensureEnvStatus(Boolean(input?.force), ctx.signal)
    }),

    orca.panels.handle('hub.loadProject', async (input) => {
      const { catalog, focusedWorkspaceId, focusedBranch, focusedDisplayName } =
        await fetchLocalProjectCatalog(orca, realpathFn)

      if (input.mode === 'manual') {
        const canonical = await validateAllowedProjectPath(input.path ?? '', catalog, realpathFn)
        const project =
          catalog.projectByRealPath.get(canonical) ??
          catalog.projects.find((p) => p.path === canonical) ??
          null

        return await buildProjectSnapshot({
          catalog,
          project,
          gitTargetPath: canonical,
          ccloudTargetPath: canonical,
          mode: 'manual',
          focusedWorkspaceId,
          focusedBranch
        })
      }

      const effectiveWorkspaceId = input.workspaceId ?? focusedWorkspaceId
      const effectiveBranch = input.branch ?? focusedBranch
      const effectiveDisplayName = input.displayName ?? focusedDisplayName
      const auto = resolveAutoTarget(catalog, effectiveWorkspaceId, effectiveDisplayName)

      return await buildProjectSnapshot({
        catalog,
        project: auto.project,
        gitTargetPath: auto.worktreePath ?? auto.project?.path ?? null,
        ccloudTargetPath: auto.worktreePath ?? auto.project?.path ?? null,
        mode: 'auto',
        focusedWorkspaceId: effectiveWorkspaceId,
        focusedBranch: effectiveBranch
      })
    }),

    orca.panels.handle('hub.loadAppDetails', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      if (activeDetailsAbort) {
        activeDetailsAbort.abort()
      }
      const batchAbort = new AbortController()
      activeDetailsAbort = batchAbort
      activeDetailsToken = input.requestToken

      const onCallerAbort = () => batchAbort.abort()
      ctx.signal.addEventListener('abort', onCallerAbort, { once: true })

      try {
        await detailsCache.hydrate()
        let parsed = await yamlCache.readProject(canonical)
        const projectOption = catalog.projectByRealPath.get(canonical)
        if (
          parsed.status === 'missing' &&
          projectOption &&
          projectOption.path !== canonical &&
          catalog.allowedRealPaths.has(projectOption.path)
        ) {
          parsed = await yamlCache.readProject(projectOption.path)
        }

        const localApolloScan = await getLocalApolloScan(canonical)
        const repoName = projectOption?.name || path.basename(canonical)
        const enrichedApps = enrichAppsWithLocalContext(
          parsed.apps,
          parsed.resources,
          repoName,
          localApolloScan
        )

        const resultDetails: Record<string, AppComprehensiveSummary> = {}
        const toFetch: CCloudApp[] = []
        const okFetchedKeys = new Set<string>()
        const apmFailedKeys = new Set<string>()

        for (const app of enrichedApps) {
          const key = appDetailKey(app.clusterId, app.appId)
          if (!input.forceRefresh) {
            const hit = detailsCache.getValid(app.clusterId, app.appId)
            if (hit) {
              resultDetails[key] = hit
              continue
            }
          }
          toFetch.push(app)
        }

        const applyReconciliation = async (options: {
          broadcast: boolean
          persist: boolean
        }) => {
          const reconciled = reconcileProjectDatabases({
            apps: enrichedApps,
            detailsByKey: resultDetails,
            yamlResources: parsed.resources
          })
          const reconciledEntries = Object.entries(reconciled)
          if (reconciledEntries.length === 0) return false
          for (const [k, updatedSummary] of reconciledEntries) {
            resultDetails[k] = updatedSummary
            if (!updatedSummary.error) {
              detailsCache.set(updatedSummary)
            }
          }
          if (options.persist) {
            await detailsCache.persist()
          }
          if (
            options.broadcast &&
            activeDetailsToken === input.requestToken &&
            !batchAbort.signal.aborted
          ) {
            orca.panels.post(
              'hub.detailsUpdated',
              {
                projectPath: canonical,
                requestToken: input.requestToken,
                details: reconciled
              },
              { panel: ctx.panel.id }
            )
          }
          return true
        }

        if (toFetch.length === 0) {
          await applyReconciliation({ broadcast: true, persist: true })
          return {
            projectPath: canonical,
            requestToken: input.requestToken,
            cancelled: false,
            details: resultDetails,
            cliStatus
          }
        }

        const cliRes = await resolveReadyCliPath(batchAbort.signal)
        if (!cliRes.cliPath) {
          await applyReconciliation({ broadcast: false, persist: false })
          return {
            projectPath: canonical,
            requestToken: input.requestToken,
            cancelled: false,
            details: resultDetails,
            cliStatus
          }
        }
        const activeCliPath = cliRes.cliPath

        let authInvalidated = false
        let dirtyCache = false

        await runWithConcurrency(
          toFetch,
          concurrency,
          async (app) => {
            if (batchAbort.signal.aborted || authInvalidated) return
            const localApolloAppId = resolveLocalApolloAppId(localApolloScan, app.appName)

            const [outcome, depsOutcome] = await Promise.all([
              fetchAppComprehensive({
                cliPath: activeCliPath,
                appId: app.appId,
                clusterId: app.clusterId,
                appUrl: app.appUrl,
                localApolloAppId,
                fallbackClusterName: app.clusterName,
                fallbackDatabases: app.databases,
                signal: batchAbort.signal,
                timeoutMs: comprehensiveTimeoutMs,
                execFileRunner,
                now
              }),
              fetchAppDependencies({
                cliPath: activeCliPath,
                appId: app.appId,
                clusterId: app.clusterId,
                signal: batchAbort.signal,
                timeoutMs: dependenciesTimeoutMs,
                execFileRunner,
                now
              })
            ])

            if (outcome.kind === 'aborted' || batchAbort.signal.aborted) return

            if (outcome.kind === 'auth_required') {
              authInvalidated = true
              batchAbort.abort()
              markUnauthenticated(activeCliPath, outcome.message)
              return
            }

            const refinedConfigDbs =
              outcome.kind === 'ok' && outcome.summary.apolloAppId
                ? matchYamlResourcesForApp(app, parsed.resources, {
                    repoName,
                    apolloAppId: outcome.summary.apolloAppId
                  })
                : app.databases

            const mergedDatabases = mergeAppDatabases({
              app: {
                clusterId: app.clusterId,
                teamId: app.teamId,
                databases: refinedConfigDbs
              },
              yamlResources: parsed.resources,
              apmDatabases: depsOutcome.aborted ? [] : depsOutcome.databases
            })

            const finalSummary: AppComprehensiveSummary = {
              ...outcome.summary,
              databases: mergedDatabases
            }

            const key = appDetailKey(app.clusterId, app.appId)
            resultDetails[key] = finalSummary
            if (!depsOutcome.aborted && !depsOutcome.ok) {
              apmFailedKeys.add(key)
            }
            if (outcome.kind === 'ok') {
              okFetchedKeys.add(key)
            }

            if (activeDetailsToken === input.requestToken && !batchAbort.signal.aborted) {
              orca.panels.post(
                'hub.detailsUpdated',
                {
                  projectPath: canonical,
                  requestToken: input.requestToken,
                  details: { [key]: finalSummary }
                },
                { panel: ctx.panel.id }
              )
            }

            // Incremental reconciliation: as soon as any sibling discovers a DB,
            // immediately populate idle test/dev/FATONE siblings already fetched!
            if (mergedDatabases.length > 0 && !batchAbort.signal.aborted && !authInvalidated) {
              await applyReconciliation({ broadcast: true, persist: false })
            }
          },
          batchAbort.signal
        )

        // Final reconciliation before persisting cache so partial or completed batches
        // never persist unreconciled empty-DB entries when a sibling already resolved DBs.
        const finalReconciled = await applyReconciliation({
          broadcast: !batchAbort.signal.aborted && !authInvalidated,
          persist: false
        })

        for (const key of okFetchedKeys) {
          const summary = resultDetails[key]
          if (!summary || summary.error) continue
          // Avoid poisoning the 20-minute TTL cache with empty DBs caused by a failed/timed-out APM call.
          if (apmFailedKeys.has(key) && summary.databases.length === 0) continue
          detailsCache.set(summary)
          dirtyCache = true
        }

        if (dirtyCache || finalReconciled) {
          await detailsCache.persist()
        }

        const cancelled = batchAbort.signal.aborted && !authInvalidated
        return {
          projectPath: canonical,
          requestToken: input.requestToken,
          cancelled,
          details: resultDetails,
          cliStatus
        }
      } finally {
        ctx.signal.removeEventListener('abort', onCallerAbort)
        if (activeDetailsAbort === batchAbort) {
          activeDetailsAbort = null
        }
      }
    }),

    orca.panels.handle('hub.loadBuildTemplates', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      if (activeTemplatesAbort) {
        activeTemplatesAbort.abort()
      }
      const batchAbort = new AbortController()
      activeTemplatesAbort = batchAbort
      activeTemplatesToken = input.requestToken

      const onCallerAbort = () => batchAbort.abort()
      ctx.signal.addEventListener('abort', onCallerAbort, { once: true })

      try {
        await Promise.all([buildTemplatesCache.hydrate(), localBuildHistory.hydrate()])
        let parsed = await yamlCache.readProject(canonical)
        const projectOption = catalog.projectByRealPath.get(canonical)
        if (
          parsed.status === 'missing' &&
          projectOption &&
          projectOption.path !== canonical &&
          catalog.allowedRealPaths.has(projectOption.path)
        ) {
          parsed = await yamlCache.readProject(projectOption.path)
        }

        const ccloudOrigin = resolveCCloudBuildOrigin(parsed.apps, parsed.buildTemplates)
        const byId = new Map<number, CCloudBuildTemplate>()
        for (const tpl of parsed.buildTemplates) {
          byId.set(tpl.templateId, tpl)
        }
        for (const rawExtraId of input.extraTemplateIds ?? []) {
          if (isPositiveIntId(rawExtraId) && !byId.has(rawExtraId)) {
            byId.set(rawExtraId, {
              templateId: rawExtraId,
              name: `Template #${rawExtraId}`,
              teamId: null,
              teamName: null,
              buildName: null,
              taskCode: null,
              branch: null,
              imageRepo: null,
              imageName: null,
              gitlabUrl: null,
              templateUrl: null,
              buildHistoryUrl: null,
              artifactUrl: null,
              artifactKind: 'build-log',
              artifactLabel: '构建记录',
              matchedAppId: null,
              matchedAppName: null,
              matchedAppUrl: null,
              source: 'search'
            })
          }
        }

        const resultDetails: Record<string, BuildTemplateDetailSummary> = {}
        const toFetch: CCloudBuildTemplate[] = []

        for (const tpl of byId.values()) {
          const key = buildTemplateKey(tpl.templateId)
          if (!input.forceRefresh) {
            const hit = buildTemplatesCache.getValid(tpl.templateId)
            if (hit) {
              const localLatest = localBuildHistory.get(tpl.templateId)
              const mergedLatest = pickNewerBuildTask(hit.latestBuild, localLatest)
              resultDetails[key] =
                mergedLatest !== hit.latestBuild ? { ...hit, latestBuild: mergedLatest } : hit
              continue
            }
          }
          toFetch.push(tpl)
        }

        if (toFetch.length === 0) {
          return {
            projectPath: canonical,
            requestToken: input.requestToken,
            cancelled: false,
            templateDetails: resultDetails,
            cliStatus
          }
        }

        const cliRes = await resolveReadyCliPath(batchAbort.signal)
        if (!cliRes.cliPath) {
          return {
            projectPath: canonical,
            requestToken: input.requestToken,
            cancelled: false,
            templateDetails: resultDetails,
            cliStatus
          }
        }
        const activeCliPath = cliRes.cliPath

        let authInvalidated = false
        let dirtyCache = false
        const appImageNamesByAppId = collectCachedAppImageNames(parsed.apps)

        await runWithConcurrency(
          toFetch,
          concurrency,
          async (tpl) => {
            if (batchAbort.signal.aborted || authInvalidated) return

            const detailOutcome = await fetchBuildTemplateDetail({
              cliPath: activeCliPath,
              templateId: tpl.templateId,
              fallbackName: tpl.name,
              ccloudOrigin,
              editUrl: tpl.templateUrl,
              buildHistoryUrl: tpl.buildHistoryUrl,
              apps: parsed.apps,
              appImageNamesByAppId,
              signal: batchAbort.signal,
              timeoutMs: buildDetailTimeoutMs,
              execFileRunner,
              now
            })

            if (detailOutcome.kind === 'aborted' || batchAbort.signal.aborted) return

            if (detailOutcome.kind === 'auth_required') {
              authInvalidated = true
              batchAbort.abort()
              markUnauthenticated(activeCliPath, detailOutcome.message)
              return
            }

            let detail = detailOutcome.detail

            // Multi-environment `build history` fallback probing:
            // Probe same-service non-PRO candidates in priority order (`fat`/`test` -> `fatone`/`test1` -> `dev`),
            // stopping immediately upon the first candidate with `tasks.length > 0`.
            if (detailOutcome.kind === 'ok' && !batchAbort.signal.aborted) {
              const candidateApps = getNonProCandidateAppsForBuildTemplate(
                {
                  name: detail.name,
                  imageName: detail.imageName,
                  imageRepo: detail.imageRepo,
                  teamId: detail.teamId
                },
                parsed.apps,
                { appImageNamesByAppId }
              )
              const probeAppIds: string[] = candidateApps.map((a) => a.appId)
              const fallbackAppId = detail.matchedAppId ?? tpl.matchedAppId
              if (probeAppIds.length === 0 && fallbackAppId) {
                const matched = parsed.apps.find((a) => a.appId === fallbackAppId)
                if (!matched || !isProEnvironment(matched)) {
                  probeAppIds.push(fallbackAppId)
                }
              }

              for (const candAppId of probeAppIds) {
                if (batchAbort.signal.aborted || authInvalidated) break
                const hist = await fetchBuildHistoryLatest({
                  cliPath: activeCliPath,
                  appId: candAppId,
                  templateId: tpl.templateId,
                  ccloudOrigin,
                  taskCode: detail.taskCode,
                  imageRepo: detail.imageRepo,
                  imageName: detail.imageName,
                  signal: batchAbort.signal,
                  timeoutMs: buildDetailTimeoutMs,
                  execFileRunner
                })

                if (hist.aborted || batchAbort.signal.aborted) return
                if (hist.authRequired) {
                  authInvalidated = true
                  batchAbort.abort()
                  markUnauthenticated(
                    activeCliPath,
                    'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
                  )
                  return
                }

                if (hist.task) {
                  let latestBuild = hist.task
                  // Enrich latest task with read-only `build status` to surface imageTag & error summary.
                  const st = await fetchBuildStatus({
                    cliPath: activeCliPath,
                    taskId: hist.task.taskId,
                    kind: 'build',
                    templateId: tpl.templateId,
                    appId: candAppId,
                    branch: hist.task.branch ?? detail.branch,
                    ccloudOrigin,
                    taskCode: detail.taskCode,
                    imageRepo: detail.imageRepo,
                    imageName: detail.imageName,
                    signal: batchAbort.signal,
                    timeoutMs: buildDetailTimeoutMs,
                    execFileRunner
                  })
                  if (st.ok && st.task) {
                    latestBuild = {
                      ...hist.task,
                      ...st.task,
                      triggerTime: st.task.triggerTime ?? hist.task.triggerTime,
                      caller: st.task.caller ?? hist.task.caller
                    }
                  }
                  latestBuild = await enrichTaskLogArtifactsIfNeeded({
                    cliPath: activeCliPath,
                    task: latestBuild,
                    taskCode: detail.taskCode,
                    signal: batchAbort.signal
                  })
                  detail = { ...detail, latestBuild }
                  break
                }
              }

              // Merge locally persisted terminal build record (independent of 10-min detail TTL),
              // ensuring standalone templates (no appId) keep their latest artifact across refreshes.
              const localLatest = localBuildHistory.get(tpl.templateId)
              const mergedLatest = pickNewerBuildTask(detail.latestBuild, localLatest)
              if (mergedLatest !== detail.latestBuild) {
                detail = { ...detail, latestBuild: mergedLatest }
              }
            }

            const key = buildTemplateKey(tpl.templateId)
            resultDetails[key] = detail
            if (detailOutcome.kind === 'ok') {
              buildTemplatesCache.set(detail)
              dirtyCache = true
            }

            if (activeTemplatesToken === input.requestToken && !batchAbort.signal.aborted) {
              orca.panels.post(
                'hub.buildTemplatesUpdated',
                {
                  projectPath: canonical,
                  requestToken: input.requestToken,
                  templateDetails: { [key]: detail }
                },
                { panel: ctx.panel.id }
              )
            }
          },
          batchAbort.signal
        )

        if (dirtyCache) {
          await buildTemplatesCache.persist()
        }

        const cancelled = batchAbort.signal.aborted && !authInvalidated
        return {
          projectPath: canonical,
          requestToken: input.requestToken,
          cancelled,
          templateDetails: resultDetails,
          cliStatus
        }
      } finally {
        ctx.signal.removeEventListener('abort', onCallerAbort)
        if (activeTemplatesAbort === batchAbort) {
          activeTemplatesAbort = null
        }
      }
    }),

    orca.panels.handle('hub.searchBuildTemplates', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const projectOption = catalog.projectByRealPath.get(canonical)
      const keyword = input.keyword?.trim() || projectOption?.name || path.basename(canonical)

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          keyword,
          templates: [],
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const [gitInfo, parsed] = await Promise.all([
        readLocalGitInfo(canonical),
        yamlCache.readProject(canonical)
      ])
      const ccloudOrigin = resolveCCloudBuildOrigin(parsed.apps, parsed.buildTemplates)

      const res = await searchBuildTemplatesCli({
        cliPath: cliRes.cliPath,
        keyword,
        gitRepoPath: gitInfo.repoPath,
        ccloudOrigin,
        apps: parsed.apps,
        signal: ctx.signal,
        timeoutMs: buildDetailTimeoutMs,
        execFileRunner
      })

      if (res.authRequired) {
        markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
      }

      return {
        ok: res.ok,
        keyword,
        templates: res.templates,
        ...(res.authRequired ? { authRequired: true } : {}),
        error: res.error ?? null
      }
    }),

    orca.panels.handle('hub.checkGitBuildHint', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      return await checkLocalGitBuildHint(canonical, {
        execFileRunner,
        signal: ctx.signal
      })
    }),

    orca.panels.handle('hub.listGitBranches', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const branches = await readLocalGitBranches(canonical, {
        execFileRunner,
        signal: ctx.signal
      })
      return { branches }
    }),

    orca.panels.handle('hub.triggerBuild', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          task: null,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const parsed = await yamlCache.readProject(canonical)
      const cachedDetail = buildTemplatesCache.getValid(input.templateId)
      const ccloudOrigin =
        input.ccloudOrigin ?? resolveCCloudBuildOrigin(parsed.apps, parsed.buildTemplates)

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runTriggerBuild({
          cliPath: cliRes.cliPath,
          templateId: input.templateId,
          branch: input.branch,
          appId: input.appId ?? null,
          incremental: Boolean(input.incremental),
          ccloudOrigin,
          taskCode: cachedDetail?.taskCode ?? null,
          imageRepo: cachedDetail?.imageRepo ?? null,
          imageName: cachedDetail?.imageName ?? null,
          signal: controller.signal,
          timeoutMs: buildActionTimeoutMs,
          execFileRunner
        })

        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        if (res.ok && res.task && res.task.terminal) {
          const enrichedTask = await enrichTaskLogArtifactsIfNeeded({
            cliPath: cliRes.cliPath,
            task: res.task,
            taskCode: cachedDetail?.taskCode ?? null,
            signal: controller.signal
          })
          res.task = enrichedTask
          if (isPositiveIntId(input.templateId)) {
            await localBuildHistory.hydrate()
            localBuildHistory.set(input.templateId, enrichedTask)
            await localBuildHistory.persist()
          }
          if (cachedDetail) {
            buildTemplatesCache.set({
              ...cachedDetail,
              latestBuild: enrichedTask,
              fetchedAt: now()
            })
            await buildTemplatesCache.persist()
          }
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.getBuildStatus', async (input, ctx) => {
      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          transient: false,
          task: null,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const cachedDetail =
        input.templateId && isPositiveIntId(input.templateId)
          ? buildTemplatesCache.getValid(input.templateId)
          : null

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await fetchBuildStatus({
          cliPath: cliRes.cliPath,
          taskId: input.taskId,
          kind: input.kind,
          templateId: input.templateId ?? null,
          appId: input.appId ?? null,
          branch: input.branch ?? null,
          ccloudOrigin: input.ccloudOrigin ?? DEFAULT_CCLOUD_BUILD_ORIGIN,
          taskCode: input.taskCode ?? cachedDetail?.taskCode ?? null,
          imageRepo: input.imageRepo ?? cachedDetail?.imageRepo ?? null,
          imageName: input.imageName ?? cachedDetail?.imageName ?? null,
          pushMeta: input.pushMeta ?? null,
          signal: controller.signal,
          timeoutMs: buildDetailTimeoutMs,
          execFileRunner
        })

        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }

        if (res.ok && res.task && input.kind !== 'push-image') {
          res.task = await enrichTaskLogArtifactsIfNeeded({
            cliPath: cliRes.cliPath,
            task: res.task,
            taskCode: input.taskCode ?? cachedDetail?.taskCode ?? null,
            signal: controller.signal
          })
        }

        if (res.ok && res.task && res.task.terminal && input.kind !== 'push-image') {
          const tplId = input.templateId ?? res.task.templateId
          if (tplId && isPositiveIntId(tplId)) {
            await localBuildHistory.hydrate()
            localBuildHistory.set(tplId, res.task)
            await localBuildHistory.persist()
          }
          if (cachedDetail) {
            buildTemplatesCache.set({
              ...cachedDetail,
              latestBuild: res.task,
              fetchedAt: now()
            })
            await buildTemplatesCache.persist()
          }
        }

        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.getBuildLog', async (input, ctx) => {
      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          taskId: input.taskId,
          state: null,
          stateDesc: '未就绪',
          phase: 'unknown' as const,
          terminal: false,
          position: input.position ?? 0,
          content: '',
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await fetchBuildLog({
          cliPath: cliRes.cliPath,
          taskId: input.taskId,
          position: input.position ?? 0,
          signal: controller.signal,
          timeoutMs: buildDetailTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.cancelBuild', async (input, ctx) => {
      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          taskId: input.taskId,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runCancelBuild({
          cliPath: cliRes.cliPath,
          taskId: input.taskId,
          signal: controller.signal,
          timeoutMs: buildDetailTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        return res
      } finally {
        release()
      }
    }),

    // --- Cross-Cluster Docker Image Push (`image-push-parameter` + `push-image`) ---

    orca.panels.handle('hub.getImagePushParameter', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.sourceAppId,
        actionLabel: '作为镜像推送源应用'
      })
      if (guard.blocked || !guard.matchedApp) {
        return {
          ok: false,
          parameter: null,
          sourceAppUrl: null,
          targetClusters: [],
          blocked: true,
          error: guard.message
        }
      }

      const sourceApp = guard.matchedApp
      const targetClusters = computeImagePushTargetClusters({
        sourceApp,
        apps: parsed.apps,
        clusters: parsed.clusters
      })

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          parameter: null,
          sourceAppUrl: sourceApp.appUrl,
          targetClusters,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await fetchImagePushParameter({
          cliPath: cliRes.cliPath,
          appId: sourceApp.appId,
          signal: controller.signal,
          timeoutMs: buildDetailTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }
        return {
          ok: res.ok,
          parameter: res.parameter,
          sourceAppUrl: sourceApp.appUrl,
          targetClusters,
          ...(res.authRequired ? { authRequired: true } : {}),
          error: res.error ?? null
        }
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.pushAppImage', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      if (input.confirmed !== true) {
        return {
          ok: false,
          task: null,
          blocked: true,
          message: '推送镜像前必须完成二次确认（confirmed=true）'
        }
      }

      const parsed = await readProjectCCloud(canonical, catalog)
      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.sourceAppId,
        actionLabel: '跨集群推送镜像'
      })
      if (guard.blocked || !guard.matchedApp) {
        return {
          ok: false,
          task: null,
          blocked: true,
          message: guard.message
        }
      }

      const sourceApp = guard.matchedApp
      const cleanTag = input.imageTag?.trim() ?? ''
      if (!SAFE_IMAGE_TAG_RE.test(cleanTag)) {
        return {
          ok: false,
          task: null,
          blocked: true,
          message: '镜像 Tag 格式无效（仅允许字母、数字及 . _ -）'
        }
      }
      if (!isPositiveIntId(input.dstClusterId)) {
        return {
          ok: false,
          task: null,
          blocked: true,
          message: '目标集群 ID 必须为正整数'
        }
      }
      if (input.dstClusterId === sourceApp.clusterId) {
        return {
          ok: false,
          task: null,
          blocked: true,
          message: `目标集群 (#${input.dstClusterId}) 不能与源应用所在集群 (#${sourceApp.clusterId}) 相同`
        }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          task: null,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        // Hard gate: re-check `image-push-parameter` right before submitting `push-image`.
        const paramRes = await fetchImagePushParameter({
          cliPath: cliRes.cliPath,
          appId: sourceApp.appId,
          signal: controller.signal,
          timeoutMs: buildDetailTimeoutMs,
          execFileRunner
        })
        if (paramRes.authRequired) {
          markUnauthenticated(cliRes.cliPath, paramRes.error ?? 'ccloud-cli 未登录')
          return {
            ok: false,
            task: null,
            authRequired: true,
            message: paramRes.error ?? 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
          }
        }
        if (!paramRes.ok || !paramRes.parameter) {
          return {
            ok: false,
            task: null,
            message: paramRes.error ?? '提交前核验镜像推送参数失败，已取消推送'
          }
        }
        if (
          paramRes.parameter.lastParamFound !== true ||
          !paramRes.parameter.remoteRepo ||
          !paramRes.parameter.imageName
        ) {
          return {
            ok: false,
            task: null,
            blocked: true,
            lastParamMissing: true,
            sourceAppUrl: sourceApp.appUrl,
            message:
              '该应用尚未在鲸云配置过镜像推送参数（lastParamFound=false），已拦截本次推送。请先前往源应用鲸云控制台完成一次推送配置。'
          }
        }

        const dstClusterName =
          parsed.clusters[input.dstClusterId] ??
          parsed.apps.find((a) => a.clusterId === input.dstClusterId)?.clusterName ??
          `Cluster ${input.dstClusterId}`

        const pushMeta: PushImageTaskMeta = {
          sourceAppId: sourceApp.appId,
          sourceAppName: sourceApp.appName,
          remoteRepo: paramRes.parameter.remoteRepo,
          imageName: paramRes.parameter.imageName,
          imageTag: cleanTag,
          dstClusterId: input.dstClusterId,
          dstClusterName
        }

        const ccloudOrigin =
          input.ccloudOrigin ?? resolveCCloudBuildOrigin(parsed.apps, parsed.buildTemplates)

        const pushRes = await runPushAppImage({
          cliPath: cliRes.cliPath,
          sourceAppId: sourceApp.appId,
          imageTag: cleanTag,
          dstClusterId: input.dstClusterId,
          pushMeta,
          ccloudOrigin,
          signal: controller.signal,
          timeoutMs: imagePushTimeoutMs,
          execFileRunner
        })

        if (pushRes.authRequired) {
          markUnauthenticated(cliRes.cliPath, pushRes.message)
        }
        return {
          ...pushRes,
          sourceAppUrl: sourceApp.appUrl
        }
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.initCcloudConfig', async (input, ctx) => {
      const { catalog, focusedWorkspaceId, focusedBranch } = await fetchLocalProjectCatalog(
        orca,
        realpathFn
      )
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      const env = await ensureEnvStatus(false, ctx.signal)
      if (env.state === 'missing' || !env.cliPath) {
        return {
          ok: false,
          message: '未检测到 ccloud-cli，请先按安装指引完成安装',
          snapshot: null
        }
      }
      if (env.state === 'unauthenticated') {
        return {
          ok: false,
          authRequired: true,
          message: 'ccloud-cli 尚未登录，请先执行 ccloud-cli auth login',
          snapshot: null
        }
      }

      const initRes = await runCCloudConfigInit({
        cliPath: env.cliPath,
        projectPath: canonical,
        signal: ctx.signal,
        execFileRunner
      })

      if (initRes.authRequired) {
        markUnauthenticated(env.cliPath, initRes.message)
        return {
          ok: false,
          authRequired: true,
          message: initRes.message,
          snapshot: null
        }
      }

      yamlCache.invalidate(canonical)
      localApolloCache.delete(canonical)
      const project =
        catalog.projectByRealPath.get(canonical) ??
        catalog.projects.find((p) => p.path === canonical) ??
        null

      const snapshot = await buildProjectSnapshot({
        catalog,
        project,
        gitTargetPath: canonical,
        ccloudTargetPath: canonical,
        mode: 'manual',
        focusedWorkspaceId,
        focusedBranch
      })

      return {
        ok: initRes.ok,
        message: initRes.message,
        snapshot
      }
    }),

    orca.panels.handle('hub.copyText', async (input) => {
      return await clipboardWriter(input.text)
    }),

    // --- Feature 1: Environment Runtime Health + Non-PRO One-Click Deploy ---

    orca.panels.handle('hub.getAppRuntime', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      const key = appDetailKey(input.clusterId, input.appId)
      if (!input.forceRefresh) {
        const cached = runtimeCache.get(key)
        if (cached && now() - cached.fetchedAt <= runtimeTtlMs) {
          return {
            ok: true,
            runtime: { ...cached, fromCache: true }
          }
        }
        const existingInFlight = runtimeInFlight.get(key)
        if (existingInFlight) {
          return await existingInFlight
        }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          runtime: null,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }
      const activeCliPath = cliRes.cliPath

      const runPromise: Promise<GetAppRuntimeResult> = (async () => {
        // Bind to worker lifecycle rather than a single caller's signal so coalesced
        // runtime callers never abort each other on transient panel switches.
        const { controller, release } = trackBuildAbort(workerAbort.signal)
        try {
          const res = await fetchAppRuntimeHealth({
            cliPath: activeCliPath,
            appId: input.appId,
            clusterId: input.clusterId,
            signal: controller.signal,
            timeoutMs: runtimeTimeoutMs,
            execFileRunner,
            now
          })

          if (res.authRequired) {
            markUnauthenticated(activeCliPath, res.error ?? 'ccloud-cli 未登录')
          }
          if (res.ok && res.runtime) {
            runtimeCache.set(key, res.runtime)
          }
          return {
            ok: res.ok,
            runtime: res.runtime,
            ...(res.authRequired ? { authRequired: true } : {}),
            error: res.error ?? null
          }
        } finally {
          release()
        }
      })()

      runtimeInFlight.set(key, runPromise)
      try {
        return await runPromise
      } finally {
        if (runtimeInFlight.get(key) === runPromise) {
          runtimeInFlight.delete(key)
        }
      }
    }),

    orca.panels.handle('hub.deployApp', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: '一键部署'
      })
      if (guard.blocked) {
        return { ok: false, blocked: true, message: guard.message }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runAppDeploy({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          clusterId: input.clusterId,
          appVersionId: input.appVersionId,
          imageTag: input.imageTag,
          signal: controller.signal,
          timeoutMs: deployTimeoutMs,
          execFileRunner
        })

        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        if (res.ok) {
          runtimeCache.delete(appDetailKey(input.clusterId, input.appId))
        }
        return {
          ok: res.ok,
          message: res.message,
          ...(res.authRequired ? { authRequired: true } : {})
        }
      } finally {
        release()
      }
    }),

    // --- Feature 1b: Canary Release, Version Management & Traffic Weights ---

    orca.panels.handle('hub.getCanaryStatus', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          status: null,
          active: false,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await fetchCanaryStatus({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          clusterId: input.clusterId,
          jobId: input.jobId,
          signal: controller.signal,
          timeoutMs: runtimeTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }
        return {
          ok: res.ok,
          status: res.status,
          active: res.active,
          ...(res.authRequired ? { authRequired: true } : {}),
          error: res.error ?? null
        }
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.startCanary', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: '灰发发布'
      })
      if (guard.blocked) {
        return { ok: false, blocked: true, message: guard.message }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runStartCanary({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          clusterId: input.clusterId,
          retainAppVersionId: input.retainAppVersionId,
          imageTag: input.imageTag,
          replicas: input.replicas,
          trafficSteps: input.trafficSteps,
          intervalSecond: input.intervalSecond,
          canaryAppVersionId: input.canaryAppVersionId ?? null,
          signal: controller.signal,
          timeoutMs: deployTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        if (res.ok) {
          runtimeCache.delete(appDetailKey(input.clusterId, input.appId))
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.controlCanary', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const actionLabels: Record<string, string> = {
        pause: '暂停灰发',
        resume: '恢复灰发',
        'step-up': '推进灰发阶梯',
        cancel: '取消灰发'
      }
      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: actionLabels[input.action] ?? '控制灰发'
      })
      if (guard.blocked) {
        return { ok: false, blocked: true, message: guard.message }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runControlCanary({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          clusterId: input.clusterId,
          action: input.action,
          jobId: input.jobId,
          signal: controller.signal,
          timeoutMs: deployTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        if (res.ok) {
          runtimeCache.delete(appDetailKey(input.clusterId, input.appId))
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.createAppVersion', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: '新建应用版本'
      })
      if (guard.blocked) {
        return { ok: false, blocked: true, message: guard.message }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runCreateAppVersion({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          clusterId: input.clusterId,
          imageTag: input.imageTag,
          replicas: input.replicas,
          pre: Boolean(input.pre),
          signal: controller.signal,
          timeoutMs: deployTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        if (res.ok) {
          runtimeCache.delete(appDetailKey(input.clusterId, input.appId))
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.deleteAppVersion', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: '删除应用版本'
      })
      if (guard.blocked) {
        return { ok: false, blocked: true, message: guard.message }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runDeleteAppVersion({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          clusterId: input.clusterId,
          appVersionId: input.appVersionId,
          signal: controller.signal,
          timeoutMs: deployTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        if (res.ok) {
          runtimeCache.delete(appDetailKey(input.clusterId, input.appId))
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.setAppTraffic', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: '调整应用流量'
      })
      if (guard.blocked) {
        return { ok: false, blocked: true, message: guard.message }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runSetAppTraffic({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          clusterId: input.clusterId,
          traffic: input.traffic,
          signal: controller.signal,
          timeoutMs: deployTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        if (res.ok) {
          runtimeCache.delete(appDetailKey(input.clusterId, input.appId))
        }
        return res
      } finally {
        release()
      }
    }),

    // --- Feature 2: Local Debug Routing (`local-debug-config`) ---

    orca.panels.handle('hub.getLocalDebugConfig', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: '本地联调路由'
      })
      if (guard.blocked) {
        return {
          ok: false,
          blocked: true,
          rules: [],
          suggestedLocalIp: null,
          error: guard.message
        }
      }

      const suggestedLocalIp = detectLocalLanIpv4(networkInterfacesFn())

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          rules: [],
          suggestedLocalIp,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await fetchLocalDebugConfig({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          signal: controller.signal,
          timeoutMs: localDebugTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }
        return {
          ok: res.ok,
          rules: res.rules,
          suggestedLocalIp,
          ...(res.unsupported ? { unsupported: true } : {}),
          ...(res.authRequired ? { authRequired: true } : {}),
          error: res.error ?? null
        }
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.addLocalDebugConfig', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: '本地联调路由'
      })
      if (guard.blocked) {
        return { ok: false, blocked: true, rules: [], message: guard.message }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          rules: [],
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runAddLocalDebugConfig({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          matchExpression: input.matchExpression,
          localAddr: input.localAddr,
          signal: controller.signal,
          timeoutMs: localDebugTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.disableLocalDebugConfig', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)
      const parsed = await readProjectCCloud(canonical, catalog)

      const guard = checkProGuard({
        apps: parsed.apps,
        appId: input.appId,
        clusterId: input.clusterId,
        envCategory: input.envCategory,
        envType: input.envType,
        envName: input.envName,
        actionLabel: '本地联调路由'
      })
      if (guard.blocked) {
        return { ok: false, blocked: true, rules: [], message: guard.message }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          rules: [],
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runDisableLocalDebugConfig({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          matchExpression: input.matchExpression,
          signal: controller.signal,
          timeoutMs: localDebugTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        return res
      } finally {
        release()
      }
    }),

    // --- Feature 3: App Domains & Routes (`lb list-l5` / `lb list-l4`) ---

    orca.panels.handle('hub.getAppRoutes', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      const key = appDetailKey(input.clusterId, input.appId)
      if (!input.forceRefresh) {
        const cached = routesCache.get(key)
        if (cached && now() - cached.fetchedAt <= routesTtlMs) {
          return {
            ok: true,
            routes: { ...cached, fromCache: true }
          }
        }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          routes: null,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await fetchAppRoutes({
          cliPath: cliRes.cliPath,
          appId: input.appId,
          clusterId: input.clusterId,
          signal: controller.signal,
          timeoutMs: routesTimeoutMs,
          execFileRunner,
          now
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }
        if (res.ok && res.routes) {
          routesCache.set(key, res.routes)
        }
        return {
          ok: res.ok,
          routes: res.routes,
          ...(res.authRequired ? { authRequired: true } : {}),
          error: res.error ?? null
        }
      } finally {
        release()
      }
    }),

    // --- Pipeline Summary Lookup (for DB-Change status verification) ---

    orca.panels.handle('hub.getPipelineSummary', async (input, ctx) => {
      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          item: null,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await fetchPipelineSummary({
          cliPath: cliRes.cliPath,
          psdcloudId: input.psdcloudId,
          pipelineId: input.pipelineId,
          ccloudOrigin: input.ccloudOrigin,
          signal: controller.signal,
          timeoutMs: pipelineTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }
        return res
      } finally {
        release()
      }
    }),

    // --- Feature 5: Database Change Pipeline (`sql-audit` + `database-change`) ---

    orca.panels.handle('hub.auditDatabaseSql', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      if (
        !isEligibleDatabaseChangeRow({
          engine: input.engine,
          clusterId: input.clusterId,
          resourceId: input.resourceId
        })
      ) {
        return {
          ok: false,
          passed: null,
          summary: '不支持的数据库类型',
          warnings: [],
          details: [],
          error: `仅支持 MySQL / Oceanbase / PolarDB 发起数据库变更预审，当前类型 ${input.engine} 不支持`
        }
      }

      const verifyStep = String(input.verifyStep ?? '').trim()
      if (input.needVerify === true && !verifyStep) {
        return {
          ok: false,
          passed: null,
          summary: '缺少验收步骤',
          warnings: [],
          details: [],
          error: '已勾选执行后验证，请填写验收步骤（verifyStep）'
        }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          passed: null,
          summary: 'ccloud-cli 不可用',
          warnings: [],
          details: [],
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runPipelineSqlAudit({
          cliPath: cliRes.cliPath,
          clusterId: input.clusterId,
          resourceId: input.resourceId,
          sql: input.sql,
          ...(input.needDbaApproval === true ? { needDbaApproval: true } : {}),
          ...(input.needVerify === true ? { needVerify: true, verifyStep } : {}),
          signal: controller.signal,
          timeoutMs: dbChangeTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.startDatabaseChange', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      if (!input.confirmed) {
        return {
          ok: false,
          outcome: 'failed' as const,
          psdcloudId: null,
          pipelineId: null,
          pipelineState: null,
          templateCode: null,
          pipelineUrl: null,
          currentSeq: null,
          warning: null,
          message: '发起数据库变更前必须完成二次确认'
        }
      }

      if (
        !isEligibleDatabaseChangeRow({
          engine: input.engine,
          clusterId: input.clusterId,
          resourceId: input.resourceId
        })
      ) {
        return {
          ok: false,
          outcome: 'failed' as const,
          psdcloudId: null,
          pipelineId: null,
          pipelineState: null,
          templateCode: null,
          pipelineUrl: null,
          currentSeq: null,
          warning: null,
          message: `仅支持 MySQL / Oceanbase / PolarDB 发起数据库变更，当前类型 ${input.engine} 不支持`
        }
      }

      const verifyStep = String(input.verifyStep ?? '').trim()
      if (input.needVerify === true && !verifyStep) {
        return {
          ok: false,
          outcome: 'failed' as const,
          psdcloudId: null,
          pipelineId: null,
          pipelineState: null,
          templateCode: null,
          pipelineUrl: null,
          currentSeq: null,
          warning: null,
          message: '已勾选执行后验证，请填写验收步骤（verifyStep）'
        }
      }

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          outcome: 'failed' as const,
          psdcloudId: null,
          pipelineId: null,
          pipelineState: null,
          templateCode: null,
          pipelineUrl: null,
          currentSeq: null,
          warning: null,
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          message: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const parsed = await readProjectCCloud(canonical, catalog)
      const ccloudOrigin = resolveCCloudBuildOrigin(parsed.apps, parsed.buildTemplates)

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const res = await runPipelineDatabaseChange({
          cliPath: cliRes.cliPath,
          clusterId: input.clusterId,
          resourceId: input.resourceId,
          sql: input.sql,
          ...(input.needDbaApproval === true ? { needDbaApproval: true } : {}),
          ...(input.needVerify === true ? { needVerify: true, verifyStep } : {}),
          ccloudOrigin,
          apps: parsed.apps,
          signal: controller.signal,
          timeoutMs: dbChangeTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.message)
        }
        return res
      } finally {
        release()
      }
    }),

    orca.panels.handle('hub.searchDatabaseChangePipelines', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          pipelines: [],
          ...(cliRes.authRequired ? { authRequired: true } : {}),
          error: cliRes.error ?? 'ccloud-cli 不可用'
        }
      }

      const parsed = await readProjectCCloud(canonical, catalog)
      const ccloudOrigin = resolveCCloudBuildOrigin(parsed.apps, parsed.buildTemplates)

      const { controller, release } = trackBuildAbort(ctx.signal)
      try {
        const cleanTeamId = input.teamId?.trim() || null
        const res = await fetchPipelineSearch({
          cliPath: cliRes.cliPath,
          relations: ['CREATED_BY_ME'],
          templateCodes: ['DATABASE_CHANGE', 'ALIYUN_DATABASE_CHANGE'],
          teamIds: cleanTeamId ? [cleanTeamId] : undefined,
          name:
            !cleanTeamId && isPositiveIntId(input.resourceId)
              ? String(input.resourceId)
              : undefined,
          size: 10,
          source: 'db-change',
          ccloudOrigin,
          apps: parsed.apps,
          signal: controller.signal,
          timeoutMs: pipelineTimeoutMs,
          execFileRunner
        })
        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }
        return {
          ok: res.ok,
          pipelines: res.items,
          ...(res.authRequired ? { authRequired: true } : {}),
          error: res.error ?? null
        }
      } finally {
        release()
      }
    }),

    // --- Feature 6: Add & Jump to DB Studio (`.dbstudio` Handoff) ---

    orca.panels.handle('hub.openInDbStudio', async (input) => {
      const { catalog, focusedWorkspaceId } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      if (
        !isEligibleDbStudioRow({
          engine: input.engine,
          clusterId: input.clusterId,
          resourceId: input.resourceId,
          identity: input.database
        })
      ) {
        return {
          ok: false,
          message: `不支持打开 DB Studio：仅支持 SQL 数据库（当前类型 ${input.engine}）`
        }
      }

      const cleanDb = input.database.trim()
      const cleanEnv = input.env.trim() || 'default'
      if (!cleanDb) {
        return { ok: false, message: '缺少数据库名称，无法生成 .dbstudio 文件' }
      }

      const projectOption =
        catalog.projectByRealPath.get(canonical) ??
        catalog.projects.find((p) => p.path === canonical) ??
        null

      // Resolve a real local Orca workspace belonging to this project (validated against workspace.list).
      const candidateWsIds = [
        ...(input.workspaceId ? [input.workspaceId] : []),
        ...(focusedWorkspaceId ? [focusedWorkspaceId] : []),
        ...(projectOption?.workspaceIds ?? [])
      ]

      let targetWorkspace = candidateWsIds
        .map((id) => catalog.workspacesById.get(id))
        .find((ws) => {
          if (!ws) return false
          if (ws.realPath === canonical) return true
          if (projectOption?.projectId && ws.projectId === projectOption.projectId) return true
          if (projectOption?.workspaceIds.includes(ws.id)) return true
          return false
        })

      if (!targetWorkspace) {
        targetWorkspace = [...catalog.workspacesById.values()].find(
          (ws) =>
            ws.realPath === canonical ||
            (projectOption?.projectId !== null &&
              projectOption?.projectId !== undefined &&
              ws.projectId === projectOption.projectId)
        )
      }

      if (!targetWorkspace) {
        return {
          ok: false,
          message: '未找到对应的本地 Orca 工作区，请先在 Orca 中打开该工作区'
        }
      }

      // Double-check realpath boundary on target workspace path.
      const workspaceRealPath = await validateAllowedProjectPath(
        targetWorkspace.realPath,
        catalog,
        realpathFn
      )

      const dbStudioDir = path.join(workspaceRealPath, '.orca', 'db-studio')
      await mkdir(dbStudioDir, { recursive: true })
      const gitignorePath = path.join(dbStudioDir, '.gitignore')
      try {
        await access(gitignorePath)
      } catch {
        await writeFile(gitignorePath, '*\n', 'utf8')
      }

      const fileName = buildDbStudioFileName(cleanDb, cleanEnv, input.resourceId)
      const relativePath = path.posix.join('.orca', 'db-studio', fileName)
      const filePath = path.join(dbStudioDir, fileName)

      // Merge into existing non-secret workbench document if present (never persisting secrets).
      let existingDoc: Record<string, unknown> = {}
      try {
        const raw = await readFile(filePath, 'utf8')
        const parsedDoc = JSON.parse(raw)
        if (parsedDoc && typeof parsedDoc === 'object' && !Array.isArray(parsedDoc)) {
          const safeAllowedKeys = [
            'workbenchKey',
            'connectionId',
            'schema',
            'label',
            'engine',
            'tabs',
            'activeTabId',
            'rowLimit'
          ]
          for (const key of safeAllowedKeys) {
            if (key in parsedDoc) {
              existingDoc[key] = (parsedDoc as Record<string, unknown>)[key]
            }
          }
        }
      } catch {
        existingDoc = {}
      }

      const validPort = parseValidPort(input.port)
      const cleanHost = input.host?.trim() ?? ''
      const cleanAppName = input.appName?.trim() ?? ''
      const cleanInstanceId =
        typeof input.instanceId === 'number' && Number.isInteger(input.instanceId) && input.instanceId > 0
          ? String(input.instanceId)
          : ''

      const handoffDoc = {
        ...existingDoc,
        version: 2,
        dbKey: `ccloud:${input.clusterId}:${input.resourceId}:${cleanDb}`,
        ccloudHandoff: {
          version: 1,
          source: 'ccloud-hub',
          clusterId: input.clusterId,
          resourceId: input.resourceId,
          resourceType: input.engine,
          database: cleanDb,
          name: `${cleanDb} (${cleanEnv})`,
          env: cleanEnv,
          ...(cleanHost ? { host: cleanHost } : {}),
          ...(validPort !== null ? { port: validPort } : {}),
          ...(cleanAppName ? { appName: cleanAppName } : {}),
          ...(cleanInstanceId ? { instanceId: cleanInstanceId } : {}),
          requestedAt: now()
        }
      }

      await writeFile(filePath, `${JSON.stringify(handoffDoc, null, 2)}\n`, 'utf8')

      if (!orca.host.has('editor.open')) {
        return {
          ok: false,
          filePath,
          relativePath,
          message: '当前 Orca 宿主不支持 editor.open，无法自动跳转到 DB Studio'
        }
      }

      // Per Host API (`editor.open`): `workspace.open` focuses the target workspace when jumping
      // from a manually selected project whose workspace is not currently focused.
      if (
        focusedWorkspaceId &&
        targetWorkspace.id !== focusedWorkspaceId &&
        orca.host.has('workspace.open')
      ) {
        await orca.host.call('workspace.open', {
          workspaceId: targetWorkspace.id
        })
      }

      await orca.host.call('editor.open', {
        workspaceId: targetWorkspace.id,
        path: relativePath
      })

      return {
        ok: true,
        filePath,
        relativePath,
        message: `已在 DB Studio 打开 ${cleanDb}`
      }
    })
  ]

  return () => {
    workerAbort.abort()
    runtimeInFlight.clear()
    if (workspaceBroadcastTimer) {
      clearTimeout(workspaceBroadcastTimer)
      workspaceBroadcastTimer = null
    }
    if (activeDetailsAbort) {
      activeDetailsAbort.abort()
      activeDetailsAbort = null
    }
    if (activeTemplatesAbort) {
      activeTemplatesAbort.abort()
      activeTemplatesAbort = null
    }
    for (const ctrl of activeBuildAborts) {
      ctrl.abort()
    }
    activeBuildAborts.clear()
    for (const d of disposables) {
      d.dispose()
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  activeDeactivate = activateWithDeps(orca)
}

export function deactivate(): void {
  activeDeactivate?.()
  activeDeactivate = null
}

// CCloud Hub trusted worker:
// - Aggregates local Orca projects/workspaces (repo-name-only primary title)
// - Pure local fs reads for .git/config, .git/HEAD, .ccloud.yml (apps + buildTemplates + resources),
//   and local Apollo app.id (0 CLI spawns, 0 disk writes on switch)
// - On-demand async ccloud-cli app comprehensive + observe dependencies (bounded concurrency,
//   timeout, cancellation & TTL allowlisted cache)
// - On-demand async build-template detail/history/search + one-click build trigger/status/log/cancel
// - Explicit user-triggered `ccloud-cli config init` & environment detection
import { realpath } from 'node:fs/promises'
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
  DEFAULT_DETAILS_TTL_MS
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
  probeCCloudCliEnvironment,
  runCancelBuild,
  runCCloudConfigInit,
  runTriggerBuild,
  runWithConcurrency,
  searchBuildTemplatesCli,
  type BinaryResolver,
  type ExecFileRunner
} from './ccloud-cli.ts'
import {
  CCloudYamlCache,
  matchYamlResourcesForApp,
  type CCloudYamlResource
} from './ccloud-yml.ts'
import { defaultClipboardWriter, type ClipboardWriter } from './clipboard.ts'
import { checkLocalGitBuildHint, readLocalGitInfo } from './git.ts'
import {
  fetchLocalProjectCatalog,
  validateAllowedProjectPath,
  type LocalProjectCatalog,
  type RealpathFn
} from './projects.ts'
import type {
  AppComprehensiveSummary,
  BuildTemplateDetailSummary,
  CCloudApp,
  CCloudBuildTemplate,
  CliEnvironmentStatus,
  ProjectOption,
  ProjectSnapshot
} from './protocol.ts'
import { DEFAULT_CCLOUD_BUILD_ORIGIN, extractUrlOrigin } from './url.ts'

export type WorkerDependencies = {
  findBinary?: BinaryResolver
  execFileRunner?: ExecFileRunner
  clipboardWriter?: ClipboardWriter
  realpathFn?: RealpathFn
  now?: () => number
  detailsTtlMs?: number
  buildTemplatesTtlMs?: number
  detailsConcurrency?: number
  comprehensiveTimeoutMs?: number
  dependenciesTimeoutMs?: number
  buildDetailTimeoutMs?: number
  buildActionTimeoutMs?: number
}

let activeDeactivate: (() => void) | null = null

export function activateWithDeps(orca: OrcaWorkerApi, deps: WorkerDependencies = {}): () => void {
  const findBinary = deps.findBinary ?? (() => findCCloudCliBinary())
  const execFileRunner = deps.execFileRunner ?? defaultExecFileRunner
  const clipboardWriter = deps.clipboardWriter ?? defaultClipboardWriter
  const realpathFn = deps.realpathFn ?? realpath
  const now = deps.now ?? Date.now
  const concurrency = deps.detailsConcurrency ?? DEFAULT_CONCURRENCY
  const comprehensiveTimeoutMs = deps.comprehensiveTimeoutMs ?? DEFAULT_COMPREHENSIVE_TIMEOUT_MS
  const dependenciesTimeoutMs = deps.dependenciesTimeoutMs ?? DEFAULT_DEPENDENCIES_TIMEOUT_MS
  const buildDetailTimeoutMs = deps.buildDetailTimeoutMs ?? DEFAULT_BUILD_DETAIL_TIMEOUT_MS
  const buildActionTimeoutMs = deps.buildActionTimeoutMs ?? DEFAULT_BUILD_ACTION_TIMEOUT_MS

  const yamlCache = new CCloudYamlCache()
  const detailsCache = new ComprehensiveDetailsCache(orca.storage, {
    ttlMs: deps.detailsTtlMs ?? DEFAULT_DETAILS_TTL_MS,
    now
  })
  const buildTemplatesCache = new BuildTemplatesCache(orca.storage, {
    ttlMs: deps.buildTemplatesTtlMs ?? DEFAULT_BUILD_TEMPLATES_TTL_MS,
    now
  })
  const localApolloCache = new Map<string, { scannedAt: number; result: LocalApolloScanResult }>()
  const LOCAL_APOLLO_CACHE_TTL_MS = 60_000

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
    signal?: AbortSignal
  ): Promise<CliEnvironmentStatus> {
    if (!force && cliStatus && cliStatus.state !== 'checking') {
      return cliStatus
    }
    if (!force && envProbeInFlight) {
      return envProbeInFlight
    }
    const probePromise = probeCCloudCliEnvironment({
      findBinary,
      execFileRunner,
      signal,
      now
    }).then((status) => {
      cliStatus = status
      orca.panels.post('hub.envChanged', status)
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
    if (!env) {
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
    await Promise.all([detailsCache.hydrate(), buildTemplatesCache.hydrate()])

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

    const cachedTemplateDetails: Record<string, BuildTemplateDetailSummary> = {}
    for (const tpl of ccloudResult.buildTemplates) {
      const hit = buildTemplatesCache.getValid(tpl.templateId)
      if (hit) {
        cachedTemplateDetails[buildTemplateKey(tpl.templateId)] = hit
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

        if (toFetch.length === 0) {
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
            if (outcome.kind === 'ok') {
              detailsCache.set(finalSummary)
              dirtyCache = true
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
          },
          batchAbort.signal
        )

        if (dirtyCache) {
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
        await buildTemplatesCache.hydrate()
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
              resultDetails[key] = hit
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
            const targetAppId = detail.matchedAppId ?? tpl.matchedAppId

            // Read-only latest build lookup (only when bound to an app, since `build history` requires `--app-id`).
            if (detailOutcome.kind === 'ok' && targetAppId && !batchAbort.signal.aborted) {
              const hist = await fetchBuildHistoryLatest({
                cliPath: activeCliPath,
                appId: targetAppId,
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
                  templateId: tpl.templateId,
                  appId: targetAppId,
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
                detail = { ...detail, latestBuild }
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
          authRequired: cliRes.authRequired,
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
        authRequired: res.authRequired,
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

    orca.panels.handle('hub.triggerBuild', async (input, ctx) => {
      const { catalog } = await fetchLocalProjectCatalog(orca, realpathFn)
      const canonical = await validateAllowedProjectPath(input.projectPath, catalog, realpathFn)

      const cliRes = await resolveReadyCliPath(ctx.signal)
      if (!cliRes.cliPath) {
        return {
          ok: false,
          task: null,
          authRequired: cliRes.authRequired,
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
          authRequired: cliRes.authRequired,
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
          templateId: input.templateId ?? null,
          appId: input.appId ?? null,
          branch: input.branch ?? null,
          ccloudOrigin: input.ccloudOrigin ?? DEFAULT_CCLOUD_BUILD_ORIGIN,
          taskCode: input.taskCode ?? cachedDetail?.taskCode ?? null,
          imageRepo: input.imageRepo ?? cachedDetail?.imageRepo ?? null,
          imageName: input.imageName ?? cachedDetail?.imageName ?? null,
          signal: controller.signal,
          timeoutMs: buildDetailTimeoutMs,
          execFileRunner
        })

        if (res.authRequired) {
          markUnauthenticated(cliRes.cliPath, res.error ?? 'ccloud-cli 未登录')
        }

        if (res.ok && res.task && res.task.terminal && cachedDetail) {
          buildTemplatesCache.set({
            ...cachedDetail,
            latestBuild: res.task,
            fetchedAt: now()
          })
          await buildTemplatesCache.persist()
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
          authRequired: cliRes.authRequired,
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
          authRequired: cliRes.authRequired,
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
    })
  ]

  return () => {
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

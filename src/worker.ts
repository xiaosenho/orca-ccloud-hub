// CCloud Hub trusted worker:
// - Aggregates local Orca projects/workspaces (repo-name-only primary title)
// - Pure local fs reads for .git/config, .git/HEAD, .ccloud.yml, and local Apollo app.id
//   (0 CLI spawns, 0 disk writes on switch)
// - On-demand async ccloud-cli app comprehensive + observe dependencies (bounded concurrency,
//   timeout, cancellation & 20m TTL allowlisted cache)
// - Explicit user-triggered `ccloud-cli config init` & environment detection
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  resolveLocalApolloAppId,
  scanLocalApolloConfig,
  type LocalApolloScanResult
} from './apollo-local.ts'
import { appDetailKey, ComprehensiveDetailsCache, DEFAULT_DETAILS_TTL_MS } from './cache.ts'
import {
  DEFAULT_COMPREHENSIVE_TIMEOUT_MS,
  DEFAULT_CONCURRENCY,
  DEFAULT_DEPENDENCIES_TIMEOUT_MS,
  defaultExecFileRunner,
  fetchAppComprehensive,
  fetchAppDependencies,
  findCCloudCliBinary,
  mergeAppDatabases,
  probeCCloudCliEnvironment,
  runCCloudConfigInit,
  runWithConcurrency,
  type BinaryResolver,
  type ExecFileRunner
} from './ccloud-cli.ts'
import { CCloudYamlCache, matchYamlResourcesForApp, type CCloudYamlResource } from './ccloud-yml.ts'
import { defaultClipboardWriter, type ClipboardWriter } from './clipboard.ts'
import { readLocalGitInfo } from './git.ts'
import {
  fetchLocalProjectCatalog,
  validateAllowedProjectPath,
  type LocalProjectCatalog,
  type RealpathFn
} from './projects.ts'
import type {
  AppComprehensiveSummary,
  CCloudApp,
  CliEnvironmentStatus,
  ProjectOption,
  ProjectSnapshot
} from './protocol.ts'

export type WorkerDependencies = {
  findBinary?: BinaryResolver
  execFileRunner?: ExecFileRunner
  clipboardWriter?: ClipboardWriter
  realpathFn?: RealpathFn
  now?: () => number
  detailsTtlMs?: number
  detailsConcurrency?: number
  comprehensiveTimeoutMs?: number
  dependenciesTimeoutMs?: number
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

  const yamlCache = new CCloudYamlCache()
  const detailsCache = new ComprehensiveDetailsCache(orca.storage, {
    ttlMs: deps.detailsTtlMs ?? DEFAULT_DETAILS_TTL_MS,
    now
  })
  const localApolloCache = new Map<string, { scannedAt: number; result: LocalApolloScanResult }>()
  const LOCAL_APOLLO_CACHE_TTL_MS = 60_000

  let cliStatus: CliEnvironmentStatus | null = null
  let envProbeInFlight: Promise<CliEnvironmentStatus> | null = null
  let activeDetailsAbort: AbortController | null = null
  let activeDetailsToken: string | null = null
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

  /**
   * Pure local read of a project (0 CLI spawns, 0 disk writes).
   * If a worktree lacks `.ccloud.yml` while its parent project repo has one, falls back to reading
   * `.ccloud.yml` from the parent project path while keeping git HEAD from the focused worktree.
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
    await detailsCache.hydrate()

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
        details: {},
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

    return {
      project: params.project,
      mode: params.mode,
      focusedWorkspaceId: params.focusedWorkspaceId,
      focusedBranch: gitInfo.branch ?? params.focusedBranch ?? params.project.branch,
      git: gitInfo,
      ccloudStatus: ccloudResult.status,
      ccloudError: ccloudResult.error,
      apps: enrichedApps,
      details: cachedDetails,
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

      // Orca emits `project:<projectId>` for project-root / folder contexts.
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

      // Cancel any prior in-flight project detail fetch when switching projects or refreshing.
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

        // Resolve CLI path without overriding an already-known non-ready state unless forced.
        let activeCliPath = cliStatus?.cliPath ?? null
        if (!cliStatus) {
          const status = await ensureEnvStatus(false, batchAbort.signal)
          activeCliPath = status.cliPath
        }
        if (cliStatus && cliStatus.state !== 'ready') {
          return {
            projectPath: canonical,
            requestToken: input.requestToken,
            cancelled: false,
            details: resultDetails,
            cliStatus
          }
        }
        if (!activeCliPath) {
          activeCliPath = await findBinary()
          if (!activeCliPath) {
            cliStatus = {
              state: 'missing',
              cliPath: null,
              version: null,
              message: '未找到 ccloud-cli',
              checkedAt: now()
            }
            orca.panels.post('hub.envChanged', cliStatus)
            return {
              projectPath: canonical,
              requestToken: input.requestToken,
              cancelled: false,
              details: resultDetails,
              cliStatus
            }
          }
        }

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
                cliPath: activeCliPath!,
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
                cliPath: activeCliPath!,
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
              cliStatus = {
                state: 'unauthenticated',
                cliPath: activeCliPath,
                version: cliStatus?.version ?? null,
                message: outcome.message,
                checkedAt: now()
              }
              orca.panels.post('hub.envChanged', cliStatus)
              return
            }

            // Re-run `.ccloud.yml` resource matching if CCloud revealed a valid Apollo AppId
            // not present locally, then merge with APM-observed runtime DBs.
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
                appUrl: app.appUrl,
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
        cliStatus = {
          state: 'unauthenticated',
          cliPath: env.cliPath,
          version: env.version,
          message: initRes.message,
          checkedAt: now()
        }
        orca.panels.post('hub.envChanged', cliStatus)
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

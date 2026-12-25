// CCloud Hub trusted worker:
// - Aggregates local Orca projects/workspaces (repo-name-only primary title)
// - Pure local fs reads for .git/config, .git/HEAD, .ccloud.yml (0 CLI spawns, 0 disk writes on switch)
// - On-demand async ccloud-cli app comprehensive with concurrency cap, timeout, cancellation & TTL cache
// - Explicit user-triggered `ccloud-cli config init` & environment detection
import { realpath } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { appDetailKey, ComprehensiveDetailsCache, DEFAULT_DETAILS_TTL_MS } from './cache.ts'
import {
  DEFAULT_COMPREHENSIVE_TIMEOUT_MS,
  DEFAULT_CONCURRENCY,
  defaultExecFileRunner,
  fetchAppComprehensive,
  findCCloudCliBinary,
  probeCCloudCliEnvironment,
  runCCloudConfigInit,
  runWithConcurrency,
  type BinaryResolver,
  type ExecFileRunner
} from './ccloud-cli.ts'
import { CCloudYamlCache } from './ccloud-yml.ts'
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

  const yamlCache = new CCloudYamlCache()
  const detailsCache = new ComprehensiveDetailsCache(orca.storage, {
    ttlMs: deps.detailsTtlMs ?? DEFAULT_DETAILS_TTL_MS,
    now
  })

  let cliStatus: CliEnvironmentStatus | null = null
  let envProbeInFlight: Promise<CliEnvironmentStatus> | null = null
  let activeDetailsAbort: AbortController | null = null
  let activeDetailsToken: string | null = null

  async function ensureEnvStatus(force = false, signal?: AbortSignal): Promise<CliEnvironmentStatus> {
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

    const [gitInfo, primaryCCloud] = await Promise.all([
      readLocalGitInfo(params.gitTargetPath, params.focusedBranch ?? params.project.branch),
      yamlCache.readProject(params.ccloudTargetPath)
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

    const cachedDetails: Record<string, AppComprehensiveSummary> = {}
    for (const app of ccloudResult.apps) {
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
      apps: ccloudResult.apps,
      details: cachedDetails,
      loadedAt: now()
    }
  }

  function resolveAutoTarget(
    catalog: LocalProjectCatalog,
    focusedWorkspaceId: string | null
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
    }
    const fallback = catalog.projects[0] ?? null
    return { project: fallback, worktreePath: fallback?.path ?? null }
  }

  const disposables = [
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
      const { catalog, focusedWorkspaceId, focusedBranch } = await fetchLocalProjectCatalog(
        orca,
        realpathFn
      )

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
      const auto = resolveAutoTarget(catalog, effectiveWorkspaceId)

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

        const resultDetails: Record<string, AppComprehensiveSummary> = {}
        const toFetch: CCloudApp[] = []

        for (const app of parsed.apps) {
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
            const outcome = await fetchAppComprehensive({
              cliPath: activeCliPath!,
              appId: app.appId,
              clusterId: app.clusterId,
              appUrl: app.appUrl,
              signal: batchAbort.signal,
              timeoutMs: comprehensiveTimeoutMs,
              execFileRunner,
              now
            })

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

            const key = appDetailKey(app.clusterId, app.appId)
            resultDetails[key] = outcome.summary
            if (outcome.kind === 'ok') {
              detailsCache.set(outcome.summary)
              dirtyCache = true
            }

            if (activeDetailsToken === input.requestToken && !batchAbort.signal.aborted) {
              orca.panels.post(
                'hub.detailsUpdated',
                {
                  projectPath: canonical,
                  requestToken: input.requestToken,
                  details: { [key]: outcome.summary }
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

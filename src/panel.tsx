// CCloud Hub sidebar panel (native Orca components UI — zero DOM, zero MutationObserver).
// Auto-follows Orca workspace switches, groups deployments into clean per-service cards,
// displays copyable DB host:port/database endpoints (no quick-query jumps),
// discovers project build templates with one-click build confirmation, live status/log/cancel,
// and verified CCloud / Harbor / Artifactory deep-links at narrow 300px sidebar width.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Text,
  Textarea,
  update,
  type PanelContext,
  type Tone
} from 'orca'
import {
  containsCreateIndexStatement,
  formatDatabaseAddress,
  formatDatabaseCopyTarget,
  isEligibleDatabaseChangeRow,
  isEligibleDbStudioRow,
  isInternalCloudApp,
  isProEnvironment
} from './url.ts'
import type {
  AppComprehensiveSummary,
  AppDatabaseInfo,
  AppRoutesSummary,
  AppRuntimeHealth,
  AuditDatabaseSqlResult,
  BuildTaskPhase,
  BuildTaskSummary,
  BuildTemplateDetailSummary,
  CCloudApp,
  CCloudBuildTemplate,
  CliEnvironmentStatus,
  GitBuildHint,
  LoadProjectInput,
  LocalDebugRule,
  PipelineOverviewItem,
  ProjectOption,
  ProjectSnapshot,
  StartDatabaseChangeResult
} from './protocol.ts'

const AUTO_VALUE = '__auto__'
const WORKSPACE_DEBOUNCE_MS = 90
const NOTICE_AUTO_DISMISS_MS = 5_000
const BUILD_POLL_INTERVAL_MS = 3_000
const DEPLOY_POLL_INTERVAL_MS = 3_000
const MAX_DEPLOY_POLL_ATTEMPTS = 24
const MAX_TRANSIENT_POLL_ERRORS = 12
const MAX_LOG_DISPLAY_CHARS = 12_000

const NPM_INSTALL_CMD =
  'npm install -g @cvte/ccloud-cli@latest --@cvte:registry=https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/'
const PNPM_INSTALL_CMD =
  'pnpm add -g @cvte/ccloud-cli@latest --@cvte:registry=https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/'
const AUTH_LOGIN_CMD = 'ccloud-cli auth login'

const PROD_GENERIC_ENV_NAMES = new Set(['pro', 'prod', 'production'])
const APP_ENV_SUFFIX_RE = /[-_](?:test|dev|fat|fatone|sit|uat|pre|pro|prod)$/i
const HEX_HASH_RE = /[0-9a-f]{8,}/i

type EnvFilter = 'all' | 'test' | 'prod'
type StatusNotice = { tone: Tone; text: string }
type WorkspaceHint = {
  workspaceId: string | null
  branch: string | null
  displayName: string | null
}

type BuildConfirmDraft = {
  templateId: number
  branch: string
  incremental: boolean
  submitting: boolean
  checkingGitHint: boolean
  gitHint: GitBuildHint | null
}

type ActiveBuildState = {
  templateId: number
  projectPath: string
  branch: string
  appId: string | null
  taskCode: string | null
  imageRepo: string | null
  imageName: string | null
  ccloudOrigin: string | null
  task: BuildTaskSummary
  error: string | null
  transientWarning: string | null
  transientErrorCount: number
  cancelling: boolean
  logOpen: boolean
  logLoading: boolean
  logPosition: number
  logText: string
  logError: string | null
}

type SessionBuiltTag = {
  imageTag: string
  imageName: string | null
  appId: string | null
  builtAt: number
}

type DeployDrawerState = {
  appKey: string
  appId: string
  clusterId: number
  appVersionId: string
  selectedTag: string
  submitting: boolean
  polling: boolean
  pollAttempts: number
  statusText: string | null
  statusTone: Tone
}

type LocalDebugDrawerState = {
  appKey: string
  appId: string
  clusterId: number
  loading: boolean
  mutating: boolean
  unsupported: boolean
  error: string | null
  rules: LocalDebugRule[]
  suggestedLocalIp: string | null
  matchExpression: string
  localAddr: string
}

type PipelinesPanelState = {
  loading: boolean
  loaded: boolean
  items: PipelineOverviewItem[]
  pendingCount: number | null
  error: string | null
}

type DbChangeDrawerState = {
  dbRowKey: string
  appId: string
  appClusterId: number
  appTeamId: string | null
  isPro: boolean
  envLabel: string
  db: AppDatabaseInfo
  sql: string
  needDbaApproval: boolean
  needVerify: boolean
  verifyStep: string
  auditing: boolean
  auditResult: AuditDatabaseSqlResult | null
  confirming: boolean
  submitting: boolean
  submitResult: StartDatabaseChangeResult | null
  checkingStatus: boolean
  statusCheckItem: PipelineOverviewItem | null
  statusCheckCandidates: PipelineOverviewItem[]
  statusCheckError: string | null
}

const selectedProjectValue = atom<string>(AUTO_VALUE)
const envFilter = atom<EnvFilter>('ccloud-hub:env-filter', 'all', { persist: 'plugin' })
const searchQuery = atom<string>('')
const selectedEnvByGroup = atom<Record<string, string>>({})
const projects = atom<ProjectOption[]>([])
const snapshot = atom<ProjectSnapshot | null>(null)
const cliStatus = atom<CliEnvironmentStatus | null>(null)
const loadingProject = atom<boolean>(true)
const loadingDetails = atom<boolean>(false)
const loadingTemplates = atom<boolean>(false)
const checkingEnv = atom<boolean>(false)
const initializingConfig = atom<boolean>(false)
const statusNotice = atom<StatusNotice | null>(null)

// Build templates UI state
const templatesSectionOpen = atom<boolean>(true)
const searchedTemplatesByProject = atom<Record<string, CCloudBuildTemplate[]>>({})
const templateSearchKeyword = atom<string>('')
const searchingTemplates = atom<boolean>(false)
const buildConfirmDraft = atom<BuildConfirmDraft | null>(null)
const activeBuildsByTemplate = atom<Record<string, ActiveBuildState>>({})
const sessionBuiltTags = atom<SessionBuiltTag[]>([])

// Runtime health, deploy, local-debug, routes, pipelines, DB change & DB Studio UI state
const runtimeByApp = atom<Record<string, AppRuntimeHealth>>({})
const loadingRuntimeByApp = atom<Record<string, boolean>>({})
const deployDrawer = atom<DeployDrawerState | null>(null)
const localDebugDrawer = atom<LocalDebugDrawerState | null>(null)
const routesByApp = atom<Record<string, AppRoutesSummary>>({})
const loadingRoutesByApp = atom<Record<string, boolean>>({})
const routesOpenByApp = atom<Record<string, boolean>>({})
const pipelinesSectionOpen = atom<boolean>(false)
const pipelinesState = atom<PipelinesPanelState>({
  loading: false,
  loaded: false,
  items: [],
  pendingCount: null,
  error: null
})
const dbChangeDrawer = atom<DbChangeDrawerState | null>(null)
const openingDbStudioKey = atom<string | null>(null)
const dbStudioErrorByRow = atom<Record<string, string>>({})

let panelSignal: AbortSignal | null = null
let panelVisibleAtom: PanelContext['visible'] | null = null
let workspaceDebounceTimer: ReturnType<typeof setTimeout> | null = null
let noticeDismissTimer: ReturnType<typeof setTimeout> | null = null
let deployPollTimer: ReturnType<typeof setTimeout> | null = null
let lastWorkspaceKey: string | null = null
let lastKnownWorkspaceId: string | null = null
let lastLoadedAutoKey: string | null = null
let latestWorkspaceId: string | null = null
let latestWorkspaceBranch: string | null = null
let latestWorkspaceDisplayName: string | null = null
let projectLoadSeq = 0
let detailRequestSeq = 0
let templateRequestSeq = 0
let activeDetailToken: string | null = null
let activeDetailAbort: AbortController | null = null
let activeTemplateToken: string | null = null
let activeTemplateAbort: AbortController | null = null
let envCheckPromise: Promise<CliEnvironmentStatus | null> | null = null
let lastVisibleState = false
let visibilitySyncScheduled = false
const buildPollTimers = new Map<string, ReturnType<typeof setTimeout>>()
const runtimeInFlightPromises = new Map<string, Promise<AppRuntimeHealth | null>>()
const routesInFlightKeys = new Set<string>()

function detailKey(clusterId: number, appId: string): string {
  return `${clusterId}:${appId}`
}

function templateKey(templateId: number): string {
  return String(templateId)
}

function isSafeExternalUrl(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== 'string') return false
  try {
    const u = new URL(raw)
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname)
  } catch {
    return false
  }
}

function extractSafeOrigin(raw: string | null | undefined): string | null {
  if (!isSafeExternalUrl(raw)) return null
  try {
    return new URL(raw).origin
  } catch {
    return null
  }
}

function showNotice(tone: Tone, text: string): void {
  if (noticeDismissTimer) {
    clearTimeout(noticeDismissTimer)
    noticeDismissTimer = null
  }
  set(statusNotice, { tone, text })
  if (tone === 'success') {
    noticeDismissTimer = setTimeout(() => {
      noticeDismissTimer = null
      if (panelSignal?.aborted) return
      set(statusNotice, null)
    }, NOTICE_AUTO_DISMISS_MS)
  }
}

async function openUrl(url: string | null | undefined, label: string): Promise<void> {
  if (!isSafeExternalUrl(url)) {
    showNotice('danger', `${label} 链接协议无效，已拦截`)
    return
  }
  try {
    const res = await shell.openExternal(url)
    if (!res.opened && res.reason === 'consent-unavailable') {
      showNotice('warning', `无法自动打开 ${label}，请点击复制按钮`)
    }
  } catch {
    showNotice('warning', `打开 ${label} 失败，可使用复制按钮手动打开`)
  }
}

async function copyText(text: string | null | undefined, label: string): Promise<void> {
  if (!text) return
  try {
    const res = await plugin.request('hub.copyText', { text })
    if (res.ok) {
      showNotice('success', `已复制 ${label}`)
    } else {
      showNotice('warning', res.error ?? `复制 ${label} 失败`)
    }
  } catch {
    showNotice('warning', `复制 ${label} 失败`)
  }
}

function clearBuildPollTimer(tplKey: string): void {
  const timer = buildPollTimers.get(tplKey)
  if (timer) {
    clearTimeout(timer)
    buildPollTimers.delete(tplKey)
  }
}

function clearAllBuildPollTimers(): void {
  for (const timer of buildPollTimers.values()) {
    clearTimeout(timer)
  }
  buildPollTimers.clear()
}

function abortInFlightDetails(): void {
  if (activeDetailAbort) {
    activeDetailAbort.abort()
    activeDetailAbort = null
  }
  activeDetailToken = null
  set(loadingDetails, false)
}

function abortInFlightTemplates(): void {
  if (activeTemplateAbort) {
    activeTemplateAbort.abort()
    activeTemplateAbort = null
  }
  activeTemplateToken = null
  set(loadingTemplates, false)
}

function hasUncachedApps(snap: ProjectSnapshot): boolean {
  return snap.apps.some((app) => {
    const d = snap.details[detailKey(app.clusterId, app.appId)]
    return !d || Boolean(d.error)
  })
}

function getEffectiveTemplates(snap: ProjectSnapshot | null): CCloudBuildTemplate[] {
  if (!snap?.project) return []
  const searched = read(searchedTemplatesByProject)[snap.project.path] ?? []
  const byId = new Map<number, CCloudBuildTemplate>()
  for (const tpl of snap.buildTemplates ?? []) {
    byId.set(tpl.templateId, tpl)
  }
  for (const tpl of searched) {
    if (!byId.has(tpl.templateId)) {
      byId.set(tpl.templateId, tpl)
    }
  }
  return [...byId.values()]
}

function hasUncachedTemplates(snap: ProjectSnapshot, extraIds: readonly number[] = []): boolean {
  const ids = new Set<number>([
    ...(snap.buildTemplates ?? []).map((t) => t.templateId),
    ...extraIds
  ])
  for (const id of ids) {
    const d = snap.templateDetails?.[templateKey(id)]
    if (!d || Boolean(d.error)) return true
  }
  return false
}

async function triggerDetailsFetch(
  snap: ProjectSnapshot | null,
  forceRefresh = false
): Promise<void> {
  if (!snap || !snap.project || snap.apps.length === 0) {
    abortInFlightDetails()
    return
  }
  const env = read(cliStatus)
  if (!env || env.state !== 'ready') {
    return
  }
  if (!forceRefresh && !hasUncachedApps(snap)) {
    return
  }
  if (!forceRefresh && panelVisibleAtom && !read(panelVisibleAtom)) {
    return
  }

  abortInFlightDetails()
  const token = `details-${++detailRequestSeq}`
  activeDetailToken = token
  const controller = new AbortController()
  activeDetailAbort = controller
  set(loadingDetails, true)

  const targetPath = snap.project.path
  try {
    const res = await plugin.request(
      'hub.loadAppDetails',
      {
        projectPath: targetPath,
        requestToken: token,
        forceRefresh
      },
      { signal: controller.signal, timeoutMs: 90_000 }
    )

    if (panelSignal?.aborted || activeDetailToken !== token || res.cancelled) {
      return
    }
    if (res.cliStatus) {
      set(cliStatus, res.cliStatus)
    }
    update(snapshot, (current) => {
      if (!current || current.project?.path !== targetPath) return current
      return {
        ...current,
        details: { ...current.details, ...res.details }
      }
    })
    if (forceRefresh) {
      showNotice('success', '已刷新应用与构建模板信息')
    }
  } catch {
    // Aborted or failed; ignore stale abort errors.
  } finally {
    if (activeDetailToken === token) {
      activeDetailAbort = null
      set(loadingDetails, false)
    }
  }
}

async function triggerBuildTemplatesFetch(
  snap: ProjectSnapshot | null,
  options?: { forceRefresh?: boolean; extraTemplateIds?: number[] }
): Promise<void> {
  const forceRefresh = Boolean(options?.forceRefresh)
  const extraIds = options?.extraTemplateIds ?? []
  if (!snap || !snap.project) {
    abortInFlightTemplates()
    return
  }
  const totalCount = (snap.buildTemplates?.length ?? 0) + extraIds.length
  if (totalCount === 0) {
    abortInFlightTemplates()
    return
  }
  const env = read(cliStatus)
  if (!env || env.state !== 'ready') {
    return
  }
  if (!forceRefresh && !hasUncachedTemplates(snap, extraIds)) {
    return
  }
  if (!forceRefresh && panelVisibleAtom && !read(panelVisibleAtom)) {
    return
  }

  abortInFlightTemplates()
  const token = `tpl-${++templateRequestSeq}`
  activeTemplateToken = token
  const controller = new AbortController()
  activeTemplateAbort = controller
  set(loadingTemplates, true)

  const targetPath = snap.project.path
  try {
    const res = await plugin.request(
      'hub.loadBuildTemplates',
      {
        projectPath: targetPath,
        requestToken: token,
        forceRefresh,
        extraTemplateIds: extraIds.length > 0 ? extraIds : undefined
      },
      { signal: controller.signal, timeoutMs: 90_000 }
    )

    if (panelSignal?.aborted || activeTemplateToken !== token || res.cancelled) {
      return
    }
    if (res.cliStatus) {
      set(cliStatus, res.cliStatus)
    }
    update(snapshot, (current) => {
      if (!current || current.project?.path !== targetPath) return current
      return {
        ...current,
        templateDetails: { ...(current.templateDetails ?? {}), ...res.templateDetails }
      }
    })
  } catch {
    // Aborted or failed; ignore stale abort errors.
  } finally {
    if (activeTemplateToken === token) {
      activeTemplateAbort = null
      set(loadingTemplates, false)
    }
  }
}

async function loadSelectedProject(options?: {
  refreshList?: boolean
  selectionOverride?: string
  workspaceHint?: WorkspaceHint
}): Promise<void> {
  const seq = ++projectLoadSeq
  abortInFlightDetails()
  abortInFlightTemplates()
  set(loadingProject, true)

  const selection = options?.selectionOverride ?? read(selectedProjectValue)
  const hint = options?.workspaceHint

  try {
    if (options?.refreshList !== false) {
      const listRes = await plugin.request('hub.listProjects')
      if (panelSignal?.aborted || seq !== projectLoadSeq) return
      set(projects, listRes.projects)
      if (!hint?.workspaceId && listRes.focusedWorkspaceId) {
        latestWorkspaceId = listRes.focusedWorkspaceId
      }
      if (!hint?.branch && listRes.focusedBranch) {
        latestWorkspaceBranch = listRes.focusedBranch
      }
      if (listRes.cliStatus && !read(cliStatus)) {
        set(cliStatus, listRes.cliStatus)
      }
    }

    const available = read(projects)
    const isManualValid =
      selection !== AUTO_VALUE && available.some((p) => p.path === selection)
    const mode = isManualValid ? 'manual' : 'auto'

    if (selection !== AUTO_VALUE && !isManualValid) {
      set(selectedProjectValue, AUTO_VALUE)
    }

    const reqInput: LoadProjectInput = { mode }
    if (mode === 'manual') {
      reqInput.path = selection
    } else {
      const wsId = hint?.workspaceId ?? latestWorkspaceId
      const branch = hint?.branch ?? latestWorkspaceBranch
      const displayName = hint?.displayName ?? latestWorkspaceDisplayName
      if (wsId) reqInput.workspaceId = wsId
      if (branch) reqInput.branch = branch
      if (displayName) reqInput.displayName = displayName
    }

    const snap = await plugin.request('hub.loadProject', reqInput)

    if (panelSignal?.aborted || seq !== projectLoadSeq) return
    if (mode === 'auto') {
      const resolvedKey = `${snap.focusedWorkspaceId ?? ''}|${snap.focusedBranch ?? ''}`
      lastLoadedAutoKey = resolvedKey
      if (lastWorkspaceKey === null && (snap.focusedWorkspaceId || snap.focusedBranch)) {
        lastWorkspaceKey = resolvedKey
      }
      if (lastKnownWorkspaceId === null && snap.focusedWorkspaceId) {
        lastKnownWorkspaceId = snap.focusedWorkspaceId
      }
    }
    const prevProjectPath = read(snapshot)?.project?.path
    if (prevProjectPath !== snap.project?.path) {
      clearDeployPollTimer()
      set(selectedEnvByGroup, {})
      set(buildConfirmDraft, null)
      set(deployDrawer, null)
      set(localDebugDrawer, null)
      set(dbChangeDrawer, null)
      set(dbStudioErrorByRow, {})
      set(routesOpenByApp, {})
      set(pipelinesSectionOpen, false)
      set(pipelinesState, {
        loading: false,
        loaded: false,
        items: [],
        pendingCount: null,
        error: null
      })
      set(templateSearchKeyword, snap.project?.name ?? '')
    }
    set(snapshot, snap)
    set(loadingProject, false)

    void triggerDetailsFetch(snap, false)
    const searchedIds = snap.project
      ? (read(searchedTemplatesByProject)[snap.project.path] ?? []).map((t) => t.templateId)
      : []
    void triggerBuildTemplatesFetch(snap, { forceRefresh: false, extraTemplateIds: searchedIds })
    void ensureActiveEnvsRuntime(snap, read(selectedEnvByGroup), false)
  } catch (err) {
    if (panelSignal?.aborted || seq !== projectLoadSeq) return
    set(loadingProject, false)
    showNotice('danger', `加载项目失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runEnvCheck(force: boolean): Promise<CliEnvironmentStatus | null> {
  if (!force && envCheckPromise) {
    return envCheckPromise
  }
  set(checkingEnv, true)
  const task = (async (): Promise<CliEnvironmentStatus | null> => {
    try {
      const status = await plugin.request('hub.checkEnvironment', { force })
      if (panelSignal?.aborted) return null
      set(cliStatus, status)
      if (force) {
        if (status.state === 'ready') {
          showNotice('success', `ccloud-cli 就绪${status.version ? ` (v${status.version})` : ''}`)
        } else if (status.state === 'missing') {
          showNotice('warning', '仍未检测到 ccloud-cli，请确认安装目录已在 PATH 中')
        } else if (status.state === 'unauthenticated') {
          showNotice('warning', 'ccloud-cli 尚未登录，请先执行 ccloud-cli auth login')
        }
      }
      if (status.state === 'ready') {
        const snap = read(snapshot)
        void triggerDetailsFetch(snap, false)
        void triggerBuildTemplatesFetch(snap, { forceRefresh: false })
        void ensureActiveEnvsRuntime(snap, read(selectedEnvByGroup), false)
      }
      return status
    } catch {
      if (panelSignal?.aborted) return null
      const fallback: CliEnvironmentStatus = {
        state: 'error',
        cliPath: null,
        version: null,
        message: '检测 ccloud-cli 环境时发生异常',
        checkedAt: Date.now()
      }
      set(cliStatus, fallback)
      return fallback
    } finally {
      if (!panelSignal?.aborted) {
        set(checkingEnv, false)
      }
    }
  })()

  envCheckPromise = task
  try {
    return await task
  } finally {
    if (envCheckPromise === task) {
      envCheckPromise = null
    }
  }
}

async function handleInitCcloudConfig(): Promise<void> {
  const current = read(snapshot)
  if (!current?.project) return
  set(initializingConfig, true)
  showNotice('neutral', '正在执行 ccloud-cli config init，请稍候…')
  try {
    const res = await plugin.request(
      'hub.initCcloudConfig',
      { projectPath: current.project.path },
      { timeoutMs: 70_000 }
    )
    if (panelSignal?.aborted) return
    if (res.snapshot) {
      set(snapshot, res.snapshot)
    }
    if (res.ok) {
      showNotice('success', res.message)
      if (res.snapshot) {
        void triggerDetailsFetch(res.snapshot, false)
        void triggerBuildTemplatesFetch(res.snapshot, { forceRefresh: false })
      }
    } else {
      showNotice(res.authRequired ? 'warning' : 'danger', res.message)
    }
  } catch (err) {
    if (panelSignal?.aborted) return
    showNotice('danger', `初始化失败: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    if (!panelSignal?.aborted) {
      set(initializingConfig, false)
    }
  }
}

async function handleSearchBuildTemplates(): Promise<void> {
  const current = read(snapshot)
  if (!current?.project) return
  const keyword = read(templateSearchKeyword).trim() || current.project.name
  set(searchingTemplates, true)
  try {
    const res = await plugin.request(
      'hub.searchBuildTemplates',
      { projectPath: current.project.path, keyword },
      { timeoutMs: 25_000 }
    )
    if (panelSignal?.aborted) return
    if (!res.ok) {
      showNotice(res.authRequired ? 'warning' : 'danger', res.error ?? '搜索构建模板失败')
      return
    }
    update(searchedTemplatesByProject, (prev) => ({
      ...prev,
      [current.project!.path]: res.templates
    }))
    if (res.templates.length === 0) {
      showNotice('neutral', `未搜索到匹配「${res.keyword}」的构建模板`)
    } else {
      showNotice('success', `找到 ${res.templates.length} 个候选构建模板（不写入 .ccloud.yml）`)
      set(templatesSectionOpen, true)
      void triggerBuildTemplatesFetch(current, {
        forceRefresh: false,
        extraTemplateIds: res.templates.map((t) => t.templateId)
      })
    }
  } catch (err) {
    if (panelSignal?.aborted) return
    showNotice('danger', `搜索构建模板失败: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    if (!panelSignal?.aborted) {
      set(searchingTemplates, false)
    }
  }
}

function handleOpenBuildConfirm(
  tpl: CCloudBuildTemplate,
  detail: BuildTemplateDetailSummary | undefined
): void {
  const current = read(snapshot)
  if (!current?.project) return
  const existing = read(buildConfirmDraft)
  if (existing && existing.templateId === tpl.templateId) {
    set(buildConfirmDraft, null)
    return
  }

  const initialBranch =
    current.focusedBranch?.trim() || detail?.branch?.trim() || tpl.branch?.trim() || 'main'
  const draft: BuildConfirmDraft = {
    templateId: tpl.templateId,
    branch: initialBranch,
    incremental: Boolean(detail?.enableIncrementalBuild),
    submitting: false,
    checkingGitHint: true,
    gitHint: null
  }
  set(buildConfirmDraft, draft)

  const targetPath = current.project.path
  void plugin
    .request('hub.checkGitBuildHint', { projectPath: targetPath }, { timeoutMs: 5_000 })
    .then((hint) => {
      if (panelSignal?.aborted) return
      update(buildConfirmDraft, (cur) =>
        cur && cur.templateId === tpl.templateId
          ? { ...cur, checkingGitHint: false, gitHint: hint }
          : cur
      )
    })
    .catch(() => {
      if (panelSignal?.aborted) return
      update(buildConfirmDraft, (cur) =>
        cur && cur.templateId === tpl.templateId ? { ...cur, checkingGitHint: false } : cur
      )
    })
}

async function fetchIncrementalBuildLog(tplKey: string): Promise<void> {
  const state = read(activeBuildsByTemplate)[tplKey]
  if (!state || state.logLoading) return

  update(activeBuildsByTemplate, (prev) => {
    const cur = prev[tplKey]
    if (!cur) return prev
    return { ...prev, [tplKey]: { ...cur, logLoading: true, logError: null } }
  })

  try {
    const res = await plugin.request(
      'hub.getBuildLog',
      { taskId: state.task.taskId, position: state.logPosition },
      { timeoutMs: 20_000 }
    )
    if (panelSignal?.aborted) return
    update(activeBuildsByTemplate, (prev) => {
      const cur = prev[tplKey]
      if (!cur || cur.task.taskId !== state.task.taskId) return prev
      if (!res.ok) {
        return {
          ...prev,
          [tplKey]: {
            ...cur,
            logLoading: false,
            logError: res.error ?? '读取构建日志失败'
          }
        }
      }
      const combined = res.content ? `${cur.logText}${res.content}` : cur.logText
      const trimmed =
        combined.length > MAX_LOG_DISPLAY_CHARS
          ? `…(已截断前部日志)\n${combined.slice(combined.length - MAX_LOG_DISPLAY_CHARS)}`
          : combined
      return {
        ...prev,
        [tplKey]: {
          ...cur,
          logLoading: false,
          logPosition: res.position,
          logText: trimmed,
          logError: null
        }
      }
    })
  } catch (err) {
    if (panelSignal?.aborted) return
    update(activeBuildsByTemplate, (prev) => {
      const cur = prev[tplKey]
      if (!cur) return prev
      return {
        ...prev,
        [tplKey]: {
          ...cur,
          logLoading: false,
          logError: err instanceof Error ? err.message : String(err)
        }
      }
    })
  }
}

function scheduleBuildStatusPoll(tplKey: string): void {
  clearBuildPollTimer(tplKey)
  if (panelSignal?.aborted) return
  const timer = setTimeout(() => {
    buildPollTimers.delete(tplKey)
    void pollBuildStatusOnce(tplKey)
  }, BUILD_POLL_INTERVAL_MS)
  buildPollTimers.set(tplKey, timer)
}

async function pollBuildStatusOnce(tplKey: string): Promise<void> {
  if (panelSignal?.aborted) return
  const current = read(activeBuildsByTemplate)[tplKey]
  if (!current || current.task.terminal) {
    clearBuildPollTimer(tplKey)
    return
  }

  try {
    const res = await plugin.request(
      'hub.getBuildStatus',
      {
        taskId: current.task.taskId,
        templateId: current.templateId,
        appId: current.appId,
        branch: current.branch,
        taskCode: current.taskCode,
        imageRepo: current.imageRepo,
        imageName: current.imageName,
        ccloudOrigin: current.ccloudOrigin
      },
      { timeoutMs: 20_000 }
    )
    if (panelSignal?.aborted) return

    const latest = read(activeBuildsByTemplate)[tplKey]
    if (!latest || latest.task.taskId !== current.task.taskId) return

    if (!res.ok) {
      if (res.transient && latest.transientErrorCount < MAX_TRANSIENT_POLL_ERRORS) {
        update(activeBuildsByTemplate, (prev) => {
          const cur = prev[tplKey]
          if (!cur) return prev
          return {
            ...prev,
            [tplKey]: {
              ...cur,
              transientWarning: res.error ?? '状态轮询暂时失败，保留任务继续重试',
              transientErrorCount: cur.transientErrorCount + 1
            }
          }
        })
        scheduleBuildStatusPoll(tplKey)
        return
      }
      // Non-transient error (auth required, 155003/155004, or retry budget exhausted): stop polling.
      clearBuildPollTimer(tplKey)
      update(activeBuildsByTemplate, (prev) => {
        const cur = prev[tplKey]
        if (!cur) return prev
        return {
          ...prev,
          [tplKey]: {
            ...cur,
            error: res.error ?? '构建状态查询失败',
            transientWarning: null
          }
        }
      })
      return
    }

    if (!res.task) return
    const nextTask = res.task
    update(activeBuildsByTemplate, (prev) => {
      const cur = prev[tplKey]
      if (!cur || cur.task.taskId !== nextTask.taskId) return prev
      return {
        ...prev,
        [tplKey]: {
          ...cur,
          task: nextTask,
          error: nextTask.error,
          transientWarning: null,
          transientErrorCount: 0,
          cancelling: nextTask.terminal ? false : cur.cancelling
        }
      }
    })

    if (latest.logOpen) {
      void fetchIncrementalBuildLog(tplKey)
    }

    if (nextTask.terminal) {
      clearBuildPollTimer(tplKey)
      update(snapshot, (snap) => {
        if (!snap || snap.project?.path !== latest.projectPath) return snap
        const prevDetail = snap.templateDetails?.[tplKey]
        if (!prevDetail) return snap
        return {
          ...snap,
          templateDetails: {
            ...snap.templateDetails,
            [tplKey]: { ...prevDetail, latestBuild: nextTask }
          }
        }
      })
      if (nextTask.phase === 'succeeded') {
        if (nextTask.image?.imageTag) {
          recordSessionBuiltTag({
            imageTag: nextTask.image.imageTag,
            imageName: nextTask.image.imageName ?? latest.imageName,
            appId: nextTask.appId ?? latest.appId,
            builtAt: Date.now()
          })
        }
        const tagHint = nextTask.image?.imageTag ? ` (${nextTask.image.imageTag})` : ''
        showNotice('success', `构建 #${nextTask.taskId} 成功${tagHint}`)
      } else if (nextTask.phase === 'failed') {
        showNotice('danger', `构建 #${nextTask.taskId} 失败`)
      } else if (nextTask.phase === 'cancelled') {
        showNotice('neutral', `构建 #${nextTask.taskId} 已取消`)
      }
      return
    }

    scheduleBuildStatusPoll(tplKey)
  } catch {
    if (panelSignal?.aborted) return
    const latest = read(activeBuildsByTemplate)[tplKey]
    if (!latest || latest.task.terminal) return
    if (latest.transientErrorCount < MAX_TRANSIENT_POLL_ERRORS) {
      update(activeBuildsByTemplate, (prev) => {
        const cur = prev[tplKey]
        if (!cur) return prev
        return {
          ...prev,
          [tplKey]: {
            ...cur,
            transientWarning: '查询状态出现瞬时异常，正在重试…',
            transientErrorCount: cur.transientErrorCount + 1
          }
        }
      })
      scheduleBuildStatusPoll(tplKey)
    }
  }
}

async function handleConfirmTriggerBuild(
  tpl: CCloudBuildTemplate,
  detail: BuildTemplateDetailSummary | undefined
): Promise<void> {
  const current = read(snapshot)
  const draft = read(buildConfirmDraft)
  if (!current?.project || !draft || draft.templateId !== tpl.templateId || draft.submitting) {
    return
  }
  const branch = draft.branch.trim()
  if (!branch) {
    showNotice('warning', '请填写要构建的分支名称')
    return
  }

  set(buildConfirmDraft, { ...draft, submitting: true })
  const tplKey = templateKey(tpl.templateId)
  const targetAppId = detail?.matchedAppId ?? tpl.matchedAppId ?? null
  const ccloudOrigin =
    extractSafeOrigin(detail?.templateUrl) ??
    extractSafeOrigin(tpl.templateUrl) ??
    extractSafeOrigin(tpl.buildHistoryUrl)

  try {
    const res = await plugin.request(
      'hub.triggerBuild',
      {
        projectPath: current.project.path,
        templateId: tpl.templateId,
        branch,
        appId: targetAppId,
        incremental: draft.incremental,
        ccloudOrigin
      },
      { timeoutMs: 35_000 }
    )
    if (panelSignal?.aborted) return

    if (!res.ok || !res.task) {
      set(buildConfirmDraft, { ...draft, submitting: false })
      showNotice(res.authRequired ? 'warning' : 'danger', res.message)
      return
    }

    set(buildConfirmDraft, null)
    const activeState: ActiveBuildState = {
      templateId: tpl.templateId,
      projectPath: current.project.path,
      branch,
      appId: res.task.appId ?? targetAppId,
      taskCode: detail?.taskCode ?? tpl.taskCode,
      imageRepo: detail?.imageRepo ?? tpl.imageRepo,
      imageName: detail?.imageName ?? tpl.imageName,
      ccloudOrigin,
      task: res.task,
      error: res.task.error,
      transientWarning: null,
      transientErrorCount: 0,
      cancelling: false,
      logOpen: false,
      logLoading: false,
      logPosition: 0,
      logText: '',
      logError: null
    }
    update(activeBuildsByTemplate, (prev) => ({ ...prev, [tplKey]: activeState }))
    showNotice('success', res.message)

    if (!res.task.terminal) {
      scheduleBuildStatusPoll(tplKey)
    } else if (res.task.phase === 'succeeded' && res.task.image?.imageTag) {
      recordSessionBuiltTag({
        imageTag: res.task.image.imageTag,
        imageName: res.task.image.imageName ?? activeState.imageName,
        appId: res.task.appId ?? activeState.appId,
        builtAt: Date.now()
      })
    }
  } catch (err) {
    if (panelSignal?.aborted) return
    set(buildConfirmDraft, { ...draft, submitting: false })
    showNotice('danger', `触发构建失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function handleCancelActiveBuild(tplKey: string): Promise<void> {
  const state = read(activeBuildsByTemplate)[tplKey]
  if (!state || state.task.terminal || state.cancelling) return

  update(activeBuildsByTemplate, (prev) => {
    const cur = prev[tplKey]
    if (!cur) return prev
    return { ...prev, [tplKey]: { ...cur, cancelling: true } }
  })

  try {
    const res = await plugin.request(
      'hub.cancelBuild',
      { taskId: state.task.taskId },
      { timeoutMs: 20_000 }
    )
    if (panelSignal?.aborted) return
    if (res.ok) {
      showNotice('neutral', res.message)
      await pollBuildStatusOnce(tplKey)
    } else {
      update(activeBuildsByTemplate, (prev) => {
        const cur = prev[tplKey]
        if (!cur) return prev
        return { ...prev, [tplKey]: { ...cur, cancelling: false } }
      })
      showNotice(res.authRequired ? 'warning' : 'danger', res.message)
    }
  } catch (err) {
    if (panelSignal?.aborted) return
    update(activeBuildsByTemplate, (prev) => {
      const cur = prev[tplKey]
      if (!cur) return prev
      return { ...prev, [tplKey]: { ...cur, cancelling: false } }
    })
    showNotice('danger', `取消构建失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function handleToggleBuildLog(tplKey: string): Promise<void> {
  const cur = read(activeBuildsByTemplate)[tplKey]
  if (!cur) return
  const nextOpen = !cur.logOpen
  update(activeBuildsByTemplate, (prev) => {
    const item = prev[tplKey]
    if (!item) return prev
    return { ...prev, [tplKey]: { ...item, logOpen: nextOpen } }
  })
  if (nextOpen) {
    await fetchIncrementalBuildLog(tplKey)
  }
}

function handleDismissActiveBuild(tplKey: string): void {
  clearBuildPollTimer(tplKey)
  update(activeBuildsByTemplate, (prev) => {
    const next = { ...prev }
    delete next[tplKey]
    return next
  })
}

function clearDeployPollTimer(): void {
  if (deployPollTimer) {
    clearTimeout(deployPollTimer)
    deployPollTimer = null
  }
}

function recordSessionBuiltTag(entry: SessionBuiltTag): void {
  update(sessionBuiltTags, (prev) => {
    const filtered = prev.filter((item) => item.imageTag !== entry.imageTag)
    return [entry, ...filtered].slice(0, 16)
  })
}

function pickSessionBuiltTagForApp(
  app: Pick<CCloudApp, 'appId'>,
  runtime: AppRuntimeHealth | undefined
): SessionBuiltTag | null {
  const built = read(sessionBuiltTags)
  if (built.length === 0) return null
  const byApp = built.find((t) => t.appId && t.appId === app.appId)
  if (byApp) return byApp
  const primaryImageName = runtime?.primaryVersion?.imageName?.toLowerCase()
  if (primaryImageName) {
    const byImage = built.find((t) => t.imageName?.toLowerCase() === primaryImageName)
    if (byImage) return byImage
  }
  return built[0] ?? null
}

function makeRuntimeErrorRecord(
  app: Pick<CCloudApp, 'appId' | 'clusterId'>,
  errorMessage: string
): AppRuntimeHealth {
  return {
    appId: app.appId,
    clusterId: app.clusterId,
    versions: [],
    primaryVersion: null,
    pods: [],
    totalRestarts: 0,
    unreadyPods: 0,
    images: [],
    fetchedAt: Date.now(),
    fromCache: false,
    error: errorMessage
  }
}

async function fetchRuntimeForApp(
  projectPath: string,
  app: Pick<CCloudApp, 'appId' | 'clusterId'>,
  forceRefresh = false
): Promise<AppRuntimeHealth | null> {
  let env = read(cliStatus)
  if (!env || env.state === 'checking') {
    env = await (envCheckPromise ?? runEnvCheck(false))
  }
  if (!env || env.state !== 'ready') return null

  const key = detailKey(app.clusterId, app.appId)
  const existing = read(runtimeByApp)[key]
  if (!forceRefresh && existing && !existing.error) {
    return existing
  }

  const inFlight = runtimeInFlightPromises.get(key)
  if (inFlight && !forceRefresh) {
    return await inFlight
  }

  update(loadingRuntimeByApp, (prev) => ({ ...prev, [key]: true }))

  let promise!: Promise<AppRuntimeHealth | null>
  promise = (async (): Promise<AppRuntimeHealth | null> => {
    try {
      const res = await plugin.request(
        'hub.getAppRuntime',
        {
          projectPath,
          appId: app.appId,
          clusterId: app.clusterId,
          forceRefresh
        },
        { timeoutMs: 25_000 }
      )
      if (panelSignal?.aborted) return null
      if (res.authRequired) {
        set(cliStatus, {
          state: 'unauthenticated',
          cliPath: read(cliStatus)?.cliPath ?? null,
          version: read(cliStatus)?.version ?? null,
          message: res.error ?? 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login',
          checkedAt: Date.now()
        })
      }
      if (res.runtime) {
        update(runtimeByApp, (prev) => ({ ...prev, [key]: res.runtime! }))
        return res.runtime
      }
      if (!res.ok || res.error) {
        const errRecord = makeRuntimeErrorRecord(app, res.error ?? '拉取节点运行状态失败')
        update(runtimeByApp, (prev) => ({ ...prev, [key]: errRecord }))
        return errRecord
      }
      return null
    } catch (err) {
      if (panelSignal?.aborted) return null
      const msg = err instanceof Error ? err.message : String(err)
      const errRecord = makeRuntimeErrorRecord(app, msg || '拉取节点运行状态异常')
      update(runtimeByApp, (prev) => ({ ...prev, [key]: errRecord }))
      return errRecord
    } finally {
      if (runtimeInFlightPromises.get(key) === promise) {
        runtimeInFlightPromises.delete(key)
      }
      if (!panelSignal?.aborted && !runtimeInFlightPromises.has(key)) {
        update(loadingRuntimeByApp, (prev) => ({ ...prev, [key]: false }))
      }
    }
  })()

  runtimeInFlightPromises.set(key, promise)
  return await promise
}

async function fetchRoutesForApp(
  projectPath: string,
  app: Pick<CCloudApp, 'appId' | 'clusterId'>,
  forceRefresh = false
): Promise<AppRoutesSummary | null> {
  const env = read(cliStatus)
  if (!env || env.state !== 'ready') return null
  const key = detailKey(app.clusterId, app.appId)
  if (!forceRefresh && read(routesByApp)[key] && !read(routesByApp)[key].error) {
    return read(routesByApp)[key]
  }
  if (routesInFlightKeys.has(key)) return null
  routesInFlightKeys.add(key)
  update(loadingRoutesByApp, (prev) => ({ ...prev, [key]: true }))

  try {
    const res = await plugin.request(
      'hub.getAppRoutes',
      {
        projectPath,
        appId: app.appId,
        clusterId: app.clusterId,
        forceRefresh
      },
      { timeoutMs: 25_000 }
    )
    if (panelSignal?.aborted) return null
    if (res.routes) {
      update(routesByApp, (prev) => ({ ...prev, [key]: res.routes! }))
      return res.routes
    }
    return null
  } catch {
    return null
  } finally {
    routesInFlightKeys.delete(key)
    if (!panelSignal?.aborted) {
      update(loadingRoutesByApp, (prev) => ({ ...prev, [key]: false }))
    }
  }
}

async function ensureActiveEnvsRuntime(
  snap: ProjectSnapshot | null,
  selections: Record<string, string>,
  forceRefresh = false
): Promise<void> {
  if (!snap?.project || snap.apps.length === 0) return
  const env = read(cliStatus)
  if (!env || env.state !== 'ready') return
  if (!forceRefresh && panelVisibleAtom && !read(panelVisibleAtom)) return

  const filter = read(envFilter)
  const filteredApps =
    filter === 'test'
      ? snap.apps.filter((a) => a.envCategory === 'test')
      : filter === 'prod'
        ? snap.apps.filter((a) => a.envCategory === 'prod')
        : snap.apps
  const groups = groupAppsByLogicalService(
    filteredApps.length > 0 ? filteredApps : snap.apps,
    snap.details
  )
  const activeApps = groups
    .map((g) => {
      const selKey = selections[g.key]
      return g.apps.find((a) => detailKey(a.clusterId, a.appId) === selKey) ?? g.apps[0]
    })
    .filter((a): a is CCloudApp => Boolean(a))

  for (let i = 0; i < activeApps.length; i += 2) {
    if (panelSignal?.aborted) return
    const chunk = activeApps.slice(i, i + 2)
    await Promise.all(
      chunk.map((app) => fetchRuntimeForApp(snap.project!.path, app, forceRefresh))
    )
  }
}

function handleEnvFilterChange(nextFilter: EnvFilter): void {
  set(envFilter, nextFilter)
  void ensureActiveEnvsRuntime(read(snapshot), read(selectedEnvByGroup), false)
}

function handleToggleDeployDrawer(app: CCloudApp): void {
  if (isProEnvironment(app)) {
    showNotice('danger', '安全拦截：生产环境（PRO）禁止一键部署')
    return
  }
  const currentSnap = read(snapshot)
  if (!currentSnap?.project) return
  const appKey = detailKey(app.clusterId, app.appId)
  const existing = read(deployDrawer)
  if (existing && existing.appKey === appKey) {
    clearDeployPollTimer()
    set(deployDrawer, null)
    return
  }

  clearDeployPollTimer()
  set(localDebugDrawer, null)
  const rt = read(runtimeByApp)[appKey]
  const primary = rt?.primaryVersion ?? rt?.versions[0] ?? null
  const freshTag = pickSessionBuiltTagForApp(app, rt)?.imageTag
  const initialTag = freshTag ?? rt?.images[0]?.tag ?? primary?.imageTag ?? ''

  set(deployDrawer, {
    appKey,
    appId: app.appId,
    clusterId: app.clusterId,
    appVersionId: primary?.appVersionId ?? '',
    selectedTag: initialTag,
    submitting: false,
    polling: false,
    pollAttempts: 0,
    statusText: null,
    statusTone: 'neutral'
  })

  if (!rt || rt.error) {
    void fetchRuntimeForApp(currentSnap.project.path, app, true).then((loaded) => {
      if (panelSignal?.aborted || !loaded) return
      update(deployDrawer, (cur) => {
        if (!cur || cur.appKey !== appKey) return cur
        const pv = loaded.primaryVersion ?? loaded.versions[0] ?? null
        const built = pickSessionBuiltTagForApp(app, loaded)?.imageTag
        return {
          ...cur,
          appVersionId: cur.appVersionId || pv?.appVersionId || '',
          selectedTag: cur.selectedTag || built || loaded.images[0]?.tag || pv?.imageTag || ''
        }
      })
    })
  }
}

function scheduleDeployStatusPoll(projectPath: string, appKey: string): void {
  clearDeployPollTimer()
  if (panelSignal?.aborted) return
  deployPollTimer = setTimeout(() => {
    deployPollTimer = null
    void pollDeployStatusOnce(projectPath, appKey)
  }, DEPLOY_POLL_INTERVAL_MS)
}

async function pollDeployStatusOnce(projectPath: string, appKey: string): Promise<void> {
  if (panelSignal?.aborted) return
  const drawer = read(deployDrawer)
  if (!drawer || drawer.appKey !== appKey || !drawer.polling) {
    clearDeployPollTimer()
    return
  }

  const nextAttempts = drawer.pollAttempts + 1
  const rt = await fetchRuntimeForApp(
    projectPath,
    { appId: drawer.appId, clusterId: drawer.clusterId },
    true
  )
  if (panelSignal?.aborted) return
  const latest = read(deployDrawer)
  if (!latest || latest.appKey !== appKey || !latest.polling) return

  if (!rt) {
    if (nextAttempts >= MAX_DEPLOY_POLL_ATTEMPTS) {
      set(deployDrawer, {
        ...latest,
        polling: false,
        pollAttempts: nextAttempts,
        statusText: '部署状态轮询超时，请手动刷新运行状态核验',
        statusTone: 'warning'
      })
      return
    }
    set(deployDrawer, { ...latest, pollAttempts: nextAttempts })
    scheduleDeployStatusPoll(projectPath, appKey)
    return
  }

  const targetVer =
    rt.versions.find((v) => v.appVersionId === latest.appVersionId) ?? rt.primaryVersion
  const targetPods = rt.pods.filter(
    (p) => !latest.appVersionId || p.appVersionId === latest.appVersionId
  )
  const failedPod = targetPods.find((p) => {
    const phase = p.phase.toLowerCase()
    return phase === 'failed' || phase.includes('error') || phase.includes('crash')
  })

  if (failedPod) {
    clearDeployPollTimer()
    set(deployDrawer, {
      ...latest,
      polling: false,
      pollAttempts: nextAttempts,
      statusText: `部署异常：Pod ${failedPod.podName} 状态为 ${failedPod.phase}`,
      statusTone: 'danger'
    })
    showNotice('danger', `部署失败：${failedPod.phase}`)
    return
  }

  if (
    targetVer &&
    targetVer.imageTag === latest.selectedTag &&
    targetVer.replicaNum > 0 &&
    targetVer.availableReplicas >= targetVer.replicaNum &&
    targetVer.unavailableReplicas === 0
  ) {
    clearDeployPollTimer()
    set(deployDrawer, {
      ...latest,
      polling: false,
      pollAttempts: nextAttempts,
      statusText: `部署就绪 (${targetVer.availableReplicas}/${targetVer.replicaNum} Ready · ${targetVer.imageTag})`,
      statusTone: 'success'
    })
    showNotice('success', `部署就绪：${targetVer.imageTag}`)
    return
  }

  if (nextAttempts >= MAX_DEPLOY_POLL_ATTEMPTS) {
    clearDeployPollTimer()
    const readyHint = targetVer
      ? `${targetVer.availableReplicas}/${targetVer.replicaNum} Ready`
      : '等待中'
    set(deployDrawer, {
      ...latest,
      polling: false,
      pollAttempts: nextAttempts,
      statusText: `仍在滚动更新（${readyHint}），已停止自动轮询，可手动刷新`,
      statusTone: 'warning'
    })
    return
  }

  const progressHint = targetVer
    ? `滚动更新中 (${targetVer.availableReplicas}/${targetVer.replicaNum} Ready)…`
    : '正在等待版本就绪…'
  set(deployDrawer, {
    ...latest,
    pollAttempts: nextAttempts,
    statusText: progressHint,
    statusTone: 'accent'
  })
  scheduleDeployStatusPoll(projectPath, appKey)
}

async function handleConfirmDeploy(app: CCloudApp): Promise<void> {
  if (isProEnvironment(app)) {
    showNotice('danger', '安全拦截：生产环境（PRO）禁止一键部署')
    return
  }
  const currentSnap = read(snapshot)
  const drawer = read(deployDrawer)
  const appKey = detailKey(app.clusterId, app.appId)
  if (!currentSnap?.project || !drawer || drawer.appKey !== appKey || drawer.submitting) return
  if (!drawer.appVersionId || !drawer.selectedTag.trim()) {
    showNotice('warning', '请选择要部署的版本与镜像 Tag')
    return
  }

  set(deployDrawer, {
    ...drawer,
    submitting: true,
    statusText: '正在提交部署…',
    statusTone: 'accent'
  })

  try {
    const res = await plugin.request(
      'hub.deployApp',
      {
        projectPath: currentSnap.project.path,
        appId: app.appId,
        clusterId: app.clusterId,
        appVersionId: drawer.appVersionId,
        imageTag: drawer.selectedTag.trim(),
        envCategory: app.envCategory,
        envType: app.envType,
        envName: app.envName
      },
      { timeoutMs: 35_000 }
    )
    if (panelSignal?.aborted) return

    if (!res.ok) {
      update(deployDrawer, (cur) =>
        cur && cur.appKey === appKey
          ? { ...cur, submitting: false, statusText: res.message, statusTone: 'danger' as const }
          : cur
      )
      showNotice(res.authRequired ? 'warning' : 'danger', res.message)
      return
    }

    update(deployDrawer, (cur) =>
      cur && cur.appKey === appKey
        ? {
            ...cur,
            submitting: false,
            polling: true,
            pollAttempts: 0,
            statusText: res.message,
            statusTone: 'accent' as const
          }
        : cur
    )
    showNotice('success', res.message)
    scheduleDeployStatusPoll(currentSnap.project.path, appKey)
  } catch (err) {
    if (panelSignal?.aborted) return
    const msg = `部署请求失败: ${err instanceof Error ? err.message : String(err)}`
    update(deployDrawer, (cur) =>
      cur && cur.appKey === appKey
        ? { ...cur, submitting: false, statusText: msg, statusTone: 'danger' as const }
        : cur
    )
    showNotice('danger', msg)
  }
}

function handleStopDeployPoll(): void {
  clearDeployPollTimer()
  update(deployDrawer, (cur) =>
    cur
      ? {
          ...cur,
          polling: false,
          statusText: '已停止状态轮询，可手动刷新',
          statusTone: 'neutral' as const
        }
      : cur
  )
}

async function handleToggleLocalDebugDrawer(app: CCloudApp): Promise<void> {
  if (isProEnvironment(app)) {
    showNotice('danger', '安全拦截：生产环境（PRO）禁止本地联调')
    return
  }
  const currentSnap = read(snapshot)
  if (!currentSnap?.project) return
  const appKey = detailKey(app.clusterId, app.appId)
  const existing = read(localDebugDrawer)
  if (existing && existing.appKey === appKey) {
    set(localDebugDrawer, null)
    return
  }

  clearDeployPollTimer()
  set(deployDrawer, null)
  set(localDebugDrawer, {
    appKey,
    appId: app.appId,
    clusterId: app.clusterId,
    loading: true,
    mutating: false,
    unsupported: false,
    error: null,
    rules: [],
    suggestedLocalIp: null,
    matchExpression: '',
    localAddr: ''
  })

  try {
    const res = await plugin.request(
      'hub.getLocalDebugConfig',
      {
        projectPath: currentSnap.project.path,
        appId: app.appId,
        clusterId: app.clusterId,
        envCategory: app.envCategory,
        envType: app.envType,
        envName: app.envName
      },
      { timeoutMs: 20_000 }
    )
    if (panelSignal?.aborted) return
    update(localDebugDrawer, (cur) => {
      if (!cur || cur.appKey !== appKey) return cur
      const defaultAddr =
        cur.localAddr || (res.suggestedLocalIp ? `${res.suggestedLocalIp}:8080` : '')
      return {
        ...cur,
        loading: false,
        unsupported: Boolean(res.unsupported),
        error: res.ok ? null : res.error ?? '获取联调配置失败',
        rules: res.rules,
        suggestedLocalIp: res.suggestedLocalIp,
        localAddr: defaultAddr
      }
    })
  } catch (err) {
    if (panelSignal?.aborted) return
    update(localDebugDrawer, (cur) =>
      cur && cur.appKey === appKey
        ? {
            ...cur,
            loading: false,
            error: err instanceof Error ? err.message : String(err)
          }
        : cur
    )
  }
}

async function handleSaveLocalDebugRule(
  app: CCloudApp,
  override?: { matchExpression: string; localAddr: string }
): Promise<void> {
  if (isProEnvironment(app)) {
    showNotice('danger', '安全拦截：生产环境（PRO）禁止本地联调')
    return
  }
  const currentSnap = read(snapshot)
  const drawer = read(localDebugDrawer)
  const appKey = detailKey(app.clusterId, app.appId)
  if (!currentSnap?.project || !drawer || drawer.appKey !== appKey || drawer.mutating) return

  const matchExpression = (override?.matchExpression ?? drawer.matchExpression).trim()
  const localAddr = (override?.localAddr ?? drawer.localAddr).trim()
  if (!matchExpression || !localAddr) {
    showNotice('warning', '请填写匹配表达式与本机地址（如 10.0.0.8:8080）')
    return
  }

  update(localDebugDrawer, (cur) =>
    cur && cur.appKey === appKey ? { ...cur, mutating: true, error: null } : cur
  )

  try {
    const res = await plugin.request(
      'hub.addLocalDebugConfig',
      {
        projectPath: currentSnap.project.path,
        appId: app.appId,
        clusterId: app.clusterId,
        envCategory: app.envCategory,
        envType: app.envType,
        envName: app.envName,
        matchExpression,
        localAddr
      },
      { timeoutMs: 20_000 }
    )
    if (panelSignal?.aborted) return
    update(localDebugDrawer, (cur) => {
      if (!cur || cur.appKey !== appKey) return cur
      return {
        ...cur,
        mutating: false,
        rules: res.ok ? res.rules : cur.rules,
        error: res.ok ? null : res.message
      }
    })
    showNotice(res.ok ? 'success' : res.authRequired ? 'warning' : 'danger', res.message)
  } catch (err) {
    if (panelSignal?.aborted) return
    const msg = err instanceof Error ? err.message : String(err)
    update(localDebugDrawer, (cur) =>
      cur && cur.appKey === appKey ? { ...cur, mutating: false, error: msg } : cur
    )
    showNotice('danger', `保存联调规则失败: ${msg}`)
  }
}

async function handleDisableLocalDebugRule(app: CCloudApp, matchExpression: string): Promise<void> {
  if (isProEnvironment(app)) {
    showNotice('danger', '安全拦截：生产环境（PRO）禁止本地联调')
    return
  }
  const currentSnap = read(snapshot)
  const drawer = read(localDebugDrawer)
  const appKey = detailKey(app.clusterId, app.appId)
  if (!currentSnap?.project || !drawer || drawer.appKey !== appKey || drawer.mutating) return

  update(localDebugDrawer, (cur) =>
    cur && cur.appKey === appKey ? { ...cur, mutating: true, error: null } : cur
  )

  try {
    const res = await plugin.request(
      'hub.disableLocalDebugConfig',
      {
        projectPath: currentSnap.project.path,
        appId: app.appId,
        clusterId: app.clusterId,
        envCategory: app.envCategory,
        envType: app.envType,
        envName: app.envName,
        matchExpression
      },
      { timeoutMs: 20_000 }
    )
    if (panelSignal?.aborted) return
    update(localDebugDrawer, (cur) => {
      if (!cur || cur.appKey !== appKey) return cur
      return {
        ...cur,
        mutating: false,
        rules: res.ok ? res.rules : cur.rules,
        error: res.ok ? null : res.message
      }
    })
    showNotice(res.ok ? 'success' : res.authRequired ? 'warning' : 'danger', res.message)
  } catch (err) {
    if (panelSignal?.aborted) return
    const msg = err instanceof Error ? err.message : String(err)
    update(localDebugDrawer, (cur) =>
      cur && cur.appKey === appKey ? { ...cur, mutating: false, error: msg } : cur
    )
    showNotice('danger', `停用联调规则失败: ${msg}`)
  }
}

function handleToggleRoutesOpen(app: CCloudApp, open: boolean): void {
  const key = detailKey(app.clusterId, app.appId)
  update(routesOpenByApp, (prev) => ({ ...prev, [key]: open }))
  if (open) {
    const currentSnap = read(snapshot)
    if (currentSnap?.project) {
      void fetchRoutesForApp(currentSnap.project.path, app, false)
    }
  }
}

async function handleLoadPipelines(forceRefresh = false): Promise<void> {
  const currentSnap = read(snapshot)
  if (!currentSnap?.project) return
  const env = read(cliStatus)
  if (!env || env.state !== 'ready') return

  update(pipelinesState, (prev) => ({ ...prev, loading: true, error: null }))
  try {
    const res = await plugin.request(
      'hub.loadPipelines',
      {
        projectPath: currentSnap.project.path,
        forceRefresh
      },
      { timeoutMs: 30_000 }
    )
    if (panelSignal?.aborted) return
    set(pipelinesState, {
      loading: false,
      loaded: true,
      items: res.pipelines,
      pendingCount: res.pendingCount,
      error: res.ok ? null : res.error ?? '查询流水线失败'
    })
  } catch (err) {
    if (panelSignal?.aborted) return
    update(pipelinesState, (prev) => ({
      ...prev,
      loading: false,
      loaded: true,
      error: err instanceof Error ? err.message : String(err)
    }))
  }
}

function handleTogglePipelinesSection(open: boolean): void {
  set(pipelinesSectionOpen, open)
  if (open && !read(pipelinesState).loaded && !read(pipelinesState).loading) {
    void handleLoadPipelines(false)
  }
}

function makeDbRowKey(app: CCloudApp, db: AppDatabaseInfo): string {
  return `${app.clusterId}:${app.appId}:${db.engine}:${db.identity}:${db.resourceId ?? ''}:${db.host ?? ''}`
}

function handleToggleDbChangeDrawer(app: CCloudApp, envLabel: string, db: AppDatabaseInfo): void {
  if (!isEligibleDatabaseChangeRow(db)) {
    showNotice('warning', `当前数据库类型 ${db.engine} 不支持数据库变更流水线`)
    return
  }
  const dbRowKey = makeDbRowKey(app, db)
  const existing = read(dbChangeDrawer)
  if (existing && existing.dbRowKey === dbRowKey) {
    set(dbChangeDrawer, null)
    return
  }
  set(dbChangeDrawer, {
    dbRowKey,
    appId: app.appId,
    appClusterId: app.clusterId,
    appTeamId: app.teamId,
    isPro: isProEnvironment(app),
    envLabel,
    db,
    sql: '',
    needDbaApproval: false,
    needVerify: false,
    verifyStep: '',
    auditing: false,
    auditResult: null,
    confirming: false,
    submitting: false,
    submitResult: null,
    checkingStatus: false,
    statusCheckItem: null,
    statusCheckCandidates: [],
    statusCheckError: null
  })
}

async function handleAuditDatabaseSql(): Promise<void> {
  const currentSnap = read(snapshot)
  const drawer = read(dbChangeDrawer)
  if (!currentSnap?.project || !drawer || drawer.auditing || !drawer.db.resourceId) return
  if (!drawer.sql.trim()) {
    showNotice('warning', '请先输入要预审的 SQL 语句')
    return
  }

  set(dbChangeDrawer, { ...drawer, auditing: true, auditResult: null })
  try {
    const res = await plugin.request(
      'hub.auditDatabaseSql',
      {
        projectPath: currentSnap.project.path,
        clusterId: drawer.db.clusterId,
        resourceId: drawer.db.resourceId,
        engine: drawer.db.engine,
        sql: drawer.sql,
        ...(drawer.needDbaApproval ? { needDbaApproval: true } : {}),
        ...(drawer.needVerify ? { needVerify: true } : {}),
        ...(drawer.needVerify && drawer.verifyStep.trim()
          ? { verifyStep: drawer.verifyStep.trim() }
          : {})
      },
      { timeoutMs: 50_000 }
    )
    if (panelSignal?.aborted) return
    update(dbChangeDrawer, (cur) =>
      cur && cur.dbRowKey === drawer.dbRowKey ? { ...cur, auditing: false, auditResult: res } : cur
    )
    if (res.authRequired) {
      showNotice('warning', res.error ?? 'ccloud-cli 登录已失效')
    }
  } catch (err) {
    if (panelSignal?.aborted) return
    const msg = err instanceof Error ? err.message : String(err)
    update(dbChangeDrawer, (cur) =>
      cur && cur.dbRowKey === drawer.dbRowKey
        ? {
            ...cur,
            auditing: false,
            auditResult: {
              ok: false,
              passed: false,
              summary: 'SQL 预审请求异常',
              warnings: [msg],
              details: [],
              error: msg
            }
          }
        : cur
    )
  }
}

async function handleConfirmStartDbChange(): Promise<void> {
  const currentSnap = read(snapshot)
  const drawer = read(dbChangeDrawer)
  if (
    !currentSnap?.project ||
    !drawer ||
    !drawer.confirming ||
    drawer.submitting ||
    !drawer.db.resourceId
  ) {
    return
  }
  if (!drawer.sql.trim()) {
    showNotice('warning', 'SQL 不能为空')
    return
  }

  set(dbChangeDrawer, { ...drawer, submitting: true })
  try {
    const res = await plugin.request(
      'hub.startDatabaseChange',
      {
        projectPath: currentSnap.project.path,
        clusterId: drawer.db.clusterId,
        resourceId: drawer.db.resourceId,
        engine: drawer.db.engine,
        sql: drawer.sql,
        ...(drawer.needDbaApproval ? { needDbaApproval: true } : {}),
        ...(drawer.needVerify ? { needVerify: true } : {}),
        ...(drawer.needVerify && drawer.verifyStep.trim()
          ? { verifyStep: drawer.verifyStep.trim() }
          : {}),
        confirmed: true
      },
      { timeoutMs: 50_000 }
    )
    if (panelSignal?.aborted) return
    update(dbChangeDrawer, (cur) =>
      cur && cur.dbRowKey === drawer.dbRowKey
        ? {
            ...cur,
            confirming: false,
            submitting: false,
            submitResult: res,
            statusCheckItem: null,
            statusCheckCandidates: [],
            statusCheckError: null
          }
        : cur
    )
    if (res.outcome === 'started_confirmed') {
      showNotice('success', res.message)
    } else if (res.outcome === 'started_unconfirmed' || res.outcome === 'outcome_unknown') {
      showNotice('warning', res.message)
    } else {
      showNotice(res.authRequired ? 'warning' : 'danger', res.message)
    }
  } catch (err) {
    if (panelSignal?.aborted) return
    const msg = err instanceof Error ? err.message : String(err)
    update(dbChangeDrawer, (cur) =>
      cur && cur.dbRowKey === drawer.dbRowKey
        ? {
            ...cur,
            confirming: false,
            submitting: false,
            submitResult: {
              ok: false,
              outcome: 'outcome_unknown' as const,
              psdcloudId: null,
              pipelineId: null,
              pipelineState: null,
              templateCode: null,
              pipelineUrl: null,
              currentSeq: null,
              warning: '请求过程出现异常，后端可能已受理，严禁自动重试，请点击「查流水线状态」只读确认',
              message: `状态未知（请勿重试）: ${msg}`
            }
          }
        : cur
    )
  }
}

async function handleCheckDbChangePipelineStatus(): Promise<void> {
  const currentSnap = read(snapshot)
  const drawer = read(dbChangeDrawer)
  if (!currentSnap?.project || !drawer || !drawer.submitResult || drawer.checkingStatus) return

  update(dbChangeDrawer, (cur) =>
    cur && cur.dbRowKey === drawer.dbRowKey
      ? { ...cur, checkingStatus: true, statusCheckError: null }
      : cur
  )

  try {
    const sr = drawer.submitResult
    if (sr.psdcloudId && sr.pipelineId) {
      const res = await plugin.request(
        'hub.getPipelineSummary',
        {
          psdcloudId: sr.psdcloudId,
          pipelineId: sr.pipelineId
        },
        { timeoutMs: 20_000 }
      )
      if (panelSignal?.aborted) return
      update(dbChangeDrawer, (cur) =>
        cur && cur.dbRowKey === drawer.dbRowKey
          ? {
              ...cur,
              checkingStatus: false,
              statusCheckItem: res.item,
              statusCheckError: res.ok ? null : res.error ?? '查询流水线摘要失败'
            }
          : cur
      )
      return
    }

    const res = await plugin.request(
      'hub.searchDatabaseChangePipelines',
      {
        projectPath: currentSnap.project.path,
        teamId: drawer.appTeamId,
        resourceId: drawer.db.resourceId
      },
      { timeoutMs: 20_000 }
    )
    if (panelSignal?.aborted) return
    update(dbChangeDrawer, (cur) =>
      cur && cur.dbRowKey === drawer.dbRowKey
        ? {
            ...cur,
            checkingStatus: false,
            statusCheckCandidates: res.pipelines,
            statusCheckError: res.ok ? null : res.error ?? '查询数据库变更流水线失败'
          }
        : cur
    )
  } catch (err) {
    if (panelSignal?.aborted) return
    update(dbChangeDrawer, (cur) =>
      cur && cur.dbRowKey === drawer.dbRowKey
        ? {
            ...cur,
            checkingStatus: false,
            statusCheckError: err instanceof Error ? err.message : String(err)
          }
        : cur
    )
  }
}

async function handleOpenInDbStudio(app: CCloudApp, db: AppDatabaseInfo): Promise<void> {
  const currentSnap = read(snapshot)
  if (!currentSnap?.project || !isEligibleDbStudioRow(db) || !db.resourceId) return
  const dbKey = makeDbRowKey(app, db)
  if (read(openingDbStudioKey) === dbKey) return
  set(openingDbStudioKey, dbKey)
  update(dbStudioErrorByRow, (prev) => {
    if (!(dbKey in prev)) return prev
    const next = { ...prev }
    delete next[dbKey]
    return next
  })

  const targetWorkspaceHint =
    currentSnap.mode === 'manual'
      ? (currentSnap.project.workspaceIds[0] ?? currentSnap.focusedWorkspaceId)
      : currentSnap.focusedWorkspaceId

  try {
    const res = await plugin.request(
      'hub.openInDbStudio',
      {
        projectPath: currentSnap.project.path,
        workspaceId: targetWorkspaceHint,
        clusterId: db.clusterId,
        resourceId: db.resourceId,
        engine: db.engine,
        database: db.identity,
        env: app.displayName || app.envName,
        host: db.host,
        port: db.port,
        appName: app.appName,
        instanceId: db.instanceId
      },
      { timeoutMs: 15_000 }
    )
    if (panelSignal?.aborted) return
    if (!res.ok) {
      update(dbStudioErrorByRow, (prev) => ({ ...prev, [dbKey]: res.message }))
    }
    showNotice(res.ok ? 'success' : 'warning', res.message)
  } catch (err) {
    if (panelSignal?.aborted) return
    const msg = `打开 DB Studio 失败: ${err instanceof Error ? err.message : String(err)}`
    update(dbStudioErrorByRow, (prev) => ({ ...prev, [dbKey]: msg }))
    showNotice('danger', msg)
  } finally {
    if (!panelSignal?.aborted && read(openingDbStudioKey) === dbKey) {
      set(openingDbStudioKey, null)
    }
  }
}

function handleProjectSelect(nextValue: string): void {
  set(selectedProjectValue, nextValue)
  set(statusNotice, null)
  void loadSelectedProject({ refreshList: false, selectionOverride: nextValue })
}

async function handleRefreshAll(): Promise<void> {
  const env = read(cliStatus)
  if (!env || env.state !== 'ready') {
    await runEnvCheck(true)
    return
  }
  const current = read(snapshot)
  if (current && (current.apps.length > 0 || getEffectiveTemplates(current).length > 0)) {
    const searchedIds = current.project
      ? (read(searchedTemplatesByProject)[current.project.path] ?? []).map((t) => t.templateId)
      : []
    const tasks: Promise<unknown>[] = [
      triggerDetailsFetch(current, true),
      triggerBuildTemplatesFetch(current, { forceRefresh: true, extraTemplateIds: searchedIds }),
      ensureActiveEnvsRuntime(current, read(selectedEnvByGroup), true)
    ]
    if (read(pipelinesSectionOpen)) {
      tasks.push(handleLoadPipelines(true))
    }
    await Promise.all(tasks)
  } else {
    await loadSelectedProject({ refreshList: true })
  }
}

export function setup(ctx: PanelContext): () => void {
  panelSignal = ctx.signal
  panelVisibleAtom = ctx.visible
  set(selectedProjectValue, AUTO_VALUE)
  set(buildConfirmDraft, null)
  set(activeBuildsByTemplate, {})
  set(searchedTemplatesByProject, {})
  set(sessionBuiltTags, [])
  set(runtimeByApp, {})
  set(loadingRuntimeByApp, {})
  set(deployDrawer, null)
  set(localDebugDrawer, null)
  set(routesByApp, {})
  set(loadingRoutesByApp, {})
  set(routesOpenByApp, {})
  set(pipelinesSectionOpen, false)
  set(pipelinesState, {
    loading: false,
    loaded: false,
    items: [],
    pendingCount: null,
    error: null
  })
  set(dbChangeDrawer, null)
  set(openingDbStudioKey, null)
  set(dbStudioErrorByRow, {})
  runtimeInFlightPromises.clear()
  routesInFlightKeys.clear()
  clearDeployPollTimer()
  envCheckPromise = null
  lastVisibleState = read(ctx.visible)
  visibilitySyncScheduled = false
  lastWorkspaceKey = null
  lastKnownWorkspaceId = null
  lastLoadedAutoKey = null
  latestWorkspaceId = null
  latestWorkspaceBranch = null
  latestWorkspaceDisplayName = null
  projectLoadSeq = 0
  detailRequestSeq = 0
  templateRequestSeq = 0
  activeDetailToken = null
  activeDetailAbort = null
  activeTemplateToken = null
  activeTemplateAbort = null
  clearAllBuildPollTimers()

  const scheduleWorkspaceUpdate = (hint: WorkspaceHint) => {
    const wsId = hint.workspaceId ?? ''
    const branch = hint.branch ?? ''
    const displayName = hint.displayName ?? ''
    const dedupeKey = `${wsId}|${branch}`

    const isGenuineWorkspaceSwitch = Boolean(
      wsId && lastKnownWorkspaceId && wsId !== lastKnownWorkspaceId
    )
    if (wsId) {
      lastKnownWorkspaceId = wsId
    }

    if (!isGenuineWorkspaceSwitch && dedupeKey === lastWorkspaceKey) {
      return
    }
    lastWorkspaceKey = dedupeKey
    latestWorkspaceId = wsId || null
    latestWorkspaceBranch = branch || null
    latestWorkspaceDisplayName = displayName || null

    if (isGenuineWorkspaceSwitch && read(selectedProjectValue) !== AUTO_VALUE) {
      set(selectedProjectValue, AUTO_VALUE)
    }

    if (workspaceDebounceTimer) {
      clearTimeout(workspaceDebounceTimer)
    }
    workspaceDebounceTimer = setTimeout(() => {
      workspaceDebounceTimer = null
      if (ctx.signal.aborted) return
      if (
        read(selectedProjectValue) === AUTO_VALUE &&
        (isGenuineWorkspaceSwitch || dedupeKey !== lastLoadedAutoKey)
      ) {
        void loadSelectedProject({
          refreshList: true,
          workspaceHint: {
            workspaceId: latestWorkspaceId,
            branch: latestWorkspaceBranch,
            displayName: latestWorkspaceDisplayName
          }
        })
      }
    }, WORKSPACE_DEBOUNCE_MS)
  }

  ctx.subscriptions.push(
    plugin.on('hub.envChanged', (env) => {
      if (ctx.signal.aborted) return
      set(cliStatus, env)
    })
  )

  ctx.subscriptions.push(
    plugin.on('hub.detailsUpdated', (evt) => {
      if (ctx.signal.aborted) return
      if (evt.requestToken !== activeDetailToken) return
      update(snapshot, (current) => {
        if (!current || current.project?.path !== evt.projectPath) return current
        return {
          ...current,
          details: { ...current.details, ...evt.details }
        }
      })
    })
  )

  ctx.subscriptions.push(
    plugin.on('hub.buildTemplatesUpdated', (evt) => {
      if (ctx.signal.aborted) return
      if (evt.requestToken !== activeTemplateToken) return
      update(snapshot, (current) => {
        if (!current || current.project?.path !== evt.projectPath) return current
        return {
          ...current,
          templateDetails: { ...(current.templateDetails ?? {}), ...evt.templateDetails }
        }
      })
    })
  )

  ctx.subscriptions.push(
    plugin.on('hub.workspaceChanged', (evt) => {
      if (ctx.signal.aborted) return
      scheduleWorkspaceUpdate({
        workspaceId: evt.workspaceId ?? null,
        branch: evt.branch ?? null,
        displayName: evt.displayName ?? null
      })
    })
  )

  ctx.subscriptions.push(
    plugin.on('hub.projectsChanged', () => {
      if (ctx.signal.aborted) return
      void plugin
        .request('hub.listProjects')
        .then((res) => {
          if (ctx.signal.aborted) return
          set(projects, res.projects)
        })
        .catch(() => {})
    })
  )

  ctx.subscriptions.push(
    on('workspace.changed', (payload) => {
      scheduleWorkspaceUpdate({
        workspaceId: payload.context?.workspaceId ?? null,
        branch: payload.context?.branch ?? null,
        displayName: payload.context?.displayName ?? null
      })
    })
  )

  void loadSelectedProject({ refreshList: true })
  void runEnvCheck(false)

  return () => {
    if (workspaceDebounceTimer) {
      clearTimeout(workspaceDebounceTimer)
      workspaceDebounceTimer = null
    }
    if (noticeDismissTimer) {
      clearTimeout(noticeDismissTimer)
      noticeDismissTimer = null
    }
    clearAllBuildPollTimers()
    clearDeployPollTimer()
    abortInFlightDetails()
    abortInFlightTemplates()
    panelSignal = null
    panelVisibleAtom = null
  }
}

/**
 * Maps a CCloud deployment environment to its semantic Orca tone:
 * - `pro` / `prod` (`envCategory === 'prod'`) -> `'accent'` (blue)
 * - `test` / `test*` / `fat` / `fatone` / `uat` / `sit` / `pre` -> `'danger'` (red)
 * - `dev` / `dev*` / `develop` -> `'success'` (green)
 */
export function getEnvTone(
  app: Pick<CCloudApp, 'envCategory' | 'envType' | 'envName' | 'displayName'>
): Tone {
  if (app.envCategory === 'prod') return 'accent'
  const tokens = [app.envName, app.displayName, app.envType]
    .map((s) => s?.trim().toLowerCase() ?? '')
    .filter(Boolean)

  const isRedTest = tokens.some(
    (t) =>
      t === 'test' ||
      t.startsWith('test') ||
      t === 'fat' ||
      t.startsWith('fat') ||
      t === 'uat' ||
      t.startsWith('uat') ||
      t === 'sit' ||
      t === 'pre'
  )
  if (isRedTest) return 'danger'

  const isDev = tokens.some((t) => t === 'dev' || /^dev[-_0-9]/.test(t) || t === 'develop')
  if (isDev) return 'success'

  return 'danger'
}

export function getBuildPhaseTone(phase: BuildTaskPhase): Tone {
  switch (phase) {
    case 'succeeded':
      return 'success'
    case 'failed':
      return 'danger'
    case 'running':
      return 'accent'
    case 'cancelled':
      return 'warning'
    default:
      return 'neutral'
  }
}

export function formatShortBuildType(
  buildName: string | null | undefined,
  taskCode: string | null | undefined
): string | null {
  const code = taskCode?.trim().toUpperCase() || ''
  if (code.includes('MAVEN_JAR')) return 'Maven'
  if (code.includes('MAVEN_WAR')) return 'War'
  if (code.includes('NGINX')) return 'Nginx'
  if (code.includes('NPM')) return 'NPM'
  if (code.includes('NODE')) return 'Node'
  if (code.includes('GOLANG')) return 'Go'
  if (code.includes('PYTHON')) return 'Python'
  if (code.includes('RUST')) return 'Rust'
  if (code.includes('ANDROID')) return 'Android'
  if (code.includes('WITHOUT_IMAGE')) return 'NoImage'
  if (code.includes('DOT_NET')) return '.NET'
  if (code.includes('CPP')) return 'C++'

  const name = buildName?.trim()
  if (!name) return null
  return name.replace(/Build$/i, '') || name
}

function formatCompactBranch(branch: string | null | undefined): string | null {
  const trimmed = branch?.trim()
  if (!trimmed) return null
  if (trimmed.length <= 14) return trimmed
  return `${trimmed.slice(0, 13)}…`
}

export function formatBaseEnvLabel(app: CCloudApp): string {
  const display = app.displayName?.trim() || app.envName?.trim() || app.envType
  if (app.envCategory === 'prod') {
    if (display && !PROD_GENERIC_ENV_NAMES.has(display.toLowerCase())) {
      return `PRO · ${display}`
    }
    if (app.envName && !PROD_GENERIC_ENV_NAMES.has(app.envName.toLowerCase())) {
      return `PRO · ${app.envName}`
    }
    return 'PRO'
  }
  return display
}

export function formatCleanClusterSubtitle(
  app: CCloudApp,
  detail: AppComprehensiveSummary | undefined
): string {
  const clusterName = detail?.clusterName?.trim() || app.clusterName?.trim()
  const clusterLabel = clusterName ? `${clusterName} (${app.clusterId})` : `Cluster ${app.clusterId}`
  const parts: string[] = [clusterLabel]

  if (app.teamName?.trim()) {
    parts.push(app.teamName.trim())
  }

  const envName = app.envName?.trim()
  if (
    envName &&
    envName.toLowerCase() !== app.displayName.trim().toLowerCase() &&
    !PROD_GENERIC_ENV_NAMES.has(envName.toLowerCase()) &&
    !HEX_HASH_RE.test(envName)
  ) {
    parts.push(envName)
  }

  return parts.join(' · ')
}

export function buildUniqueEnvLabels(
  apps: readonly CCloudApp[],
  detailsMap: Record<string, AppComprehensiveSummary>
): Map<string, string> {
  const baseLabels = new Map<string, string>()
  const counts = new Map<string, number>()

  for (const app of apps) {
    const key = detailKey(app.clusterId, app.appId)
    const label = formatBaseEnvLabel(app)
    baseLabels.set(key, label)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }

  const finalLabels = new Map<string, string>()
  const used = new Map<string, number>()

  for (const app of apps) {
    const key = detailKey(app.clusterId, app.appId)
    const base = baseLabels.get(key) ?? formatBaseEnvLabel(app)
    let candidate = base

    if ((counts.get(base) ?? 0) > 1) {
      const detail = detailsMap[key]
      const clusterTag = detail?.clusterName ?? app.clusterName ?? `C${app.clusterId}`
      candidate = `${base} · ${clusterTag}`
      if ((used.get(candidate) ?? 0) > 0) {
        candidate = `${base} · #${app.appId.slice(0, 6)}`
      }
    }

    used.set(candidate, (used.get(candidate) ?? 0) + 1)
    finalLabels.set(key, candidate)
  }

  return finalLabels
}

export function deriveLogicalAppKey(appName: string): string {
  const trimmed = appName.trim()
  const stripped = trimmed.replace(APP_ENV_SUFFIX_RE, '').trim()
  return (stripped || trimmed).toLowerCase()
}

export type AppGroup = {
  key: string
  title: string
  apps: CCloudApp[]
  testApps: CCloudApp[]
  prodApps: CCloudApp[]
  sharedApolloAppId: string | null
  envLabels: Map<string, string>
}

export function groupAppsByLogicalService(
  apps: readonly CCloudApp[],
  detailsMap: Record<string, AppComprehensiveSummary>
): AppGroup[] {
  const buckets = new Map<string, CCloudApp[]>()
  for (const app of apps) {
    const key = deriveLogicalAppKey(app.appName)
    const list = buckets.get(key)
    if (list) list.push(app)
    else buckets.set(key, [app])
  }

  const groups: AppGroup[] = []
  for (const [key, groupApps] of buckets.entries()) {
    const cleanNamed = groupApps.find((a) => !APP_ENV_SUFFIX_RE.test(a.appName))
    const fallbackTitle =
      groupApps[0].appName.replace(APP_ENV_SUFFIX_RE, '').trim() || groupApps[0].appName
    const title = cleanNamed?.appName ?? fallbackTitle

    const testApps = groupApps.filter((a) => a.envCategory === 'test')
    const prodApps = groupApps.filter((a) => a.envCategory === 'prod')

    const apolloIds = new Set<string>()
    let missingApolloCount = 0
    for (const app of groupApps) {
      const id = detailsMap[detailKey(app.clusterId, app.appId)]?.apolloAppId
      if (id) apolloIds.add(id)
      else missingApolloCount++
    }
    const sharedApolloAppId =
      apolloIds.size === 1 && missingApolloCount === 0 ? [...apolloIds][0] : null

    groups.push({
      key,
      title,
      apps: [...testApps, ...prodApps],
      testApps,
      prodApps,
      sharedApolloAppId,
      envLabels: buildUniqueEnvLabels(groupApps, detailsMap)
    })
  }

  groups.sort((a, b) => a.title.localeCompare(b.title))
  return groups
}

function resolveRepoSharedApollo(
  apps: readonly CCloudApp[],
  detailsMap: Record<string, AppComprehensiveSummary>
): { appId: string; url: string | null } | null {
  const ids = new Set<string>()
  let preferredUrl: string | null = null

  for (const app of apps) {
    const detail = detailsMap[detailKey(app.clusterId, app.appId)]
    if (!detail?.apolloAppId) continue
    ids.add(detail.apolloAppId)
    if (!preferredUrl && detail.apolloUrl) {
      preferredUrl = detail.apolloUrl
    }
  }

  if (ids.size !== 1) return null
  return { appId: [...ids][0], url: preferredUrl }
}

function getEffectiveDatabases(
  app: CCloudApp,
  detail: AppComprehensiveSummary | undefined
): AppDatabaseInfo[] {
  if (detail && !detail.error && detail.databases.length > 0) {
    return detail.databases
  }
  return app.databases
}

function matchesSearch(
  app: CCloudApp,
  detail: AppComprehensiveSummary | undefined,
  query: string
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const dbs = getEffectiveDatabases(app, detail)
  const haystack = [
    app.appName,
    app.appId,
    app.envName,
    app.envType,
    app.displayName,
    formatBaseEnvLabel(app),
    app.teamName ?? '',
    app.projectName ?? '',
    String(app.clusterId),
    detail?.clusterName ?? app.clusterName ?? '',
    detail?.apolloAppId ?? '',
    ...dbs.flatMap((d) => [d.engine, d.name, d.identity, d.host ?? '', d.port ? String(d.port) : ''])
  ]
    .join(' ')
    .toLowerCase()
  return haystack.includes(q)
}

function renderEnvOnboarding(env: CliEnvironmentStatus | null, checking: boolean) {
  if (!env || env.state === 'ready' || env.state === 'checking') return null

  if (env.state === 'missing') {
    return (
      <Callout
        tone="warning"
        title="未检测到 ccloud-cli（本地 GitLab 与 .ccloud.yml 仍可用）"
        icon="warning"
      >
        <Stack gap="xs">
          <Text size="xs">
            如需自动拉取 Apollo、日志、APM、运行态数据库依赖、触发构建或初始化配置，请在终端手动安装：
          </Text>
          <Code block>{NPM_INSTALL_CMD}</Code>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="copy"
              onPress={() => copyText(NPM_INSTALL_CMD, 'npm 安装命令')}
            >
              复制 npm
            </Button>
            <Button
              size="xs"
              variant="outline"
              icon="copy"
              onPress={() => copyText(PNPM_INSTALL_CMD, 'pnpm 安装命令')}
            >
              复制 pnpm
            </Button>
            <Button
              size="xs"
              variant="solid"
              icon="refresh"
              disabled={checking}
              onPress={() => runEnvCheck(true)}
            >
              重新检测
            </Button>
          </Row>
        </Stack>
      </Callout>
    )
  }

  if (env.state === 'unauthenticated') {
    return (
      <Callout tone="warning" title="ccloud-cli 尚未登录" icon="warning">
        <Stack gap="xs">
          <Text size="xs">
            {`检测到 ${env.cliPath ?? 'ccloud-cli'} 未登录或会话已过期（[AUTH_REQUIRED]），请在终端执行登录：`}
          </Text>
          <Code block>{AUTH_LOGIN_CMD}</Code>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="copy"
              onPress={() => copyText(AUTH_LOGIN_CMD, '登录命令')}
            >
              复制登录命令
            </Button>
            <Button
              size="xs"
              variant="solid"
              icon="refresh"
              disabled={checking}
              onPress={() => runEnvCheck(true)}
            >
              重新检测
            </Button>
          </Row>
        </Stack>
      </Callout>
    )
  }

  return (
    <Callout tone="danger" title="ccloud-cli 环境检测异常" icon="error">
      <Stack gap="xs">
        <Text size="xs">{env.message ?? '无法连接鲸云服务，请检查内网或 VPN 状态'}</Text>
        <Row gap="xs">
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={checking}
            onPress={() => runEnvCheck(true)}
          >
            重新检测
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function getPipelineStateTone(state: string): Tone {
  const s = state.trim().toUpperCase()
  if (s === 'RUNNING' || s === 'INIT') return 'accent'
  if (s === 'SUCCESS') return 'success'
  if (s === 'FAILED') return 'danger'
  return 'neutral'
}

function summarizeSqlPreview(sql: string): string {
  const lines = sql
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const first = lines[0] ?? ''
  const clipped = first.length > 68 ? `${first.slice(0, 65)}…` : first
  return `${clipped}（共 ${lines.length} 行 / ${sql.trim().length} 字符）`
}

function renderDbChangeDrawer(drawer: DbChangeDrawerState, cliReady: boolean) {
  const hasCreateIndex = containsCreateIndexStatement(drawer.sql)
  const submitRes = drawer.submitResult
  const isUnknownOrUnconfirmed =
    submitRes?.outcome === 'started_unconfirmed' || submitRes?.outcome === 'outcome_unknown'

  const selectedFlagsSummary = [
    drawer.needDbaApproval ? '需要 DBA 审批' : null,
    drawer.needVerify
      ? drawer.verifyStep.trim()
        ? `执行后验收（${drawer.verifyStep.trim()}）`
        : '执行后验收'
      : null
  ]
    .filter((x): x is string => Boolean(x))
    .join(' · ')

  return (
    <Box
      border={drawer.isPro ? 'danger' : 'accent'}
      background="card"
      radius="sm"
      padding="xs"
      gap="xs"
      minWidth={0}
    >
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <Text size="xs" weight="semibold" truncate>
            {`库变更 · ${drawer.db.engine} / ${drawer.db.identity}`}
          </Text>
        </Box>
        <Box shrink={false}>
          <IconButton
            icon="close"
            label="关闭库变更抽屉"
            variant="ghost"
            size="xs"
            onPress={() => set(dbChangeDrawer, null)}
          />
        </Box>
      </Box>

      <Box minWidth={0}>
        <Text muted size="xs" truncate>
          {`环境: ${drawer.envLabel} · Cluster ${drawer.db.clusterId} · Resource #${drawer.db.resourceId}`}
        </Text>
      </Box>

      {drawer.isPro ? (
        <Callout tone="danger" icon="warning" title="生产环境（PRO）高风险提示">
          <Text size="xs">
            当前目标是生产库，请先执行 SQL 预审并仔细核对表名与影响范围后再二次确认发起。
          </Text>
        </Callout>
      ) : null}

      <Textarea
        label="变更 SQL"
        rows={4}
        placeholder="输入要预审/执行的 DDL 或 DML 语句…"
        value={drawer.sql}
        disabled={drawer.submitting || drawer.confirming}
        onChange={(val) =>
          update(dbChangeDrawer, (cur) =>
            cur && cur.dbRowKey === drawer.dbRowKey
              ? { ...cur, sql: val, auditResult: null, confirming: false }
              : cur
          )
        }
      />

      {hasCreateIndex ? (
        <Callout tone="warning" icon="warning">
          <Text size="xs">
            检测到 CREATE INDEX 语法：鲸云数据库变更禁止 CREATE INDEX，请改用 ALTER TABLE ... ADD
            INDEX。
          </Text>
        </Callout>
      ) : null}

      <Checkbox
        label="需要 DBA 审批"
        checked={drawer.needDbaApproval}
        disabled={drawer.submitting || drawer.confirming}
        onChange={(checked) =>
          update(dbChangeDrawer, (cur) =>
            cur && cur.dbRowKey === drawer.dbRowKey
              ? { ...cur, needDbaApproval: checked, confirming: false }
              : cur
          )
        }
      />

      <Checkbox
        label="执行后验收"
        checked={drawer.needVerify}
        disabled={drawer.submitting || drawer.confirming}
        onChange={(checked) =>
          update(dbChangeDrawer, (cur) =>
            cur && cur.dbRowKey === drawer.dbRowKey
              ? { ...cur, needVerify: checked, confirming: false }
              : cur
          )
        }
      />

      {drawer.needVerify ? (
        <Input
          label="验收步骤"
          placeholder="填写执行后验收方式…"
          value={drawer.verifyStep}
          disabled={drawer.submitting || drawer.confirming}
          onChange={(val) =>
            update(dbChangeDrawer, (cur) =>
              cur && cur.dbRowKey === drawer.dbRowKey
                ? { ...cur, verifyStep: val, confirming: false }
                : cur
            )
          }
        />
      ) : null}

      {/* Step A & Step B trigger buttons */}
      {!drawer.confirming ? (
        <Row gap="xs" wrap align="center">
          <Button
            size="xs"
            variant="outline"
            tone="accent"
            icon="search"
            disabled={!cliReady || drawer.auditing || drawer.submitting || !drawer.sql.trim()}
            onPress={handleAuditDatabaseSql}
          >
            {drawer.auditing ? '预审中…' : 'SQL 预审'}
          </Button>
          <Button
            size="xs"
            variant="solid"
            tone={drawer.isPro ? 'danger' : 'accent'}
            icon="rocket"
            disabled={
              !cliReady ||
              drawer.auditing ||
              drawer.submitting ||
              !drawer.sql.trim() ||
              isUnknownOrUnconfirmed
            }
            tooltip={
              isUnknownOrUnconfirmed
                ? '上次发起状态未确认，禁止重复发起，请先只读查询流水线状态'
                : '进入二次确认并提交数据库变更流水线'
            }
            onPress={() =>
              update(dbChangeDrawer, (cur) =>
                cur && cur.dbRowKey === drawer.dbRowKey ? { ...cur, confirming: true } : cur
              )
            }
          >
            发起变更流水线
          </Button>
        </Row>
      ) : (
        /* Explicit Secondary Confirmation Box */
        <Box
          border={drawer.isPro ? 'danger' : 'warning'}
          background="muted"
          radius="sm"
          padding="xs"
          gap="xs"
          minWidth={0}
        >
          <Text size="xs" weight="semibold" tone={drawer.isPro ? 'danger' : 'warning'}>
            二次确认：发起数据库变更流水线
          </Text>
          <Text size="xs">
            {`目标: ${drawer.db.engine} · ${drawer.db.identity} (${drawer.envLabel}, C${drawer.db.clusterId}/R${drawer.db.resourceId})`}
          </Text>
          <Text muted size="xs">
            {`SQL 摘要: ${summarizeSqlPreview(drawer.sql)}`}
          </Text>
          <Text muted size="xs">
            {`已选控制项: ${selectedFlagsSummary || '默认（不附加可选风控参数）'}`}
          </Text>
          <Row gap="xs" wrap align="center">
            <Button
              size="xs"
              variant="solid"
              tone={drawer.isPro ? 'danger' : 'accent'}
              icon="check"
              disabled={drawer.submitting}
              onPress={handleConfirmStartDbChange}
            >
              {drawer.submitting ? '发起中…' : '确认发起变更'}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={drawer.submitting}
              onPress={() =>
                update(dbChangeDrawer, (cur) =>
                  cur && cur.dbRowKey === drawer.dbRowKey ? { ...cur, confirming: false } : cur
                )
              }
            >
              返回修改
            </Button>
          </Row>
        </Box>
      )}

      {/* Step A Audit Result */}
      {drawer.auditResult ? (
        <Callout
          tone={
            !drawer.auditResult.ok || drawer.auditResult.passed === false
              ? 'danger'
              : drawer.auditResult.warnings.length > 0
                ? 'warning'
                : 'success'
          }
          title={drawer.auditResult.summary}
          icon={
            !drawer.auditResult.ok || drawer.auditResult.passed === false
              ? 'error'
              : drawer.auditResult.warnings.length > 0
                ? 'warning'
                : 'check'
          }
        >
          <Stack gap="xs">
            {drawer.auditResult.warnings.map((w, idx) => (
              <Text key={`w-${idx}`} size="xs" tone="warning">
                {`• ${w}`}
              </Text>
            ))}
            {drawer.auditResult.details.map((d, idx) => (
              <Text key={`d-${idx}`} size="xs" muted>
                {`• ${d}`}
              </Text>
            ))}
          </Stack>
        </Callout>
      ) : null}

      {/* Step B Submit Outcome (strictly NO auto-retry on STARTED_UNCONFIRMED / UNKNOWN) */}
      {submitRes ? (
        <Callout
          tone={
            submitRes.outcome === 'started_confirmed'
              ? 'success'
              : submitRes.outcome === 'started_unconfirmed' ||
                  submitRes.outcome === 'outcome_unknown'
                ? 'warning'
                : 'danger'
          }
          title={submitRes.message}
          icon={
            submitRes.outcome === 'started_confirmed'
              ? 'check'
              : submitRes.outcome === 'failed'
                ? 'error'
                : 'warning'
          }
        >
          <Stack gap="xs">
            {submitRes.warning ? <Text size="xs">{submitRes.warning}</Text> : null}
            {submitRes.psdcloudId && submitRes.pipelineId ? (
              <Text muted size="xs">
                {`定位 ID: psdcloud=${submitRes.psdcloudId}, pipeline=${submitRes.pipelineId}${submitRes.templateCode ? ` (${submitRes.templateCode})` : ''}`}
              </Text>
            ) : null}
            <Row gap="xs" wrap align="center">
              {submitRes.pipelineUrl ? (
                <Button
                  size="xs"
                  variant="solid"
                  tone="accent"
                  icon="open-external"
                  onPress={() => openUrl(submitRes.pipelineUrl, '数据库变更流水线')}
                >
                  打开流水线
                </Button>
              ) : null}
              {isUnknownOrUnconfirmed || (submitRes.psdcloudId && submitRes.pipelineId) ? (
                <Button
                  size="xs"
                  variant="outline"
                  icon="search"
                  disabled={drawer.checkingStatus}
                  onPress={handleCheckDbChangePipelineStatus}
                >
                  {drawer.checkingStatus ? '查询中…' : '查流水线状态'}
                </Button>
              ) : null}
            </Row>

            {drawer.statusCheckError ? (
              <Text tone="danger" size="xs">
                {drawer.statusCheckError}
              </Text>
            ) : null}

            {drawer.statusCheckItem ? (
              <Box background="muted" radius="sm" padding="xs" gap="xs" minWidth={0}>
                <Row gap="xs" wrap align="center">
                  <Badge tone={getPipelineStateTone(drawer.statusCheckItem.state)}>
                    {drawer.statusCheckItem.state}
                  </Badge>
                  <Text size="xs" weight="medium" truncate>
                    {drawer.statusCheckItem.name}
                  </Text>
                </Row>
                {drawer.statusCheckItem.currentNode ? (
                  <Text muted size="xs">
                    {`当前节点: ${drawer.statusCheckItem.currentNode.title}${drawer.statusCheckItem.currentNode.processorName ? ` (${drawer.statusCheckItem.currentNode.processorName})` : ''}`}
                  </Text>
                ) : null}
                {drawer.statusCheckItem.pipelineUrl ? (
                  <Row gap="xs" wrap>
                    <Button
                      size="xs"
                      variant="ghost"
                      icon="open-external"
                      onPress={() => openUrl(drawer.statusCheckItem?.pipelineUrl, '变更流水线')}
                    >
                      打开确认链接
                    </Button>
                  </Row>
                ) : null}
              </Box>
            ) : null}

            {drawer.statusCheckCandidates.length > 0 ? (
              <Stack gap="xs">
                <Text muted size="xs">
                  {`只读查询到 ${drawer.statusCheckCandidates.length} 条近期数据库变更流水线（请人工核对）：`}
                </Text>
                {drawer.statusCheckCandidates.slice(0, 4).map((cand) => (
                  <Box
                    key={`${cand.psdcloudId}:${cand.pipelineId}`}
                    background="muted"
                    radius="sm"
                    padding="xs"
                    gap="xs"
                    minWidth={0}
                  >
                    <Row gap="xs" wrap align="center">
                      <Badge tone={getPipelineStateTone(cand.state)}>{cand.state}</Badge>
                      <Text size="xs" truncate>
                        {`#${cand.pipelineId} ${cand.name}`}
                      </Text>
                    </Row>
                    {cand.pipelineUrl ? (
                      <Row gap="xs" wrap>
                        <Button
                          size="xs"
                          variant="ghost"
                          icon="open-external"
                          onPress={() => openUrl(cand.pipelineUrl, `流水线 #${cand.pipelineId}`)}
                        >
                          打开
                        </Button>
                      </Row>
                    ) : null}
                  </Box>
                ))}
              </Stack>
            ) : null}
          </Stack>
        </Callout>
      ) : null}
    </Box>
  )
}

/**
 * Overflow-proof DB/cache row:
 * - Line 1: Engine badge + truncated DB name
 * - Line 2: Truncated `host:port` address (when known)
 * - Line 3: Compact wrapping action buttons (`复制` / `DB Studio` / `库变更`) with zero 300px clipping.
 */
function renderDatabaseRow(params: {
  app: CCloudApp
  envLabel: string
  db: AppDatabaseInfo
  cliReady: boolean
  activeDbChangeDrawer: DbChangeDrawerState | null
  openingStudioKey: string | null
  dbStudioErrors: Record<string, string>
}) {
  const {
    app,
    envLabel,
    db,
    cliReady,
    activeDbChangeDrawer,
    openingStudioKey,
    dbStudioErrors
  } = params
  const address = formatDatabaseAddress(db)
  const copyTarget = formatDatabaseCopyTarget(db)
  const copyTooltip = `复制完整地址: ${copyTarget}`
  const rowKey = makeDbRowKey(app, db)
  const canOpenDbStudio = isEligibleDbStudioRow(db)
  const canDbChange = isEligibleDatabaseChangeRow(db)
  const isChangeOpen = activeDbChangeDrawer?.dbRowKey === rowKey
  const isOpeningStudio = openingStudioKey === rowKey
  const dbStudioErr = dbStudioErrors[rowKey] ?? null

  return (
    <Box key={rowKey} gap="xs" minWidth={0}>
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box shrink={false}>
          <Badge tone="neutral">{db.engine}</Badge>
        </Box>
        <Box grow minWidth={0}>
          <Text size="xs" weight="medium" truncate>
            {db.identity}
          </Text>
        </Box>
      </Box>

      {address ? (
        <Box minWidth={0}>
          <Text muted size="xs" truncate>
            {address}
          </Text>
        </Box>
      ) : null}

      <Row gap="xs" wrap align="center">
        {copyTarget ? (
          <Button
            size="xs"
            variant="ghost"
            icon="copy"
            tooltip={copyTooltip}
            onPress={() => copyText(copyTarget, copyTarget)}
          >
            复制
          </Button>
        ) : null}
        {canOpenDbStudio ? (
          <Button
            size="xs"
            variant="ghost"
            tone="accent"
            icon="database"
            disabled={isOpeningStudio}
            tooltip={`生成 .dbstudio 并在 DB Studio 打开 ${db.identity}`}
            onPress={() => handleOpenInDbStudio(app, db)}
          >
            {isOpeningStudio ? '打开中…' : 'DB Studio'}
          </Button>
        ) : null}
        {canDbChange ? (
          <Button
            size="xs"
            variant={isChangeOpen ? 'solid' : 'ghost'}
            tone={isProEnvironment(app) ? 'warning' : 'neutral'}
            icon="edit"
            disabled={!cliReady}
            tooltip={
              cliReady
                ? `SQL 预审与数据库变更流水线 (${db.engine} #${db.resourceId})`
                : '请先安装并登录 ccloud-cli'
            }
            onPress={() => handleToggleDbChangeDrawer(app, envLabel, db)}
          >
            库变更
          </Button>
        ) : null}
      </Row>

      {dbStudioErr ? (
        <Text tone="danger" size="xs">
          {dbStudioErr}
        </Text>
      ) : null}

      {isChangeOpen && activeDbChangeDrawer
        ? renderDbChangeDrawer(activeDbChangeDrawer, cliReady)
        : null}
    </Box>
  )
}

function renderDeployDrawer(params: {
  app: CCloudApp
  envLabel: string
  runtime: AppRuntimeHealth | undefined
  drawer: DeployDrawerState
  builtTags: readonly SessionBuiltTag[]
  cliReady: boolean
}) {
  const { app, envLabel, runtime, drawer, builtTags, cliReady } = params
  const versions = runtime?.versions ?? []
  const selectedVer =
    versions.find((v) => v.appVersionId === drawer.appVersionId) ?? runtime?.primaryVersion ?? null

  const builtTagSet = new Set(builtTags.map((t) => t.imageTag))
  const tagOptions: Array<{ value: string; label: string }> = []
  const seenTags = new Set<string>()

  // Prepend freshly built tags from this session first so they are highlighted & immediately selectable.
  for (const b of builtTags) {
    if (seenTags.has(b.imageTag)) continue
    seenTags.add(b.imageTag)
    tagOptions.push({ value: b.imageTag, label: `★ ${b.imageTag} (本次构建)` })
  }
  for (const img of runtime?.images ?? []) {
    if (seenTags.has(img.tag)) continue
    seenTags.add(img.tag)
    tagOptions.push({
      value: img.tag,
      label: builtTagSet.has(img.tag) ? `★ ${img.tag} (本次构建)` : img.tag
    })
  }
  if (selectedVer?.imageTag && !seenTags.has(selectedVer.imageTag)) {
    seenTags.add(selectedVer.imageTag)
    tagOptions.push({ value: selectedVer.imageTag, label: `${selectedVer.imageTag} (当前运行)` })
  }

  return (
    <Box border="accent" background="muted" radius="sm" padding="xs" gap="xs" minWidth={0}>
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <Text size="xs" weight="semibold" truncate>
            {`部署 · ${envLabel}`}
          </Text>
        </Box>
        <Box shrink={false}>
          <IconButton
            icon="close"
            label="关闭部署抽屉"
            variant="ghost"
            size="xs"
            onPress={() => {
              clearDeployPollTimer()
              set(deployDrawer, null)
            }}
          />
        </Box>
      </Box>

      {versions.length > 1 ? (
        <Select
          label="目标版本"
          value={drawer.appVersionId}
          options={versions.map((v) => ({
            value: v.appVersionId,
            label: `${v.versionName ?? v.appVersionId.slice(0, 8)} (${v.trafficWeight ?? 0}% · ${v.availableReplicas}/${v.replicaNum})`
          }))}
          disabled={drawer.submitting || drawer.polling}
          onChange={(val) =>
            update(deployDrawer, (cur) =>
              cur && cur.appKey === drawer.appKey ? { ...cur, appVersionId: val } : cur
            )
          }
        />
      ) : (
        <Box minWidth={0}>
          <Text muted size="xs" truncate>
            {selectedVer
              ? `版本 ${selectedVer.versionName ?? selectedVer.appVersionId.slice(0, 8)} · 当前 ${selectedVer.imageTag ?? '未知'}`
              : '正在加载目标版本信息…'}
          </Text>
        </Box>
      )}

      {tagOptions.length > 0 ? (
        <Select
          label="选择镜像 Tag"
          value={drawer.selectedTag}
          options={tagOptions}
          disabled={drawer.submitting || drawer.polling}
          onChange={(val) =>
            update(deployDrawer, (cur) =>
              cur && cur.appKey === drawer.appKey ? { ...cur, selectedTag: val } : cur
            )
          }
        />
      ) : (
        <Input
          label="镜像 Tag"
          placeholder="输入要部署的镜像 Tag…"
          value={drawer.selectedTag}
          disabled={drawer.submitting || drawer.polling}
          onChange={(val) =>
            update(deployDrawer, (cur) =>
              cur && cur.appKey === drawer.appKey ? { ...cur, selectedTag: val } : cur
            )
          }
        />
      )}

      {drawer.statusText ? (
        <Text size="xs" tone={drawer.statusTone}>
          {drawer.statusText}
        </Text>
      ) : null}

      <Row gap="xs" wrap align="center">
        <Button
          size="xs"
          variant="solid"
          tone="accent"
          icon="rocket"
          disabled={
            !cliReady ||
            drawer.submitting ||
            drawer.polling ||
            !drawer.appVersionId ||
            !drawer.selectedTag.trim()
          }
          onPress={() => handleConfirmDeploy(app)}
        >
          {drawer.submitting ? '部署中…' : '确认部署'}
        </Button>
        {drawer.polling ? (
          <Button size="xs" variant="outline" icon="stop" onPress={handleStopDeployPoll}>
            停止轮询
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          disabled={drawer.submitting}
          onPress={() => {
            clearDeployPollTimer()
            set(deployDrawer, null)
          }}
        >
          取消
        </Button>
      </Row>
    </Box>
  )
}

function renderLocalDebugDrawer(params: {
  app: CCloudApp
  envLabel: string
  drawer: LocalDebugDrawerState
  cliReady: boolean
}) {
  const { app, envLabel, drawer, cliReady } = params
  return (
    <Box border="accent" background="muted" radius="sm" padding="xs" gap="xs" minWidth={0}>
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <Text size="xs" weight="semibold" truncate>
            {`本地联调路由 · ${envLabel}`}
          </Text>
        </Box>
        <Box shrink={false}>
          <IconButton
            icon="close"
            label="关闭联调抽屉"
            variant="ghost"
            size="xs"
            onPress={() => set(localDebugDrawer, null)}
          />
        </Box>
      </Box>

      {drawer.loading ? (
        <Row gap="xs" align="center">
          <Spinner label="加载联调规则" />
          <Text muted size="xs">
            正在读取联调规则…
          </Text>
        </Row>
      ) : drawer.unsupported ? (
        <Callout tone="warning" icon="info">
          <Text size="xs">{drawer.error ?? '当前应用不支持本地联调（跨云或非内网应用）'}</Text>
        </Callout>
      ) : (
        <Stack gap="xs">
          {drawer.error ? (
            <Text tone="danger" size="xs">
              {drawer.error}
            </Text>
          ) : null}

          {drawer.rules.length > 0 ? (
            <Stack gap="xs">
              {drawer.rules.map((rule) => (
                <Box
                  key={rule.matchExpression}
                  background="card"
                  radius="sm"
                  padding="xs"
                  gap="xs"
                  minWidth={0}
                >
                  <Box direction="row" align="center" gap="xs" minWidth={0}>
                    <Box shrink={false}>
                      <Badge tone={rule.enabled ? 'success' : 'neutral'}>
                        {rule.enabled ? '启用' : '停用'}
                      </Badge>
                    </Box>
                    <Box grow minWidth={0}>
                      <Text size="xs" weight="medium" truncate>
                        {rule.matchExpression}
                      </Text>
                    </Box>
                  </Box>
                  <Box direction="row" align="center" gap="xs" minWidth={0}>
                    <Box grow minWidth={0}>
                      <Text muted size="xs" truncate>
                        {rule.localIp || '未设置地址'}
                      </Text>
                    </Box>
                    <Box shrink={false}>
                      {rule.enabled ? (
                        <Button
                          size="xs"
                          variant="outline"
                          tone="warning"
                          disabled={!cliReady || drawer.mutating}
                          onPress={() => handleDisableLocalDebugRule(app, rule.matchExpression)}
                        >
                          停用
                        </Button>
                      ) : (
                        <Button
                          size="xs"
                          variant="outline"
                          tone="success"
                          disabled={!cliReady || drawer.mutating || !rule.localIp}
                          onPress={() =>
                            handleSaveLocalDebugRule(app, {
                              matchExpression: rule.matchExpression,
                              localAddr: rule.localIp
                            })
                          }
                        >
                          启用
                        </Button>
                      )}
                    </Box>
                  </Box>
                </Box>
              ))}
            </Stack>
          ) : (
            <Text muted size="xs">
              当前暂无本地联调规则。
            </Text>
          )}

          <Separator />

          <Input
            label="匹配表达式"
            placeholder="例如 http_x_debug==yourname"
            value={drawer.matchExpression}
            disabled={drawer.mutating}
            onChange={(val) =>
              update(localDebugDrawer, (cur) =>
                cur && cur.appKey === drawer.appKey ? { ...cur, matchExpression: val } : cur
              )
            }
          />
          <Input
            label="本机地址（IP:端口）"
            placeholder={
              drawer.suggestedLocalIp ? `${drawer.suggestedLocalIp}:8080` : '例如 10.0.0.8:8080'
            }
            value={drawer.localAddr}
            disabled={drawer.mutating}
            onChange={(val) =>
              update(localDebugDrawer, (cur) =>
                cur && cur.appKey === drawer.appKey ? { ...cur, localAddr: val } : cur
              )
            }
          />
          <Row gap="xs" wrap align="center">
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              icon="check"
              disabled={
                !cliReady ||
                drawer.mutating ||
                !drawer.matchExpression.trim() ||
                !drawer.localAddr.trim()
              }
              onPress={() => handleSaveLocalDebugRule(app)}
            >
              {drawer.mutating ? '保存中…' : '保存并启用'}
            </Button>
          </Row>
        </Stack>
      )}
    </Box>
  )
}

function renderEnvironmentDetail(params: {
  app: CCloudApp
  envLabel: string
  projectPath: string | null
  detail: AppComprehensiveSummary | undefined
  runtime: AppRuntimeHealth | undefined
  isLoadingRuntime: boolean
  routes: AppRoutesSummary | undefined
  isLoadingRoutes: boolean
  isRoutesOpen: boolean
  activeDeployDrawer: DeployDrawerState | null
  activeLocalDebugDrawer: LocalDebugDrawerState | null
  activeDbChangeDrawer: DbChangeDrawerState | null
  openingStudioKey: string | null
  dbStudioErrors: Record<string, string>
  builtTags: readonly SessionBuiltTag[]
  isFetchingDetails: boolean
  cliReady: boolean
  distinctApolloId: string | null
}) {
  const {
    app,
    envLabel,
    projectPath,
    detail,
    runtime,
    isLoadingRuntime,
    routes,
    isLoadingRoutes,
    isRoutesOpen,
    activeDeployDrawer,
    activeLocalDebugDrawer,
    activeDbChangeDrawer,
    openingStudioKey,
    dbStudioErrors,
    builtTags,
    isFetchingDetails,
    cliReady,
    distinctApolloId
  } = params
  const envTone = getEnvTone(app)
  const appKey = detailKey(app.clusterId, app.appId)
  const clusterSubtitle = formatCleanClusterSubtitle(app, detail)
  const isPro = isProEnvironment(app)
  const canLocalDebug = !isPro && isInternalCloudApp(app)
  const isDeployOpen = activeDeployDrawer?.appKey === appKey
  const isDebugOpen = activeLocalDebugDrawer?.appKey === appKey

  const primaryVer = runtime?.primaryVersion ?? null
  const readyTone: Tone = primaryVer
    ? primaryVer.replicaNum > 0 &&
      primaryVer.availableReplicas >= primaryVer.replicaNum &&
      runtime!.unreadyPods === 0
      ? 'success'
      : primaryVer.availableReplicas > 0
        ? 'warning'
        : 'danger'
    : 'neutral'

  const databases = getEffectiveDatabases(app, detail)
  const sqlDbs = databases.filter((d) => d.engine !== 'Redis')
  const cacheDbs = databases.filter((d) => d.engine === 'Redis')
  const primaryDb = sqlDbs[0] ?? null
  const collapsedDbs = primaryDb ? [...sqlDbs.slice(1), ...cacheDbs] : cacheDbs

  const totalRoutes = (routes?.l5.length ?? 0) + (routes?.l4.length ?? 0)
  const routesTitle = routes ? `域名 / 路由 (${totalRoutes})` : '域名 / 路由'

  const secondaryLinks = [
    detail?.containerMonitorUrl
      ? { label: '容器监控', url: detail.containerMonitorUrl }
      : null,
    detail?.grafanaContainerMonitorUrl
      ? { label: 'Grafana', url: detail.grafanaContainerMonitorUrl }
      : null,
    detail?.nginxAccessLogUrl
      ? { label: 'Nginx 日志', url: detail.nginxAccessLogUrl }
      : null
  ].filter((x): x is { label: string; url: string } => x !== null)

  return (
    <Box direction="row" gap="none" radius="sm" background="none" minWidth={0}>
      <Box width={3} background={envTone} radius="full" shrink={false} />
      <Box grow minWidth={0} paddingX="sm" paddingY="xs" gap="xs">
        <Box direction="row" align="center" gap="xs" minWidth={0}>
          <Box grow minWidth={0}>
            <Text muted size="xs" truncate>
              {clusterSubtitle}
            </Text>
          </Box>
          {app.appUrl ? (
            <Box shrink={false}>
              <IconButton
                icon="copy"
                label={`复制 ${app.appName} ${envLabel} 控制台链接`}
                tooltip="复制控制台链接"
                variant="ghost"
                size="xs"
                onPress={() => copyText(app.appUrl, `${envLabel} 控制台链接`)}
              />
            </Box>
          ) : null}
        </Box>

        {/* Feature 1: Compact Runtime Health Pill */}
        {primaryVer ? (
          <Box direction="row" align="center" gap="xs" minWidth={0}>
            <Box shrink={false}>
              <Badge tone={readyTone}>
                {`${primaryVer.availableReplicas}/${primaryVer.replicaNum} Ready`}
              </Badge>
            </Box>
            {runtime && runtime.unreadyPods > 0 ? (
              <Box shrink={false}>
                <Badge tone="danger">{`异常 ${runtime.unreadyPods}`}</Badge>
              </Box>
            ) : null}
            {runtime && runtime.totalRestarts > 0 ? (
              <Box shrink={false}>
                <Badge tone="warning">{`重启 ${runtime.totalRestarts}`}</Badge>
              </Box>
            ) : null}
            {primaryVer.imageTag ? (
              <Box grow minWidth={0}>
                <Text muted size="xs" truncate>
                  {primaryVer.imageTag}
                </Text>
              </Box>
            ) : null}
            {projectPath && cliReady ? (
              <Box shrink={false}>
                <IconButton
                  icon="refresh"
                  label="刷新运行状态"
                  tooltip="刷新副本状态、Pod 与镜像列表"
                  variant="ghost"
                  size="xs"
                  disabled={isLoadingRuntime}
                  onPress={() => fetchRuntimeForApp(projectPath, app, true)}
                />
              </Box>
            ) : null}
          </Box>
        ) : isLoadingRuntime ? (
          <Row gap="xs" align="center">
            <Spinner label="加载节点状态" />
            <Text muted size="xs">
              正在加载节点状态…
            </Text>
          </Row>
        ) : runtime?.error ? (
          <Box direction="row" align="center" gap="xs" minWidth={0}>
            <Box grow minWidth={0}>
              <Text tone="warning" size="xs" truncate>
                {`节点状态失败: ${runtime.error}`}
              </Text>
            </Box>
            {projectPath && cliReady ? (
              <Box shrink={false}>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="refresh"
                  onPress={() => fetchRuntimeForApp(projectPath, app, true)}
                >
                  重试
                </Button>
              </Box>
            ) : null}
          </Box>
        ) : runtime ? (
          <Box direction="row" align="center" gap="xs" minWidth={0}>
            <Box shrink={false}>
              <Badge tone="neutral">0 实例 / 未部署</Badge>
            </Box>
            {projectPath && cliReady ? (
              <Box shrink={false}>
                <IconButton
                  icon="refresh"
                  label="刷新运行状态"
                  tooltip="刷新副本状态、Pod 与镜像列表"
                  variant="ghost"
                  size="xs"
                  disabled={isLoadingRuntime}
                  onPress={() => fetchRuntimeForApp(projectPath, app, true)}
                />
              </Box>
            ) : null}
          </Box>
        ) : projectPath && cliReady ? (
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="ghost"
              icon="activity"
              tooltip="加载副本与 Pod 运行状态"
              onPress={() => fetchRuntimeForApp(projectPath, app, false)}
            >
              加载节点状态
            </Button>
          </Row>
        ) : null}

        {distinctApolloId ? (
          <Row gap="xs" wrap align="center">
            <Badge tone="neutral">{`Apollo: ${distinctApolloId}`}</Badge>
          </Row>
        ) : null}

        {/* Row 1: Primary external links (max 4 compact buttons, fits 300px–360px with zero right-edge clipping) */}
        <Row gap="xs" wrap align="center">
          {app.appUrl ? (
            <Button
              size="xs"
              variant="outline"
              tone={envTone}
              icon="open-external"
              tooltip={`打开 ${app.appName} (${envLabel}) 鲸云控制台`}
              onPress={() => openUrl(app.appUrl, `${app.appName} (${envLabel}) 鲸云控制台`)}
            >
              控制台
            </Button>
          ) : null}

          {detail?.apolloUrl ? (
            <Button
              size="xs"
              variant="outline"
              tone="neutral"
              icon="settings"
              tooltip={
                detail.apolloAppId ? `Apollo 配置 (${detail.apolloAppId})` : '打开 Apollo 配置中心'
              }
              onPress={() => openUrl(detail.apolloUrl, `${app.appName} (${envLabel}) Apollo`)}
            >
              Apollo
            </Button>
          ) : null}

          {detail?.logSystemUrl ? (
            <Button
              size="xs"
              variant="outline"
              tone="neutral"
              icon="file-text"
              tooltip="打开应用日志查询"
              onPress={() => openUrl(detail.logSystemUrl, `${app.appName} (${envLabel}) 日志`)}
            >
              日志
            </Button>
          ) : null}

          {detail?.apmUrl ? (
            <Button
              size="xs"
              variant="outline"
              tone="neutral"
              icon="activity"
              tooltip="打开 APM 监控"
              onPress={() => openUrl(detail.apmUrl, `${app.appName} (${envLabel}) APM`)}
            >
              APM
            </Button>
          ) : null}
        </Row>

        {/* Row 2: Non-PRO operational actions (strictly hidden on PRO) */}
        {!isPro ? (
          <Row gap="xs" wrap align="center">
            <Button
              size="xs"
              variant={isDeployOpen ? 'solid' : 'outline'}
              tone="accent"
              icon="rocket"
              disabled={!cliReady}
              tooltip={cliReady ? '展开镜像选择并一键部署非生产环境' : '请先安装并登录 ccloud-cli'}
              onPress={() => handleToggleDeployDrawer(app)}
            >
              部署
            </Button>

            {canLocalDebug ? (
              <Button
                size="xs"
                variant={isDebugOpen ? 'solid' : 'outline'}
                tone="neutral"
                icon="plug"
                disabled={!cliReady}
                tooltip={cliReady ? '管理内网本地联调转发规则' : '请先安装并登录 ccloud-cli'}
                onPress={() => handleToggleLocalDebugDrawer(app)}
              >
                联调
              </Button>
            ) : null}
          </Row>
        ) : null}

        {/* Inline Deploy Drawer (collapsed by default) */}
        {!isPro && isDeployOpen && activeDeployDrawer
          ? renderDeployDrawer({
              app,
              envLabel,
              runtime,
              drawer: activeDeployDrawer,
              builtTags,
              cliReady
            })
          : null}

        {/* Inline Local Debug Drawer (collapsed by default) */}
        {canLocalDebug && isDebugOpen && activeLocalDebugDrawer
          ? renderLocalDebugDrawer({
              app,
              envLabel,
              drawer: activeLocalDebugDrawer,
              cliReady
            })
          : null}

        {!detail && isFetchingDetails && cliReady ? (
          <Text muted size="xs">
            正在拉取 Apollo / 日志 / APM / 数据库地址…
          </Text>
        ) : null}

        {detail?.error ? (
          <Text tone="warning" size="xs">
            {`详情提示: ${detail.error}`}
          </Text>
        ) : null}

        {/* Compact DB Section — Copyable host:port/database + DB Studio + DB Change */}
        {primaryDb ? (
          <Box background="muted" radius="sm" paddingX="xs" paddingY="xs" gap="xs" minWidth={0}>
            {renderDatabaseRow({
              app,
              envLabel,
              db: primaryDb,
              cliReady,
              activeDbChangeDrawer,
              openingStudioKey,
              dbStudioErrors
            })}
            {collapsedDbs.length > 0 ? (
              <Collapsible title={`更多数据库 / 缓存 (${collapsedDbs.length})`}>
                <Stack gap="xs">
                  {collapsedDbs.map((db) =>
                    renderDatabaseRow({
                      app,
                      envLabel,
                      db,
                      cliReady,
                      activeDbChangeDrawer,
                      openingStudioKey,
                      dbStudioErrors
                    })
                  )}
                </Stack>
              </Collapsible>
            ) : null}
          </Box>
        ) : collapsedDbs.length > 0 ? (
          <Box background="muted" radius="sm" paddingX="xs" paddingY="xs" gap="xs" minWidth={0}>
            <Collapsible title={`缓存 / Redis (${collapsedDbs.length})`}>
              <Stack gap="xs">
                {collapsedDbs.map((db) =>
                  renderDatabaseRow({
                    app,
                    envLabel,
                    db,
                    cliReady,
                    activeDbChangeDrawer,
                    openingStudioKey,
                    dbStudioErrors
                  })
                )}
              </Stack>
            </Collapsible>
          </Box>
        ) : null}

        {/* Feature 3: Compact Collapsible Domains & Routes Row (collapsed by default) */}
        {cliReady ? (
          <Collapsible
            title={routesTitle}
            open={isRoutesOpen}
            onChange={(open) => handleToggleRoutesOpen(app, open)}
          >
            <Stack gap="xs">
              {isLoadingRoutes ? (
                <Text muted size="xs">
                  正在拉取 L5/L4 域名与路由…
                </Text>
              ) : routes?.error ? (
                <Text tone="warning" size="xs">
                  {routes.error}
                </Text>
              ) : !routes || (routes.l5.length === 0 && routes.l4.length === 0) ? (
                <Text muted size="xs">
                  暂无绑定的 L5/L4 域名或端口路由。
                </Text>
              ) : (
                <Stack gap="xs">
                  {routes.l5.map((r) => {
                    const display = `${r.hostName}${r.requestPath}`
                    return (
                      <Box
                        key={`l5:${r.ssl ? 's' : 'h'}:${display}`}
                        background="muted"
                        radius="sm"
                        padding="xs"
                        gap="xs"
                        minWidth={0}
                      >
                        <Box direction="row" align="center" gap="xs" minWidth={0}>
                          <Box shrink={false}>
                            <Badge tone={r.ssl ? 'success' : 'neutral'}>
                              {r.ssl ? 'HTTPS' : 'HTTP'}
                            </Badge>
                          </Box>
                          <Box grow minWidth={0}>
                            <Text size="xs" truncate>
                              {display}
                            </Text>
                          </Box>
                        </Box>
                        {r.url ? (
                          <Row gap="xs" wrap align="center">
                            <Button
                              size="xs"
                              variant="ghost"
                              icon="open-external"
                              onPress={() => openUrl(r.url, display)}
                            >
                              打开
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              icon="copy"
                              onPress={() => copyText(r.url, display)}
                            >
                              复制
                            </Button>
                          </Row>
                        ) : null}
                      </Box>
                    )
                  })}
                  {routes.l4.map((r) => (
                    <Box
                      key={`l4:${r.endpoint}`}
                      background="muted"
                      radius="sm"
                      padding="xs"
                      gap="xs"
                      minWidth={0}
                    >
                      <Box direction="row" align="center" gap="xs" minWidth={0}>
                        <Box shrink={false}>
                          <Badge tone="neutral">{r.protocol}</Badge>
                        </Box>
                        <Box grow minWidth={0}>
                          <Text size="xs" truncate>
                            {r.endpoint}
                          </Text>
                        </Box>
                        <Box shrink={false}>
                          <IconButton
                            icon="copy"
                            label={`复制 ${r.endpoint}`}
                            variant="ghost"
                            size="xs"
                            onPress={() => copyText(r.endpoint, r.endpoint)}
                          />
                        </Box>
                      </Box>
                    </Box>
                  ))}
                </Stack>
              )}
            </Stack>
          </Collapsible>
        ) : null}

        {secondaryLinks.length > 0 ? (
          <Collapsible title={`更多 (${secondaryLinks.length})`}>
            <Row gap="xs" wrap>
              {secondaryLinks.map((item) => (
                <Button
                  key={item.label}
                  size="xs"
                  variant="ghost"
                  icon="gauge"
                  onPress={() => openUrl(item.url, `${app.appName} ${item.label}`)}
                >
                  {item.label}
                </Button>
              ))}
            </Row>
          </Collapsible>
        ) : null}
      </Box>
    </Box>
  )
}

function renderAppGroupBar(params: {
  group: AppGroup
  projectPath: string | null
  selectedKey: string | undefined
  detailsMap: Record<string, AppComprehensiveSummary>
  runtimeMap: Record<string, AppRuntimeHealth>
  loadingRuntimeMap: Record<string, boolean>
  routesMap: Record<string, AppRoutesSummary>
  loadingRoutesMap: Record<string, boolean>
  routesOpenMap: Record<string, boolean>
  activeDeployDrawer: DeployDrawerState | null
  activeLocalDebugDrawer: LocalDebugDrawerState | null
  activeDbChangeDrawer: DbChangeDrawerState | null
  openingStudioKey: string | null
  dbStudioErrors: Record<string, string>
  builtTags: readonly SessionBuiltTag[]
  repoSharedApolloId: string | null
  isFetchingDetails: boolean
  cliReady: boolean
}) {
  const {
    group,
    projectPath,
    selectedKey,
    detailsMap,
    runtimeMap,
    loadingRuntimeMap,
    routesMap,
    loadingRoutesMap,
    routesOpenMap,
    activeDeployDrawer,
    activeLocalDebugDrawer,
    activeDbChangeDrawer,
    openingStudioKey,
    dbStudioErrors,
    builtTags,
    repoSharedApolloId,
    isFetchingDetails,
    cliReady
  } = params
  const activeApp =
    group.apps.find((a) => detailKey(a.clusterId, a.appId) === selectedKey) ?? group.apps[0]
  if (!activeApp) return null

  const activeKey = detailKey(activeApp.clusterId, activeApp.appId)
  const activeDetail = detailsMap[activeKey]
  const activeEnvLabel = group.envLabels.get(activeKey) ?? formatBaseEnvLabel(activeApp)
  const hasMultipleEnvs = group.apps.length > 1
  const hasBothCategories = group.testApps.length > 0 && group.prodApps.length > 0
  const useTwoEnvRows = hasBothCategories && group.apps.length >= 5

  const appApolloId = activeDetail?.apolloAppId ?? group.sharedApolloAppId ?? null
  const distinctApolloId =
    appApolloId && appApolloId !== repoSharedApolloId ? appApolloId : null

  const selectEnv = (app: CCloudApp) => {
    const nextKey = detailKey(app.clusterId, app.appId)
    update(selectedEnvByGroup, (prev) => ({ ...prev, [group.key]: nextKey }))
    if (projectPath) {
      const prevRt = read(runtimeByApp)[nextKey]
      void fetchRuntimeForApp(projectPath, app, Boolean(prevRt?.error))
      if (cliReady) {
        const existingDetail = read(snapshot)?.details[nextKey] ?? detailsMap[nextKey]
        if ((!existingDetail || existingDetail.error) && !read(loadingDetails)) {
          const currentSnap = read(snapshot)
          if (currentSnap && currentSnap.project?.path === projectPath) {
            void triggerDetailsFetch(currentSnap, false)
          }
        }
      }
    }
  }

  const renderEnvPill = (app: CCloudApp) => {
    const k = detailKey(app.clusterId, app.appId)
    const isActive = k === activeKey
    const label = group.envLabels.get(k) ?? formatBaseEnvLabel(app)
    const envTone = getEnvTone(app)
    // Orca's Button component maps `accent`/`danger` to coloured styles while `success` renders neutral gray;
    // wrap `success` (`dev`) pills in a green-tinted Box frame so `dev` stays unmistakably green in both states.
    if (envTone === 'success') {
      return (
        <Box
          key={k}
          border="success"
          background={isActive ? 'success' : 'none'}
          radius="sm"
          shrink={false}
        >
          <Button
            size="xs"
            variant="ghost"
            tone="success"
            onPress={() => selectEnv(app)}
          >
            {label}
          </Button>
        </Box>
      )
    }
    return (
      <Button
        key={k}
        size="xs"
        variant={isActive ? 'solid' : 'outline'}
        tone={envTone}
        onPress={() => selectEnv(app)}
      >
        {label}
      </Button>
    )
  }

  return (
    <Box
      key={group.key}
      border
      radius="md"
      paddingX="sm"
      paddingY="xs"
      background="card"
      gap="xs"
      minWidth={0}
    >
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <Text weight="semibold" size="sm" truncate>
            {group.title}
          </Text>
        </Box>
        {!hasMultipleEnvs ? (
          <Box shrink={false}>
            <Badge tone={getEnvTone(activeApp)}>{activeEnvLabel}</Badge>
          </Box>
        ) : null}
      </Box>

      {hasMultipleEnvs ? (
        useTwoEnvRows ? (
          <Stack gap="xs">
            <Row gap="xs" align="center" wrap>
              <Text muted size="xs">
                测试
              </Text>
              {group.testApps.map(renderEnvPill)}
            </Row>
            <Row gap="xs" align="center" wrap>
              <Text tone="accent" size="xs">
                正式
              </Text>
              {group.prodApps.map(renderEnvPill)}
            </Row>
          </Stack>
        ) : (
          <Row gap="xs" align="center" wrap>
            {group.testApps.map(renderEnvPill)}
            {hasBothCategories ? <Separator orientation="vertical" /> : null}
            {group.prodApps.map(renderEnvPill)}
          </Row>
        )
      ) : null}

      {hasMultipleEnvs ? <Separator /> : null}

      {renderEnvironmentDetail({
        app: activeApp,
        envLabel: activeEnvLabel,
        projectPath,
        detail: activeDetail,
        runtime: runtimeMap[activeKey],
        isLoadingRuntime: Boolean(loadingRuntimeMap[activeKey]),
        routes: routesMap[activeKey],
        isLoadingRoutes: Boolean(loadingRoutesMap[activeKey]),
        isRoutesOpen: Boolean(routesOpenMap[activeKey]),
        activeDeployDrawer,
        activeLocalDebugDrawer,
        activeDbChangeDrawer,
        openingStudioKey,
        dbStudioErrors,
        builtTags,
        isFetchingDetails,
        cliReady,
        distinctApolloId
      })}
    </Box>
  )
}

function renderBuildTemplateCard(params: {
  tpl: CCloudBuildTemplate
  detail: BuildTemplateDetailSummary | undefined
  confirmDraft: BuildConfirmDraft | null
  activeBuild: ActiveBuildState | undefined
  cliReady: boolean
  isLoadingTemplates: boolean
}) {
  const { tpl, detail, confirmDraft, activeBuild, cliReady, isLoadingTemplates } = params
  const tplKey = templateKey(tpl.templateId)

  const displayName = detail?.name || tpl.name
  const buildName = detail?.buildName ?? tpl.buildName
  const taskCode = detail?.taskCode ?? tpl.taskCode
  const buildChip = formatShortBuildType(buildName, taskCode)
  const defaultBranch = detail?.branch ?? tpl.branch
  const imageRepo = detail?.imageRepo ?? tpl.imageRepo
  const imageName = detail?.imageName ?? tpl.imageName
  const repoTarget = imageRepo && imageName ? `${imageRepo}/${imageName}` : null

  const templateUrl = detail?.templateUrl ?? tpl.templateUrl
  const artifactUrl =
    activeBuild?.task.artifactUrl ??
    detail?.latestBuild?.artifactUrl ??
    detail?.artifactUrl ??
    tpl.artifactUrl
  const artifactLabel = detail?.artifactLabel ?? tpl.artifactLabel ?? '产物页'
  const matchedAppName = detail?.matchedAppName ?? tpl.matchedAppName

  const subtitleParts: string[] = []
  if (defaultBranch) subtitleParts.push(defaultBranch)
  if (repoTarget) subtitleParts.push(repoTarget)
  if (subtitleParts.length === 0) subtitleParts.push(`#${tpl.templateId}`)
  const subtitle = subtitleParts.join(' · ')

  const isConfirmOpen = confirmDraft?.templateId === tpl.templateId
  const isBuildRunning = Boolean(activeBuild && !activeBuild.task.terminal)
  const latestBuild = detail?.latestBuild ?? null
  const showLatestStrip = Boolean(
    latestBuild && (!activeBuild || activeBuild.task.taskId !== latestBuild.taskId)
  )

  return (
    <Box
      key={tplKey}
      border
      radius="md"
      paddingX="sm"
      paddingY="xs"
      background="card"
      gap="xs"
      minWidth={0}
    >
      {/* Header line: template name + build type chip */}
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <Text weight="semibold" size="xs" truncate>
            {displayName}
          </Text>
        </Box>
        {buildChip ? (
          <Box shrink={false}>
            <Badge tone="neutral">{buildChip}</Badge>
          </Box>
        ) : null}
      </Box>

      {/* Subtitle: default branch + artifact repo summary */}
      <Box minWidth={0}>
        <Text muted size="xs" truncate>
          {subtitle}
        </Text>
      </Box>

      {!detail && isLoadingTemplates && cliReady ? (
        <Text muted size="xs">
          正在拉取模板配置与最近构建…
        </Text>
      ) : null}

      {detail?.error ? (
        <Text tone="warning" size="xs">
          {`模板提示: ${detail.error}`}
        </Text>
      ) : null}

      {/* Latest build / artifact strip */}
      {showLatestStrip && latestBuild ? (
        <Box background="muted" radius="sm" paddingX="xs" paddingY="xs" gap="xs" minWidth={0}>
          <Box direction="row" align="center" gap="xs" minWidth={0}>
            <Box shrink={false}>
              <Badge tone={getBuildPhaseTone(latestBuild.phase)}>{latestBuild.stateDesc}</Badge>
            </Box>
            <Box grow minWidth={0}>
              <Text size="xs" truncate>
                {latestBuild.image?.imageTag ?? `#${latestBuild.taskId}`}
              </Text>
            </Box>
          </Box>
          <Row gap="xs" wrap align="center">
            {latestBuild.image?.imageTag ? (
              <Button
                size="xs"
                variant="ghost"
                icon="copy"
                tooltip={`复制镜像标签: ${latestBuild.image.imageTag}`}
                onPress={() =>
                  copyText(latestBuild.image?.imageTag, `镜像标签 ${latestBuild.image?.imageTag}`)
                }
              >
                复制Tag
              </Button>
            ) : null}
            {latestBuild.artifactUrl ? (
              <Button
                size="xs"
                variant="ghost"
                icon="package"
                tooltip={
                  latestBuild.image?.fullImageRef
                    ? `打开${artifactLabel} (${latestBuild.image.fullImageRef})`
                    : `打开${artifactLabel}`
                }
                onPress={() => openUrl(latestBuild.artifactUrl, `${displayName} 产物`)}
              >
                产物
              </Button>
            ) : null}
            {latestBuild.taskUrl ? (
              <Button
                size="xs"
                variant="ghost"
                icon="file-text"
                tooltip={`查看构建任务 #${latestBuild.taskId} 日志`}
                onPress={() => openUrl(latestBuild.taskUrl, `构建任务 #${latestBuild.taskId}`)}
              >
                记录
              </Button>
            ) : null}
          </Row>
        </Box>
      ) : null}

      {/* Wrapping action row */}
      <Row gap="xs" wrap align="center">
        <Button
          size="xs"
          variant={isConfirmOpen ? 'solid' : 'outline'}
          tone="accent"
          icon="play"
          disabled={!cliReady || isBuildRunning}
          tooltip={
            !cliReady
              ? '请先安装并登录 ccloud-cli'
              : isBuildRunning
                ? '当前模板有构建任务进行中'
                : '展开分支确认并触发构建'
          }
          onPress={() => handleOpenBuildConfirm(tpl, detail)}
        >
          一键构建
        </Button>

        {templateUrl ? (
          <Button
            size="xs"
            variant="outline"
            icon="open-external"
            tooltip={`打开 ${displayName} 模板详情页`}
            onPress={() => openUrl(templateUrl, `${displayName} 模板页`)}
          >
            模板页
          </Button>
        ) : null}

        {artifactUrl ? (
          <Button
            size="xs"
            variant="outline"
            icon="package"
            tooltip={
              repoTarget ? `打开${artifactLabel} (${repoTarget})` : `打开${artifactLabel}`
            }
            onPress={() => openUrl(artifactUrl, `${displayName} 产物页`)}
          >
            产物页
          </Button>
        ) : null}
      </Row>

      {/* Inline Build Confirmation Bar (prevents accidental stray clicks) */}
      {isConfirmOpen && confirmDraft ? (
        <Box
          border="accent"
          background="muted"
          radius="sm"
          padding="xs"
          gap="xs"
          minWidth={0}
        >
          <Text muted size="xs" truncate>
            {matchedAppName ? `应用构建 · ${matchedAppName}` : '独立模板构建（无绑定应用）'}
          </Text>

          <Input
            label="构建分支"
            placeholder="输入 Git 分支名…"
            value={confirmDraft.branch}
            onChange={(val) =>
              update(buildConfirmDraft, (cur) =>
                cur && cur.templateId === tpl.templateId ? { ...cur, branch: val } : cur
              )
            }
          />

          {defaultBranch && confirmDraft.branch.trim() !== defaultBranch ? (
            <Row gap="xs" wrap align="center">
              <Button
                size="xs"
                variant="ghost"
                icon="branch"
                onPress={() =>
                  update(buildConfirmDraft, (cur) =>
                    cur && cur.templateId === tpl.templateId
                      ? { ...cur, branch: defaultBranch }
                      : cur
                  )
                }
              >
                {`用默认分支 ${defaultBranch}`}
              </Button>
            </Row>
          ) : null}

          {confirmDraft.gitHint?.warning ? (
            <Text tone="warning" size="xs">
              {confirmDraft.gitHint.warning}
            </Text>
          ) : null}

          <Row gap="xs" wrap align="center">
            <Button
              size="xs"
              variant={confirmDraft.incremental ? 'solid' : 'outline'}
              tone="neutral"
              onPress={() =>
                update(buildConfirmDraft, (cur) =>
                  cur && cur.templateId === tpl.templateId
                    ? { ...cur, incremental: !cur.incremental }
                    : cur
                )
              }
            >
              {confirmDraft.incremental ? '增量构建: 开' : '增量构建: 关'}
            </Button>
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              icon="rocket"
              disabled={confirmDraft.submitting || !confirmDraft.branch.trim()}
              onPress={() => handleConfirmTriggerBuild(tpl, detail)}
            >
              {confirmDraft.submitting ? '触发中…' : '确认构建'}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={confirmDraft.submitting}
              onPress={() => set(buildConfirmDraft, null)}
            >
              取消
            </Button>
          </Row>
        </Box>
      ) : null}

      {/* Active Build Live Banner */}
      {activeBuild ? (
        <Box direction="row" gap="none" radius="sm" background="muted" minWidth={0}>
          <Box
            width={3}
            background={getBuildPhaseTone(activeBuild.task.phase)}
            radius="full"
            shrink={false}
          />
          <Box grow minWidth={0} paddingX="xs" paddingY="xs" gap="xs">
            <Box direction="row" align="center" gap="xs" minWidth={0}>
              <Box shrink={false}>
                <Badge tone={getBuildPhaseTone(activeBuild.task.phase)}>
                  {activeBuild.task.stateDesc}
                </Badge>
              </Box>
              <Box grow minWidth={0}>
                <Text size="xs" weight="medium" truncate>
                  {`${activeBuild.branch} · #${activeBuild.task.taskId}`}
                </Text>
              </Box>
              {activeBuild.task.terminal ? (
                <Box shrink={false}>
                  <IconButton
                    icon="close"
                    label="关闭构建状态"
                    tooltip="关闭构建状态栏"
                    variant="ghost"
                    size="xs"
                    onPress={() => handleDismissActiveBuild(tplKey)}
                  />
                </Box>
              ) : null}
            </Box>

            {activeBuild.transientWarning ? (
              <Text tone="warning" size="xs">
                {activeBuild.transientWarning}
              </Text>
            ) : null}

            {activeBuild.error ? (
              <Callout tone="danger" icon="error">
                <Text size="xs">{activeBuild.error}</Text>
              </Callout>
            ) : null}

            {/* Produced artifact bar on terminal success */}
            {activeBuild.task.phase === 'succeeded' ? (
              <Stack gap="xs">
                {activeBuild.task.image?.imageTag ? (
                  <Box minWidth={0}>
                    <Text size="xs" weight="medium" truncate>
                      {`镜像: ${activeBuild.task.image.imageTag}`}
                    </Text>
                  </Box>
                ) : null}
                <Row gap="xs" wrap align="center">
                  {activeBuild.task.image?.imageTag ? (
                    <Button
                      size="xs"
                      variant="outline"
                      icon="copy"
                      tooltip={
                        activeBuild.task.image.fullImageRef ?? activeBuild.task.image.imageTag
                      }
                      onPress={() =>
                        copyText(
                          activeBuild.task.image?.fullImageRef ?? activeBuild.task.image?.imageTag,
                          `镜像 ${activeBuild.task.image?.imageTag}`
                        )
                      }
                    >
                      复制镜像
                    </Button>
                  ) : null}
                  {activeBuild.task.artifactUrl ? (
                    <Button
                      size="xs"
                      variant="solid"
                      tone="success"
                      icon="package"
                      onPress={() =>
                        openUrl(activeBuild.task.artifactUrl, `${displayName} 构建产物`)
                      }
                    >
                      跳转产物
                    </Button>
                  ) : null}
                </Row>
              </Stack>
            ) : null}

            {/* Active build controls */}
            <Row gap="xs" wrap align="center">
              {!activeBuild.task.terminal ? (
                <Button
                  size="xs"
                  variant="outline"
                  tone="danger"
                  icon="stop"
                  disabled={activeBuild.cancelling}
                  onPress={() => handleCancelActiveBuild(tplKey)}
                >
                  {activeBuild.cancelling ? '取消中…' : '取消'}
                </Button>
              ) : null}
              <Button
                size="xs"
                variant={activeBuild.logOpen ? 'solid' : 'outline'}
                tone="neutral"
                icon="terminal"
                onPress={() => handleToggleBuildLog(tplKey)}
              >
                {activeBuild.logOpen ? '收起日志' : '构建日志'}
              </Button>
              {activeBuild.task.taskUrl ? (
                <Button
                  size="xs"
                  variant="outline"
                  icon="open-external"
                  onPress={() =>
                    openUrl(activeBuild.task.taskUrl, `构建任务 #${activeBuild.task.taskId}`)
                  }
                >
                  任务页
                </Button>
              ) : null}
            </Row>

            {/* Expandable incremental log view */}
            {activeBuild.logOpen ? (
              <Stack gap="xs">
                <Row justify="between" align="center" gap="xs" wrap>
                  <Text muted size="xs">
                    {activeBuild.logLoading
                      ? '正在拉取增量日志…'
                      : `日志游标: ${activeBuild.logPosition}`}
                  </Text>
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="refresh"
                    disabled={activeBuild.logLoading}
                    onPress={() => fetchIncrementalBuildLog(tplKey)}
                  >
                    刷新日志
                  </Button>
                </Row>
                {activeBuild.logError ? (
                  <Text tone="warning" size="xs">
                    {activeBuild.logError}
                  </Text>
                ) : null}
                <Code block>{activeBuild.logText || '暂无日志输出，可稍后点击刷新日志…'}</Code>
              </Stack>
            ) : null}
          </Box>
        </Box>
      ) : null}
    </Box>
  )
}

function renderBuildTemplatesSection(params: {
  snap: ProjectSnapshot
  templates: readonly CCloudBuildTemplate[]
  cliReady: boolean
  isLoadingTemplates: boolean
  isSearching: boolean
  sectionOpen: boolean
  searchKw: string
  confirmDraft: BuildConfirmDraft | null
  activeBuilds: Record<string, ActiveBuildState>
}) {
  const {
    snap,
    templates,
    cliReady,
    isLoadingTemplates,
    isSearching,
    sectionOpen,
    searchKw,
    confirmDraft,
    activeBuilds
  } = params
  const templateDetailsMap = snap.templateDetails ?? {}

  return (
    <Box border radius="md" paddingX="sm" paddingY="xs" background="card" gap="xs" minWidth={0}>
      <Collapsible
        title={`构建模板 (${templates.length})`}
        open={sectionOpen}
        onChange={(open) => set(templatesSectionOpen, open)}
      >
        <Stack gap="xs">
          {templates.length === 0 ? (
            <Stack gap="xs">
              <Text muted size="xs">
                当前 .ccloud.yml 未列出构建模板，可按需从鲸云搜索候选模板（不会修改 .ccloud.yml）。
              </Text>
              <Input
                label="搜索构建模板"
                labelHidden
                type="search"
                placeholder="输入模板名或仓库关键词…"
                value={searchKw}
                onChange={(val) => set(templateSearchKeyword, val)}
              />
              <Row gap="xs" wrap align="center">
                <Button
                  size="xs"
                  variant="outline"
                  tone="accent"
                  icon="search"
                  disabled={!cliReady || isSearching}
                  tooltip={cliReady ? '执行 ccloud-cli search build-template' : '请先登录 ccloud-cli'}
                  onPress={handleSearchBuildTemplates}
                >
                  {isSearching ? '搜索中…' : '搜索构建模板'}
                </Button>
              </Row>
            </Stack>
          ) : (
            <Stack gap="xs">
              {templates.map((tpl) =>
                renderBuildTemplateCard({
                  tpl,
                  detail: templateDetailsMap[templateKey(tpl.templateId)],
                  confirmDraft,
                  activeBuild: activeBuilds[templateKey(tpl.templateId)],
                  cliReady,
                  isLoadingTemplates
                })
              )}
            </Stack>
          )}
        </Stack>
      </Collapsible>
    </Box>
  )
}

function renderPipelinesSection(params: {
  sectionOpen: boolean
  state: PipelinesPanelState
  cliReady: boolean
}) {
  const { sectionOpen, state, cliReady } = params
  const countPart = state.loaded ? ` (${state.items.length})` : ''
  const pendingPart =
    state.pendingCount && state.pendingCount > 0 ? ` · 待办 ${state.pendingCount}` : ''
  const title = `流水线${countPart}${pendingPart}`

  return (
    <Box border radius="md" paddingX="sm" paddingY="xs" background="card" gap="xs" minWidth={0}>
      <Collapsible
        title={title}
        open={sectionOpen}
        onChange={handleTogglePipelinesSection}
      >
        <Stack gap="xs">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text muted size="xs">
              {state.pendingCount && state.pendingCount > 0
                ? `待我审批/处理: ${state.pendingCount}`
                : '运行中的送测 / 发布 / 变更流水线'}
            </Text>
            <Button
              size="xs"
              variant="ghost"
              icon="refresh"
              disabled={!cliReady || state.loading}
              onPress={() => handleLoadPipelines(true)}
            >
              刷新
            </Button>
          </Row>

          {!cliReady ? (
            <Text muted size="xs">
              请先安装并登录 ccloud-cli 后查看运行中流水线。
            </Text>
          ) : state.loading ? (
            <Row gap="xs" align="center">
              <Spinner label="加载运行中流水线" />
              <Text muted size="xs">
                正在查询运行中流水线…
              </Text>
            </Row>
          ) : state.error ? (
            <Text tone="warning" size="xs">
              {state.error}
            </Text>
          ) : state.items.length === 0 ? (
            <Text muted size="xs">
              当前项目暂无运行中的发布或变更流水线。
            </Text>
          ) : (
            <Stack gap="xs">
              {state.items.map((item) => {
                const nodeLabel = item.currentNode
                  ? `${item.currentNode.title}${item.currentNode.processorName ? ` · ${item.currentNode.processorName}` : ''}`
                  : null
                return (
                  <Box
                    key={`${item.psdcloudId}:${item.pipelineId}`}
                    background="muted"
                    radius="sm"
                    padding="xs"
                    gap="xs"
                    minWidth={0}
                  >
                    <Box direction="row" align="center" gap="xs" minWidth={0}>
                      <Box shrink={false}>
                        <Badge tone={getPipelineStateTone(item.state)}>{item.state}</Badge>
                      </Box>
                      <Box grow minWidth={0}>
                        <Text size="xs" weight="medium" truncate>
                          {item.name}
                        </Text>
                      </Box>
                    </Box>
                    <Box minWidth={0}>
                      <Text muted size="xs" truncate>
                        {`${nodeLabel ? `${nodeLabel} · ` : ''}#${item.pipelineId} (P${item.psdcloudId})`}
                      </Text>
                    </Box>
                    <Row gap="xs" wrap align="center">
                      {item.pipelineUrl ? (
                        <Button
                          size="xs"
                          variant="outline"
                          icon="open-external"
                          tooltip={`打开流水线 #${item.pipelineId} (psdcloudId=${item.psdcloudId})`}
                          onPress={() => openUrl(item.pipelineUrl, item.name)}
                        >
                          打开流水线
                        </Button>
                      ) : null}
                      {item.pipelineUrl ? (
                        <IconButton
                          icon="copy"
                          label={`复制流水线 #${item.pipelineId} 链接`}
                          variant="ghost"
                          size="xs"
                          onPress={() => copyText(item.pipelineUrl, `流水线 #${item.pipelineId}`)}
                        />
                      ) : null}
                    </Row>
                  </Box>
                )
              })}
            </Stack>
          )}
        </Stack>
      </Collapsible>
    </Box>
  )
}

export default function Panel() {
  const isVisible = panelVisibleAtom ? read(panelVisibleAtom) : true
  if (isVisible && !lastVisibleState) {
    lastVisibleState = true
    if (!visibilitySyncScheduled) {
      visibilitySyncScheduled = true
      queueMicrotask(() => {
        visibilitySyncScheduled = false
        if (panelSignal?.aborted) return
        if (panelVisibleAtom && !read(panelVisibleAtom)) return
        const currentSnap = read(snapshot)
        if (!currentSnap?.project) return
        void triggerDetailsFetch(currentSnap, false)
        const searchedIds = (read(searchedTemplatesByProject)[currentSnap.project.path] ?? []).map(
          (t) => t.templateId
        )
        void triggerBuildTemplatesFetch(currentSnap, {
          forceRefresh: false,
          extraTemplateIds: searchedIds
        })
        void ensureActiveEnvsRuntime(currentSnap, read(selectedEnvByGroup), false)
      })
    }
  } else if (!isVisible) {
    lastVisibleState = false
  }

  const projectList = read(projects)
  const selected = read(selectedProjectValue)
  const snap = read(snapshot)
  const env = read(cliStatus)
  const isLoadingProj = read(loadingProject)
  const isLoadingDet = read(loadingDetails)
  const isLoadingTpl = read(loadingTemplates)
  const isChecking = read(checkingEnv)
  const isInitializing = read(initializingConfig)
  const filter = read(envFilter)
  const query = read(searchQuery)
  const envSelections = read(selectedEnvByGroup)
  const notice = read(statusNotice)

  const sectionOpen = read(templatesSectionOpen)
  const isSearchingTpl = read(searchingTemplates)
  const searchKw = read(templateSearchKeyword)
  const confirmDraft = read(buildConfirmDraft)
  const activeBuilds = read(activeBuildsByTemplate)
  const builtTags = read(sessionBuiltTags)

  const runtimeMap = read(runtimeByApp)
  const loadingRuntimeMap = read(loadingRuntimeByApp)
  const routesMap = read(routesByApp)
  const loadingRoutesMap = read(loadingRoutesByApp)
  const routesOpenMap = read(routesOpenByApp)
  const activeDeployDrawer = read(deployDrawer)
  const activeLocalDebugDrawer = read(localDebugDrawer)
  const activeDbChangeDrawer = read(dbChangeDrawer)
  const openingStudioKey = read(openingDbStudioKey)
  const dbStudioErrors = read(dbStudioErrorByRow)
  const pipeSectionOpen = read(pipelinesSectionOpen)
  const pipeState = read(pipelinesState)

  const cliReady = env?.state === 'ready'
  const detailsMap = snap?.details ?? {}
  const branchPill = formatCompactBranch(snap?.focusedBranch)

  const autoOptionLabel = snap?.project
    ? `Auto · ${snap.project.name}`
    : 'Auto（跟随当前工作区）'

  const selectOptions = [
    { value: AUTO_VALUE, label: autoOptionLabel },
    ...projectList.map((p) => ({
      value: p.path,
      label: p.name
    }))
  ]

  const allApps = snap?.apps ?? []
  const allTemplates = getEffectiveTemplates(snap)
  const testApps = allApps.filter((a) => a.envCategory === 'test')
  const prodApps = allApps.filter((a) => a.envCategory === 'prod')

  const repoSharedApollo = resolveRepoSharedApollo(allApps, detailsMap)

  const categoryFilteredApps =
    filter === 'test' ? testApps : filter === 'prod' ? prodApps : allApps
  const visibleApps = categoryFilteredApps.filter((a) =>
    matchesSearch(a, detailsMap[detailKey(a.clusterId, a.appId)], query)
  )
  const appGroups = groupAppsByLogicalService(visibleApps, detailsMap)

  return (
    <Stack gap="sm">
      {/* Compact 1-Row Top Control Bar */}
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box grow minWidth={0}>
          <Select
            label="选择项目"
            labelHidden
            value={selected}
            options={selectOptions}
            onChange={handleProjectSelect}
          />
        </Box>
        {branchPill ? (
          <Box shrink={false}>
            <Badge tone="neutral">{branchPill}</Badge>
          </Box>
        ) : null}
        <Box shrink={false}>
          <IconButton
            icon="refresh"
            label="刷新"
            tooltip={
              cliReady
                ? '强制刷新 Apollo / 日志 / APM / 数据库与构建模板'
                : '重新检测 ccloud-cli 环境'
            }
            variant="ghost"
            size="xs"
            disabled={isChecking || isLoadingDet || isLoadingTpl}
            onPress={handleRefreshAll}
          />
        </Box>
      </Box>

      {/* Transient Feedback Notice */}
      {notice ? (
        <Callout tone={notice.tone} icon={notice.tone === 'success' ? 'check' : 'info'}>
          <Text size="xs">{notice.text}</Text>
        </Callout>
      ) : null}

      {/* Non-blocking CLI Onboarding */}
      {renderEnvOnboarding(env, isChecking)}

      {/* Main Content */}
      {isLoadingProj && !snap ? (
        <Row gap="xs" align="center">
          <Spinner label="正在读取本地项目信息" />
          <Text muted size="xs">
            正在读取本地项目信息…
          </Text>
        </Row>
      ) : !snap?.project ? (
        <EmptyState
          title="未发现本地 Orca 项目"
          description="请先在 Orca 中打开或添加一个本地代码仓库工作区。"
          icon="folder"
        />
      ) : (
        <Stack gap="sm">
          {/* Compact Single-Strip Repo & Shared Apollo Card */}
          <Box
            border
            radius="md"
            paddingX="sm"
            paddingY="xs"
            background="card"
            gap="xs"
            minWidth={0}
          >
            {snap.git?.webUrl ? (
              <Stack gap="xs">
                <Box direction="row" align="center" gap="xs" minWidth={0}>
                  <Box grow minWidth={0}>
                    <Text muted size="xs" truncate>
                      {`${snap.git.host}/${snap.git.repoPath}`}
                    </Text>
                  </Box>
                  <Box shrink={false}>
                    <IconButton
                      icon="copy"
                      label="复制仓库链接"
                      tooltip="复制 GitLab 仓库链接"
                      variant="ghost"
                      size="xs"
                      onPress={() => copyText(snap.git?.webUrl, 'GitLab 仓库链接')}
                    />
                  </Box>
                </Box>

                <Row gap="xs" wrap align="center">
                  <Button
                    size="xs"
                    variant="outline"
                    icon="code"
                    tooltip="打开 GitLab 仓库主页"
                    onPress={() => openUrl(snap.git?.webUrl, 'GitLab 仓库主页')}
                  >
                    主页
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="branch"
                    tooltip="打开 GitLab Merge Requests"
                    onPress={() => openUrl(snap.git?.mergeRequestsUrl, 'Merge Requests')}
                  >
                    MR
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="play"
                    tooltip="打开 GitLab Pipelines"
                    onPress={() => openUrl(snap.git?.pipelinesUrl, 'Pipelines')}
                  >
                    CI
                  </Button>
                  {repoSharedApollo?.url ? (
                    <Button
                      size="xs"
                      variant="outline"
                      icon="settings"
                      tooltip={`打开共享 Apollo 配置 (${repoSharedApollo.appId})`}
                      onPress={() =>
                        openUrl(repoSharedApollo.url, `Apollo (${repoSharedApollo.appId})`)
                      }
                    >
                      Apollo
                    </Button>
                  ) : null}
                </Row>

                {repoSharedApollo ? (
                  <Box minWidth={0}>
                    <Text muted size="xs" truncate>
                      {`Apollo · ${repoSharedApollo.appId}`}
                    </Text>
                  </Box>
                ) : null}
              </Stack>
            ) : (
              <Text muted size="xs">
                未在 .git/config 中检测到可用的远程仓库地址。
              </Text>
            )}
          </Box>

          {/* Missing or Empty .ccloud.yml Onboarding */}
          {snap.ccloudStatus === 'missing' ||
          snap.ccloudStatus === 'empty' ||
          snap.ccloudStatus === 'error' ? (
            <Stack gap="sm">
              <Box
                border="warning"
                radius="md"
                padding="sm"
                background="card"
                gap="xs"
                minWidth={0}
              >
                <Heading level={3}>
                  {snap.ccloudStatus === 'missing'
                    ? '当前项目缺少 .ccloud.yml'
                    : snap.ccloudStatus === 'empty'
                      ? '.ccloud.yml 中暂无关联应用与构建模板'
                      : '.ccloud.yml 读取异常'}
                </Heading>
                <Text size="xs" muted>
                  {snap.ccloudStatus === 'error'
                    ? snap.ccloudError ?? '请检查 .ccloud.yml 文件格式'
                    : '切工作区不会自动写入 .ccloud.yml。你可以核对 SSH remote 后手动点击下方按钮初始化。'}
                </Text>

                {snap.git && !snap.git.hasStandardScpSshRemote ? (
                  <Callout tone="warning" title="缺少标准 SCP 风格 SSH remote" icon="warning">
                    <Stack gap="xs">
                      <Text size="xs">
                        ccloud-cli config init 需要标准的
                        git@gitlab.gz.cvte.cn:&lt;path&gt;.git 形式 remote，当前仓库尚未配置：
                      </Text>
                      {snap.git.suggestedSshRemoteCommand ? (
                        <Stack gap="xs">
                          <Code block>{snap.git.suggestedSshRemoteCommand}</Code>
                          <Row gap="xs">
                            <Button
                              size="xs"
                              variant="outline"
                              icon="copy"
                              onPress={() =>
                                copyText(
                                  snap.git?.suggestedSshRemoteCommand,
                                  'git remote add 命令'
                                )
                              }
                            >
                              复制添加 remote 命令
                            </Button>
                          </Row>
                        </Stack>
                      ) : (
                        <Text size="xs" muted>
                          请在仓库内配置标准的 SSH remote 后再执行初始化。
                        </Text>
                      )}
                    </Stack>
                  </Callout>
                ) : null}

                <Row gap="xs" wrap align="center">
                  <Button
                    size="xs"
                    variant="solid"
                    tone="accent"
                    icon="rocket"
                    disabled={isInitializing || !cliReady}
                    tooltip={
                      cliReady
                        ? '在当前仓库执行 ccloud-cli config init'
                        : '请先安装并登录 ccloud-cli'
                    }
                    onPress={handleInitCcloudConfig}
                  >
                    {isInitializing ? '正在初始化…' : '初始化 .ccloud.yml'}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="refresh"
                    onPress={() => loadSelectedProject({ refreshList: false })}
                  >
                    重新读取
                  </Button>
                </Row>
              </Box>

              {renderBuildTemplatesSection({
                snap,
                templates: allTemplates,
                cliReady,
                isLoadingTemplates: isLoadingTpl,
                isSearching: isSearchingTpl,
                sectionOpen,
                searchKw,
                confirmDraft,
                activeBuilds
              })}
            </Stack>
          ) : (
            <Stack gap="sm">
              {/* CCloud Apps Section (when present) */}
              {allApps.length > 0 ? (
                <Stack gap="xs">
                  <Row gap="xs" align="center" wrap>
                    <Button
                      size="xs"
                      variant={filter === 'all' ? 'solid' : 'outline'}
                      tone="neutral"
                      onPress={() => handleEnvFilterChange('all')}
                    >
                      {`全部 (${allApps.length})`}
                    </Button>
                    <Button
                      size="xs"
                      variant={filter === 'test' ? 'solid' : 'outline'}
                      tone={
                        filter === 'test'
                          ? testApps.length > 0 &&
                            testApps.every((a) => getEnvTone(a) === 'success')
                            ? 'success'
                            : 'danger'
                          : 'neutral'
                      }
                      onPress={() => handleEnvFilterChange('test')}
                    >
                      {`测试 (${testApps.length})`}
                    </Button>
                    <Button
                      size="xs"
                      variant={filter === 'prod' ? 'solid' : 'outline'}
                      tone={filter === 'prod' ? 'accent' : 'neutral'}
                      onPress={() => handleEnvFilterChange('prod')}
                    >
                      {`正式 (${prodApps.length})`}
                    </Button>
                  </Row>

                  <Input
                    label="筛选应用"
                    labelHidden
                    type="search"
                    placeholder="筛选应用 / 环境 / 集群 / 数据库…"
                    value={query}
                    onChange={(val) => set(searchQuery, val)}
                  />

                  {appGroups.length === 0 ? (
                    <EmptyState
                      title="没有匹配的鲸云应用"
                      description="可清空关键词或切换环境筛选查看其他应用。"
                      icon="filter"
                    />
                  ) : (
                    <Stack gap="sm">
                      {appGroups.map((group) =>
                        renderAppGroupBar({
                          group,
                          projectPath: snap.project?.path ?? null,
                          selectedKey: envSelections[group.key],
                          detailsMap,
                          runtimeMap,
                          loadingRuntimeMap,
                          routesMap,
                          loadingRoutesMap,
                          routesOpenMap,
                          activeDeployDrawer,
                          activeLocalDebugDrawer,
                          activeDbChangeDrawer,
                          openingStudioKey,
                          dbStudioErrors,
                          builtTags,
                          repoSharedApolloId: repoSharedApollo?.appId ?? null,
                          isFetchingDetails: isLoadingDet,
                          cliReady
                        })
                      )}
                    </Stack>
                  )}
                </Stack>
              ) : null}

              {/* Feature 4: Active Release Pipelines Section (collapsed by default) */}
              {renderPipelinesSection({
                sectionOpen: pipeSectionOpen,
                state: pipeState,
                cliReady
              })}

              {/* Build Templates Section */}
              {renderBuildTemplatesSection({
                snap,
                templates: allTemplates,
                cliReady,
                isLoadingTemplates: isLoadingTpl,
                isSearching: isSearchingTpl,
                sectionOpen,
                searchKw,
                confirmDraft,
                activeBuilds
              })}
            </Stack>
          )}
        </Stack>
      )}
    </Stack>
  )
}

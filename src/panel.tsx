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
  update,
  type PanelContext,
  type Tone
} from 'orca'
import { formatDatabaseAddress, formatDatabaseCopyTarget } from './url.ts'
import type {
  AppComprehensiveSummary,
  AppDatabaseInfo,
  BuildTaskPhase,
  BuildTaskSummary,
  BuildTemplateDetailSummary,
  CCloudApp,
  CCloudBuildTemplate,
  CliEnvironmentStatus,
  GitBuildHint,
  LoadProjectInput,
  ProjectOption,
  ProjectSnapshot
} from './protocol.ts'

const AUTO_VALUE = '__auto__'
const WORKSPACE_DEBOUNCE_MS = 90
const NOTICE_AUTO_DISMISS_MS = 5_000
const BUILD_POLL_INTERVAL_MS = 3_000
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

let panelSignal: AbortSignal | null = null
let panelVisibleAtom: PanelContext['visible'] | null = null
let workspaceDebounceTimer: ReturnType<typeof setTimeout> | null = null
let noticeDismissTimer: ReturnType<typeof setTimeout> | null = null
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
const buildPollTimers = new Map<string, ReturnType<typeof setTimeout>>()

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
    const current = read(snapshot)
    if (current && current.project?.path === targetPath) {
      set(snapshot, {
        ...current,
        details: { ...current.details, ...res.details }
      })
    }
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
    const current = read(snapshot)
    if (current && current.project?.path === targetPath) {
      set(snapshot, {
        ...current,
        templateDetails: { ...(current.templateDetails ?? {}), ...res.templateDetails }
      })
    }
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
      set(selectedEnvByGroup, {})
      set(buildConfirmDraft, null)
      set(templateSearchKeyword, snap.project?.name ?? '')
    }
    set(snapshot, snap)
    set(loadingProject, false)

    void triggerDetailsFetch(snap, false)
    const searchedIds = snap.project
      ? (read(searchedTemplatesByProject)[snap.project.path] ?? []).map((t) => t.templateId)
      : []
    void triggerBuildTemplatesFetch(snap, { forceRefresh: false, extraTemplateIds: searchedIds })
  } catch (err) {
    if (panelSignal?.aborted || seq !== projectLoadSeq) return
    set(loadingProject, false)
    showNotice('danger', `加载项目失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function runEnvCheck(force: boolean): Promise<void> {
  set(checkingEnv, true)
  try {
    const status = await plugin.request('hub.checkEnvironment', { force })
    if (panelSignal?.aborted) return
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
    }
  } catch {
    if (panelSignal?.aborted) return
    set(cliStatus, {
      state: 'error',
      cliPath: null,
      version: null,
      message: '检测 ccloud-cli 环境时发生异常',
      checkedAt: Date.now()
    })
  } finally {
    if (!panelSignal?.aborted) {
      set(checkingEnv, false)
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
      const snap = read(snapshot)
      if (snap && snap.project?.path === latest.projectPath) {
        const prevDetail = snap.templateDetails?.[tplKey]
        if (prevDetail) {
          set(snapshot, {
            ...snap,
            templateDetails: {
              ...snap.templateDetails,
              [tplKey]: { ...prevDetail, latestBuild: nextTask }
            }
          })
        }
      }
      if (nextTask.phase === 'succeeded') {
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
    await Promise.all([
      triggerDetailsFetch(current, true),
      triggerBuildTemplatesFetch(current, { forceRefresh: true, extraTemplateIds: searchedIds })
    ])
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
      const current = read(snapshot)
      if (!current || current.project?.path !== evt.projectPath) return
      set(snapshot, {
        ...current,
        details: { ...current.details, ...evt.details }
      })
    })
  )

  ctx.subscriptions.push(
    plugin.on('hub.buildTemplatesUpdated', (evt) => {
      if (ctx.signal.aborted) return
      if (evt.requestToken !== activeTemplateToken) return
      const current = read(snapshot)
      if (!current || current.project?.path !== evt.projectPath) return
      set(snapshot, {
        ...current,
        templateDetails: { ...(current.templateDetails ?? {}), ...evt.templateDetails }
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

/**
 * Overflow-proof 2-line DB/cache row (no quick-query jump button):
 * - Line 1: Engine badge + truncated DB name (and copy button if no address line)
 * - Line 2: Truncated `host:port` address + one-click Copy button copying full
 *   `<host>:<port>/<database>` (SQL) or `<host>:<port>` (Redis).
 */
function renderDatabaseRow(db: AppDatabaseInfo) {
  const address = formatDatabaseAddress(db)
  const copyTarget = formatDatabaseCopyTarget(db)
  const copyTooltip = `复制完整地址: ${copyTarget}`

  return (
    <Box
      key={`${db.engine}:${db.identity}:${db.host ?? ''}:${db.port ?? ''}:${db.instanceId ?? ''}`}
      gap="none"
      minWidth={0}
    >
      <Box direction="row" align="center" gap="xs" minWidth={0}>
        <Box shrink={false}>
          <Badge tone="neutral">{db.engine}</Badge>
        </Box>
        <Box grow minWidth={0}>
          <Text size="xs" weight="medium" truncate>
            {db.identity}
          </Text>
        </Box>
        {!address && copyTarget ? (
          <Box shrink={false}>
            <IconButton
              icon="copy"
              label={`复制 ${db.identity}`}
              tooltip={copyTooltip}
              variant="ghost"
              size="xs"
              onPress={() => copyText(copyTarget, copyTarget)}
            />
          </Box>
        ) : null}
      </Box>

      {address ? (
        <Box direction="row" align="center" gap="xs" minWidth={0}>
          <Box grow minWidth={0}>
            <Text muted size="xs" truncate>
              {address}
            </Text>
          </Box>
          {copyTarget ? (
            <Box shrink={false}>
              <IconButton
                icon="copy"
                label={`复制 ${db.identity} 连接地址`}
                tooltip={copyTooltip}
                variant="ghost"
                size="xs"
                onPress={() => copyText(copyTarget, copyTarget)}
              />
            </Box>
          ) : null}
        </Box>
      ) : null}
    </Box>
  )
}

function renderEnvironmentDetail(params: {
  app: CCloudApp
  envLabel: string
  detail: AppComprehensiveSummary | undefined
  isFetchingDetails: boolean
  cliReady: boolean
  distinctApolloId: string | null
}) {
  const { app, envLabel, detail, isFetchingDetails, cliReady, distinctApolloId } = params
  const envTone = getEnvTone(app)
  const clusterSubtitle = formatCleanClusterSubtitle(app, detail)

  const databases = getEffectiveDatabases(app, detail)
  const sqlDbs = databases.filter((d) => d.engine !== 'Redis')
  const cacheDbs = databases.filter((d) => d.engine === 'Redis')
  const primaryDb = sqlDbs[0] ?? null
  const collapsedDbs = primaryDb ? [...sqlDbs.slice(1), ...cacheDbs] : cacheDbs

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
        <Box minWidth={0}>
          <Text muted size="xs" truncate>
            {clusterSubtitle}
          </Text>
        </Box>

        {distinctApolloId ? (
          <Row gap="xs" wrap align="center">
            <Badge tone="neutral">{`Apollo: ${distinctApolloId}`}</Badge>
          </Row>
        ) : null}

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

          {app.appUrl ? (
            <IconButton
              icon="copy"
              label={`复制 ${app.appName} ${envLabel} 控制台链接`}
              tooltip="复制控制台链接"
              variant="ghost"
              size="xs"
              onPress={() => copyText(app.appUrl, `${envLabel} 控制台链接`)}
            />
          ) : null}
        </Row>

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

        {/* Compact DB Section — Copyable host:port/database, zero quick-query jumps */}
        {primaryDb ? (
          <Box background="muted" radius="sm" paddingX="xs" paddingY="xs" gap="xs" minWidth={0}>
            {renderDatabaseRow(primaryDb)}
            {collapsedDbs.length > 0 ? (
              <Collapsible title={`更多数据库 / 缓存 (${collapsedDbs.length})`}>
                <Stack gap="xs">{collapsedDbs.map((db) => renderDatabaseRow(db))}</Stack>
              </Collapsible>
            ) : null}
          </Box>
        ) : collapsedDbs.length > 0 ? (
          <Box background="muted" radius="sm" paddingX="xs" paddingY="xs" gap="xs" minWidth={0}>
            <Collapsible title={`缓存 / Redis (${collapsedDbs.length})`}>
              <Stack gap="xs">{collapsedDbs.map((db) => renderDatabaseRow(db))}</Stack>
            </Collapsible>
          </Box>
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
  selectedKey: string | undefined
  detailsMap: Record<string, AppComprehensiveSummary>
  repoSharedApolloId: string | null
  isFetchingDetails: boolean
  cliReady: boolean
}) {
  const { group, selectedKey, detailsMap, repoSharedApolloId, isFetchingDetails, cliReady } = params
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
  }

  const renderEnvPill = (app: CCloudApp) => {
    const k = detailKey(app.clusterId, app.appId)
    const isActive = k === activeKey
    const label = group.envLabels.get(k) ?? formatBaseEnvLabel(app)
    const envTone = getEnvTone(app)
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
        detail: activeDetail,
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

export default function Panel() {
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
                      onPress={() => set(envFilter, 'all')}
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
                      onPress={() => set(envFilter, 'test')}
                    >
                      {`测试 (${testApps.length})`}
                    </Button>
                    <Button
                      size="xs"
                      variant={filter === 'prod' ? 'solid' : 'outline'}
                      tone={filter === 'prod' ? 'accent' : 'neutral'}
                      onPress={() => set(envFilter, 'prod')}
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
                          selectedKey: envSelections[group.key],
                          detailsMap,
                          repoSharedApolloId: repoSharedApollo?.appId ?? null,
                          isFetchingDetails: isLoadingDet,
                          cliReady
                        })
                      )}
                    </Stack>
                  )}
                </Stack>
              ) : null}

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

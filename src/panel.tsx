// CCloud Hub sidebar panel (native Orca components UI — zero DOM, zero MutationObserver).
// Auto-follows Orca workspace switches, groups deployments into clean per-service cards,
// hoists shared Apollo metadata, strips raw hash namespaces, and ensures zero horizontal clipping
// at narrow sidebar widths (280px–360px).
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
import type {
  AppComprehensiveSummary,
  AppDatabaseInfo,
  CCloudApp,
  CliEnvironmentStatus,
  LoadProjectInput,
  ProjectOption,
  ProjectSnapshot
} from './protocol.ts'

const AUTO_VALUE = '__auto__'
const WORKSPACE_DEBOUNCE_MS = 90
const NOTICE_AUTO_DISMISS_MS = 5_000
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

// Keep project selection in memory so CCloud Hub always starts in Auto-follow mode
// and never gets stuck on a stale persisted manual selection across reloads.
const selectedProjectValue = atom<string>(AUTO_VALUE)
const envFilter = atom<EnvFilter>('ccloud-hub:env-filter', 'all', { persist: 'plugin' })
const searchQuery = atom<string>('')
const selectedEnvByGroup = atom<Record<string, string>>({})
const projects = atom<ProjectOption[]>([])
const snapshot = atom<ProjectSnapshot | null>(null)
const cliStatus = atom<CliEnvironmentStatus | null>(null)
const loadingProject = atom<boolean>(true)
const loadingDetails = atom<boolean>(false)
const checkingEnv = atom<boolean>(false)
const initializingConfig = atom<boolean>(false)
const statusNotice = atom<StatusNotice | null>(null)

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
let activeDetailToken: string | null = null
let activeDetailAbort: AbortController | null = null

function detailKey(clusterId: number, appId: string): string {
  return `${clusterId}:${appId}`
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
      showNotice('warning', `无法自动打开 ${label}，请点击右侧复制链接`)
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

function abortInFlightDetails(): void {
  if (activeDetailAbort) {
    activeDetailAbort.abort()
    activeDetailAbort = null
  }
  activeDetailToken = null
  set(loadingDetails, false)
}

function hasUncachedApps(snap: ProjectSnapshot): boolean {
  return snap.apps.some((app) => {
    const d = snap.details[detailKey(app.clusterId, app.appId)]
    return !d || Boolean(d.error)
  })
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
      showNotice('success', '已刷新 Apollo / 日志 / APM / 数据库入口')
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

async function loadSelectedProject(options?: {
  refreshList?: boolean
  selectionOverride?: string
  workspaceHint?: WorkspaceHint
}): Promise<void> {
  const seq = ++projectLoadSeq
  abortInFlightDetails()
  set(loadingProject, true)

  const selection = options?.selectionOverride ?? read(selectedProjectValue)
  const hint = options?.workspaceHint

  try {
    if (options?.refreshList !== false) {
      const listRes = await plugin.request('hub.listProjects')
      if (panelSignal?.aborted || seq !== projectLoadSeq) return
      set(projects, listRes.projects)
      // Preserve an explicit event hint if one triggered this load; otherwise seed from host context.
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
    }
    set(snapshot, snap)
    set(loadingProject, false)

    // Asynchronously enrich with Apollo / Log / APM / DB dependencies when CLI is ready.
    void triggerDetailsFetch(snap, false)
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
      void triggerDetailsFetch(read(snapshot), false)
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
  if (current && current.apps.length > 0) {
    await triggerDetailsFetch(current, true)
  } else {
    await loadSelectedProject({ refreshList: true })
  }
}

export function setup(ctx: PanelContext): () => void {
  panelSignal = ctx.signal
  panelVisibleAtom = ctx.visible
  set(selectedProjectValue, AUTO_VALUE)
  lastWorkspaceKey = null
  lastKnownWorkspaceId = null
  lastLoadedAutoKey = null
  latestWorkspaceId = null
  latestWorkspaceBranch = null
  latestWorkspaceDisplayName = null
  projectLoadSeq = 0
  detailRequestSeq = 0
  activeDetailToken = null
  activeDetailAbort = null

  const scheduleWorkspaceUpdate = (hint: WorkspaceHint) => {
    const wsId = hint.workspaceId ?? ''
    const branch = hint.branch ?? ''
    const displayName = hint.displayName ?? ''
    const dedupeKey = `${wsId}|${branch}`

    // Detect genuine switches to a different Orca workspace so manual peek never traps Auto mode.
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

  // Listen to BOTH worker workspace broadcasts and direct host panel events (deduplicated & debounced).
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

  // Initial local load (instant) + non-blocking CLI environment check.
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
    abortInFlightDetails()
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

function formatCompactBranch(branch: string | null | undefined): string | null {
  const trimmed = branch?.trim()
  if (!trimmed) return null
  if (trimmed.length <= 14) return trimmed
  return `${trimmed.slice(0, 13)}…`
}

/**
 * Formats a concise, human-readable environment label so distinct PRO deployments
 * (e.g. `eur`, `eurInner`, `sgp`, `usa`) never collapse into identical `PRO` labels.
 */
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

/**
 * Builds a clean, human-readable cluster/region/team subtitle for an environment card.
 * Explicitly strips raw hex-hash K8s namespaces (e.g. `78344c57932bd809...-dev-dev` or `en-web65ce938b-...`).
 */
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

  // Only include an extra env tag if it's human-readable, non-hash, and distinct from displayName.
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

/**
 * Builds unique environment labels across sibling deployments in the same app group,
 * falling back to cluster name/ID or short appId when duplicates exist.
 */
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

/**
 * Normalizes a CCloud `appName` into a logical application group key (stripping trailing
 * `-test` / `_test` / `-dev` / `-fat` suffixes) so environments of the same service live in one card.
 */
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

/**
 * Computes a single repo-wide shared Apollo AppId & URL when all loaded apps in the repo
 * that have an Apollo AppId agree on the same AppId — eliminating repetitive badges on every card.
 */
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
    ...dbs.flatMap((d) => [d.engine, d.name, d.identity, d.host ?? ''])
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
            如需自动拉取 Apollo、日志、APM、运行态数据库依赖或初始化配置，请在终端手动安装：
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

function formatDatabaseMetaHint(db: AppDatabaseInfo): string | null {
  if (db.instanceId) {
    return `#${db.instanceId}`
  }
  if (db.host && db.host.toLowerCase() !== db.identity.toLowerCase()) {
    const shortHost = db.host.split('.')[0]
    if (shortHost && shortHost.toLowerCase() !== db.identity.toLowerCase()) {
      return shortHost
    }
  }
  return null
}

function renderDatabaseRow(db: AppDatabaseInfo, appLabel: string) {
  const targetUrl = db.exactDeepLink ? db.fastQueryUrl : (db.consoleUrl ?? db.fastQueryUrl)
  const metaHint = formatDatabaseMetaHint(db)

  let actionLabel = '快捷查询'
  let actionIcon: 'database' | 'open-external' = 'database'
  let linkNoun = '快捷查询链接'
  let actionTooltip = `${db.engine}: ${db.identity}`

  if (db.exactDeepLink && db.fastQueryUrl) {
    actionLabel = '快捷查询'
    actionIcon = 'database'
    linkNoun = '快捷查询链接'
    actionTooltip = [
      `直达该库快捷查询 · ${db.engine} ${db.identity}`,
      db.instanceId ? `#${db.instanceId}` : null,
      db.host ?? null
    ]
      .filter(Boolean)
      .join(' · ')
  } else if (db.linkKind === 'resource-manage' || db.engine === 'Redis') {
    actionLabel = '资源管理'
    actionIcon = 'open-external'
    linkNoun = '资源管理链接'
    actionTooltip = [
      `${db.engine}: ${db.identity}`,
      db.host ?? null,
      'CCloud 快捷查询不支持 Redis URL 直达，打开团队资源管理控制台'
    ]
      .filter(Boolean)
      .join(' · ')
  } else {
    actionLabel = '查询台'
    actionIcon = 'database'
    linkNoun = '查询台链接'
    actionTooltip = [
      `${db.engine}: ${db.identity}`,
      db.host ?? null,
      '缺少实例 ID，打开快捷查询控制台后需手动选择数据源'
    ]
      .filter(Boolean)
      .join(' · ')
  }

  // Overflow-proof 2-line layout: Line 1 shows engine + truncated DB identity;
  // Line 2 shows subtle instance/host hint + wrapping action & copy controls.
  return (
    <Box
      key={`${db.engine}:${db.identity}:${db.instanceId ?? db.host ?? ''}`}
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
      </Box>

      {metaHint || targetUrl ? (
        <Row justify="between" align="center" gap="xs" wrap>
          <Text muted size="xs" truncate>
            {metaHint ?? ''}
          </Text>
          {targetUrl ? (
            <Row gap="xs" align="center">
              <Button
                size="xs"
                variant="ghost"
                icon={actionIcon}
                tooltip={actionTooltip}
                onPress={() => openUrl(targetUrl, `${appLabel} ${db.identity} ${actionLabel}`)}
              >
                {actionLabel}
              </Button>
              <IconButton
                icon="copy"
                label={`复制 ${db.identity} ${linkNoun}`}
                tooltip={`复制 ${db.identity} ${linkNoun}`}
                variant="ghost"
                size="xs"
                onPress={() => copyText(targetUrl, `${db.identity} ${linkNoun}`)}
              />
            </Row>
          ) : null}
        </Row>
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
        {/* Clean 1-line human-readable cluster/region subtitle (never raw hash namespaces) */}
        <Box minWidth={0}>
          <Text muted size="xs" truncate>
            {clusterSubtitle}
          </Text>
        </Box>

        {/* Only show an app-level Apollo badge if this app differs from the repo-wide Apollo AppId */}
        {distinctApolloId ? (
          <Row gap="xs" wrap align="center">
            <Badge tone="neutral">{`Apollo: ${distinctApolloId}`}</Badge>
          </Row>
        ) : null}

        {/* Compact Wrapping Link Bar */}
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
            正在拉取 Apollo / 日志 / APM / 数据库依赖…
          </Text>
        ) : null}

        {detail?.error ? (
          <Text tone="warning" size="xs">
            {`详情提示: ${detail.error}`}
          </Text>
        ) : null}

        {/* Clean Compact DB Section — Primary SQL visible, secondary/Redis collapsed neatly */}
        {primaryDb ? (
          <Box background="muted" radius="sm" paddingX="xs" paddingY="xs" gap="xs" minWidth={0}>
            {renderDatabaseRow(primaryDb, `${app.appName} ${envLabel}`)}
            {collapsedDbs.length > 0 ? (
              <Collapsible title={`更多数据库 / 缓存 (${collapsedDbs.length})`}>
                <Stack gap="xs">
                  {collapsedDbs.map((db) => renderDatabaseRow(db, `${app.appName} ${envLabel}`))}
                </Stack>
              </Collapsible>
            ) : null}
          </Box>
        ) : collapsedDbs.length > 0 ? (
          <Box background="muted" radius="sm" paddingX="xs" paddingY="xs" gap="xs" minWidth={0}>
            <Collapsible title={`缓存 / Redis (${collapsedDbs.length})`}>
              <Stack gap="xs">
                {collapsedDbs.map((db) => renderDatabaseRow(db, `${app.appName} ${envLabel}`))}
              </Stack>
            </Collapsible>
          </Box>
        ) : null}

        {/* Secondary Ops Links */}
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

  // Only show an app-level Apollo tag if it differs from the repo-wide hoisted Apollo AppId.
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
      {/* Crisp App Title Row (single-env cards show their env badge once here, never duplicated below) */}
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

      {/* Compact Wrapping Environment Switcher Tabs */}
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

      {/* Active Environment Detail View */}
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

export default function Panel() {
  const projectList = read(projects)
  const selected = read(selectedProjectValue)
  const snap = read(snapshot)
  const env = read(cliStatus)
  const isLoadingProj = read(loadingProject)
  const isLoadingDet = read(loadingDetails)
  const isChecking = read(checkingEnv)
  const isInitializing = read(initializingConfig)
  const filter = read(envFilter)
  const query = read(searchQuery)
  const envSelections = read(selectedEnvByGroup)
  const notice = read(statusNotice)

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
      {/* Compact 1-Row Top Control Bar: Project Selector + Branch Pill + Refresh (no green CLI badge when healthy) */}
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
            tooltip={cliReady ? '强制刷新 Apollo / 日志 / APM / 数据库依赖' : '重新检测 ccloud-cli 环境'}
            variant="ghost"
            size="xs"
            disabled={isChecking || isLoadingDet}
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

      {/* Non-blocking CLI Onboarding (shown ONLY when CLI is missing, unauthenticated, or errored) */}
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
            <Box border="warning" radius="md" padding="sm" background="card" gap="xs" minWidth={0}>
              <Heading level={3}>
                {snap.ccloudStatus === 'missing'
                  ? '当前项目缺少 .ccloud.yml'
                  : snap.ccloudStatus === 'empty'
                    ? '.ccloud.yml 中暂无关联应用 (apps: [])'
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
                      ccloud-cli config init 需要标准的 git@gitlab.gz.cvte.cn:&lt;path&gt;.git 形式
                      remote，当前仓库尚未配置：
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
                              copyText(snap.git?.suggestedSshRemoteCommand, 'git remote add 命令')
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
                    cliReady ? '在当前仓库执行 ccloud-cli config init' : '请先安装并登录 ccloud-cli'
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
          ) : (
            /* CCloud Apps Section — Clean Filter Tabs + Search + Per-Service Cards */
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
                      ? testApps.length > 0 && testApps.every((a) => getEnvTone(a) === 'success')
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
          )}
        </Stack>
      )}

      {/* Bottom clearance so the last card never collides with Orca floating buttons */}
      <Box height={36} />
    </Stack>
  )
}

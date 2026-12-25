// CCloud Hub sidebar panel (native Orca components UI — zero DOM, zero MutationObserver).
// Groups deployments into one clean bar per logical application, then distinguishes environments
// (test vs prod, regions/clusters/namespaces) with per-environment DB info & verified FastQuery links.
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
  RelativeTime,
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
const NPM_INSTALL_CMD =
  'npm install -g @cvte/ccloud-cli@latest --@cvte:registry=https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/'
const PNPM_INSTALL_CMD =
  'pnpm add -g @cvte/ccloud-cli@latest --@cvte:registry=https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/'
const AUTH_LOGIN_CMD = 'ccloud-cli auth login'

const PROD_GENERIC_ENV_NAMES = new Set(['pro', 'prod', 'production'])
const APP_ENV_SUFFIX_RE = /[-_](?:test|dev|fat|fatone|sit|uat|pre|pro|prod)$/i

type EnvFilter = 'all' | 'test' | 'prod'
type StatusNotice = { tone: Tone; text: string }

const selectedProjectValue = atom<string>('ccloud-hub:selected-project', AUTO_VALUE, {
  persist: 'plugin'
})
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
let lastWorkspaceKey: string | null = null
let lastLoadedAutoKey: string | null = null
let latestWorkspaceId: string | null = null
let latestWorkspaceBranch: string | null = null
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
  set(statusNotice, { tone, text })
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
}): Promise<void> {
  const seq = ++projectLoadSeq
  abortInFlightDetails()
  set(loadingProject, true)

  const selection = options?.selectionOverride ?? read(selectedProjectValue)

  try {
    if (options?.refreshList !== false) {
      const listRes = await plugin.request('hub.listProjects')
      if (panelSignal?.aborted || seq !== projectLoadSeq) return
      set(projects, listRes.projects)
      if (listRes.focusedWorkspaceId) {
        latestWorkspaceId = listRes.focusedWorkspaceId
      }
      if (listRes.focusedBranch) {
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
      if (latestWorkspaceId) reqInput.workspaceId = latestWorkspaceId
      if (latestWorkspaceBranch) reqInput.branch = latestWorkspaceBranch
    }

    const snap = await plugin.request('hub.loadProject', reqInput)

    if (panelSignal?.aborted || seq !== projectLoadSeq) return
    if (mode === 'auto') {
      lastLoadedAutoKey = `${snap.focusedWorkspaceId ?? ''}|${snap.focusedBranch ?? ''}`
      if (lastWorkspaceKey === null && (snap.focusedWorkspaceId || snap.focusedBranch)) {
        lastWorkspaceKey = lastLoadedAutoKey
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

export function setup(ctx: PanelContext): () => void {
  panelSignal = ctx.signal
  panelVisibleAtom = ctx.visible
  lastWorkspaceKey = null
  lastLoadedAutoKey = null
  latestWorkspaceId = null
  latestWorkspaceBranch = null
  projectLoadSeq = 0
  detailRequestSeq = 0
  activeDetailToken = null
  activeDetailAbort = null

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

  // Strict workspaceId|branch deduplication + 90ms debounce on workspace.changed.
  ctx.subscriptions.push(
    on('workspace.changed', (payload) => {
      const wsId = payload.context?.workspaceId ?? ''
      const branch = payload.context?.branch ?? ''
      const dedupeKey = `${wsId}|${branch}`

      if (dedupeKey === lastWorkspaceKey) {
        return
      }
      lastWorkspaceKey = dedupeKey
      latestWorkspaceId = wsId || null
      latestWorkspaceBranch = branch || null

      if (workspaceDebounceTimer) {
        clearTimeout(workspaceDebounceTimer)
      }
      workspaceDebounceTimer = setTimeout(() => {
        workspaceDebounceTimer = null
        if (ctx.signal.aborted) return
        if (read(selectedProjectValue) === AUTO_VALUE && dedupeKey !== lastLoadedAutoKey) {
          void loadSelectedProject({ refreshList: true })
        }
      }, WORKSPACE_DEBOUNCE_MS)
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
    abortInFlightDetails()
    panelSignal = null
    panelVisibleAtom = null
  }
}

function envBadgeTone(app: CCloudApp): Tone {
  if (app.envCategory === 'prod') return 'danger'
  const lower = app.envName.toLowerCase()
  if (lower.includes('fat') || lower.includes('uat') || lower.includes('pre')) return 'warning'
  return 'accent'
}

function cliStatusBadge(env: CliEnvironmentStatus | null, checking: boolean): {
  tone: Tone
  label: string
} {
  if (checking || !env || env.state === 'checking') {
    return { tone: 'neutral', label: '检测中' }
  }
  if (env.state === 'ready') {
    return { tone: 'success', label: env.version ? `CLI v${env.version}` : 'CLI 就绪' }
  }
  if (env.state === 'missing') {
    return { tone: 'warning', label: '未安装 CLI' }
  }
  if (env.state === 'unauthenticated') {
    return { tone: 'warning', label: 'CLI 未登录' }
  }
  return { tone: 'danger', label: 'CLI 异常' }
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
 * Builds unique environment labels across sibling deployments in the same app group,
 * falling back to cluster name/ID, envName, namespace, or short appId when duplicates exist.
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
      const nsTag = detail?.namespace?.split('-').pop()
      candidate = `${base} · ${clusterTag}`
      if ((used.get(candidate) ?? 0) > 0 && nsTag) {
        candidate = `${base} · ${nsTag}`
      }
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
 * `-test` / `_test` / `-dev` / `-fat` suffixes) so environments of the same service live in one bar.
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
    // Prefer a clean non-env-suffixed appName as the bar's display title.
    const cleanNamed = groupApps.find((a) => !APP_ENV_SUFFIX_RE.test(a.appName))
    const fallbackTitle = groupApps[0].appName.replace(APP_ENV_SUFFIX_RE, '').trim() || groupApps[0].appName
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
    // Surface Apollo ID once at the group header when every loaded env in the bar shares it.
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
    detail?.namespace ?? '',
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

function renderDatabaseRow(db: AppDatabaseInfo, appLabel: string) {
  const hostSuffix = db.instanceId ? `#${db.instanceId}` : db.host ? db.host.split('.')[0] : null
  const dbTooltip = [
    `${db.engine}: ${db.identity}`,
    db.host ? `Host: ${db.host}` : null,
    db.instanceId ? `Instance: ${db.instanceId}` : null,
    db.exactDeepLink
      ? '直达鲸云快捷查询（自动选中该库）'
      : '打开鲸云快捷查询控制台（需在页面内选择数据源）'
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <Row
      key={`${db.engine}:${db.identity}:${db.instanceId ?? db.host ?? ''}`}
      justify="between"
      align="center"
      gap="xs"
    >
      <Row gap="xs" align="center">
        <Badge tone="neutral">{db.engine}</Badge>
        <Text size="xs" weight="medium" truncate>
          {db.identity}
        </Text>
        {hostSuffix ? (
          <Text muted size="xs" truncate>
            {hostSuffix}
          </Text>
        ) : null}
      </Row>

      {db.fastQueryUrl ? (
        <Row gap="none" align="center">
          <Button
            size="xs"
            variant="ghost"
            icon="database"
            tooltip={dbTooltip}
            onPress={() => openUrl(db.fastQueryUrl, `${appLabel} ${db.identity} 快捷查询`)}
          >
            快捷查询
          </Button>
          <IconButton
            icon="copy"
            label={`复制 ${db.identity} 快捷查询链接`}
            tooltip={`复制 ${db.identity} 快捷查询链接`}
            variant="ghost"
            size="xs"
            onPress={() => copyText(db.fastQueryUrl, `${db.identity} 快捷查询链接`)}
          />
        </Row>
      ) : null}
    </Row>
  )
}

function renderEnvironmentDetail(params: {
  app: CCloudApp
  envLabel: string
  detail: AppComprehensiveSummary | undefined
  isFetchingDetails: boolean
  cliReady: boolean
  showAppApolloBadge: boolean
  showActualAppName: boolean
}) {
  const { app, envLabel, detail, isFetchingDetails, cliReady, showAppApolloBadge, showActualAppName } =
    params
  const isProd = app.envCategory === 'prod'
  const clusterName = detail?.clusterName ?? app.clusterName
  const clusterLabel = clusterName
    ? `${clusterName} (${app.clusterId})`
    : `Cluster ${app.clusterId}`
  const metaParts = [
    clusterLabel,
    detail?.namespace ? `ns: ${detail.namespace}` : app.envName !== app.displayName ? `env: ${app.envName}` : null,
    app.teamName
  ].filter(Boolean)

  const databases = getEffectiveDatabases(app, detail)
  const primaryDb = databases[0] ?? null
  const extraDbs = databases.slice(1)

  const secondaryLinks = [
    detail?.containerMonitorUrl
      ? { label: '容器监控', url: detail.containerMonitorUrl }
      : null,
    detail?.grafanaContainerMonitorUrl
      ? { label: 'Grafana 容器', url: detail.grafanaContainerMonitorUrl }
      : null,
    detail?.nginxAccessLogUrl
      ? { label: 'Nginx 日志', url: detail.nginxAccessLogUrl }
      : null
  ].filter((x): x is { label: string; url: string } => x !== null)

  return (
    <Box
      direction="row"
      gap="none"
      radius="sm"
      background="none"
    >
      {isProd ? <Box width={3} background="danger" radius="full" shrink={false} /> : null}
      <Box
        grow
        minWidth={0}
        paddingX={isProd ? 'sm' : 'none'}
        paddingY="xs"
        gap="xs"
      >
        {/* Environment Location & Identity Line */}
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" align="center">
            <Badge tone={envBadgeTone(app)}>{envLabel}</Badge>
            {showActualAppName ? (
              <Text size="xs" weight="medium" truncate>
                {app.appName}
              </Text>
            ) : null}
          </Row>
          {showAppApolloBadge && detail?.apolloAppId ? (
            <Badge tone="neutral">{`Apollo: ${detail.apolloAppId}`}</Badge>
          ) : null}
        </Row>

        <Text muted size="xs" truncate>
          {metaParts.join(' · ')}
        </Text>

        {/* Primary Action Row (calm & compact) */}
        <Row gap="xs" wrap align="center">
          {app.appUrl ? (
            <Button
              size="xs"
              variant="outline"
              tone={isProd ? 'danger' : 'accent'}
              icon="open-external"
              tooltip={
                isProd
                  ? `打开正式环境 ${envLabel} 鲸云控制台（变更前请二次确认）`
                  : `打开 ${envLabel} 鲸云控制台`
              }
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

          {detail?.apolloUrl ? (
            <IconButton
              icon="link"
              label={`复制 ${app.appName} ${envLabel} Apollo 链接`}
              tooltip="复制 Apollo 链接"
              variant="ghost"
              size="xs"
              onPress={() => copyText(detail.apolloUrl, `${envLabel} Apollo 链接`)}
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

        {/* Per-Environment Database Info & Verified FastQuery Jump Links */}
        {primaryDb ? (
          <Box background="muted" radius="sm" paddingX="xs" paddingY="xs" gap="xs">
            {renderDatabaseRow(primaryDb, `${app.appName} ${envLabel}`)}
            {extraDbs.length > 0 ? (
              <Collapsible title={`更多数据库 / 缓存 (${extraDbs.length})`}>
                <Stack gap="xs">
                  {extraDbs.map((db) => renderDatabaseRow(db, `${app.appName} ${envLabel}`))}
                </Stack>
              </Collapsible>
            ) : null}
          </Box>
        ) : null}

        {/* Secondary Ops Links */}
        {secondaryLinks.length > 0 ? (
          <Collapsible title={`更多运维入口 (${secondaryLinks.length})`}>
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
  isFetchingDetails: boolean
  cliReady: boolean
}) {
  const { group, selectedKey, detailsMap, isFetchingDetails, cliReady } = params
  const activeApp =
    group.apps.find((a) => detailKey(a.clusterId, a.appId) === selectedKey) ?? group.apps[0]
  if (!activeApp) return null

  const activeKey = detailKey(activeApp.clusterId, activeApp.appId)
  const activeDetail = detailsMap[activeKey]
  const activeEnvLabel = group.envLabels.get(activeKey) ?? formatBaseEnvLabel(activeApp)
  const hasMultipleEnvs = group.apps.length > 1
  const hasBothCategories = group.testApps.length > 0 && group.prodApps.length > 0
  const useTwoEnvRows = hasBothCategories && group.apps.length >= 5

  const selectEnv = (app: CCloudApp) => {
    const nextKey = detailKey(app.clusterId, app.appId)
    update(selectedEnvByGroup, (prev) => ({ ...prev, [group.key]: nextKey }))
  }

  const renderEnvPill = (app: CCloudApp) => {
    const k = detailKey(app.clusterId, app.appId)
    const isActive = k === activeKey
    const label = group.envLabels.get(k) ?? formatBaseEnvLabel(app)
    const isProd = app.envCategory === 'prod'
    return (
      <Button
        key={k}
        size="xs"
        variant={isActive ? 'solid' : 'outline'}
        tone={isProd ? 'danger' : isActive ? 'accent' : 'neutral'}
        onPress={() => selectEnv(app)}
      >
        {label}
      </Button>
    )
  }

  return (
    <Box key={group.key} border radius="md" paddingX="sm" paddingY="xs" background="card" gap="xs">
      {/* App Bar Header: Logical App Name + Shared Apollo ID */}
      <Row justify="between" align="center" gap="xs">
        <Text weight="semibold" size="sm" truncate>
          {group.title}
        </Text>
        <Row gap="xs" align="center">
          {group.sharedApolloAppId ? (
            <Badge tone="neutral">{`Apollo: ${group.sharedApolloAppId}`}</Badge>
          ) : null}
          {!hasMultipleEnvs ? (
            <Badge tone={envBadgeTone(activeApp)}>{activeEnvLabel}</Badge>
          ) : null}
        </Row>
      </Row>

      {/* Environment Selector Strip inside the App Bar */}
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
              <Text tone="danger" size="xs">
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
        showAppApolloBadge: !group.sharedApolloAppId,
        showActualAppName: activeApp.appName !== group.title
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

  const badge = cliStatusBadge(env, isChecking)
  const cliReady = env?.state === 'ready'
  const detailsMap = snap?.details ?? {}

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

  const categoryFilteredApps =
    filter === 'test' ? testApps : filter === 'prod' ? prodApps : allApps
  const visibleApps = categoryFilteredApps.filter((a) =>
    matchesSearch(a, detailsMap[detailKey(a.clusterId, a.appId)], query)
  )
  const appGroups = groupAppsByLogicalService(visibleApps, detailsMap)

  const latestDetailTimestamp = Object.values(detailsMap).reduce(
    (max, item) => (item.fetchedAt > max ? item.fetchedAt : max),
    0
  )

  return (
    <Stack gap="sm">
      {/* Compact Header Row 1: Title + Branch Chip + CLI Badge + Refresh */}
      <Row justify="between" align="center" gap="xs" wrap>
        <Heading level={2}>CCloud Hub</Heading>
        <Row gap="xs" align="center">
          {snap?.focusedBranch ? <Badge tone="neutral">{snap.focusedBranch}</Badge> : null}
          <Badge tone={badge.tone}>{badge.label}</Badge>
          <IconButton
            icon="refresh"
            label="重新检测环境"
            tooltip="重新检测 ccloud-cli 环境与登录状态"
            variant="ghost"
            size="xs"
            disabled={isChecking}
            onPress={() => runEnvCheck(true)}
          />
        </Row>
      </Row>

      {/* Compact Header Row 2: Project Selector (no duplicate repo name line!) */}
      <Select
        label="选择项目"
        labelHidden
        value={selected}
        options={selectOptions}
        onChange={handleProjectSelect}
      />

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
          {/* Tightened GitLab Repository Card */}
          <Box border radius="md" paddingX="sm" paddingY="xs" background="card" gap="xs">
            <Row justify="between" align="center" gap="xs">
              <Row gap="xs" align="center">
                <Text weight="semibold" size="xs">
                  GitLab
                </Text>
                {snap.git?.primaryRemoteName ? (
                  <Badge tone="neutral">{snap.git.primaryRemoteName}</Badge>
                ) : null}
              </Row>
              {snap.git?.webUrl ? (
                <IconButton
                  icon="copy"
                  label="复制仓库链接"
                  tooltip="复制 GitLab 仓库链接"
                  variant="ghost"
                  size="xs"
                  onPress={() => copyText(snap.git?.webUrl, 'GitLab 仓库链接')}
                />
              ) : null}
            </Row>

            {snap.git?.webUrl ? (
              <Stack gap="xs">
                <Text muted size="xs" truncate>
                  {snap.git.host}/{snap.git.repoPath}
                </Text>
                <Row gap="xs" wrap>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="code"
                    tooltip="打开 GitLab 仓库主页"
                    onPress={() => openUrl(snap.git?.webUrl, 'GitLab 仓库主页')}
                  >
                    仓库主页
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
                    Pipelines
                  </Button>
                </Row>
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
            <Box border="warning" radius="md" padding="sm" background="card" gap="xs">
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
            /* CCloud Apps Section — Grouped by Logical Application Bar */
            <Stack gap="xs">
              {/* Compact Filter + Refresh + Search Bar */}
              <Row justify="between" align="center" gap="xs" wrap>
                <Row gap="xs">
                  <Button
                    size="xs"
                    variant={filter === 'all' ? 'solid' : 'outline'}
                    onPress={() => set(envFilter, 'all')}
                  >
                    {`全部 (${allApps.length})`}
                  </Button>
                  <Button
                    size="xs"
                    variant={filter === 'test' ? 'solid' : 'outline'}
                    onPress={() => set(envFilter, 'test')}
                  >
                    {`测试 (${testApps.length})`}
                  </Button>
                  <Button
                    size="xs"
                    variant={filter === 'prod' ? 'solid' : 'outline'}
                    tone={filter === 'prod' ? 'danger' : 'neutral'}
                    onPress={() => set(envFilter, 'prod')}
                  >
                    {`正式 (${prodApps.length})`}
                  </Button>
                </Row>

                <Button
                  size="xs"
                  variant="ghost"
                  icon="refresh"
                  disabled={isLoadingDet || !cliReady}
                  tooltip="强制刷新 Apollo / 日志 / APM / 数据库依赖"
                  onPress={() => triggerDetailsFetch(snap, true)}
                >
                  {isLoadingDet ? '刷新中…' : '刷新'}
                </Button>
              </Row>

              <Input
                label="筛选应用"
                labelHidden
                type="search"
                placeholder="按应用 / 环境 / 集群 / Apollo / 数据库过滤…"
                value={query}
                onChange={(val) => set(searchQuery, val)}
              />

              {latestDetailTimestamp > 0 ? (
                <Row justify="between" align="center" gap="xs">
                  <Text muted size="xs">
                    {`共 ${appGroups.length} 个应用 · ${visibleApps.length} 个环境`}
                  </Text>
                  <Text muted size="xs">
                    更新于 <RelativeTime at={latestDetailTimestamp} format="short" />
                  </Text>
                </Row>
              ) : null}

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

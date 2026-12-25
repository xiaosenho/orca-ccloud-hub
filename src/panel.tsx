// CCloud Hub sidebar panel (native Orca components UI — zero DOM, zero MutationObserver).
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
  type PanelContext,
  type Tone
} from 'orca'
import type {
  AppComprehensiveSummary,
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

type EnvFilter = 'all' | 'test' | 'prod'
type StatusNotice = { tone: Tone; text: string }

const selectedProjectValue = atom<string>('ccloud-hub:selected-project', AUTO_VALUE, {
  persist: 'plugin'
})
const envFilter = atom<EnvFilter>('ccloud-hub:env-filter', 'all', { persist: 'plugin' })
const searchQuery = atom<string>('')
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

async function triggerDetailsFetch(snap: ProjectSnapshot | null, forceRefresh = false): Promise<void> {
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
      showNotice('success', '已刷新 Apollo / 日志 / APM 入口')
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
    set(snapshot, snap)
    set(loadingProject, false)

    // Asynchronously enrich with Apollo / Log / APM when CLI is ready.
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

function matchesSearch(
  app: CCloudApp,
  detail: AppComprehensiveSummary | undefined,
  query: string
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const haystack = [
    app.appName,
    app.appId,
    app.envName,
    app.envType,
    app.displayName,
    app.teamName ?? '',
    app.projectName ?? '',
    detail?.apolloAppId ?? ''
  ]
    .join(' ')
    .toLowerCase()
  return haystack.includes(q)
}

function renderEnvOnboarding(env: CliEnvironmentStatus | null, checking: boolean) {
  if (!env || env.state === 'ready' || env.state === 'checking') return null

  if (env.state === 'missing') {
    return (
      <Callout tone="warning" title="未检测到 ccloud-cli（仅影响 Apollo/日志/APM 详情与初始化）" icon="warning">
        <Stack gap="xs">
          <Text size="xs">
            本地 GitLab 与已有 .ccloud.yml 仍可正常使用。如需自动拉取 Apollo、日志、APM 或初始化配置，请在终端手动安装（不会自动静默安装）：
          </Text>
          <Code block>{NPM_INSTALL_CMD}</Code>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="copy"
              onPress={() => copyText(NPM_INSTALL_CMD, 'npm 安装命令')}
            >
              复制 npm 命令
            </Button>
            <Button
              size="xs"
              variant="outline"
              icon="copy"
              onPress={() => copyText(PNPM_INSTALL_CMD, 'pnpm 安装命令')}
            >
              复制 pnpm 命令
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
              {`检测到 ${env.cliPath ?? 'ccloud-cli'} 未登录或会话已过期（[AUTH_REQUIRED]），请在终端执行以下命令完成登录：`}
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

function renderAppCard(
  app: CCloudApp,
  detail: AppComprehensiveSummary | undefined,
  isFetchingDetails: boolean,
  cliReady: boolean
) {
  const isProd = app.envCategory === 'prod'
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
      key={`${app.clusterId}:${app.appId}`}
      border={isProd ? 'danger' : true}
      radius="md"
      padding="sm"
      background={isProd ? 'danger' : 'card'}
      gap="xs"
    >
      <Row justify="between" align="center" gap="xs">
        <Text weight="semibold" size="sm" truncate>
          {app.appName}
        </Text>
        <Row gap="xs" align="center">
          {isProd ? <Badge tone="danger">PRO 正式</Badge> : <Badge tone={envBadgeTone(app)}>{app.displayName}</Badge>}
        </Row>
      </Row>

      <Row justify="between" align="center" gap="xs" wrap>
        <Text muted size="xs" truncate>
          {[app.teamName, app.projectName, `Cluster ${app.clusterId}`].filter(Boolean).join(' · ')}
        </Text>
        {detail?.apolloAppId ? (
          <Badge tone="neutral">{`Apollo: ${detail.apolloAppId}`}</Badge>
        ) : null}
      </Row>

      <Row gap="xs" wrap align="center">
        {app.appUrl ? (
          <Button
            size="xs"
            variant={isProd ? 'solid' : 'outline'}
            tone={isProd ? 'danger' : 'accent'}
            icon="open-external"
            tooltip={isProd ? '打开正式环境鲸云控制台（请谨慎操作）' : '打开鲸云控制台'}
            onPress={() => openUrl(app.appUrl, `${app.appName} 鲸云控制台`)}
          >
            鲸云控制台
          </Button>
        ) : null}

        {detail?.apolloUrl ? (
          <Button
            size="xs"
            variant="outline"
            tone={isProd ? 'danger' : 'neutral'}
            icon="settings"
            tooltip={detail.apolloAppId ? `Apollo (${detail.apolloAppId})` : '打开 Apollo 配置中心'}
            onPress={() => openUrl(detail.apolloUrl, `${app.appName} Apollo`)}
          >
            Apollo
          </Button>
        ) : null}

        {detail?.logSystemUrl ? (
          <Button
            size="xs"
            variant="outline"
            icon="file-text"
            tooltip="打开日志查询"
            onPress={() => openUrl(detail.logSystemUrl, `${app.appName} 日志`)}
          >
            日志
          </Button>
        ) : null}

        {detail?.apmUrl ? (
          <Button
            size="xs"
            variant="outline"
            icon="activity"
            tooltip="打开 APM 监控"
            onPress={() => openUrl(detail.apmUrl, `${app.appName} APM`)}
          >
            APM
          </Button>
        ) : null}

        {app.appUrl ? (
          <IconButton
            icon="copy"
            label={`复制 ${app.appName} 控制台链接`}
            tooltip="复制鲸云控制台链接"
            variant="ghost"
            size="xs"
            onPress={() => copyText(app.appUrl, `${app.appName} 控制台链接`)}
          />
        ) : null}

        {detail?.apolloUrl ? (
          <IconButton
            icon="link"
            label={`复制 ${app.appName} Apollo 链接`}
            tooltip="复制 Apollo 链接"
            variant="ghost"
            size="xs"
            onPress={() => copyText(detail.apolloUrl, `${app.appName} Apollo 链接`)}
          />
        ) : null}
      </Row>

      {!detail && isFetchingDetails && cliReady ? (
        <Text muted size="xs">
          正在拉取 Apollo / 日志 / APM 入口…
        </Text>
      ) : null}

      {detail?.error ? (
        <Text tone="warning" size="xs">
          {`详情拉取提示: ${detail.error}`}
        </Text>
      ) : null}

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
  const notice = read(statusNotice)

  const badge = cliStatusBadge(env, isChecking)
  const cliReady = env?.state === 'ready'

  const selectOptions = [
    { value: AUTO_VALUE, label: 'Auto（跟随当前工作区）' },
    ...projectList.map((p) => ({
      value: p.path,
      label: p.name
    }))
  ]

  const allApps = snap?.apps ?? []
  const testApps = allApps.filter((a) => a.envCategory === 'test')
  const prodApps = allApps.filter((a) => a.envCategory === 'prod')

  const filteredTestApps =
    filter === 'prod'
      ? []
      : testApps.filter((a) => matchesSearch(a, snap?.details[detailKey(a.clusterId, a.appId)], query))
  const filteredProdApps =
    filter === 'test'
      ? []
      : prodApps.filter((a) => matchesSearch(a, snap?.details[detailKey(a.clusterId, a.appId)], query))

  const latestDetailTimestamp = Object.values(snap?.details ?? {}).reduce(
    (max, item) => (item.fetchedAt > max ? item.fetchedAt : max),
    0
  )

  return (
    <Stack gap="sm">
      {/* Header */}
      <Row justify="between" align="center" gap="xs">
        <Heading level={2}>CCloud Hub</Heading>
        <Row gap="xs" align="center">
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

      {/* Project Selector */}
      <Box border radius="md" padding="sm" background="card" gap="xs">
        <Select
          label="选择项目"
          labelHidden
          value={selected}
          options={selectOptions}
          onChange={handleProjectSelect}
        />
        {snap?.project ? (
          <Row justify="between" align="center" gap="xs" wrap>
            <Row gap="xs" align="center">
              <Text weight="semibold" size="sm" truncate>
                {snap.project.name}
              </Text>
              {snap.mode === 'auto' ? <Badge tone="accent">Auto</Badge> : null}
            </Row>
            {snap.focusedBranch ? (
              <Badge tone="neutral">{snap.focusedBranch}</Badge>
            ) : null}
          </Row>
        ) : null}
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
          {/* GitLab Card (Pure Local Instant Render) */}
          <Box border radius="md" padding="sm" background="card" gap="xs">
            <Row justify="between" align="center" gap="xs">
              <Row gap="xs" align="center">
                <Text weight="semibold" size="sm">
                  代码仓库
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
                    onPress={() => openUrl(snap.git?.webUrl, 'GitLab 仓库主页')}
                  >
                    仓库主页
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="branch"
                    onPress={() => openUrl(snap.git?.mergeRequestsUrl, 'Merge Requests')}
                  >
                    Merge Requests
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="play"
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
          {snap.ccloudStatus === 'missing' || snap.ccloudStatus === 'empty' || snap.ccloudStatus === 'error' ? (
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
                      ccloud-cli config init 需要标准的 git@gitlab.gz.cvte.cn:&lt;path&gt;.git 形式 remote，当前仓库尚未配置：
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
                  tooltip={cliReady ? '在当前仓库执行 ccloud-cli config init' : '请先安装并登录 ccloud-cli'}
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
            /* CCloud Apps Section */
            <Stack gap="sm">
              {/* Filter + Search + Refresh */}
              <Stack gap="xs">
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
                      tone={prodApps.length > 0 ? 'danger' : 'neutral'}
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
                    tooltip="强制刷新 Apollo / 日志 / APM 详情"
                    onPress={() => triggerDetailsFetch(snap, true)}
                  >
                    {isLoadingDet ? '刷新中…' : '刷新详情'}
                  </Button>
                </Row>

                <Input
                  label="筛选应用"
                  labelHidden
                  type="search"
                  placeholder="按应用名 / 环境 / Apollo ID 过滤…"
                  value={query}
                  onChange={(val) => set(searchQuery, val)}
                />

                {latestDetailTimestamp > 0 ? (
                  <Text muted size="xs">
                    详情更新于 <RelativeTime at={latestDetailTimestamp} format="short" />
                  </Text>
                ) : null}
              </Stack>

              {filteredTestApps.length === 0 && filteredProdApps.length === 0 ? (
                <EmptyState
                  title="没有匹配的鲸云应用"
                  description="可清空关键词或切换环境筛选查看其他应用。"
                  icon="filter"
                />
              ) : (
                <Stack gap="sm">
                  {/* Test Environments Group */}
                  {filteredTestApps.length > 0 ? (
                    <Stack gap="xs">
                      <Row justify="between" align="center">
                        <Heading level={3}>测试环境</Heading>
                        <Badge tone="accent">{filteredTestApps.length}</Badge>
                      </Row>
                      {filteredTestApps.map((app) =>
                        renderAppCard(
                          app,
                          snap.details[detailKey(app.clusterId, app.appId)],
                          isLoadingDet,
                          cliReady
                        )
                      )}
                    </Stack>
                  ) : null}

                  {filteredTestApps.length > 0 && filteredProdApps.length > 0 ? <Separator /> : null}

                  {/* Production Environments Group */}
                  {filteredProdApps.length > 0 ? (
                    <Stack gap="xs">
                      <Row justify="between" align="center">
                        <Heading level={3}>正式环境 (PRO)</Heading>
                        <Badge tone="danger">{`生产警示 · ${filteredProdApps.length}`}</Badge>
                      </Row>
                      <Text tone="danger" size="xs">
                        正式环境入口已用红色标记，变更配置或发布前请二次确认。
                      </Text>
                      {filteredProdApps.map((app) =>
                        renderAppCard(
                          app,
                          snap.details[detailKey(app.clusterId, app.appId)],
                          isLoadingDet,
                          cliReady
                        )
                      )}
                    </Stack>
                  ) : null}
                </Stack>
              )}
            </Stack>
          )}
        </Stack>
      )}
    </Stack>
  )
}

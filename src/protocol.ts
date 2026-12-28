// Shared panel <-> worker protocol and domain types for CCloud Hub.
export const CCLOUD_CLI_NPM_CMD =
  'npm install -g @cvte/ccloud-cli@latest --@cvte:registry=https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/'
export const CCLOUD_CLI_PNPM_CMD =
  'pnpm add -g @cvte/ccloud-cli@latest --@cvte:registry=https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/'
export const CCLOUD_CLI_LOGIN_CMD = 'ccloud-cli auth login'

export type CliEnvState = 'checking' | 'ready' | 'missing' | 'unauthenticated' | 'error'

export type CliEnvironmentStatus = {
  state: CliEnvState
  cliPath: string | null
  version: string | null
  message: string | null
  checkedAt: number
}

export type ProjectOption = {
  /** Stable identifier: projectId when known, else canonical realpath. */
  id: string
  /** Primary display title: repository name ONLY (never branch name). */
  name: string
  /** Canonical realpath on the local machine. */
  path: string
  /** Optional Orca projectId if linked to project.list. */
  projectId: string | null
  /** Associated workspace IDs pointing at this project/worktree. */
  workspaceIds: string[]
  /** Secondary branch tag from active/default workspace if known. */
  branch: string | null
}

export type GitRemoteEntry = {
  name: string
  url: string
}

export type GitRepoInfo = {
  repoName: string
  branch: string | null
  primaryRemoteName: string | null
  primaryRemoteUrl: string | null
  webUrl: string | null
  mergeRequestsUrl: string | null
  pipelinesUrl: string | null
  host: string | null
  repoPath: string | null
  hasStandardScpSshRemote: boolean
  suggestedSshRemoteCommand: string | null
  remotes: GitRemoteEntry[]
}

export type GitBuildHint = {
  branch: string | null
  dirtyCount: number
  aheadCount: number
  warning: string | null
}

export type EnvCategory = 'test' | 'prod'

export type DatabaseEngine =
  | 'MySQL'
  | 'PolarDB'
  | 'Oceanbase'
  | 'EdgeMySQL'
  | 'PostgreSQL'
  | 'Redis'

export type AppDatabaseInfo = {
  engine: DatabaseEngine
  /** Human-readable name from .ccloud.yml or DB schema name. */
  name: string
  /** DB schema name or Redis key prefix identity. */
  identity: string
  /** Hostname only (never credentials or passwords). */
  host: string | null
  /** Non-secret TCP port when known from APM dependencies, .ccloud.yml, or verified PaaS host. */
  port: number | null
  clusterId: number
  instanceId: number | null
  resourceId: number | null
  /** Discovery source: pure-fs .ccloud.yml, APM observe dependencies, or both. */
  source: 'config' | 'apm' | 'both'
}

export type CCloudApp = {
  appId: string
  appName: string
  clusterId: number
  clusterName: string | null
  teamId: string | null
  teamName: string | null
  projectId: string | null
  projectName: string | null
  envName: string
  envType: string
  displayName: string
  envCategory: EnvCategory
  appUrl: string | null
  /** Pure-fs matched database/cache resources from .ccloud.yml (0 CLI spawns). */
  databases: AppDatabaseInfo[]
}

export type BuildArtifactKind = 'image' | 'npm' | 'build-log'

export type BuildTaskPhase = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'

export type BuildTaskKind = 'build' | 'push-image'

export type BuildImageArtifact = {
  imageRepo: string | null
  imageName: string | null
  imageTag: string | null
  imageDigest: string | null
  fullImageRef: string | null
}

export type BuildLogArtifacts = {
  downloadUrl: string | null
  apkList: string[]
  publishUrls: string[]
  noImageNotice: string | null
}

export type ImagePushParameter = {
  appId: string
  imageName: string | null
  remoteRepo: string | null
  lastParamFound: boolean
}

export type ImagePushClusterCandidate = {
  clusterId: number
  clusterName: string
  isPro: boolean
  sameService: boolean
  envLabels: string[]
}

export type PushImageTaskMeta = {
  sourceAppId: string
  sourceAppName: string
  remoteRepo: string
  imageName: string
  imageTag: string
  dstClusterId: number
  dstClusterName: string
}

export type BuildTaskSummary = {
  taskId: number
  kind?: BuildTaskKind
  templateId: number | null
  appId: string | null
  branch: string | null
  state: number | null
  stateDesc: string
  phase: BuildTaskPhase
  terminal: boolean
  triggerTime: number | null
  caller: string | null
  image: BuildImageArtifact | null
  logArtifacts?: BuildLogArtifacts | null
  pushMeta?: PushImageTaskMeta | null
  error: string | null
  taskUrl: string | null
  artifactUrl: string | null
}

export type CCloudBuildTemplate = {
  templateId: number
  name: string
  teamId: string | null
  teamName: string | null
  buildName: string | null
  taskCode: string | null
  branch: string | null
  imageRepo: string | null
  imageName: string | null
  gitlabUrl: string | null
  /** Verified CCloud template edit/detail page URL. */
  templateUrl: string | null
  /** Verified CCloud template build history / task log page URL. */
  buildHistoryUrl: string | null
  /** Verified Artifact destination URL (Harbor / Artifactory / build history). */
  artifactUrl: string | null
  artifactKind: BuildArtifactKind
  artifactLabel: string
  /** Optional matched CCloud app from .ccloud.yml for app-bound builds & build history. */
  matchedAppId: string | null
  matchedAppName: string | null
  matchedAppUrl: string | null
  /** Discovery source: pure-fs .ccloud.yml or on-demand CLI search. */
  source: 'config' | 'search'
}

export type BuildTemplateDetailSummary = {
  templateId: number
  teamId: string | null
  name: string
  gitlabUrl: string | null
  buildName: string | null
  taskCode: string | null
  branch: string | null
  imageRepo: string | null
  imageName: string | null
  enableIncrementalBuild: boolean
  templateUrl: string | null
  buildHistoryUrl: string | null
  artifactUrl: string | null
  artifactKind: BuildArtifactKind
  artifactLabel: string
  matchedAppId: string | null
  matchedAppName: string | null
  matchedAppEnvName?: string | null
  candidateAppIds?: string[]
  latestBuild: BuildTaskSummary | null
  fetchedAt: number
  fromCache: boolean
  error: string | null
}

export type CCloudConfigStatus = 'ok' | 'missing' | 'empty' | 'error'

export type ApolloIdSource = 'env' | 'local' | 'ccloud'

export type AppComprehensiveSummary = {
  appId: string
  clusterId: number
  namespace: string | null
  clusterName: string | null
  appType: string | null
  apolloAppId: string | null
  apolloSource: ApolloIdSource | null
  apolloUrl: string | null
  logSystemUrl: string | null
  apmUrl: string | null
  containerMonitorUrl: string | null
  grafanaContainerMonitorUrl: string | null
  nginxAccessLogUrl: string | null
  /** Merged DB/cache resources (.ccloud.yml + APM observe dependencies). */
  databases: AppDatabaseInfo[]
  fetchedAt: number
  fromCache: boolean
  error: string | null
}

export type ProjectSnapshot = {
  project: ProjectOption | null
  mode: 'auto' | 'manual'
  focusedWorkspaceId: string | null
  focusedBranch: string | null
  git: GitRepoInfo | null
  ccloudStatus: CCloudConfigStatus
  ccloudError: string | null
  apps: CCloudApp[]
  /** Pure-fs discovered build templates from .ccloud.yml (0 CLI spawns). */
  buildTemplates: CCloudBuildTemplate[]
  /** Map keyed by `${clusterId}:${appId}` */
  details: Record<string, AppComprehensiveSummary>
  /** Map keyed by `${templateId}` */
  templateDetails: Record<string, BuildTemplateDetailSummary>
  /** Persisted local-triggered terminal builds keyed by `${templateId}` (independent of 10m detail TTL). */
  localLatestBuilds?: Record<string, BuildTaskSummary>
  loadedAt: number
}

export type ListProjectsResult = {
  projects: ProjectOption[]
  focusedWorkspaceId: string | null
  focusedBranch: string | null
  cliStatus: CliEnvironmentStatus | null
}

export type LoadProjectInput = {
  mode: 'auto' | 'manual'
  /** Canonical path when mode === 'manual'. Must be in Orca's local project/workspace list. */
  path?: string
  /** Optional focused workspace hints from workspace.changed / workspace.readContext. */
  workspaceId?: string | null
  branch?: string | null
  displayName?: string | null
}

export type LoadAppDetailsInput = {
  projectPath: string
  requestToken: string
  forceRefresh?: boolean
}

export type LoadAppDetailsResult = {
  projectPath: string
  requestToken: string
  cancelled: boolean
  details: Record<string, AppComprehensiveSummary>
  cliStatus: CliEnvironmentStatus | null
}

export type LoadBuildTemplatesInput = {
  projectPath: string
  requestToken: string
  forceRefresh?: boolean
  /** Optional extra template IDs discovered via on-demand search. */
  extraTemplateIds?: number[]
}

export type LoadBuildTemplatesResult = {
  projectPath: string
  requestToken: string
  cancelled: boolean
  templateDetails: Record<string, BuildTemplateDetailSummary>
  cliStatus: CliEnvironmentStatus | null
}

export type SearchBuildTemplatesInput = {
  projectPath: string
  keyword?: string
}

export type SearchBuildTemplatesResult = {
  ok: boolean
  keyword: string
  templates: CCloudBuildTemplate[]
  authRequired?: boolean
  error?: string | null
}

export type CheckGitBuildHintInput = {
  projectPath: string
}

export type ListGitBranchesInput = {
  projectPath: string
}

export type ListGitBranchesResult = {
  branches: string[]
}

export type TriggerBuildInput = {
  projectPath: string
  templateId: number
  branch: string
  appId?: string | null
  incremental?: boolean
  ccloudOrigin?: string | null
}

export type TriggerBuildResult = {
  ok: boolean
  task: BuildTaskSummary | null
  message: string
  errorCode?: '155003' | '155004' | null
  authRequired?: boolean
}

export type GetBuildStatusInput = {
  taskId: number
  kind?: BuildTaskKind
  templateId?: number | null
  appId?: string | null
  branch?: string | null
  taskCode?: string | null
  imageRepo?: string | null
  imageName?: string | null
  ccloudOrigin?: string | null
  pushMeta?: PushImageTaskMeta | null
}

export type GetImagePushParameterInput = {
  projectPath: string
  sourceAppId: string
}

export type GetImagePushParameterResult = {
  ok: boolean
  parameter: ImagePushParameter | null
  sourceAppUrl: string | null
  targetClusters: ImagePushClusterCandidate[]
  blocked?: boolean
  authRequired?: boolean
  error?: string | null
}

export type PushAppImageInput = {
  confirmed: boolean
  projectPath: string
  sourceAppId: string
  imageTag: string
  dstClusterId: number
  ccloudOrigin?: string | null
}

export type PushAppImageResult = {
  ok: boolean
  task: BuildTaskSummary | null
  message: string
  blocked?: boolean
  lastParamMissing?: boolean
  sourceAppUrl?: string | null
  outcomeUnknown?: boolean
  authRequired?: boolean
}

export type GetBuildStatusResult = {
  ok: boolean
  transient?: boolean
  task: BuildTaskSummary | null
  errorCode?: '155003' | '155004' | null
  authRequired?: boolean
  error?: string | null
}

export type GetBuildLogInput = {
  taskId: number
  position?: number
}

export type GetBuildLogResult = {
  ok: boolean
  taskId: number
  state: number | null
  stateDesc: string
  phase: BuildTaskPhase
  terminal: boolean
  position: number
  content: string
  authRequired?: boolean
  error?: string | null
}

export type CancelBuildInput = {
  taskId: number
}

export type CancelBuildResult = {
  ok: boolean
  taskId: number
  message: string
  authRequired?: boolean
}

export type InitCcloudConfigInput = {
  projectPath: string
}

export type InitCcloudConfigResult = {
  ok: boolean
  message: string
  authRequired?: boolean
  snapshot: ProjectSnapshot | null
}

export type CopyTextInput = {
  text: string
}

export type CopyTextResult = {
  ok: boolean
  error?: string
}

// --- Feature 1: Environment Runtime Health + Non-PRO Deploy ---

export type AppVersionRuntime = {
  appVersionId: string
  versionNum: number | null
  versionName: string | null
  scenario: string | null
  trafficState: string | null
  trafficWeight: number | null
  replicaNum: number
  readyReplicaNum: number
  availableReplicas: number
  unavailableReplicas: number
  currentReplicaNum: number
  imageName: string | null
  imageTag: string | null
}

export type AppPodRuntime = {
  podName: string
  appVersionId: string | null
  phase: string
  ready: boolean
  restartCount: number
  podIP: string | null
  startTime: string | null
}

export type AppImageTag = {
  tag: string
  buildTime: number | null
}

export type AppRuntimeHealth = {
  appId: string
  clusterId: number
  versions: AppVersionRuntime[]
  primaryVersion: AppVersionRuntime | null
  pods: AppPodRuntime[]
  totalRestarts: number
  unreadyPods: number
  images: AppImageTag[]
  fetchedAt: number
  fromCache: boolean
  error: string | null
}

export type GetAppRuntimeInput = {
  projectPath: string
  appId: string
  clusterId: number
  forceRefresh?: boolean
}

export type GetAppRuntimeResult = {
  ok: boolean
  runtime: AppRuntimeHealth | null
  authRequired?: boolean
  error?: string | null
}

export type DeployAppInput = {
  projectPath: string
  appId: string
  clusterId: number
  appVersionId: string
  imageTag: string
  envCategory?: EnvCategory
  envType?: string
  envName?: string
}

export type DeployAppResult = {
  ok: boolean
  message: string
  runtime?: AppRuntimeHealth | null
  blocked?: boolean
  authRequired?: boolean
}

// --- Feature 1b: Canary Release, Version Management & Traffic Weights ---

export type CanaryVersionInfo = {
  appVersionId: string | null
  versionNum: number | null
  versionName: string | null
  scenario: string | null
  imageTag: string | null
  trafficWeight: number | null
  replicaNum: number | null
  readyReplicaNum: number | null
}

export type CanaryExecution = {
  step: number | null
  trafficWeight: number | null
  status: string | null
  startTime: string | null
  endTime: string | null
  estimatedRemainSeconds: number | null
  log: string | null
}

export type CanaryJobStatus = {
  jobId: number | null
  status: string
  retainAppVersion: CanaryVersionInfo | null
  canaryAppVersion: CanaryVersionInfo | null
  executions: CanaryExecution[]
  log: string | null
}

export type GetCanaryStatusInput = {
  projectPath: string
  appId: string
  clusterId: number
  jobId?: number | null
}

export type GetCanaryStatusResult = {
  ok: boolean
  status: CanaryJobStatus | null
  active: boolean
  authRequired?: boolean
  error?: string | null
}

export type StartCanaryInput = {
  projectPath: string
  appId: string
  clusterId: number
  retainAppVersionId: string
  imageTag: string
  replicas: number
  trafficSteps?: string
  intervalSecond?: number
  canaryAppVersionId?: string | null
  envCategory?: EnvCategory
  envType?: string
  envName?: string
}

export type StartCanaryResult = {
  ok: boolean
  message: string
  jobId?: number | null
  canaryAppVersionId?: string | null
  outcomeUnknown?: boolean
  blocked?: boolean
  authRequired?: boolean
}

export type CanaryControlAction = 'pause' | 'resume' | 'step-up' | 'cancel'

export type ControlCanaryInput = {
  projectPath: string
  appId: string
  clusterId: number
  action: CanaryControlAction
  jobId?: number | null
  envCategory?: EnvCategory
  envType?: string
  envName?: string
}

export type ControlCanaryResult = {
  ok: boolean
  message: string
  jobId?: number | null
  outcomeUnknown?: boolean
  blocked?: boolean
  authRequired?: boolean
}

export type CreateAppVersionInput = {
  projectPath: string
  appId: string
  clusterId: number
  imageTag: string
  replicas: number
  pre?: boolean
  envCategory?: EnvCategory
  envType?: string
  envName?: string
}

export type CreateAppVersionResult = {
  ok: boolean
  message: string
  appVersionId?: string | null
  outcomeUnknown?: boolean
  blocked?: boolean
  authRequired?: boolean
}

export type DeleteAppVersionInput = {
  projectPath: string
  appId: string
  clusterId: number
  appVersionId: string
  envCategory?: EnvCategory
  envType?: string
  envName?: string
}

export type DeleteAppVersionResult = {
  ok: boolean
  message: string
  outcomeUnknown?: boolean
  blocked?: boolean
  authRequired?: boolean
}

export type AppTrafficWeight = {
  appVersionId: string
  weight: number
}

export type SetAppTrafficInput = {
  projectPath: string
  appId: string
  clusterId: number
  traffic: AppTrafficWeight[]
  envCategory?: EnvCategory
  envType?: string
  envName?: string
}

export type SetAppTrafficResult = {
  ok: boolean
  message: string
  outcomeUnknown?: boolean
  blocked?: boolean
  authRequired?: boolean
}

// --- Feature 2: Local Debug Routing ---

export type LocalDebugRule = {
  matchExpression: string
  localIp: string
  enabled: boolean
}

export type GetLocalDebugConfigInput = {
  projectPath: string
  appId: string
  clusterId?: number
  envCategory?: EnvCategory
  envType?: string
  envName?: string
}

export type GetLocalDebugConfigResult = {
  ok: boolean
  rules: LocalDebugRule[]
  suggestedLocalIp: string | null
  unsupported?: boolean
  blocked?: boolean
  authRequired?: boolean
  error?: string | null
}

export type AddLocalDebugConfigInput = {
  projectPath: string
  appId: string
  clusterId?: number
  envCategory?: EnvCategory
  envType?: string
  envName?: string
  matchExpression: string
  localAddr: string
}

export type DisableLocalDebugConfigInput = {
  projectPath: string
  appId: string
  clusterId?: number
  envCategory?: EnvCategory
  envType?: string
  envName?: string
  matchExpression: string
}

export type MutateLocalDebugConfigResult = {
  ok: boolean
  rules: LocalDebugRule[]
  message: string
  blocked?: boolean
  authRequired?: boolean
}

// --- Feature 3: App Domains & Routes ---

export type AppL5Route = {
  hostName: string
  requestPath: string
  ssl: boolean
  matchMode: string | null
  ingressClass: string | null
  containerPort: number | null
  url: string | null
}

export type AppL4Route = {
  protocol: string
  host: string | null
  lbPort: number | null
  containerPort: number | null
  ingressClass: string | null
  endpoint: string
}

export type AppRoutesSummary = {
  appId: string
  clusterId: number
  l5: AppL5Route[]
  l4: AppL4Route[]
  fetchedAt: number
  fromCache: boolean
  error: string | null
}

export type GetAppRoutesInput = {
  projectPath: string
  appId: string
  clusterId: number
  forceRefresh?: boolean
}

export type GetAppRoutesResult = {
  ok: boolean
  routes: AppRoutesSummary | null
  authRequired?: boolean
  error?: string | null
}

// --- Pipeline Summary & DB-Change Fallback Records ---

export type PipelineNodeSummary = {
  title: string
  state: string | null
  processorName: string | null
  nodeId: number | null
}

export type PipelineOverviewItem = {
  psdcloudId: number
  pipelineId: number
  name: string
  teamId: string | null
  teamName: string | null
  templateName: string | null
  templateCode: string | null
  state: string
  currentSeq: number | null
  currentNode: PipelineNodeSummary | null
  updateTime: string | null
  pipelineUrl: string | null
  source: 'db-change' | 'summary'
}

export type GetPipelineSummaryInput = {
  psdcloudId: number
  pipelineId: number
  ccloudOrigin?: string | null
}

export type GetPipelineSummaryResult = {
  ok: boolean
  item: PipelineOverviewItem | null
  authRequired?: boolean
  error?: string | null
}

// --- Feature 5: Database Change Pipeline ---

export type DatabaseChangeEligibleEngine = 'MySQL' | 'Oceanbase' | 'PolarDB'

export type AuditDatabaseSqlInput = {
  projectPath: string
  clusterId: number
  resourceId: number
  engine: DatabaseEngine
  sql: string
  needDbaApproval?: boolean
  needVerify?: boolean
  verifyStep?: string
}

export type AuditDatabaseSqlResult = {
  ok: boolean
  passed: boolean | null
  summary: string
  warnings: string[]
  details: string[]
  authRequired?: boolean
  error?: string | null
}

export type StartDatabaseChangeInput = {
  projectPath: string
  clusterId: number
  resourceId: number
  engine: DatabaseEngine
  sql: string
  needDbaApproval?: boolean
  needVerify?: boolean
  verifyStep?: string
  confirmed: boolean
}

export type DatabaseChangeOutcome =
  | 'started_confirmed'
  | 'started_unconfirmed'
  | 'outcome_unknown'
  | 'failed'

export type StartDatabaseChangeResult = {
  ok: boolean
  outcome: DatabaseChangeOutcome
  psdcloudId: number | null
  pipelineId: number | null
  pipelineState: string | null
  templateCode: string | null
  pipelineUrl: string | null
  currentSeq: number | null
  warning: string | null
  message: string
  authRequired?: boolean
}

export type SearchDatabaseChangePipelinesInput = {
  projectPath: string
  teamId?: string | null
  resourceId?: number | null
}

export type SearchDatabaseChangePipelinesResult = {
  ok: boolean
  pipelines: PipelineOverviewItem[]
  authRequired?: boolean
  error?: string | null
}

// --- Feature 6: Add & Jump to DB Studio (.dbstudio Handoff) ---

export type DbStudioHandoffEngine =
  | 'MySQL'
  | 'PolarDB'
  | 'Oceanbase'
  | 'EdgeMySQL'
  | 'PostgreSQL'

export type OpenInDbStudioInput = {
  projectPath: string
  workspaceId?: string | null
  clusterId: number
  resourceId: number
  engine: DatabaseEngine
  database: string
  env: string
  host: string | null
  port: number | null
  appName: string
  instanceId: number | null
}

export type OpenInDbStudioResult = {
  ok: boolean
  filePath?: string
  relativePath?: string
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    'hub.listProjects': { output: ListProjectsResult }
    'hub.checkEnvironment': { input: { force?: boolean }; output: CliEnvironmentStatus }
    'hub.loadProject': { input: LoadProjectInput; output: ProjectSnapshot }
    'hub.loadAppDetails': { input: LoadAppDetailsInput; output: LoadAppDetailsResult }
    'hub.loadBuildTemplates': { input: LoadBuildTemplatesInput; output: LoadBuildTemplatesResult }
    'hub.searchBuildTemplates': {
      input: SearchBuildTemplatesInput
      output: SearchBuildTemplatesResult
    }
    'hub.checkGitBuildHint': { input: CheckGitBuildHintInput; output: GitBuildHint }
    'hub.listGitBranches': { input: ListGitBranchesInput; output: ListGitBranchesResult }
    'hub.triggerBuild': { input: TriggerBuildInput; output: TriggerBuildResult }
    'hub.getBuildStatus': { input: GetBuildStatusInput; output: GetBuildStatusResult }
    'hub.getBuildLog': { input: GetBuildLogInput; output: GetBuildLogResult }
    'hub.cancelBuild': { input: CancelBuildInput; output: CancelBuildResult }
    'hub.getImagePushParameter': {
      input: GetImagePushParameterInput
      output: GetImagePushParameterResult
    }
    'hub.pushAppImage': { input: PushAppImageInput; output: PushAppImageResult }
    'hub.initCcloudConfig': { input: InitCcloudConfigInput; output: InitCcloudConfigResult }
    'hub.copyText': { input: CopyTextInput; output: CopyTextResult }
    'hub.getAppRuntime': { input: GetAppRuntimeInput; output: GetAppRuntimeResult }
    'hub.deployApp': { input: DeployAppInput; output: DeployAppResult }
    'hub.getCanaryStatus': { input: GetCanaryStatusInput; output: GetCanaryStatusResult }
    'hub.startCanary': { input: StartCanaryInput; output: StartCanaryResult }
    'hub.controlCanary': { input: ControlCanaryInput; output: ControlCanaryResult }
    'hub.createAppVersion': { input: CreateAppVersionInput; output: CreateAppVersionResult }
    'hub.deleteAppVersion': { input: DeleteAppVersionInput; output: DeleteAppVersionResult }
    'hub.setAppTraffic': { input: SetAppTrafficInput; output: SetAppTrafficResult }
    'hub.getLocalDebugConfig': {
      input: GetLocalDebugConfigInput
      output: GetLocalDebugConfigResult
    }
    'hub.addLocalDebugConfig': {
      input: AddLocalDebugConfigInput
      output: MutateLocalDebugConfigResult
    }
    'hub.disableLocalDebugConfig': {
      input: DisableLocalDebugConfigInput
      output: MutateLocalDebugConfigResult
    }
    'hub.getAppRoutes': { input: GetAppRoutesInput; output: GetAppRoutesResult }
    'hub.getPipelineSummary': {
      input: GetPipelineSummaryInput
      output: GetPipelineSummaryResult
    }
    'hub.auditDatabaseSql': { input: AuditDatabaseSqlInput; output: AuditDatabaseSqlResult }
    'hub.startDatabaseChange': {
      input: StartDatabaseChangeInput
      output: StartDatabaseChangeResult
    }
    'hub.searchDatabaseChangePipelines': {
      input: SearchDatabaseChangePipelinesInput
      output: SearchDatabaseChangePipelinesResult
    }
    'hub.openInDbStudio': { input: OpenInDbStudioInput; output: OpenInDbStudioResult }
  }
  interface PluginPanelEvents {
    'hub.envChanged': CliEnvironmentStatus
    'hub.workspaceChanged': {
      workspaceId: string | null
      branch: string | null
      displayName: string | null
    }
    'hub.projectsChanged': {
      reason: 'created' | 'removed'
    }
    'hub.detailsUpdated': {
      projectPath: string
      requestToken: string
      details: Record<string, AppComprehensiveSummary>
    }
    'hub.buildTemplatesUpdated': {
      projectPath: string
      requestToken: string
      templateDetails: Record<string, BuildTemplateDetailSummary>
    }
  }
}

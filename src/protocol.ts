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

export type BuildImageArtifact = {
  imageRepo: string | null
  imageName: string | null
  imageTag: string | null
  imageDigest: string | null
  fullImageRef: string | null
}

export type BuildTaskSummary = {
  taskId: number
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
  templateId?: number | null
  appId?: string | null
  branch?: string | null
  taskCode?: string | null
  imageRepo?: string | null
  imageName?: string | null
  ccloudOrigin?: string | null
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
    'hub.triggerBuild': { input: TriggerBuildInput; output: TriggerBuildResult }
    'hub.getBuildStatus': { input: GetBuildStatusInput; output: GetBuildStatusResult }
    'hub.getBuildLog': { input: GetBuildLogInput; output: GetBuildLogResult }
    'hub.cancelBuild': { input: CancelBuildInput; output: CancelBuildResult }
    'hub.initCcloudConfig': { input: InitCcloudConfigInput; output: InitCcloudConfigResult }
    'hub.copyText': { input: CopyTextInput; output: CopyTextResult }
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

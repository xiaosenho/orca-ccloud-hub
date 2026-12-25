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

export type EnvCategory = 'test' | 'prod'

export type DatabaseEngine =
  | 'MySQL'
  | 'PolarDB'
  | 'Oceanbase'
  | 'EdgeMySQL'
  | 'PostgreSQL'
  | 'Redis'

export type DatabaseLinkKind = 'fast-query' | 'resource-manage' | 'fast-query-home' | 'none'

export type AppDatabaseInfo = {
  engine: DatabaseEngine
  /** Human-readable name from .ccloud.yml or DB schema name. */
  name: string
  /** DB schema name or Redis key prefix identity. */
  identity: string
  /** Hostname only (never credentials or passwords). */
  host: string | null
  clusterId: number
  instanceId: number | null
  resourceId: number | null
  /** Verified exact CCloud FastQuery deep-link URL (SQL engines with full params only). */
  fastQueryUrl: string | null
  /** Verified CCloud console URL (exact FastQuery for SQL, Resource Manage for Redis, FastQuery home for APM-only SQL). */
  consoleUrl: string | null
  /** Honest classification of the console link so the UI never mislabels generic links. */
  linkKind: DatabaseLinkKind
  /** True only when fastQueryUrl pre-selects this exact DB resource in CCloud FastQuery. */
  exactDeepLink: boolean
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
  /** Map keyed by `${clusterId}:${appId}` */
  details: Record<string, AppComprehensiveSummary>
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
  }
}

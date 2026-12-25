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

export type CCloudApp = {
  appId: string
  appName: string
  clusterId: number
  teamId: string | null
  teamName: string | null
  projectId: string | null
  projectName: string | null
  envName: string
  envType: string
  displayName: string
  envCategory: EnvCategory
  appUrl: string | null
}

export type CCloudConfigStatus = 'ok' | 'missing' | 'empty' | 'error'

export type AppComprehensiveSummary = {
  appId: string
  clusterId: number
  apolloAppId: string | null
  apolloUrl: string | null
  logSystemUrl: string | null
  apmUrl: string | null
  containerMonitorUrl: string | null
  grafanaContainerMonitorUrl: string | null
  nginxAccessLogUrl: string | null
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
    'hub.detailsUpdated': {
      projectPath: string
      requestToken: string
      details: Record<string, AppComprehensiveSummary>
    }
  }
}

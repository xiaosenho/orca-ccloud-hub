// Scenarios for `orca plugin check` and `orca plugin shot --scenario <name>`.
import { defineCheck } from 'orca/testing'
import type { CliEnvironmentStatus, ProjectOption, ProjectSnapshot } from './protocol.ts'

const demoProject: ProjectOption = {
  id: 'proj-cbank',
  name: 'encloud-cbank',
  path: '/tmp/demo/encloud-cbank',
  projectId: 'proj-cbank',
  workspaceIds: ['ws-1'],
  branch: 'release'
}

const readyEnv: CliEnvironmentStatus = {
  state: 'ready',
  cliPath: '/Users/dev/.local/bin/ccloud-cli',
  version: '2.2.1',
  message: null,
  checkedAt: 1700000000000
}

const readySnapshot: ProjectSnapshot = {
  project: demoProject,
  mode: 'auto',
  focusedWorkspaceId: 'ws-1',
  focusedBranch: 'release',
  git: {
    repoName: 'encloud-cbank',
    branch: 'release',
    primaryRemoteName: 'origin',
    primaryRemoteUrl: 'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/encloud-cbank',
    webUrl: 'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/encloud-cbank',
    mergeRequestsUrl:
      'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/encloud-cbank/-/merge_requests',
    pipelinesUrl:
      'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/encloud-cbank/-/pipelines',
    host: 'gitlab.gz.cvte.cn',
    repoPath: 't/tech-app/dev/tbe/encloud-server/encloud-cbank',
    hasStandardScpSshRemote: true,
    suggestedSshRemoteCommand: null,
    remotes: [
      {
        name: 'origin',
        url: 'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/encloud-cbank'
      },
      {
        name: 'ccloud',
        url: 'git@gitlab.gz.cvte.cn:t/tech-app/dev/tbe/encloud-server/encloud-cbank.git'
      }
    ]
  },
  ccloudStatus: 'ok',
  ccloudError: null,
  apps: [
    {
      appId: 'app-dev-1',
      appName: 'encloud-cbank-api-test',
      clusterId: 50,
      teamId: 't1',
      teamName: 'EN-CLOUD',
      projectId: 'p1',
      projectName: 'EN-cloud-cbank',
      envName: 'dev',
      envType: 'dev',
      displayName: 'dev',
      envCategory: 'test',
      appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=app-dev-1'
    },
    {
      appId: 'app-pro-1',
      appName: 'encloud-cbank-api',
      clusterId: 101,
      teamId: 't2',
      teamName: 'EN-Web',
      projectId: 'p2',
      projectName: 'EN-CBank',
      envName: 'pro',
      envType: 'pro',
      displayName: 'pro',
      envCategory: 'prod',
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=app-pro-1'
    }
  ],
  details: {
    '101:app-pro-1': {
      appId: 'app-pro-1',
      clusterId: 101,
      apolloAppId: 'en-cbank-server',
      apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=en-cbank-server',
      logSystemUrl: 'https://ccloud.cvte.com/coop/log-query?cluster=101',
      apmUrl: 'http://ccloud.cvte.com/cloud/api/v1/redirect/apm',
      containerMonitorUrl: 'http://ccloud.cvte.com/cloud/api/v1/redirect/app-monitor',
      grafanaContainerMonitorUrl: 'https://monitor.cvte.com/grafana/d/container',
      nginxAccessLogUrl: 'https://ccloud.cvte.com/cloud/api/v1/redirect/nginx',
      fetchedAt: 1700000000000,
      fromCache: true,
      error: null
    }
  },
  loadedAt: 1700000000000
}

export default defineCheck({
  ready: {
    requests: {
      'hub.listProjects': {
        projects: [demoProject],
        focusedWorkspaceId: 'ws-1',
        focusedBranch: 'release',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': readySnapshot,
      'hub.loadAppDetails': {
        projectPath: demoProject.path,
        requestToken: 'check',
        cancelled: false,
        details: readySnapshot.details,
        cliStatus: readyEnv
      }
    }
  },
  cliMissing: {
    requests: {
      'hub.listProjects': {
        projects: [demoProject],
        focusedWorkspaceId: 'ws-1',
        focusedBranch: 'release',
        cliStatus: {
          state: 'missing',
          cliPath: null,
          version: null,
          message: '未找到 ccloud-cli',
          checkedAt: 1700000000000
        }
      },
      'hub.checkEnvironment': {
        state: 'missing',
        cliPath: null,
        version: null,
        message: '未找到 ccloud-cli',
        checkedAt: 1700000000000
      },
      'hub.loadProject': readySnapshot
    }
  },
  unauthenticated: {
    requests: {
      'hub.listProjects': {
        projects: [demoProject],
        focusedWorkspaceId: 'ws-1',
        focusedBranch: 'release',
        cliStatus: {
          state: 'unauthenticated',
          cliPath: '/usr/local/bin/ccloud-cli',
          version: '2.2.1',
          message: '[AUTH_REQUIRED] 当前未登录',
          checkedAt: 1700000000000
        }
      },
      'hub.checkEnvironment': {
        state: 'unauthenticated',
        cliPath: '/usr/local/bin/ccloud-cli',
        version: '2.2.1',
        message: '[AUTH_REQUIRED] 当前未登录',
        checkedAt: 1700000000000
      },
      'hub.loadProject': readySnapshot
    }
  },
  missingConfigAndSshRemote: {
    requests: {
      'hub.listProjects': {
        projects: [
          {
            ...demoProject,
            id: 'proj-courseware',
            name: 'encloud-courseware',
            path: '/tmp/demo/encloud-courseware'
          }
        ],
        focusedWorkspaceId: 'ws-2',
        focusedBranch: 'main',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': {
        ...readySnapshot,
        project: {
          ...demoProject,
          id: 'proj-courseware',
          name: 'encloud-courseware',
          path: '/tmp/demo/encloud-courseware'
        },
        git: {
          ...readySnapshot.git!,
          repoName: 'encloud-courseware',
          hasStandardScpSshRemote: false,
          suggestedSshRemoteCommand:
            'git remote add ccloud git@gitlab.gz.cvte.cn:t/tech-app/dev/tbe/encloud-server/encloud-courseware.git'
        },
        ccloudStatus: 'missing',
        apps: [],
        details: {}
      }
    }
  }
})

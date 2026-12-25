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

const marsProject: ProjectOption = {
  id: 'proj-mars',
  name: 'bytello-mars-server',
  path: '/tmp/demo/bytello-mars-server',
  projectId: 'proj-mars',
  workspaceIds: ['ws-mars'],
  branch: 'feature/v2.8.5'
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
      appName: 'encloud-cbank-schedule-server-test',
      clusterId: 50,
      clusterName: '内网集群',
      teamId: 't1',
      teamName: 'EN-CLOUD',
      projectId: 'p1',
      projectName: 'EN-cloud-cbank',
      envName: 'dev',
      envType: 'dev',
      displayName: 'dev',
      envCategory: 'test',
      appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=app-dev-1',
      databases: []
    },
    {
      appId: 'app-fat-1',
      appName: 'encloud-cbank-schedule-server-test',
      clusterId: 50,
      clusterName: '内网集群',
      teamId: 't1',
      teamName: 'EN-CLOUD',
      projectId: 'p1',
      projectName: 'EN-cloud-cbank',
      envName: 'fat',
      envType: 'fat',
      displayName: 'fat',
      envCategory: 'test',
      appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=app-fat-1',
      databases: []
    },
    {
      appId: 'app-pro-1',
      appName: 'encloud-cbank-schedule-server',
      clusterId: 101,
      clusterName: '阿里云新集群',
      teamId: 't2',
      teamName: 'EN-Web',
      projectId: 'p2',
      projectName: 'EN-CBank',
      envName: 'pro',
      envType: 'pro',
      displayName: 'pro',
      envCategory: 'prod',
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=app-pro-1',
      databases: []
    }
  ],
  details: {
    '50:app-dev-1': {
      appId: 'app-dev-1',
      clusterId: 50,
      namespace: 'encloud-dev-dev',
      clusterName: '内网集群',
      appType: 'Java',
      apolloAppId: 'en-cbank-server',
      apolloSource: 'local',
      apolloUrl: 'http://inner-portal.conf.cvte.com/config.html?appid=en-cbank-server',
      logSystemUrl: 'https://ccloud.gz.cvte.cn/coop/log-query?cluster=50',
      apmUrl: 'http://ccloud.gz.cvte.cn/cloud/api/v1/redirect/apm',
      containerMonitorUrl: null,
      grafanaContainerMonitorUrl: null,
      nginxAccessLogUrl: null,
      databases: [],
      fetchedAt: 1700000000000,
      fromCache: true,
      error: null
    },
    '101:app-pro-1': {
      appId: 'app-pro-1',
      clusterId: 101,
      namespace: 'en-web-pro-pro',
      clusterName: '阿里云新集群',
      appType: 'Java',
      apolloAppId: 'en-cbank-server',
      apolloSource: 'local',
      apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=en-cbank-server',
      logSystemUrl: 'https://ccloud.cvte.com/coop/log-query?cluster=101',
      apmUrl: 'http://ccloud.cvte.com/cloud/api/v1/redirect/apm',
      containerMonitorUrl: 'http://ccloud.cvte.com/cloud/api/v1/redirect/app-monitor',
      grafanaContainerMonitorUrl: 'https://monitor.cvte.com/grafana/d/container',
      nginxAccessLogUrl: 'https://ccloud.cvte.com/cloud/api/v1/redirect/nginx',
      databases: [
        {
          engine: 'MySQL',
          name: 'resource_library',
          identity: 'resource_library',
          host: 'encloud-resource-library-mysql-master-3561.op2.hz.paas.cvtecs.com',
          clusterId: 101,
          instanceId: 54684,
          resourceId: 3680,
          fastQueryUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=101&teamId=t2&resourceType=MySQL&instanceId=54684&identity=resource_library',
          consoleUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=101&teamId=t2&resourceType=MySQL&instanceId=54684&identity=resource_library',
          linkKind: 'fast-query',
          exactDeepLink: true,
          source: 'apm'
        }
      ],
      fetchedAt: 1700000000000,
      fromCache: true,
      error: null
    }
  },
  loadedAt: 1700000000000
}

const multiProdSnapshot: ProjectSnapshot = {
  project: marsProject,
  mode: 'auto',
  focusedWorkspaceId: 'ws-mars',
  focusedBranch: 'feature/v2.8.5',
  git: {
    repoName: 'bytello-mars-server',
    branch: 'feature/v2.8.5',
    primaryRemoteName: 'origin',
    primaryRemoteUrl: 'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/bytello-mars-server',
    webUrl: 'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/bytello-mars-server',
    mergeRequestsUrl:
      'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/bytello-mars-server/-/merge_requests',
    pipelinesUrl:
      'https://gitlab.gz.cvte.cn/t/tech-app/dev/tbe/encloud-server/bytello-mars-server/-/pipelines',
    host: 'gitlab.gz.cvte.cn',
    repoPath: 't/tech-app/dev/tbe/encloud-server/bytello-mars-server',
    hasStandardScpSshRemote: true,
    suggestedSshRemoteCommand: null,
    remotes: []
  },
  ccloudStatus: 'ok',
  ccloudError: null,
  apps: [
    {
      appId: 'mars-test',
      appName: 'bytello-class-mars-server',
      clusterId: 50,
      clusterName: '内网集群',
      teamId: 't-inner',
      teamName: 'EN-CLOUD',
      projectId: 'p-test',
      projectName: 'class-pro-server',
      envName: 'fat',
      envType: 'fat',
      displayName: 'test',
      envCategory: 'test',
      appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=mars-test',
      databases: [
        {
          engine: 'MySQL',
          name: 'class_pro_server_test',
          identity: 'class_pro_server_test',
          host: 'mysql8-3-mysql-master-3476.ot1.gz.paas.cvtecs.com',
          clusterId: 50,
          instanceId: 51150,
          resourceId: 4156,
          fastQueryUrl:
            'http://ccloud.gz.cvte.cn/coop/fast-query?clusterId=50&teamId=t-inner&resourceType=MySQL&instanceId=51150&identity=class_pro_server_test',
          consoleUrl:
            'http://ccloud.gz.cvte.cn/coop/fast-query?clusterId=50&teamId=t-inner&resourceType=MySQL&instanceId=51150&identity=class_pro_server_test',
          linkKind: 'fast-query',
          exactDeepLink: true,
          source: 'both'
        }
      ]
    },
    {
      appId: 'mars-eur',
      appName: 'bytello-class-mars-server',
      clusterId: 977,
      clusterName: 'azure德国新集群',
      teamId: 't-pro',
      teamName: 'EN-Web',
      projectId: 'p-eur',
      projectName: 'class-pro-server',
      envName: 'eur',
      envType: 'pro',
      displayName: 'eur',
      envCategory: 'prod',
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=mars-eur',
      databases: [
        {
          engine: 'MySQL',
          name: 'class_pro_server_eur',
          identity: 'class_pro_server_eur',
          host: 'mysql-rds-2.azure.cvte.eus',
          clusterId: 977,
          instanceId: 54183,
          resourceId: 7330,
          fastQueryUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur',
          consoleUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur',
          linkKind: 'fast-query',
          exactDeepLink: true,
          source: 'config'
        },
        {
          engine: 'Redis',
          name: 'classPro:',
          identity: 'classPro:',
          host: 'redis-master-2.azure.cvte.eus',
          clusterId: 977,
          instanceId: 54595,
          resourceId: 7333,
          fastQueryUrl: null,
          consoleUrl: 'http://ccloud.cvte.com/product/resource-manage?tid=t-pro',
          linkKind: 'resource-manage',
          exactDeepLink: false,
          source: 'config'
        }
      ]
    },
    {
      appId: 'mars-eur-inner',
      appName: 'bytello-class-mars-server',
      clusterId: 977,
      clusterName: 'azure德国新集群',
      teamId: 't-pro',
      teamName: 'EN-Web',
      projectId: 'p-eur-inner',
      projectName: 'class-pro-server',
      envName: 'inner',
      envType: 'pro',
      displayName: 'eurInner',
      envCategory: 'prod',
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=mars-eur-inner',
      databases: [
        {
          engine: 'MySQL',
          name: 'class_pro_server_eur',
          identity: 'class_pro_server_eur',
          host: 'mysql-rds-2.azure.cvte.eus',
          clusterId: 977,
          instanceId: 54183,
          resourceId: 7330,
          fastQueryUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur',
          consoleUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur',
          linkKind: 'fast-query',
          exactDeepLink: true,
          source: 'config'
        }
      ]
    },
    {
      appId: 'mars-sgp',
      appName: 'bytello-class-mars-server',
      clusterId: 270,
      clusterName: 'Azure 新加坡集群',
      teamId: 't-pro',
      teamName: 'EN-Web',
      projectId: 'p-sgp',
      projectName: 'class-pro-server',
      envName: 'sgp',
      envType: 'pro',
      displayName: 'sgp',
      envCategory: 'prod',
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=mars-sgp',
      databases: []
    },
    {
      appId: 'mars-usa',
      appName: 'bytello-class-mars-server',
      clusterId: 720,
      clusterName: 'Azure 美西集群',
      teamId: 't-pro',
      teamName: 'EN-Web',
      projectId: 'p-usa',
      projectName: 'class-pro-server',
      envName: 'usa',
      envType: 'pro',
      displayName: 'usa',
      envCategory: 'prod',
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=mars-usa',
      databases: []
    }
  ],
  details: {
    '977:mars-eur': {
      appId: 'mars-eur',
      clusterId: 977,
      namespace: 'en-web65ce938b-pro-eur',
      clusterName: 'Azure德国新集群',
      appType: 'Java',
      apolloAppId: 'class-pro-server',
      apolloSource: 'local',
      apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=class-pro-server',
      logSystemUrl: 'https://ccloud.cvte.com/coop/log-query?cluster=977',
      apmUrl: 'http://ccloud.cvte.com/cloud/api/v1/redirect/apm',
      containerMonitorUrl: null,
      grafanaContainerMonitorUrl: null,
      nginxAccessLogUrl: null,
      databases: [
        {
          engine: 'MySQL',
          name: 'class_pro_server_eur',
          identity: 'class_pro_server_eur',
          host: 'mysql-rds-2.azure.cvte.eus',
          clusterId: 977,
          instanceId: 54183,
          resourceId: 7330,
          fastQueryUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur',
          consoleUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur',
          linkKind: 'fast-query',
          exactDeepLink: true,
          source: 'config'
        },
        {
          engine: 'Redis',
          name: 'classPro:',
          identity: 'classPro:',
          host: 'redis-master-2.azure.cvte.eus',
          clusterId: 977,
          instanceId: 54595,
          resourceId: 7333,
          fastQueryUrl: null,
          consoleUrl: 'http://ccloud.cvte.com/product/resource-manage?tid=t-pro',
          linkKind: 'resource-manage',
          exactDeepLink: false,
          source: 'config'
        }
      ],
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
        projects: [demoProject, marsProject],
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
  multiProdRegions: {
    requests: {
      'hub.listProjects': {
        projects: [marsProject, demoProject],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': multiProdSnapshot,
      'hub.loadAppDetails': {
        projectPath: marsProject.path,
        requestToken: 'check-mars',
        cancelled: false,
        details: multiProdSnapshot.details,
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

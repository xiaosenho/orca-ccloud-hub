// Scenarios for `orca plugin check` and `orca plugin shot --scenario <name>`.
import { defineCheck } from 'orca/testing'
import type { CliEnvironmentStatus, ProjectOption, ProjectSnapshot } from './protocol.ts'
import { ARTIFACTORY_HOME_URL, HARBOR_PROJECTS_URL } from './url.ts'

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

const easygraphProject: ProjectOption = {
  id: 'proj-easygraph',
  name: 'seewo-easygraph',
  path: '/tmp/demo/seewo-easygraph',
  projectId: 'proj-easygraph',
  workspaceIds: ['ws-eg'],
  branch: 'main'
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
      databases: [
        {
          engine: 'MySQL',
          name: 'encloud_api_cw',
          identity: 'encloud_api_cw',
          host: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com',
          port: 3306,
          clusterId: 50,
          instanceId: 54161,
          resourceId: 3680,
          source: 'both'
        }
      ]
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
  buildTemplates: [
    {
      templateId: 5235,
      name: 'encloud-cbank-schedule-server',
      teamId: 't1',
      teamName: 'EN-CLOUD',
      buildName: 'MavenJarBuild',
      taskCode: 'BUILD_MAVEN_JAR_IMAGE',
      branch: 'test',
      imageRepo: 'encloud_cbank_test',
      imageName: 'encloud-courseware-bank-schedule-server',
      gitlabUrl: 'git@gitlab.gz.cvte.cn:t/tech-app/dev/tbe/encloud-server/encloud-cbank.git',
      templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/5235',
      buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=5235',
      artifactUrl: HARBOR_PROJECTS_URL,
      artifactKind: 'image',
      artifactLabel: '镜像仓',
      matchedAppId: 'app-dev-1',
      matchedAppName: 'encloud-cbank-schedule-server-test',
      matchedAppUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=app-dev-1',
      source: 'config'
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
      databases: [
        {
          engine: 'MySQL',
          name: 'encloud_api_cw',
          identity: 'encloud_api_cw',
          host: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com',
          port: 3306,
          clusterId: 50,
          instanceId: 54161,
          resourceId: 3680,
          source: 'both'
        },
        {
          engine: 'Redis',
          name: 'cbank:',
          identity: 'cbank:',
          host: 'redis-encloud.hz.cvte.cn',
          port: 19001,
          clusterId: 50,
          instanceId: 54162,
          resourceId: 3681,
          source: 'apm'
        }
      ],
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
          host: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com',
          port: 3306,
          clusterId: 101,
          instanceId: 54684,
          resourceId: 3680,
          source: 'both'
        }
      ],
      fetchedAt: 1700000000000,
      fromCache: true,
      error: null
    }
  },
  templateDetails: {
    '5235': {
      templateId: 5235,
      teamId: 't1',
      name: 'encloud-cbank-schedule-server',
      gitlabUrl: 'git@gitlab.gz.cvte.cn:t/tech-app/dev/tbe/encloud-server/encloud-cbank.git',
      buildName: 'MavenJarBuild',
      taskCode: 'BUILD_MAVEN_JAR_IMAGE',
      branch: 'test',
      imageRepo: 'encloud_cbank_test',
      imageName: 'encloud-courseware-bank-schedule-server',
      enableIncrementalBuild: false,
      templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/5235',
      buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=5235',
      artifactUrl: HARBOR_PROJECTS_URL,
      artifactKind: 'image',
      artifactLabel: '镜像仓',
      matchedAppId: 'app-dev-1',
      matchedAppName: 'encloud-cbank-schedule-server-test',
      latestBuild: {
        taskId: 3036192,
        templateId: 5235,
        appId: 'app-dev-1',
        branch: 'test',
        state: 50,
        stateDesc: '成功',
        phase: 'succeeded',
        terminal: true,
        triggerTime: 1798183801000,
        caller: 'dev',
        image: {
          imageRepo: 'encloud_cbank_test',
          imageName: 'encloud-courseware-bank-schedule-server',
          imageTag: 'test-ff9117c2c-12251540',
          imageDigest: 'sha256:2901',
          fullImageRef:
            'registry.gz.cvte.cn/encloud_cbank_test/encloud-courseware-bank-schedule-server:test-ff9117c2c-12251540'
        },
        error: null,
        taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=5235&taskId=3036192',
        artifactUrl: HARBOR_PROJECTS_URL
      },
      fetchedAt: 1700000000000,
      fromCache: true,
      error: null
    }
  },
  loadedAt: 1700000000000
}

const buildTemplatesSnapshot: ProjectSnapshot = {
  project: easygraphProject,
  mode: 'auto',
  focusedWorkspaceId: 'ws-eg',
  focusedBranch: 'main',
  git: {
    repoName: 'seewo-easygraph',
    branch: 'main',
    primaryRemoteName: 'origin',
    primaryRemoteUrl: 'git@gitlab.gz.cvte.cn:media/hve/dev/cube1-backend/seewo-easygraph.git',
    webUrl: 'https://gitlab.gz.cvte.cn/media/hve/dev/cube1-backend/seewo-easygraph',
    mergeRequestsUrl:
      'https://gitlab.gz.cvte.cn/media/hve/dev/cube1-backend/seewo-easygraph/-/merge_requests',
    pipelinesUrl:
      'https://gitlab.gz.cvte.cn/media/hve/dev/cube1-backend/seewo-easygraph/-/pipelines',
    host: 'gitlab.gz.cvte.cn',
    repoPath: 'media/hve/dev/cube1-backend/seewo-easygraph',
    hasStandardScpSshRemote: true,
    suggestedSshRemoteCommand: null,
    remotes: []
  },
  ccloudStatus: 'ok',
  ccloudError: null,
  apps: [
    {
      appId: '052ad8d385394775a0971ecc',
      appName: 'graph-front',
      clusterId: 50,
      clusterName: '内网集群',
      teamId: 'f00d4bfff1904e8993650510',
      teamName: '魔方·开发平台',
      projectId: '78142d8214e34055a7226788',
      projectName: '希沃智图',
      envName: 'dev',
      envType: 'dev',
      displayName: 'dev',
      envCategory: 'test',
      appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=052ad8d385394775a0971ecc',
      databases: []
    }
  ],
  buildTemplates: [
    {
      templateId: 14562,
      name: 'graph-front-nginx-build',
      teamId: 'f00d4bfff1904e8993650510',
      teamName: '魔方·开发平台',
      buildName: 'NginxBuild',
      taskCode: 'BUILD_NGINX_IMAGE',
      branch: 'main',
      imageRepo: 'seewo-easygraph',
      imageName: 'graph-front',
      gitlabUrl: 'git@gitlab.gz.cvte.cn:media/hve/dev/cube1-backend/seewo-easygraph.git',
      templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/14562',
      buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14562',
      artifactUrl: HARBOR_PROJECTS_URL,
      artifactKind: 'image',
      artifactLabel: '镜像仓',
      matchedAppId: '052ad8d385394775a0971ecc',
      matchedAppName: 'graph-front',
      matchedAppUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=052ad8d385394775a0971ecc',
      source: 'config'
    },
    {
      templateId: 14999,
      name: 'easygraph-sdk-npm',
      teamId: 'f00d4bfff1904e8993650510',
      teamName: '魔方·开发平台',
      buildName: 'NpmJsBuild',
      taskCode: 'BUILD_NPM_JS_IMAGE',
      branch: 'release',
      imageRepo: null,
      imageName: null,
      gitlabUrl: 'git@gitlab.gz.cvte.cn:media/hve/dev/cube1-backend/seewo-easygraph.git',
      templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/14999',
      buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14999',
      artifactUrl: ARTIFACTORY_HOME_URL,
      artifactKind: 'npm',
      artifactLabel: '制品库',
      matchedAppId: null,
      matchedAppName: null,
      matchedAppUrl: null,
      source: 'config'
    }
  ],
  details: {},
  templateDetails: {
    '14562': {
      templateId: 14562,
      teamId: 'f00d4bfff1904e8993650510',
      name: 'graph-front-nginx-build',
      gitlabUrl: 'git@gitlab.gz.cvte.cn:media/hve/dev/cube1-backend/seewo-easygraph.git',
      buildName: 'NginxBuild',
      taskCode: 'BUILD_NGINX_IMAGE',
      branch: 'main',
      imageRepo: 'seewo-easygraph',
      imageName: 'graph-front',
      enableIncrementalBuild: false,
      templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/14562',
      buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14562',
      artifactUrl: HARBOR_PROJECTS_URL,
      artifactKind: 'image',
      artifactLabel: '镜像仓',
      matchedAppId: '052ad8d385394775a0971ecc',
      matchedAppName: 'graph-front',
      latestBuild: {
        taskId: 3036192,
        templateId: 14562,
        appId: '052ad8d385394775a0971ecc',
        branch: 'main',
        state: 50,
        stateDesc: '成功',
        phase: 'succeeded',
        terminal: true,
        triggerTime: 1798183801000,
        caller: 'yangmaocong',
        image: {
          imageRepo: 'seewo-easygraph',
          imageName: 'graph-front',
          imageTag: 'main-ff9117c2c-12251540',
          imageDigest: 'sha256:290109f9',
          fullImageRef:
            'registry.gz.cvte.cn/seewo-easygraph/graph-front:main-ff9117c2c-12251540'
        },
        error: null,
        taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14562&taskId=3036192',
        artifactUrl: HARBOR_PROJECTS_URL
      },
      fetchedAt: 1700000000000,
      fromCache: true,
      error: null
    },
    '14999': {
      templateId: 14999,
      teamId: 'f00d4bfff1904e8993650510',
      name: 'easygraph-sdk-npm',
      gitlabUrl: 'git@gitlab.gz.cvte.cn:media/hve/dev/cube1-backend/seewo-easygraph.git',
      buildName: 'NpmJsBuild',
      taskCode: 'BUILD_NPM_JS_IMAGE',
      branch: 'release',
      imageRepo: null,
      imageName: null,
      enableIncrementalBuild: false,
      templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/14999',
      buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14999',
      artifactUrl: ARTIFACTORY_HOME_URL,
      artifactKind: 'npm',
      artifactLabel: '制品库',
      matchedAppId: null,
      matchedAppName: null,
      latestBuild: null,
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
        projects: [demoProject, marsProject, easygraphProject],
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
      },
      'hub.loadBuildTemplates': {
        projectPath: demoProject.path,
        requestToken: 'check-tpl',
        cancelled: false,
        templateDetails: readySnapshot.templateDetails,
        cliStatus: readyEnv
      },
      'hub.getAppRuntime': {
        ok: true,
        runtime: {
          appId: 'app-dev-1',
          clusterId: 50,
          versions: [
            {
              appVersionId: 'a23af99dde57',
              versionNum: 1,
              versionName: 'v1',
              scenario: 'RELEASE',
              trafficState: 'ENABLE',
              trafficWeight: 100,
              replicaNum: 2,
              readyReplicaNum: 2,
              availableReplicas: 2,
              unavailableReplicas: 0,
              currentReplicaNum: 2,
              imageName: 'encloud-courseware-bank-schedule-server',
              imageTag: 'test-ff9117c2c-12251540'
            }
          ],
          primaryVersion: {
            appVersionId: 'a23af99dde57',
            versionNum: 1,
            versionName: 'v1',
            scenario: 'RELEASE',
            trafficState: 'ENABLE',
            trafficWeight: 100,
            replicaNum: 2,
            readyReplicaNum: 2,
            availableReplicas: 2,
            unavailableReplicas: 0,
            currentReplicaNum: 2,
            imageName: 'encloud-courseware-bank-schedule-server',
            imageTag: 'test-ff9117c2c-12251540'
          },
          pods: [],
          totalRestarts: 0,
          unreadyPods: 0,
          images: [{ tag: 'test-ff9117c2c-12251540', buildTime: 1798183801000 }],
          fetchedAt: 1700000000000,
          fromCache: true,
          error: null
        }
      },
      'hub.getAppRoutes': {
        ok: true,
        routes: {
          appId: 'app-dev-1',
          clusterId: 50,
          l5: [
            {
              hostName: 'cbank.test.cvte.cn',
              requestPath: '/api',
              ssl: false,
              matchMode: 'prefix',
              ingressClass: 'apisix',
              containerPort: 8080,
              url: 'http://cbank.test.cvte.cn/api'
            }
          ],
          l4: [],
          fetchedAt: 1700000000000,
          fromCache: true,
          error: null
        }
      },
      'hub.loadPipelines': {
        ok: true,
        pipelines: [
          {
            psdcloudId: 50,
            pipelineId: 70608,
            name: '【产品需求】锁机管理',
            teamId: 't1',
            teamName: 'EN-CLOUD',
            templateName: '送测发布流程',
            templateCode: 'TEST_AND_RELEASE_FULL_STACK',
            state: 'RUNNING',
            currentSeq: 2,
            currentNode: { title: '开发', state: 'RUNNING', processorName: 'dev', nodeId: 322964 },
            updateTime: '2026-12-18T12:51:58',
            pipelineUrl: 'http://ccloud.gz.cvte.cn/coop/pipeline/detail/70608',
            source: 'app-release'
          }
        ],
        pendingCount: 1,
        fetchedAt: 1700000000000,
        fromCache: true
      }
    }
  },
  opsRuntimeWarning: {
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
        requestToken: 'check-ops',
        cancelled: false,
        details: readySnapshot.details,
        cliStatus: readyEnv
      },
      'hub.loadBuildTemplates': {
        projectPath: demoProject.path,
        requestToken: 'check-ops-tpl',
        cancelled: false,
        templateDetails: readySnapshot.templateDetails,
        cliStatus: readyEnv
      },
      'hub.getAppRuntime': {
        ok: true,
        runtime: {
          appId: 'app-dev-1',
          clusterId: 50,
          versions: [
            {
              appVersionId: 'a23af99dde57',
              versionNum: 1,
              versionName: 'v1',
              scenario: 'RELEASE',
              trafficState: 'ENABLE',
              trafficWeight: 100,
              replicaNum: 2,
              readyReplicaNum: 1,
              availableReplicas: 1,
              unavailableReplicas: 1,
              currentReplicaNum: 2,
              imageName: 'encloud-courseware-bank-schedule-server',
              imageTag: 'feat-very-long-branch-tag-99118822-12251540'
            }
          ],
          primaryVersion: {
            appVersionId: 'a23af99dde57',
            versionNum: 1,
            versionName: 'v1',
            scenario: 'RELEASE',
            trafficState: 'ENABLE',
            trafficWeight: 100,
            replicaNum: 2,
            readyReplicaNum: 1,
            availableReplicas: 1,
            unavailableReplicas: 1,
            currentReplicaNum: 2,
            imageName: 'encloud-courseware-bank-schedule-server',
            imageTag: 'feat-very-long-branch-tag-99118822-12251540'
          },
          pods: [],
          totalRestarts: 3,
          unreadyPods: 1,
          images: [{ tag: 'feat-very-long-branch-tag-99118822-12251540', buildTime: 1798183801000 }],
          fetchedAt: 1700000000000,
          fromCache: false,
          error: null
        }
      }
    }
  },
  buildTemplates: {
    requests: {
      'hub.listProjects': {
        projects: [easygraphProject, demoProject],
        focusedWorkspaceId: 'ws-eg',
        focusedBranch: 'main',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': buildTemplatesSnapshot,
      'hub.loadAppDetails': {
        projectPath: easygraphProject.path,
        requestToken: 'check-eg',
        cancelled: false,
        details: buildTemplatesSnapshot.details,
        cliStatus: readyEnv
      },
      'hub.loadBuildTemplates': {
        projectPath: easygraphProject.path,
        requestToken: 'check-eg-tpl',
        cancelled: false,
        templateDetails: buildTemplatesSnapshot.templateDetails,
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
        buildTemplates: [],
        details: {},
        templateDetails: {}
      }
    }
  }
})

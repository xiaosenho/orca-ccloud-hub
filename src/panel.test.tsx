// Components panel UI tests: app-grouped bar, multi-PRO environments, DB host:port/database copy
// (zero quick-query jumps), build templates discovery/search/one-click build confirm/status/log/cancel,
// onboarding, env colors, security & workspace auto-follow.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel.tsx'
import {
  CCLOUD_CLI_LOGIN_CMD,
  CCLOUD_CLI_NPM_CMD,
  CCLOUD_CLI_PNPM_CMD,
  type CliEnvironmentStatus,
  type ProjectOption,
  type ProjectSnapshot
} from './protocol.ts'
import { HARBOR_PROJECTS_URL } from './url.ts'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

const projMars: ProjectOption = {
  id: 'p-mars',
  name: 'bytello-mars-server',
  path: '/repos/bytello-mars-server',
  projectId: 'p-mars',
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

function makeMultiEnvSnapshot(): ProjectSnapshot {
  return {
    project: projMars,
    mode: 'auto',
    focusedWorkspaceId: 'ws-mars',
    focusedBranch: 'feature/v2.8.5',
    git: {
      repoName: 'bytello-mars-server',
      branch: 'feature/v2.8.5',
      primaryRemoteName: 'origin',
      primaryRemoteUrl: 'https://gitlab.gz.cvte.cn/t/bytello-mars-server',
      webUrl: 'https://gitlab.gz.cvte.cn/t/bytello-mars-server',
      mergeRequestsUrl: 'https://gitlab.gz.cvte.cn/t/bytello-mars-server/-/merge_requests',
      pipelinesUrl: 'https://gitlab.gz.cvte.cn/t/bytello-mars-server/-/pipelines',
      host: 'gitlab.gz.cvte.cn',
      repoPath: 't/bytello-mars-server',
      hasStandardScpSshRemote: true,
      suggestedSshRemoteCommand: null,
      remotes: []
    },
    ccloudStatus: 'ok',
    ccloudError: null,
    apps: [
      {
        appId: 'mars-test',
        appName: 'demo-service-test',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 't-inner',
        teamName: 'EN-CLOUD',
        projectId: 'p1',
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
            port: 3476,
            clusterId: 50,
            instanceId: 51150,
            resourceId: 4156,
            source: 'both'
          }
        ]
      },
      {
        appId: 'mars-eur',
        appName: 'demo-service',
        clusterId: 977,
        clusterName: 'azure德国新集群',
        teamId: 't-pro',
        teamName: 'EN-Web',
        projectId: 'p2',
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
            port: 3306,
            clusterId: 977,
            instanceId: 54183,
            resourceId: 7330,
            source: 'config'
          },
          {
            engine: 'Redis',
            name: 'classPro:',
            identity: 'classPro:',
            host: 'redis-seewo-test-public-6624-master.paas.cvtecs.com',
            port: 6624,
            clusterId: 977,
            instanceId: 54595,
            resourceId: 7333,
            source: 'config'
          }
        ]
      },
      {
        appId: 'mars-eur-inner',
        appName: 'demo-service',
        clusterId: 977,
        clusterName: 'azure德国新集群',
        teamId: 't-pro',
        teamName: 'EN-Web',
        projectId: 'p3',
        projectName: 'class-pro-server',
        envName: 'inner',
        envType: 'pro',
        displayName: 'eurInner',
        envCategory: 'prod',
        appUrl: 'http://ccloud.cvte.com/project/apps?appid=mars-eur-inner',
        databases: []
      },
      {
        appId: 'mars-usa',
        appName: 'demo-service',
        clusterId: 720,
        clusterName: 'Azure 美西集群',
        teamId: 't-pro',
        teamName: 'EN-Web',
        projectId: 'p4',
        projectName: 'class-pro-server',
        envName: 'usa',
        envType: 'pro',
        displayName: 'usa',
        envCategory: 'prod',
        appUrl: 'http://ccloud.cvte.com/project/apps?appid=mars-usa',
        databases: []
      }
    ],
    buildTemplates: [
      {
        templateId: 11951,
        name: 'bytello-class-mars-server-obm',
        teamId: 't-inner',
        teamName: 'EN-CLOUD',
        buildName: 'MavenJarBuild',
        taskCode: 'BUILD_MAVEN_JAR_IMAGE',
        branch: 'release',
        imageRepo: 'encloud_test',
        imageName: 'bytello-class-mars-server',
        gitlabUrl: 'git@gitlab.gz.cvte.cn:t/bytello-mars-server.git',
        templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/11951',
        buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951',
        artifactUrl: HARBOR_PROJECTS_URL,
        artifactKind: 'image',
        artifactLabel: '镜像仓',
        matchedAppId: 'mars-test',
        matchedAppName: 'demo-service-test',
        matchedAppUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=mars-test',
        source: 'config'
      }
    ],
    details: {
      '50:mars-test': {
        appId: 'mars-test',
        clusterId: 50,
        namespace: '09eebf8d-fat-fat',
        clusterName: '内网集群',
        appType: 'Java',
        apolloAppId: 'class-pro-server',
        apolloSource: 'local',
        apolloUrl: 'http://inner-portal.conf.cvte.com/config.html?appid=class-pro-server',
        logSystemUrl: 'https://ccloud.gz.cvte.cn/coop/log-query?cluster=50',
        apmUrl: 'http://ccloud.gz.cvte.cn/cloud/api/v1/redirect/apm',
        containerMonitorUrl: null,
        grafanaContainerMonitorUrl: null,
        nginxAccessLogUrl: null,
        databases: [
          {
            engine: 'MySQL',
            name: 'class_pro_server_test',
            identity: 'class_pro_server_test',
            host: 'mysql8-3-mysql-master-3476.ot1.gz.paas.cvtecs.com',
            port: 3476,
            clusterId: 50,
            instanceId: 51150,
            resourceId: 4156,
            source: 'both'
          }
        ],
        fetchedAt: 1700000000000,
        fromCache: true,
        error: null
      },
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
        containerMonitorUrl: 'http://ccloud.cvte.com/cloud/api/v1/redirect/app-monitor',
        grafanaContainerMonitorUrl: null,
        nginxAccessLogUrl: null,
        databases: [
          {
            engine: 'MySQL',
            name: 'class_pro_server_eur',
            identity: 'class_pro_server_eur',
            host: 'mysql-rds-2.azure.cvte.eus',
            port: 3306,
            clusterId: 977,
            instanceId: 54183,
            resourceId: 7330,
            source: 'config'
          },
          {
            engine: 'Redis',
            name: 'classPro:',
            identity: 'classPro:',
            host: 'redis-seewo-test-public-6624-master.paas.cvtecs.com',
            port: 6624,
            clusterId: 977,
            instanceId: 54595,
            resourceId: 7333,
            source: 'config'
          }
        ],
        fetchedAt: 1700000000000,
        fromCache: true,
        error: null
      },
      '977:mars-eur-inner': {
        appId: 'mars-eur-inner',
        clusterId: 977,
        namespace: 'en-web65ce938b-pro-inner',
        clusterName: 'Azure德国新集群',
        appType: 'Java',
        apolloAppId: 'class-pro-server',
        apolloSource: 'local',
        apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=class-pro-server',
        logSystemUrl: null,
        apmUrl: null,
        containerMonitorUrl: null,
        grafanaContainerMonitorUrl: null,
        nginxAccessLogUrl: null,
        databases: [],
        fetchedAt: 1700000000000,
        fromCache: true,
        error: null
      },
      '720:mars-usa': {
        appId: 'mars-usa',
        clusterId: 720,
        namespace: 'en-web65ce938b-pro-usa',
        clusterName: 'Azure 美西集群',
        appType: 'Java',
        apolloAppId: 'class-pro-server',
        apolloSource: 'local',
        apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=class-pro-server',
        logSystemUrl: null,
        apmUrl: null,
        containerMonitorUrl: null,
        grafanaContainerMonitorUrl: null,
        nginxAccessLogUrl: null,
        databases: [],
        fetchedAt: 1700000000000,
        fromCache: true,
        error: null
      }
    },
    templateDetails: {
      '11951': {
        templateId: 11951,
        teamId: 't-inner',
        name: 'bytello-class-mars-server-obm',
        gitlabUrl: 'git@gitlab.gz.cvte.cn:t/bytello-mars-server.git',
        buildName: 'MavenJarBuild',
        taskCode: 'BUILD_MAVEN_JAR_IMAGE',
        branch: 'release',
        imageRepo: 'encloud_test',
        imageName: 'bytello-class-mars-server',
        enableIncrementalBuild: false,
        templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/11951',
        buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951',
        artifactUrl: HARBOR_PROJECTS_URL,
        artifactKind: 'image',
        artifactLabel: '镜像仓',
        matchedAppId: 'mars-test',
        matchedAppName: 'demo-service-test',
        latestBuild: {
          taskId: 301122,
          templateId: 11951,
          appId: 'mars-test',
          branch: 'release',
          state: 50,
          stateDesc: '成功',
          phase: 'succeeded',
          terminal: true,
          triggerTime: 1700000000000,
          caller: 'dev',
          image: {
            imageRepo: 'encloud_test',
            imageName: 'bytello-class-mars-server',
            imageTag: 'release-a1b2c3-1225',
            imageDigest: 'sha256:abcd',
            fullImageRef:
              'registry.gz.cvte.cn/encloud_test/bytello-class-mars-server:release-a1b2c3-1225'
          },
          error: null,
          taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951&taskId=301122',
          artifactUrl: HARBOR_PROJECTS_URL
        },
        fetchedAt: 1700000000000,
        fromCache: true,
        error: null
      }
    },
    loadedAt: 1700000000000
  }
}

test('removes DB quick-query jumps and copies full host:port/database for SQL and host:port for Redis', async () => {
  const snap = makeMultiEnvSnapshot()
  const copied: string[] = []
  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projMars],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': snap,
      'hub.loadAppDetails': {
        projectPath: projMars.path,
        requestToken: 't',
        cancelled: false,
        details: snap.details,
        cliStatus: readyEnv
      },
      'hub.loadBuildTemplates': {
        projectPath: projMars.path,
        requestToken: 'tpl',
        cancelled: false,
        templateDetails: snap.templateDetails,
        cliStatus: readyEnv
      },
      'hub.copyText': ({ text }) => {
        copied.push(text)
        return { ok: true }
      }
    }
  })

  view = await mount(panelModule, { host })

  // Switch active environment pill to PRO · eur -> displays clean cluster/team subtitle & MySQL host:port
  await view.press({ role: 'button', text: 'PRO · eur' })
  assert.ok(view.find({ text: /Azure德国新集群 \(977\) · EN-Web/ }))
  assert.equal(view.find({ text: /65ce938b/ }), null)
  assert.ok(view.find({ text: 'class_pro_server_eur' }))
  assert.ok(view.find({ text: 'mysql-rds-2.azure.cvte.eus:3306' }))

  // ZERO quick-query / resource-manage jump buttons on DB rows!
  assert.equal(view.find({ role: 'button', text: '快捷查询' }), null)
  assert.equal(view.find({ role: 'button', text: '查询台' }), null)
  assert.equal(view.find({ role: 'button', text: '资源管理' }), null)

  // Copy MySQL -> copies complete host:port/database
  await view.press({ label: '复制 class_pro_server_eur 连接地址' })
  assert.equal(copied[0], 'mysql-rds-2.azure.cvte.eus:3306/class_pro_server_eur')
  assert.ok(view.find({ text: /已复制 mysql-rds-2\.azure\.cvte\.eus:3306\/class_pro_server_eur/ }))

  // Expand secondary caches -> Redis also has zero jump buttons and copies host:port
  await view.toggle({ text: /更多数据库 \/ 缓存 \(1\)/ })
  assert.equal(view.find({ role: 'button', text: '资源管理' }), null)
  assert.ok(view.find({ text: 'redis-seewo-test-public-6624-master.paas.cvtecs.com:6624' }))
  await view.press({ label: '复制 classPro: 连接地址' })
  assert.equal(copied[1], 'redis-seewo-test-public-6624-master.paas.cvtecs.com:6624')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('renders Build Templates section, requires inline confirmation before triggering build, supports log, cancel, and artifact jump', async () => {
  const snap = makeMultiEnvSnapshot()
  const copied: string[] = []
  const triggerInputs: unknown[] = []
  let cancelCalledWith: number | null = null
  let logCalls = 0

  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projMars],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': snap,
      'hub.loadAppDetails': {
        projectPath: projMars.path,
        requestToken: 't',
        cancelled: false,
        details: snap.details,
        cliStatus: readyEnv
      },
      'hub.loadBuildTemplates': {
        projectPath: projMars.path,
        requestToken: 'tpl',
        cancelled: false,
        templateDetails: snap.templateDetails,
        cliStatus: readyEnv
      },
      'hub.checkGitBuildHint': {
        branch: 'feature/v2.8.5',
        dirtyCount: 2,
        aheadCount: 1,
        warning: '本地存在 2 处未提交改动、1 个未推送提交，远端构建仅拉取 GitLab 远端分支代码'
      },
      'hub.triggerBuild': (input) => {
        triggerInputs.push(input)
        return {
          ok: true,
          message: '已触发构建 #7001（release）',
          task: {
            taskId: 7001,
            templateId: 11951,
            appId: 'mars-test',
            branch: input.branch,
            state: 30,
            stateDesc: '执行中',
            phase: 'running',
            terminal: false,
            triggerTime: 1700000100000,
            caller: 'me',
            image: null,
            error: null,
            taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951&taskId=7001',
            artifactUrl: HARBOR_PROJECTS_URL
          }
        }
      },
      'hub.getBuildLog': ({ position }) => {
        logCalls++
        return {
          ok: true,
          taskId: 7001,
          state: 30,
          stateDesc: '执行中',
          phase: 'running',
          terminal: false,
          position: (position ?? 0) + 20,
          content: logCalls === 1 ? '[INFO] compiling...\n' : '[INFO] packaging...\n'
        }
      },
      'hub.cancelBuild': ({ taskId }) => {
        cancelCalledWith = taskId
        return { ok: true, taskId, message: `已请求取消构建 #${taskId}` }
      },
      'hub.getBuildStatus': ({ taskId }) => ({
        ok: true,
        task: {
          taskId,
          templateId: 11951,
          appId: 'mars-test',
          branch: 'release',
          state: 50,
          stateDesc: '成功',
          phase: 'succeeded',
          terminal: true,
          triggerTime: 1700000100000,
          caller: 'me',
          image: {
            imageRepo: 'encloud_test',
            imageName: 'bytello-class-mars-server',
            imageTag: 'release-new999-1225',
            imageDigest: 'sha256:9999',
            fullImageRef:
              'registry.gz.cvte.cn/encloud_test/bytello-class-mars-server:release-new999-1225'
          },
          error: null,
          taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951&taskId=7001',
          artifactUrl: HARBOR_PROJECTS_URL
        }
      }),
      'hub.copyText': ({ text }) => {
        copied.push(text)
        return { ok: true }
      }
    }
  })

  view = await mount(panelModule, { host })

  // Build templates section shows template name, build chip, latest tag, and verified links
  assert.ok(view.find({ text: 'bytello-class-mars-server-obm' }))
  assert.ok(view.find({ text: 'Maven' }))
  assert.ok(view.find({ text: 'release-a1b2c3-1225' }))

  await view.press({ role: 'button', text: '模板页' })
  assert.deepEqual(host.callsOf('shell.openExternal')[0], {
    url: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/11951'
  })

  await view.press({ role: 'button', text: '产物页' })
  assert.deepEqual(host.callsOf('shell.openExternal')[1], {
    url: HARBOR_PROJECTS_URL
  })

  // Clicking `一键构建` expands confirmation bar (0 trigger calls yet!)
  await view.press({ role: 'button', text: '一键构建' })
  assert.equal(triggerInputs.length, 0)
  assert.ok(view.find({ text: /本地存在 2 处未提交改动/ }))

  // Quick-switch to template default branch & toggle incremental build, then confirm
  await view.press({ role: 'button', text: '用默认分支 release' })
  await view.press({ role: 'button', text: '增量构建: 关' })
  assert.ok(view.find({ role: 'button', text: '增量构建: 开' }))

  await view.press({ role: 'button', text: '确认构建' })
  assert.equal(triggerInputs.length, 1)
  assert.deepEqual(triggerInputs[0], {
    projectPath: projMars.path,
    templateId: 11951,
    branch: 'release',
    appId: 'mars-test',
    incremental: true,
    ccloudOrigin: 'http://ccloud.gz.cvte.cn'
  })

  // Active build banner appears with live state, incremental log toggle, and cancel button
  assert.ok(view.find({ text: /release · #7001/ }))
  await view.press({ role: 'button', text: '构建日志' })
  assert.ok(view.find({ text: /\[INFO\] compiling\.\.\./ }))
  await view.press({ role: 'button', text: '刷新日志' })
  assert.ok(view.find({ text: /\[INFO\] packaging\.\.\./ }))

  // Pressing cancel invokes cancelBuild and subsequent status poll transitions to terminal succeeded banner
  await view.press({ role: 'button', text: '取消' })
  assert.equal(cancelCalledWith, 7001)
  assert.ok(view.find({ text: /镜像: release-new999-1225/ }))

  await view.press({ role: 'button', text: '复制镜像' })
  assert.equal(
    copied[copied.length - 1],
    'registry.gz.cvte.cn/encloud_test/bytello-class-mars-server:release-new999-1225'
  )
  await view.press({ role: 'button', text: '跳转产物' })
  assert.deepEqual(
    host.callsOf('shell.openExternal')[host.callsOf('shell.openExternal').length - 1],
    { url: HARBOR_PROJECTS_URL }
  )

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('supports on-demand search when .ccloud.yml has 0 build templates', async () => {
  const snap: ProjectSnapshot = {
    ...makeMultiEnvSnapshot(),
    buildTemplates: [],
    templateDetails: {}
  }

  let searchedKeyword: string | null = null
  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projMars],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': snap,
      'hub.loadAppDetails': {
        projectPath: projMars.path,
        requestToken: 't',
        cancelled: false,
        details: snap.details,
        cliStatus: readyEnv
      },
      'hub.searchBuildTemplates': ({ keyword }) => {
        searchedKeyword = keyword ?? null
        return {
          ok: true,
          keyword: keyword ?? 'bytello-mars-server',
          templates: [
            {
              templateId: 22001,
              name: 'mars-searched-template',
              teamId: 't-inner',
              teamName: 'EN-CLOUD',
              buildName: 'MavenJarBuild',
              taskCode: 'BUILD_MAVEN_JAR_IMAGE',
              branch: 'main',
              imageRepo: 'mars',
              imageName: 'server',
              gitlabUrl: null,
              templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/22001',
              buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=22001',
              artifactUrl: HARBOR_PROJECTS_URL,
              artifactKind: 'image',
              artifactLabel: '镜像仓',
              matchedAppId: null,
              matchedAppName: null,
              matchedAppUrl: null,
              source: 'search'
            }
          ]
        }
      },
      'hub.loadBuildTemplates': {
        projectPath: projMars.path,
        requestToken: 'tpl',
        cancelled: false,
        templateDetails: {},
        cliStatus: readyEnv
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ role: 'button', text: '搜索构建模板' }))
  await view.press({ role: 'button', text: '搜索构建模板' })
  assert.equal(searchedKeyword, 'bytello-mars-server')
  assert.ok(view.find({ text: 'mars-searched-template' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('blocks non-http(s) URLs in panel before calling shell.openExternal', async () => {
  const snap = makeMultiEnvSnapshot()
  snap.git!.webUrl = 'javascript:alert(1)'

  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projMars],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': snap,
      'hub.loadAppDetails': {
        projectPath: projMars.path,
        requestToken: 't',
        cancelled: false,
        details: snap.details,
        cliStatus: readyEnv
      },
      'hub.loadBuildTemplates': {
        projectPath: projMars.path,
        requestToken: 'tpl',
        cancelled: false,
        templateDetails: snap.templateDetails,
        cliStatus: readyEnv
      }
    }
  })

  view = await mount(panelModule, { host })
  await view.press({ role: 'button', text: '主页' })
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  assert.ok(view.find({ text: /链接协议无效，已拦截/ }))
  assert.deepEqual(view.refusals, [])
})

test('renders non-blocking onboarding when ccloud-cli is missing or unauthenticated', async () => {
  const snap = makeMultiEnvSnapshot()
  const copied: string[] = []
  let envState: CliEnvironmentStatus = {
    state: 'missing',
    cliPath: null,
    version: null,
    message: '未找到 ccloud-cli',
    checkedAt: 100
  }

  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projMars],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: envState
      },
      'hub.checkEnvironment': () => envState,
      'hub.loadProject': snap,
      'hub.copyText': ({ text }) => {
        copied.push(text)
        return { ok: true }
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: /未检测到 ccloud-cli/ }))
  assert.ok(view.find({ text: 'demo-service' }))
  await view.press({ role: 'button', text: '复制 npm' })
  await view.press({ role: 'button', text: '复制 pnpm' })
  assert.deepEqual(copied, [CCLOUD_CLI_NPM_CMD, CCLOUD_CLI_PNPM_CMD])

  envState = {
    state: 'unauthenticated',
    cliPath: '/usr/local/bin/ccloud-cli',
    version: '2.2.1',
    message: '[AUTH_REQUIRED]',
    checkedAt: 200
  }
  await view.press({ role: 'button', text: '重新检测' })
  assert.ok(view.find({ text: /ccloud-cli 尚未登录/ }))
  await view.press({ role: 'button', text: '复制登录命令' })
  assert.equal(copied[copied.length - 1], CCLOUD_CLI_LOGIN_CMD)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('applies exact environment color scheme: dev=green(success), test/fat/uat=red(danger), pro=blue(accent)', async () => {
  assert.equal(
    panelModule.getEnvTone({
      envCategory: 'test',
      envType: 'dev',
      envName: 'dev',
      displayName: 'dev'
    }),
    'success'
  )
  assert.equal(
    panelModule.getEnvTone({
      envCategory: 'test',
      envType: 'fat',
      envName: 'fat',
      displayName: 'fat'
    }),
    'danger'
  )
  assert.equal(
    panelModule.getEnvTone({
      envCategory: 'prod',
      envType: 'pro',
      envName: 'pro',
      displayName: 'pro'
    }),
    'accent'
  )
})

test('surfaces 155003 image registration error cleanly on triggerBuild without auto-retrying', async () => {
  const snap = makeMultiEnvSnapshot()
  let triggerCalls = 0
  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projMars],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': snap,
      'hub.loadAppDetails': {
        projectPath: projMars.path,
        requestToken: 't',
        cancelled: false,
        details: snap.details,
        cliStatus: readyEnv
      },
      'hub.loadBuildTemplates': {
        projectPath: projMars.path,
        requestToken: 'tpl',
        cancelled: false,
        templateDetails: snap.templateDetails,
        cliStatus: readyEnv
      },
      'hub.checkGitBuildHint': { branch: 'feature/v2.8.5', dirtyCount: 0, aheadCount: 0, warning: null },
      'hub.triggerBuild': () => {
        triggerCalls++
        return {
          ok: false,
          task: null,
          errorCode: '155003',
          message:
            '[155003] 构建镜像未通过平台登记校验，构建任务未创建。请先核对 模板 #11951 的 buildImage 与 taskCode 登记配置，切勿直接重试。'
        }
      }
    }
  })

  view = await mount(panelModule, { host })
  await view.press({ role: 'button', text: '一键构建' })
  await view.press({ role: 'button', text: '确认构建' })
  assert.equal(triggerCalls, 1)
  assert.ok(view.find({ text: /\[155003\] 构建镜像未通过平台登记校验/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

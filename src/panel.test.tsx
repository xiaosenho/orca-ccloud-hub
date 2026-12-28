// Components panel UI tests: app-grouped bar, multi-PRO environments, DB host:port/database copy
// (zero quick-query jumps), build templates discovery/search/one-click build confirm/status/log/cancel,
// onboarding, env colors, security & workspace auto-follow.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel.tsx'
import {
  CCLOUD_CLI_LOGIN_CMD,
  CCLOUD_CLI_NPM_CMD,
  CCLOUD_CLI_PNPM_CMD,
  type CCloudApp,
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
        artifactLabel: 'Harbor',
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
        artifactLabel: 'Harbor',
        matchedAppId: 'mars-test',
        matchedAppName: 'demo-service-test',
        matchedAppEnvName: 'test',
        candidateAppIds: ['mars-test'],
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

  // Copy MySQL -> copies complete host:port/database; shows DB Studio + 库变更 on MySQL
  assert.ok(view.find({ role: 'button', text: 'DB Studio' }))
  assert.ok(view.find({ role: 'button', text: '库变更' }))
  await view.press({ role: 'button', text: '复制' })
  assert.equal(copied[0], 'mysql-rds-2.azure.cvte.eus:3306/class_pro_server_eur')
  assert.ok(view.find({ text: /已复制 mysql-rds-2\.azure\.cvte\.eus:3306\/class_pro_server_eur/ }))

  // Expand secondary caches -> Redis also has zero jump buttons (no DB Studio / 库变更) and copies host:port
  await view.toggle({ text: /更多数据库 \/ 缓存 \(1\)/ })
  assert.equal(view.find({ role: 'button', text: '资源管理' }), null)
  assert.ok(view.find({ text: 'redis-seewo-test-public-6624-master.paas.cvtecs.com:6624' }))
  const copyButtons = view.findAll({ role: 'button', text: '复制' })
  assert.equal(copyButtons.length, 2)
  await view.press(copyButtons[1])
  assert.equal(copied[1], 'redis-seewo-test-public-6624-master.paas.cvtecs.com:6624')
  assert.equal(view.findAll({ role: 'button', text: 'DB Studio' }).length, 1)
  assert.equal(view.findAll({ role: 'button', text: '库变更' }).length, 1)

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

  const harborButtons = view.findAll({ role: 'button', text: 'Harbor' })
  assert.ok(harborButtons.length >= 1)
  await view.press(harborButtons[harborButtons.length - 1])
  assert.deepEqual(host.callsOf('shell.openExternal')[1], {
    url: HARBOR_PROJECTS_URL
  })

  // Clicking `一键构建` expands confirmation bar (0 trigger calls yet!)
  await view.press({ role: 'button', text: '一键构建' })
  assert.equal(triggerInputs.length, 0)
  assert.ok(view.find({ text: /本地存在 2 处未提交改动/ }))
  assert.ok(view.find({ label: '绑定应用' }))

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
  assert.ok(
    view.find({
      text: 'registry.gz.cvte.cn/encloud_test/bytello-class-mars-server:release-new999-1225'
    })
  )
  assert.ok(view.find({ text: 'sha256:9999' }))
  assert.ok(view.find({ role: 'button', text: '任务 #7001' }))

  const copyImgBtns = view.findAll({ role: 'button', text: '复制镜像' })
  await view.press(copyImgBtns[copyImgBtns.length - 1])
  assert.equal(
    copied[copied.length - 1],
    'registry.gz.cvte.cn/encloud_test/bytello-class-mars-server:release-new999-1225'
  )
  const copyTagBtns = view.findAll({ role: 'button', text: '复制 Tag' })
  await view.press(copyTagBtns[copyTagBtns.length - 1])
  assert.equal(copied[copied.length - 1], 'release-new999-1225')

  const afterHarborBtns = view.findAll({ role: 'button', text: 'Harbor' })
  await view.press(afterHarborBtns[afterHarborBtns.length - 1])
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

test('Features 1-6 UI: runtime pill, PRO hides deploy/debug, session-built tag deploy, local-debug, routes, pipelines, SQL audit/db-change secondary confirm & DB Studio toast', async () => {
  const snap = makeMultiEnvSnapshot()
  const deployCalls: unknown[] = []
  const debugAddCalls: unknown[] = []
  const debugDisableCalls: unknown[] = []
  const auditCalls: unknown[] = []
  const dbChangeCalls: unknown[] = []
  const dbStudioCalls: unknown[] = []
  let statusCheckCalled = false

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
      'hub.triggerBuild': () => ({
        ok: true,
        task: {
          taskId: 4001,
          templateId: 11951,
          appId: 'mars-test',
          branch: 'feature/v2.8.5',
          state: 50,
          stateDesc: '成功',
          phase: 'succeeded' as const,
          terminal: true,
          triggerTime: 1700000000000,
          caller: 'dev',
          image: {
            imageRepo: 'bytello-class-mars-server',
            imageName: 'bytello-class-mars-server',
            imageTag: 'fresh-session-tag-999',
            imageDigest: 'sha256:abc',
            fullImageRef:
              'registry.gz.cvte.cn/bytello-class-mars-server/bytello-class-mars-server:fresh-session-tag-999'
          },
          error: null,
          taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951&taskId=4001',
          artifactUrl: HARBOR_PROJECTS_URL
        },
        message: '已触发构建 #4001'
      }),
      'hub.getAppRuntime': ({ appId, clusterId }) => ({
        ok: true,
        runtime: {
          appId,
          clusterId,
          versions: [
            {
              appVersionId: 'ver-23',
              versionNum: 23,
              versionName: 'v23',
              scenario: 'RELEASE',
              trafficState: 'ENABLE',
              trafficWeight: 100,
              replicaNum: 2,
              readyReplicaNum: 2,
              availableReplicas: 2,
              unavailableReplicas: 0,
              currentReplicaNum: 2,
              imageName: 'bytello-class-mars-server',
              imageTag: 'old-running-tag-123'
            }
          ],
          primaryVersion: {
            appVersionId: 'ver-23',
            versionNum: 23,
            versionName: 'v23',
            scenario: 'RELEASE',
            trafficState: 'ENABLE',
            trafficWeight: 100,
            replicaNum: 2,
            readyReplicaNum: 2,
            availableReplicas: 2,
            unavailableReplicas: 0,
            currentReplicaNum: 2,
            imageName: 'bytello-class-mars-server',
            imageTag: 'old-running-tag-123'
          },
          pods: [],
          totalRestarts: 2,
          unreadyPods: 0,
          images: [{ tag: 'old-running-tag-123', buildTime: 1700000000000 }],
          fetchedAt: 1700000000000,
          fromCache: false,
          error: null
        }
      }),
      'hub.deployApp': (input) => {
        deployCalls.push(input)
        return { ok: true, message: `已提交部署 ${input.imageTag}` }
      },
      'hub.getLocalDebugConfig': () => ({
        ok: true,
        rules: [{ matchExpression: 'http_x_debug==old', localIp: '10.0.0.2:8080', enabled: true }],
        suggestedLocalIp: '10.20.30.40'
      }),
      'hub.addLocalDebugConfig': (input) => {
        debugAddCalls.push(input)
        return {
          ok: true,
          rules: [
            { matchExpression: 'http_x_debug==old', localIp: '10.0.0.2:8080', enabled: true },
            { matchExpression: input.matchExpression, localIp: input.localAddr, enabled: true }
          ],
          message: `已启用联调规则 ${input.matchExpression}`
        }
      },
      'hub.disableLocalDebugConfig': (input) => {
        debugDisableCalls.push(input)
        return {
          ok: true,
          rules: [{ matchExpression: input.matchExpression, localIp: '10.0.0.2:8080', enabled: false }],
          message: `已停用联调规则 ${input.matchExpression}`
        }
      },
      'hub.getAppRoutes': ({ appId, clusterId }) => ({
        ok: true,
        routes: {
          appId,
          clusterId,
          l5: [
            {
              hostName: 'bloom.test.bytello.com',
              requestPath: '/api',
              ssl: false,
              matchMode: 'prefix',
              ingressClass: 'apisix',
              containerPort: 8080,
              url: 'http://bloom.test.bytello.com/api'
            }
          ],
          l4: [
            {
              protocol: 'TCP',
              host: 'tcp.test.bytello.com',
              lbPort: 9000,
              containerPort: 8080,
              ingressClass: 'l4',
              endpoint: 'TCP tcp.test.bytello.com:9000 → :8080'
            }
          ],
          fetchedAt: 1700000000000,
          fromCache: false,
          error: null
        }
      }),
      'hub.getImagePushParameter': () => ({
        ok: true,
        parameter: {
          appId: 'mars-test',
          imageName: 'bytello-class-mars-server',
          remoteRepo: 'bytello-class-mars-server',
          lastParamFound: true
        },
        sourceAppUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=mars-test',
        targetClusters: [
          {
            clusterId: 977,
            clusterName: 'azure德国新集群',
            isPro: true,
            sameService: true,
            envLabels: ['eur', 'eurInner']
          }
        ]
      }),
      'hub.auditDatabaseSql': (input) => {
        auditCalls.push(input)
        return {
          ok: true,
          passed: true,
          summary: 'SQL 预审通过',
          warnings: [],
          details: ['模板: DATABASE_CHANGE']
        }
      },
      'hub.startDatabaseChange': (input) => {
        dbChangeCalls.push(input)
        return {
          ok: true,
          outcome: 'started_unconfirmed' as const,
          psdcloudId: 50,
          pipelineId: 9912,
          pipelineState: 'RUNNING',
          templateCode: 'DATABASE_CHANGE',
          pipelineUrl: 'http://ccloud.gz.cvte.cn/coop/pipeline/detail/9912',
          currentSeq: 1,
          warning: '状态待确认，切勿重复发起',
          message: '变更流水线 #9912 已发起（状态待确认，请勿重试）'
        }
      },
      'hub.getPipelineSummary': () => {
        statusCheckCalled = true
        return {
          ok: true,
          item: {
            psdcloudId: 50,
            pipelineId: 9912,
            name: '数据库变更-4156',
            teamId: 't-inner',
            teamName: 'EN-CLOUD',
            templateName: '数据库变更',
            templateCode: 'DATABASE_CHANGE',
            state: 'RUNNING',
            currentSeq: 1,
            currentNode: { title: 'DBA审批', state: 'RUNNING', processorName: 'dba', nodeId: 88 },
            updateTime: '2026-12-25T10:00:00',
            pipelineUrl: 'http://ccloud.gz.cvte.cn/coop/pipeline/detail/9912',
            source: 'db-change' as const
          }
        }
      },
      'hub.openInDbStudio': (input) => {
        dbStudioCalls.push(input)
        return { ok: true, message: `已在 DB Studio 打开 ${input.database}` }
      }
    }
  })

  view = await mount(panelModule, { host })

  // Feature 1: Runtime health pill renders Ready + restart warning + running tag; non-PRO shows 部署, 推镜像 & 联调
  assert.ok(view.find({ text: '2/2 Ready' }))
  assert.ok(view.find({ text: '重启 2' }))
  assert.ok(view.find({ text: 'old-running-tag-123' }))
  assert.ok(view.findAll({ role: 'button', text: '部署' }).length >= 1)
  assert.ok(view.findAll({ role: 'button', text: '推镜像' }).length >= 1)
  assert.ok(view.find({ role: 'button', text: '联调' }))

  // Pipelines overview section MUST NOT exist in sidebar!
  assert.equal(view.find({ text: /^流水线/ }), null, 'Sidebar Pipelines overview must be removed')

  // Trigger a build in Build Templates -> freshly built tag is pre-selected in Deploy drawer!
  await view.press({ role: 'button', text: '一键构建' })
  await view.press({ role: 'button', text: '确认构建' })
  const deployBtns = view.findAll({ role: 'button', text: '部署' })
  await view.press(deployBtns[0])
  await view.press({ role: 'button', text: '确认部署' })
  assert.equal(deployCalls.length, 1)
  assert.equal((deployCalls[0] as { imageTag: string }).imageTag, 'fresh-session-tag-999')
  await view.press({ role: 'button', text: '停止轮询' })

  // Feature 2: Local debug drawer pre-fills LAN IPv4, disables existing rule, and saves new rule
  await view.press({ role: 'button', text: '联调' })
  assert.ok(view.find({ text: 'http_x_debug==old' }))
  await view.press({ role: 'button', text: '停用' })
  assert.equal(debugDisableCalls.length, 1)
  await view.type({ label: '匹配表达式' }, 'http_x_debug==newuser', { replace: true })
  await view.press({ role: 'button', text: '保存并启用' })
  assert.equal(debugAddCalls.length, 1)
  assert.equal((debugAddCalls[0] as { localAddr: string }).localAddr, '10.20.30.40:8080')

  // Feature 3: Expand 域名 / 路由 -> displays L5 + L4 routes
  await view.toggle({ text: /域名 \/ 路由/ })
  assert.ok(view.find({ text: 'bloom.test.bytello.com/api' }))
  assert.ok(view.find({ text: 'TCP tcp.test.bytello.com:9000 → :8080' }))

  // Feature 6: DB Studio handoff button + toast
  await view.press({ role: 'button', text: 'DB Studio' })
  assert.equal(dbStudioCalls.length, 1)
  assert.ok(view.find({ text: '已在 DB Studio 打开 class_pro_server_test' }))

  // Feature 5: DB Change drawer (retained after removing pipelines overview!)
  await view.press({ role: 'button', text: '库变更' })
  await view.type({ label: '变更 SQL' }, 'CREATE INDEX idx_bad ON t_demo(a);', { replace: true })
  assert.ok(view.find({ text: /ALTER TABLE \.\.\. ADD INDEX/ }))
  await view.type({ label: '变更 SQL' }, 'ALTER TABLE t_demo ADD INDEX idx_ok (a);', { replace: true })
  await view.press({ role: 'button', text: 'SQL 预审' })
  assert.equal(auditCalls.length, 1)
  assert.ok(view.find({ text: /模板: DATABASE_CHANGE/ }))
  await view.press({ role: 'button', text: '发起变更流水线' })
  assert.equal(dbChangeCalls.length, 0, 'Must require explicit secondary confirmation before calling worker')
  assert.ok(view.find({ text: /二次确认：发起数据库变更流水线/ }))
  await view.press({ role: 'button', text: '确认发起变更' })
  assert.equal(dbChangeCalls.length, 1)
  assert.equal((dbChangeCalls[0] as { confirmed: boolean }).confirmed, true)
  await view.press({ role: 'button', text: '查流水线状态' })
  assert.equal(statusCheckCalled, true)
  assert.ok(view.find({ text: /DBA审批/ }))

  // PRO Hard Guard in UI: switching to PRO · eur MUST hide 部署, 推镜像 and 联调 on the app card!
  await view.press({ role: 'button', text: 'PRO · eur' })
  assert.equal(view.find({ role: 'button', text: '联调' }), null)
  // App card row has 0 部署/推镜像 buttons (only build template artifact strip has its own bound non-PRO buttons)
  assert.equal(view.findAll({ role: 'button', text: '推镜像' }).length, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('DB Studio handoff failure surfaces inline error under DB row and dev pill renders green Box border/background', async () => {
  const devApp: CCloudApp = {
    appId: 'app-dev-inline',
    appName: 'encloud-courseware-bank-api_test',
    clusterId: 50,
    clusterName: '内网集群',
    teamId: 't-inner',
    teamName: 'EN-CLOUD',
    projectId: 'p-1',
    projectName: 'EN-cloud-cbank',
    envName: 'dev',
    envType: 'dev',
    displayName: 'dev',
    envCategory: 'test',
    appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=app-dev-inline',
    databases: [
      {
        engine: 'MySQL',
        name: 'resource_library',
        identity: 'resource_library',
        host: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com',
        port: 3472,
        clusterId: 50,
        instanceId: 33624,
        resourceId: 3142,
        source: 'config'
      }
    ]
  }
  const fatApp: CCloudApp = {
    ...devApp,
    appId: 'app-fat-inline',
    envName: 'fat',
    envType: 'fat',
    displayName: 'fat',
    appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=app-fat-inline'
  }
  const snap: ProjectSnapshot = {
    project: {
      id: 'proj-cbank',
      name: 'encloud-cbank',
      path: '/tmp/encloud-cbank',
      projectId: 'proj-cbank',
      workspaceIds: ['ws-cbank'],
      branch: 'main'
    },
    mode: 'auto',
    focusedWorkspaceId: 'ws-cbank',
    focusedBranch: 'main',
    git: null,
    ccloudStatus: 'ok',
    ccloudError: null,
    apps: [devApp, fatApp],
    buildTemplates: [],
    details: {
      '50:app-dev-inline': {
        appId: 'app-dev-inline',
        clusterId: 50,
        namespace: 'default',
        clusterName: '内网集群',
        appType: 'Java',
        apolloAppId: 'en-cbank-server',
        apolloSource: 'local',
        apolloUrl: 'http://apollo.gz.cvte.cn/config.html?#/appid=en-cbank-server',
        logSystemUrl: 'http://log.gz.cvte.cn/app-dev',
        apmUrl: 'http://apm.gz.cvte.cn/app-dev',
        containerMonitorUrl: null,
        grafanaContainerMonitorUrl: null,
        nginxAccessLogUrl: null,
        databases: devApp.databases,
        fetchedAt: 1700000000000,
        fromCache: false,
        error: null
      }
    },
    templateDetails: {},
    loadedAt: 1700000000000
  }

  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [snap.project!],
        focusedWorkspaceId: 'ws-cbank',
        focusedBranch: 'main',
        cliStatus: readyEnv
      },
      'hub.loadProject': snap,
      'hub.loadAppDetails': {
        projectPath: snap.project!.path,
        requestToken: 't',
        cancelled: false,
        details: snap.details,
        cliStatus: readyEnv
      },
      'hub.loadBuildTemplates': {
        projectPath: snap.project!.path,
        requestToken: 't',
        cancelled: false,
        templateDetails: {},
        cliStatus: readyEnv
      },
      'hub.getAppRuntime': { ok: true, runtime: null },
      'hub.openInDbStudio': {
        ok: false,
        message: '当前 Orca 宿主不支持 editor.open，无法自动跳转到 DB Studio'
      }
    }
  })

  view = await mount(panelModule, { host })

  // Verify dev pill uses green (success) Box frame when active
  const devBtn = view.find({ role: 'button', text: 'dev' })
  assert.ok(devBtn)
  assert.equal(devBtn.props.tone, 'success')
  assert.equal(devBtn.props.variant, 'ghost')

  // Clicking DB Studio when worker returns ok:false displays error inline under DB row AND in notice
  await view.press({ role: 'button', text: 'DB Studio' })
  const matches = view.findAll({
    text: '当前 Orca 宿主不支持 editor.open，无法自动跳转到 DB Studio'
  })
  assert.ok(matches.length >= 2, 'Error must appear both in top Callout notice and inline under DB row')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('Push-image UI: lastParamFound=false blocks with CCloud jump link, standalone/non-image hides 推镜像, and image:null push succeeds cleanly', async () => {
  const snap = makeMultiEnvSnapshot()
  // Add a standalone NPM build template with no-image notice to verify boundary (NO 推镜像 button!)
  snap.buildTemplates.push({
    templateId: 14999,
    name: 'standalone-sdk-npm',
    teamId: 't-inner',
    teamName: 'EN-CLOUD',
    buildName: 'NpmJsBuild',
    taskCode: 'BUILD_NPM_JS_IMAGE',
    branch: 'release',
    imageRepo: null,
    imageName: null,
    gitlabUrl: null,
    templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/14999',
    buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14999',
    artifactUrl: 'https://artifactory.gz.cvte.cn/',
    artifactKind: 'npm',
    artifactLabel: 'Artifactory',
    matchedAppId: null,
    matchedAppName: null,
    matchedAppUrl: null,
    source: 'config'
  })
  snap.localLatestBuilds = {
    '14999': {
      taskId: 88100,
      templateId: 14999,
      appId: null,
      branch: 'release',
      state: 50,
      stateDesc: '成功',
      phase: 'succeeded',
      terminal: true,
      triggerTime: 1700000000000,
      caller: 'dev',
      image: null,
      logArtifacts: {
        downloadUrl: null,
        apkList: [],
        publishUrls: [],
        noImageNotice: '无镜像构建已完成，产物由构建脚本发布，可查看构建日志'
      },
      error: null,
      taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14999&taskId=88100',
      artifactUrl: 'https://artifactory.gz.cvte.cn/'
    }
  }

  let paramFound = false
  const pushCalls: unknown[] = []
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
      'hub.getAppRuntime': {
        ok: true,
        runtime: {
          appId: 'mars-test',
          clusterId: 50,
          versions: [],
          primaryVersion: null,
          pods: [],
          totalRestarts: 0,
          unreadyPods: 0,
          images: [{ tag: 'release-a1b2c3-1225', buildTime: 1700000000000 }],
          fetchedAt: 1700000000000,
          fromCache: true,
          error: null
        }
      },
      'hub.getImagePushParameter': () => ({
        ok: true,
        parameter: paramFound
          ? {
              appId: 'mars-test',
              imageName: 'bytello-class-mars-server',
              remoteRepo: 'bytello-class-mars-server',
              lastParamFound: true
            }
          : {
              appId: 'mars-test',
              imageName: null,
              remoteRepo: null,
              lastParamFound: false
            },
        sourceAppUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=mars-test',
        targetClusters: [
          {
            clusterId: 977,
            clusterName: 'azure德国新集群',
            isPro: true,
            sameService: true,
            envLabels: ['eur', 'eurInner']
          }
        ]
      }),
      'hub.pushAppImage': (input) => {
        pushCalls.push(input)
        return {
          ok: true,
          message: '已发起镜像推送 #91001',
          task: {
            taskId: 91001,
            kind: 'push-image' as const,
            templateId: null,
            appId: 'mars-test',
            branch: null,
            state: 50,
            stateDesc: '成功',
            phase: 'succeeded' as const,
            terminal: true,
            triggerTime: 1700000000000,
            caller: 'dev',
            image: null,
            pushMeta: {
              sourceAppId: 'mars-test',
              sourceAppName: 'demo-service-test',
              remoteRepo: 'bytello-class-mars-server',
              imageName: 'bytello-class-mars-server',
              imageTag: input.imageTag,
              dstClusterId: 977,
              dstClusterName: 'azure德国新集群'
            },
            error: null,
            taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?taskId=91001',
            artifactUrl: null
          }
        }
      }
    }
  })

  view = await mount(panelModule, { host })

  // Standalone NPM template displays no-image notice + Artifactory, and adds 0 extra 推镜像 buttons
  assert.ok(view.find({ text: '无镜像构建已完成，产物由构建脚本发布，可查看构建日志' }))
  assert.ok(view.findAll({ role: 'button', text: 'Artifactory' }).length >= 1)
  // Exactly 2 推镜像 buttons: Entry 1 on non-PRO app card + Entry 2 on Docker template 11951 (NOT on NPM 14999!)
  const pushBtns = view.findAll({ role: 'button', text: '推镜像' })
  assert.equal(pushBtns.length, 2)

  // Case A: lastParamFound=false -> hard-blocked with explicit CCloud console jump link
  await view.press(pushBtns[0])
  assert.ok(view.find({ text: /lastParamFound=false/ }))
  assert.ok(view.find({ role: 'button', text: '前往鲸云配置' }))
  assert.equal(view.find({ role: 'button', text: '下一步：确认推送' }), null)
  assert.equal(pushCalls.length, 0)

  // Close drawer, enable lastParamFound=true, and test Entry 2 (from Docker artifact strip) + secondary confirm + image:null success banner!
  await view.press({ label: '关闭推镜像抽屉' })
  paramFound = true
  const pushBtns2 = view.findAll({ role: 'button', text: '推镜像' })
  await view.press(pushBtns2[1])
  assert.ok(view.find({ text: /目标仓库: bytello-class-mars-server\/bytello-class-mars-server/ }))
  await view.press({ role: 'button', text: '下一步：确认推送' })
  assert.equal(pushCalls.length, 0, 'Must require secondary confirmation before calling pushAppImage')
  assert.ok(view.find({ text: /二次确认：跨集群推送 Docker 镜像/ }))
  await view.press({ role: 'button', text: '确认推送镜像' })
  assert.equal(pushCalls.length, 1)
  assert.ok(
    view.find({
      text: '已推送 bytello-class-mars-server/bytello-class-mars-server:release-a1b2c3-1225 → azure德国新集群 (#977)'
    })
  )

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

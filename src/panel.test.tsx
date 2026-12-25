// Components panel UI, app-grouped bar, multi-PRO environment differentiation,
// DB FastQuery open/copy, onboarding, filter, security & workspace debounce tests.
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
            host: 'mysql8-3.ot1.gz.paas.cvtecs.com',
            clusterId: 50,
            instanceId: 51150,
            resourceId: 4156,
            fastQueryUrl:
              'http://ccloud.gz.cvte.cn/coop/fast-query?clusterId=50&teamId=t-inner&resourceType=MySQL&instanceId=51150&identity=class_pro_server_test',
            consoleUrl:
              'http://ccloud.gz.cvte.cn/coop/fast-query?clusterId=50&teamId=t-inner&resourceType=MySQL&instanceId=51150&identity=class_pro_server_test',
            linkKind: 'fast-query',
            exactDeepLink: true,
            source: 'config'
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
            host: 'mysql8-3.ot1.gz.paas.cvtecs.com',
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
    loadedAt: 1700000000000
  }
}

test('groups deployments into one app bar with distinct PRO env pills, DB FastQuery open/copy, and no duplicate project title', async () => {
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
      'hub.copyText': ({ text }) => {
        copied.push(text)
        return { ok: true }
      }
    }
  })

  view = await mount(panelModule, { host })

  // Header shows branch chip cleanly without a duplicate project-name line or healthy green CLI badge
  assert.ok(view.find({ text: 'feature/v2.8.5' }))
  assert.equal(view.find({ text: 'bytello-mars-server' }), null)
  assert.equal(view.find({ text: /CLI v2\.2\.1/ }), null)

  // Shared Apollo ID is hoisted ONCE to the top repo card (not repeated on every app card)
  assert.ok(view.find({ text: 'Apollo · class-pro-server' }))
  assert.equal(view.find({ text: 'Apollo: class-pro-server' }), null)

  // All 4 deployments (`demo-service-test` + `demo-service` x 3) live in ONE logical app card `demo-service`
  assert.ok(view.find({ text: 'demo-service' }))
  assert.ok(view.find({ role: 'button', text: 'test' }))
  assert.ok(view.find({ role: 'button', text: 'PRO · eur' }))
  assert.ok(view.find({ role: 'button', text: 'PRO · eurInner' }))
  assert.ok(view.find({ role: 'button', text: 'PRO · usa' }))

  // Switch active environment pill to PRO · eur -> displays clean cluster/team subtitle (NO raw hash ns!) and MySQL DB
  await view.press({ role: 'button', text: 'PRO · eur' })
  assert.ok(view.find({ text: /Azure德国新集群 \(977\) · EN-Web/ }))
  assert.equal(view.find({ text: /ns:/ }), null)
  assert.equal(view.find({ text: /65ce938b/ }), null)
  assert.ok(view.find({ text: 'class_pro_server_eur' }))

  // Open FastQuery URL and copy FastQuery URL
  await view.press({ role: 'button', text: '快捷查询' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [
    {
      url: 'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur'
    }
  ])
  await view.press({ label: '复制 class_pro_server_eur 快捷查询链接' })
  assert.equal(
    copied[0],
    'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur'
  )

  // Expand secondary caches -> Redis shows honest 资源管理 button (NOT 快捷查询) pointing to /product/resource-manage?tid=...
  await view.toggle({ text: /更多数据库 \/ 缓存 \(1\)/ })
  await view.press({ role: 'button', text: '资源管理' })
  assert.deepEqual(host.callsOf('shell.openExternal')[1], {
    url: 'http://ccloud.cvte.com/product/resource-manage?tid=t-pro'
  })

  // Switch to PRO · eurInner -> clean subtitle without raw hash ns & no broken DB links
  await view.press({ role: 'button', text: 'PRO · eurInner' })
  assert.ok(view.find({ text: /Azure德国新集群 \(977\) · EN-Web · inner/ }))
  assert.equal(view.find({ text: /ns:/ }), null)
  assert.equal(view.find({ role: 'button', text: '快捷查询' }), null)

  // Open GitLab MR button
  await view.press({ role: 'button', text: 'MR' })
  assert.deepEqual(host.callsOf('shell.openExternal')[2], {
    url: 'https://gitlab.gz.cvte.cn/t/bytello-mars-server/-/merge_requests'
  })

  // Filter to prod only -> `test` pill disappears, PRO pills remain
  await view.press({ role: 'button', text: '正式 (3)' })
  assert.equal(view.find({ role: 'button', text: 'test' }), null)
  assert.ok(view.find({ role: 'button', text: 'PRO · usa' }))

  // Search by DB name narrows to matching environment
  await view.press({ role: 'button', text: '全部 (4)' })
  await view.type({ label: '筛选应用' }, 'class_pro_server_eur')
  assert.ok(view.find({ text: 'class_pro_server_eur' }))
  assert.equal(view.find({ role: 'button', text: 'PRO · usa' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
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

test('deduplicates workspace.changed by workspaceId|branch and debounces rapid switches', async () => {
  let loadCalls = 0
  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projMars],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': (input) => {
        loadCalls++
        return {
          ...makeMultiEnvSnapshot(),
          focusedWorkspaceId: input.workspaceId ?? 'ws-mars',
          focusedBranch: input.branch ?? 'feature/v2.8.5'
        }
      },
      'hub.loadAppDetails': {
        projectPath: projMars.path,
        requestToken: 't',
        cancelled: false,
        details: makeMultiEnvSnapshot().details,
        cliStatus: readyEnv
      }
    }
  })

  view = await mount(panelModule, { host })
  const initialLoads = loadCalls

  await view.emit('workspace.changed', {
    context: { workspaceId: 'ws-mars', branch: 'feature/v2.8.5', displayName: 'mars', terminals: [] }
  })
  await view.emit('workspace.changed', {
    context: {
      workspaceId: 'ws-mars',
      branch: 'feature/v2.8.5',
      displayName: 'mars',
      terminals: [{ id: 't1', title: 'bash' }]
    }
  })
  await new Promise((r) => setTimeout(r, 130))
  await view.settled()
  assert.equal(loadCalls, initialLoads)

  await view.emit('workspace.changed', {
    context: { workspaceId: 'ws-a', branch: 'feat/a', displayName: 'a', terminals: [] }
  })
  await view.emit('workspace.changed', {
    context: { workspaceId: 'ws-b', branch: 'feat/b', displayName: 'b', terminals: [] }
  })
  await view.emit('workspace.changed', {
    context: { workspaceId: 'ws-c', branch: 'feat/c', displayName: 'c', terminals: [] }
  })
  await new Promise((r) => setTimeout(r, 140))
  await view.settled()
  assert.equal(loadCalls, initialLoads + 1)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('shows missing .ccloud.yml & missing SCP SSH remote guide and triggers manual init on press', async () => {
  const copied: string[] = []
  let initCalled = false
  const cwProject: ProjectOption = {
    id: 'p-cw',
    name: 'encloud-courseware',
    path: '/repos/encloud-courseware',
    projectId: 'p-cw',
    workspaceIds: ['ws-cw'],
    branch: 'release'
  }
  const missingSnap: ProjectSnapshot = {
    project: cwProject,
    mode: 'auto',
    focusedWorkspaceId: 'ws-cw',
    focusedBranch: 'release',
    git: {
      repoName: 'encloud-courseware',
      branch: 'release',
      primaryRemoteName: 'origin',
      primaryRemoteUrl: 'https://gitlab.gz.cvte.cn/t/encloud-courseware.git',
      webUrl: 'https://gitlab.gz.cvte.cn/t/encloud-courseware',
      mergeRequestsUrl: 'https://gitlab.gz.cvte.cn/t/encloud-courseware/-/merge_requests',
      pipelinesUrl: 'https://gitlab.gz.cvte.cn/t/encloud-courseware/-/pipelines',
      host: 'gitlab.gz.cvte.cn',
      repoPath: 't/encloud-courseware',
      hasStandardScpSshRemote: false,
      suggestedSshRemoteCommand:
        'git remote add ccloud git@gitlab.gz.cvte.cn:t/encloud-courseware.git',
      remotes: [{ name: 'origin', url: 'https://gitlab.gz.cvte.cn/t/encloud-courseware.git' }]
    },
    ccloudStatus: 'missing',
    ccloudError: null,
    apps: [],
    details: {},
    loadedAt: 1700000000000
  }

  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [cwProject],
        focusedWorkspaceId: 'ws-cw',
        focusedBranch: 'release',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': missingSnap,
      'hub.copyText': ({ text }) => {
        copied.push(text)
        return { ok: true }
      },
      'hub.initCcloudConfig': ({ projectPath }) => {
        initCalled = projectPath === cwProject.path
        return {
          ok: true,
          message: '已初始化 .ccloud.yml',
          snapshot: {
            ...missingSnap,
            ccloudStatus: 'ok',
            apps: [
              {
                appId: 'cw-dev',
                appName: 'courseware-api',
                clusterId: 50,
                clusterName: '内网集群',
                teamId: null,
                teamName: 'EN-CLOUD',
                projectId: null,
                projectName: 'EN-CW',
                envName: 'dev',
                envType: 'dev',
                displayName: 'dev',
                envCategory: 'test',
                appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=cw-dev',
                databases: []
              }
            ]
          }
        }
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: '当前项目缺少 .ccloud.yml' }))
  assert.ok(view.find({ text: /缺少标准 SCP 风格 SSH remote/ }))
  assert.equal(initCalled, false)

  await view.press({ role: 'button', text: '复制添加 remote 命令' })
  assert.deepEqual(copied, [
    'git remote add ccloud git@gitlab.gz.cvte.cn:t/encloud-courseware.git'
  ])

  await view.press({ role: 'button', text: '初始化 .ccloud.yml' })
  assert.equal(initCalled, true)
  assert.ok(view.find({ text: 'courseware-api' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('auto-follows worker hub.workspaceChanged and resumes Auto mode on genuine Orca workspace switch', async () => {
  const projCbank: ProjectOption = {
    id: 'p-cbank',
    name: 'encloud-cbank',
    path: '/repos/encloud-cbank',
    projectId: 'p-cbank',
    workspaceIds: ['ws-cbank'],
    branch: 'release'
  }
  const loadInputs: Array<{ mode: string; path?: string; workspaceId?: string | null }> = []
  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projMars, projCbank],
        focusedWorkspaceId: 'ws-mars',
        focusedBranch: 'feature/v2.8.5',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': (input) => {
        loadInputs.push({ mode: input.mode, path: input.path, workspaceId: input.workspaceId })
        if (input.mode === 'manual' && input.path === projCbank.path) {
          return {
            ...makeMultiEnvSnapshot(),
            project: projCbank,
            mode: 'manual',
            focusedWorkspaceId: 'ws-mars',
            focusedBranch: 'release'
          }
        }
        if (input.workspaceId === 'ws-cbank') {
          return {
            ...makeMultiEnvSnapshot(),
            project: projCbank,
            mode: 'auto',
            focusedWorkspaceId: 'ws-cbank',
            focusedBranch: 'release'
          }
        }
        return makeMultiEnvSnapshot()
      },
      'hub.loadAppDetails': {
        projectPath: projMars.path,
        requestToken: 't',
        cancelled: false,
        details: makeMultiEnvSnapshot().details,
        cliStatus: readyEnv
      }
    }
  })

  view = await mount(panelModule, { host })

  // User manually peeks at encloud-cbank via project dropdown
  await view.select({ label: '选择项目' }, projCbank.path)
  assert.equal(loadInputs[loadInputs.length - 1]?.mode, 'manual')

  // Terminal open/close in the SAME workspace (ws-mars) must NOT override manual peek
  await view.emit('workspace.changed', {
    context: {
      workspaceId: 'ws-mars',
      branch: 'feature/v2.8.5',
      displayName: 'mars',
      terminals: [{ id: 't2', title: 'zsh' }]
    }
  })
  await new Promise((r) => setTimeout(r, 130))
  await view.settled()
  assert.equal(loadInputs[loadInputs.length - 1]?.mode, 'manual')

  // Switching to a DIFFERENT workspace via worker broadcast (`hub.workspaceChanged`) snaps back to Auto
  await view.post('hub.workspaceChanged', {
    workspaceId: 'ws-cbank',
    branch: 'release',
    displayName: 'encloud-cbank'
  })
  await new Promise((r) => setTimeout(r, 130))
  await view.settled()
  const last = loadInputs[loadInputs.length - 1]
  assert.equal(last?.mode, 'auto')
  assert.equal(last?.workspaceId, 'ws-cbank')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('applies exact environment color scheme: dev=green(success), test/fat/uat=red(danger), pro=blue(accent)', async () => {
  // Unit assertions on getEnvTone
  assert.equal(
    panelModule.getEnvTone({ envCategory: 'test', envType: 'dev', envName: 'dev', displayName: 'dev' }),
    'success'
  )
  assert.equal(
    panelModule.getEnvTone({ envCategory: 'test', envType: 'dev', envName: 'dev1', displayName: 'dev1' }),
    'success'
  )
  assert.equal(
    panelModule.getEnvTone({ envCategory: 'test', envType: 'fat', envName: 'fat', displayName: 'fat' }),
    'danger'
  )
  assert.equal(
    panelModule.getEnvTone({ envCategory: 'test', envType: 'fat', envName: 'fatone', displayName: 'FATONE' }),
    'danger'
  )
  assert.equal(
    panelModule.getEnvTone({ envCategory: 'test', envType: 'fat', envName: 'test1', displayName: 'test1' }),
    'danger'
  )
  assert.equal(
    panelModule.getEnvTone({ envCategory: 'test', envType: 'uat', envName: 'uat', displayName: 'uat' }),
    'danger'
  )
  assert.equal(
    panelModule.getEnvTone({ envCategory: 'prod', envType: 'pro', envName: 'pro', displayName: 'pro' }),
    'accent'
  )
  assert.equal(
    panelModule.getEnvTone({ envCategory: 'prod', envType: 'pro', envName: 'eur', displayName: 'eur' }),
    'accent'
  )

  const snap: ProjectSnapshot = {
    ...makeMultiEnvSnapshot(),
    apps: [
      {
        appId: 'env-dev',
        appName: 'demo-svc-test',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 't1',
        teamName: 'EN-CLOUD',
        projectId: 'p1',
        projectName: 'demo',
        envName: 'dev',
        envType: 'dev',
        displayName: 'dev',
        envCategory: 'test',
        appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=env-dev',
        databases: []
      },
      {
        appId: 'env-fat',
        appName: 'demo-svc-test',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 't1',
        teamName: 'EN-CLOUD',
        projectId: 'p1',
        projectName: 'demo',
        envName: 'fat',
        envType: 'fat',
        displayName: 'fat',
        envCategory: 'test',
        appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=env-fat',
        databases: []
      },
      {
        appId: 'env-pro',
        appName: 'demo-svc',
        clusterId: 101,
        clusterName: '阿里云新集群',
        teamId: 't2',
        teamName: 'EN-Web',
        projectId: 'p2',
        projectName: 'demo',
        envName: 'pro',
        envType: 'pro',
        displayName: 'pro',
        envCategory: 'prod',
        appUrl: 'http://ccloud.cvte.com/project/apps?appid=env-pro',
        databases: []
      }
    ],
    details: {}
  }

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
        details: {},
        cliStatus: readyEnv
      }
    }
  })

  view = await mount(panelModule, { host })

  const findAccentBarBg = (): string | null => {
    const stack: unknown[] = [view!.tree()]
    while (stack.length > 0) {
      const node = stack.pop() as { type?: string; props?: Record<string, unknown>; children?: unknown[] } | null
      if (!node || typeof node !== 'object') continue
      if (node.type === 'Box' && node.props?.width === 3) {
        return String(node.props.background ?? '')
      }
      if (Array.isArray(node.children)) stack.push(...node.children)
    }
    return null
  }

  // Env pills carry exact tones: dev=success, fat=danger, PRO=accent
  assert.equal(view.find({ role: 'button', text: 'dev' })?.props.tone, 'success')
  assert.equal(view.find({ role: 'button', text: 'fat' })?.props.tone, 'danger')
  assert.equal(view.find({ role: 'button', text: 'PRO' })?.props.tone, 'accent')

  // Default active env is `dev` -> green left bar & green console button
  assert.equal(findAccentBarBg(), 'success')
  assert.equal(view.find({ role: 'button', text: '控制台' })?.props.tone, 'success')

  // Switch to `fat` -> red left bar & red console button
  await view.press({ role: 'button', text: 'fat' })
  assert.equal(findAccentBarBg(), 'danger')
  assert.equal(view.find({ role: 'button', text: '控制台' })?.props.tone, 'danger')

  // Switch to `PRO` -> blue left bar & blue console button
  await view.press({ role: 'button', text: 'PRO' })
  assert.equal(findAccentBarBg(), 'accent')
  assert.equal(view.find({ role: 'button', text: '控制台' })?.props.tone, 'accent')

  // Filter chips: active 正式 = accent (blue), active 测试 = danger (red)
  await view.press({ role: 'button', text: '正式 (1)' })
  assert.equal(view.find({ role: 'button', text: '正式 (1)' })?.props.tone, 'accent')
  await view.press({ role: 'button', text: '测试 (2)' })
  assert.equal(view.find({ role: 'button', text: '测试 (2)' })?.props.tone, 'danger')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

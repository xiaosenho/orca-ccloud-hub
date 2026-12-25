// Components panel UI, interaction, onboarding, filter, security & workspace debounce tests.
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

const projCbank: ProjectOption = {
  id: 'p-cbank',
  name: 'encloud-cbank',
  path: '/repos/encloud-cbank',
  projectId: 'p-cbank',
  workspaceIds: ['ws-cbank'],
  branch: 'release'
}

const readyEnv: CliEnvironmentStatus = {
  state: 'ready',
  cliPath: '/Users/dev/.local/bin/ccloud-cli',
  version: '2.2.1',
  message: null,
  checkedAt: 1700000000000
}

function makeReadySnapshot(): ProjectSnapshot {
  return {
    project: projCbank,
    mode: 'auto',
    focusedWorkspaceId: 'ws-cbank',
    focusedBranch: 'release',
    git: {
      repoName: 'encloud-cbank',
      branch: 'release',
      primaryRemoteName: 'origin',
      primaryRemoteUrl: 'https://gitlab.gz.cvte.cn/t/encloud-cbank',
      webUrl: 'https://gitlab.gz.cvte.cn/t/encloud-cbank',
      mergeRequestsUrl: 'https://gitlab.gz.cvte.cn/t/encloud-cbank/-/merge_requests',
      pipelinesUrl: 'https://gitlab.gz.cvte.cn/t/encloud-cbank/-/pipelines',
      host: 'gitlab.gz.cvte.cn',
      repoPath: 't/encloud-cbank',
      hasStandardScpSshRemote: true,
      suggestedSshRemoteCommand: null,
      remotes: []
    },
    ccloudStatus: 'ok',
    ccloudError: null,
    apps: [
      {
        appId: 'dev-1',
        appName: 'cbank-api-test',
        clusterId: 50,
        teamId: 't1',
        teamName: 'EN-CLOUD',
        projectId: 'p1',
        projectName: 'EN-cloud-cbank',
        envName: 'dev',
        envType: 'dev',
        displayName: 'dev',
        envCategory: 'test',
        appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=dev-1'
      },
      {
        appId: 'pro-1',
        appName: 'cbank-api',
        clusterId: 101,
        teamId: 't2',
        teamName: 'EN-Web',
        projectId: 'p2',
        projectName: 'EN-CBank',
        envName: 'pro',
        envType: 'pro',
        displayName: 'pro',
        envCategory: 'prod',
        appUrl: 'http://ccloud.cvte.com/project/apps?appid=pro-1'
      }
    ],
    details: {
      '101:pro-1': {
        appId: 'pro-1',
        clusterId: 101,
        apolloAppId: 'en-cbank-server',
        apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=en-cbank-server',
        logSystemUrl: 'https://ccloud.cvte.com/coop/log-query?cluster=101',
        apmUrl: 'http://ccloud.cvte.com/cloud/api/v1/redirect/apm',
        containerMonitorUrl: 'http://ccloud.cvte.com/cloud/api/v1/redirect/app-monitor',
        grafanaContainerMonitorUrl: null,
        nginxAccessLogUrl: null,
        fetchedAt: 1700000000000,
        fromCache: true,
        error: null
      }
    },
    loadedAt: 1700000000000
  }
}

test('renders GitLab card, test/prod groups, env filter, keyword filter, and opens external URLs safely', async () => {
  const snap = makeReadySnapshot()
  const copied: string[] = []
  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projCbank],
        focusedWorkspaceId: 'ws-cbank',
        focusedBranch: 'release',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': snap,
      'hub.loadAppDetails': {
        projectPath: projCbank.path,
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

  assert.ok(view.find({ text: 'encloud-cbank' }))
  assert.ok(view.find({ text: '测试环境' }))
  assert.ok(view.find({ text: '正式环境 (PRO)' }))
  assert.ok(view.find({ text: 'Apollo: en-cbank-server' }))

  // Open GitLab Merge Requests via shell.openExternal
  await view.press({ role: 'button', text: 'Merge Requests' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [
    { url: 'https://gitlab.gz.cvte.cn/t/encloud-cbank/-/merge_requests' }
  ])

  // Filter to prod only -> test heading disappears
  await view.press({ role: 'button', text: '正式 (1)' })
  assert.equal(view.find({ text: '测试环境' }), null)
  assert.ok(view.find({ text: '正式环境 (PRO)' }))

  // Open Apollo link
  await view.press({ role: 'button', text: 'Apollo' })
  assert.equal(host.callsOf('shell.openExternal').length, 2)

  // Copy GitLab repo URL
  await view.press({ label: '复制仓库链接' })
  assert.deepEqual(copied, ['https://gitlab.gz.cvte.cn/t/encloud-cbank'])

  // Filter by keyword matching Apollo ID
  await view.press({ role: 'button', text: '全部 (2)' })
  await view.type({ label: '筛选应用' }, 'en-cbank-server')
  assert.equal(view.find({ text: 'cbank-api-test' }), null)
  assert.ok(view.find({ text: 'cbank-api' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('blocks non-http(s) URLs in panel before calling shell.openExternal', async () => {
  const snap = makeReadySnapshot()
  snap.git!.webUrl = 'javascript:alert(1)'

  const host = mockHost({
    requests: {
      'hub.listProjects': {
        projects: [projCbank],
        focusedWorkspaceId: 'ws-cbank',
        focusedBranch: 'release',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': snap,
      'hub.loadAppDetails': {
        projectPath: projCbank.path,
        requestToken: 't',
        cancelled: false,
        details: snap.details,
        cliStatus: readyEnv
      }
    }
  })

  view = await mount(panelModule, { host })
  await view.press({ role: 'button', text: '仓库主页' })
  assert.equal(host.callsOf('shell.openExternal').length, 0)
  assert.ok(view.find({ text: /链接协议无效，已拦截/ }))
  assert.deepEqual(view.refusals, [])
})

test('renders non-blocking onboarding when ccloud-cli is missing or unauthenticated', async () => {
  const snap = makeReadySnapshot()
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
        projects: [projCbank],
        focusedWorkspaceId: 'ws-cbank',
        focusedBranch: 'release',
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

  // Missing CLI guidance is shown AND local GitLab + .ccloud.yml apps are still rendered!
  assert.ok(view.find({ text: /未检测到 ccloud-cli/ }))
  assert.ok(view.find({ text: 'cbank-api' }))
  await view.press({ role: 'button', text: '复制 npm 命令' })
  await view.press({ role: 'button', text: '复制 pnpm 命令' })
  assert.deepEqual(copied, [CCLOUD_CLI_NPM_CMD, CCLOUD_CLI_PNPM_CMD])

  // Re-detect transitions to unauthenticated -> shows login command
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
        projects: [projCbank],
        focusedWorkspaceId: 'ws-cbank',
        focusedBranch: 'release',
        cliStatus: readyEnv
      },
      'hub.checkEnvironment': readyEnv,
      'hub.loadProject': (input) => {
        loadCalls++
        return {
          ...makeReadySnapshot(),
          focusedWorkspaceId: input.workspaceId ?? 'ws-cbank',
          focusedBranch: input.branch ?? 'release'
        }
      },
      'hub.loadAppDetails': {
        projectPath: projCbank.path,
        requestToken: 't',
        cancelled: false,
        details: makeReadySnapshot().details,
        cliStatus: readyEnv
      }
    }
  })

  view = await mount(panelModule, { host })
  const initialLoads = loadCalls

  // Emit duplicate events for the same workspaceId|branch (e.g., terminal rename) -> 0 extra loads
  await view.emit('workspace.changed', {
    context: { workspaceId: 'ws-cbank', branch: 'release', displayName: 'cbank', terminals: [] }
  })
  await view.emit('workspace.changed', {
    context: {
      workspaceId: 'ws-cbank',
      branch: 'release',
      displayName: 'cbank',
      terminals: [{ id: 't1', title: 'bash' }]
    }
  })
  await new Promise((r) => setTimeout(r, 130))
  await view.settled()
  assert.equal(loadCalls, initialLoads)

  // Emit rapid burst of 3 different workspace switches within 20ms -> debounced to 1 load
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
                teamId: null,
                teamName: 'EN-CLOUD',
                projectId: null,
                projectName: 'EN-CW',
                envName: 'dev',
                envType: 'dev',
                displayName: 'dev',
                envCategory: 'test',
                appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=cw-dev'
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

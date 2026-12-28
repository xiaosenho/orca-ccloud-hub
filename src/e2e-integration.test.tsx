// True end-to-end integration tests wiring real `worker.ts` (mountWorker) directly to
// real `panel.tsx` (mount) via request/event bridging.
// Reproduces real-device bugs:
// 1. Stale/empty-DB cached snapshot entries (v6) self-heal test envs via pure in-memory reconciliation (0 PRO leak).
// 2. Cold cache incremental `hub.detailsUpdated` + concurrent `hub.getAppRuntime` merge without clobbering.
// 3. Single-click env pill (`FATONE` 0-instance), single-click `正式` filter switch, hidden->visible catch-up,
//    and single-click Retry recovery on transient runtime failure.
// 4. Worker-side runtime coalescing, abort-isolated `ensureEnvStatus`, and non-poisoning APM failure cache.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  afterEach,
  assert,
  mockHost,
  mount,
  mountWorker,
  test,
  type MockRequests,
  type TestPanel,
  type TestWorker
} from 'orca/testing'
import { DETAILS_STORAGE_KEY } from './cache.ts'
import type { ExecFileRunner } from './ccloud-cli.ts'
import * as panelModule from './panel.tsx'
import { activateWithDeps } from './worker.ts'

let activePanel: TestPanel | undefined
let activeWorker: TestWorker | undefined
const tempDirs: string[] = []

afterEach(async () => {
  await activePanel?.unmount()
  activePanel = undefined
  await activeWorker?.deactivate()
  activeWorker = undefined
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function createCbankLikeRepo(): Promise<string> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-e2e-'))
  tempDirs.push(tmp)
  const repoDir = path.join(tmp, 'encloud-cbank')
  await mkdir(path.join(repoDir, '.git'), { recursive: true })
  await writeFile(
    path.join(repoDir, '.git', 'config'),
    `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/encloud-cbank.git\n`
  )
  await writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await writeFile(
    path.join(repoDir, '.ccloud.yml'),
    `version: 1
apps:
  - appId: app-cbank-dev
    appName: encloud-cbank-schedule-server-test
    teamId: tid-inner
    teamName: EN-CLOUD
    projectName: EN-cloud-cbank
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-cbank-dev
  - appId: app-cbank-fat
    appName: encloud-cbank-schedule-server-test
    teamId: tid-inner
    teamName: EN-CLOUD
    projectName: EN-cloud-cbank
    clusterId: 50
    envType: fat
    envName: fat
    displayName: fat
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-cbank-fat
  - appId: app-cbank-fatone
    appName: encloud-cbank-schedule-server-test
    teamId: tid-inner
    teamName: EN-CLOUD
    projectName: EN-cloud-cbank
    clusterId: 50
    envType: fat
    envName: fatone
    displayName: FATONE
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-cbank-fatone
  - appId: app-cbank-pro
    appName: encloud-cbank-schedule-server
    teamId: tid-pro
    teamName: EN-Web
    projectName: EN-CBank
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
    appUrl: http://ccloud.cvte.com/project/apps?appid=app-cbank-pro
clusters:
  - id: 50
    name: 内网集群
  - id: 101
    name: 阿里云新集群
resources:
  MySQL:
    - resourceType: MySQL
      clusterId: 50
      instanceId: 33624
      resourceId: 3142
      name: resource_library
      identity: resource_library
      masterHost: encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com
      teamId: tid-inner
  PolarDB:
    - resourceType: PolarDB
      clusterId: 101
      instanceId: 57731
      resourceId: 4542
      name: resource_library
      identity: resource_library
      masterHost: encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com
      teamId: tid-pro
  Redis:
    - resourceType: Redis
      clusterId: 101
      instanceId: 3001
      resourceId: 3007
      name: en-cbank
      identity: en-cbank
      masterHost: codis-1.gz.cvte.cn
      teamId: tid-pro
`
  )
  return repoDir
}

const ALL_HUB_METHODS: readonly string[] = [
  'hub.listProjects',
  'hub.checkEnvironment',
  'hub.loadProject',
  'hub.loadAppDetails',
  'hub.loadBuildTemplates',
  'hub.searchBuildTemplates',
  'hub.checkGitBuildHint',
  'hub.triggerBuild',
  'hub.getBuildStatus',
  'hub.getBuildLog',
  'hub.cancelBuild',
  'hub.getImagePushParameter',
  'hub.pushAppImage',
  'hub.initCcloudConfig',
  'hub.copyText',
  'hub.getAppRuntime',
  'hub.deployApp',
  'hub.getLocalDebugConfig',
  'hub.addLocalDebugConfig',
  'hub.disableLocalDebugConfig',
  'hub.getAppRoutes',
  'hub.getPipelineSummary',
  'hub.auditDatabaseSql',
  'hub.startDatabaseChange',
  'hub.searchDatabaseChangePipelines',
  'hub.openInDbStudio'
]

async function mountRealWorkerAndPanel(options: {
  repoDir: string
  execFileRunner: ExecFileRunner
  storage?: Record<string, unknown>
  persistedPlugin?: Record<string, unknown>
  visible?: boolean
  now?: () => number
}): Promise<{ worker: TestWorker; panel: TestPanel; flushPosts: () => Promise<void> }> {
  const nowFn = options.now ?? (() => 1_798_200_000_000)
  const workerHost = mockHost({
    storage: options.storage as Record<string, never> | undefined,
    results: {
      'project.list': {
        projects: [
          {
            id: 'proj-cbank',
            name: 'encloud-cbank',
            kind: 'git',
            hostId: 'local',
            path: options.repoDir
          }
        ],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-cbank',
            kind: 'worktree',
            name: 'main',
            project: 'encloud-cbank',
            projectId: 'proj-cbank',
            path: options.repoDir,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.readContext': {
        workspaceId: 'ws-cbank',
        branch: 'main',
        displayName: 'main',
        terminals: []
      }
    }
  })

  const worker = await mountWorker(
    {
      default: (orca) => {
        activateWithDeps(orca, {
          findBinary: async () => '/usr/local/bin/ccloud-cli',
          execFileRunner: options.execFileRunner,
          now: nowFn
        })
      }
    },
    { host: workerHost }
  )
  activeWorker = worker

  let panelRef: TestPanel | null = null
  let forwardedPostIdx = 0

  const flushPosts = async () => {
    if (!panelRef) return
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 15))
      while (forwardedPostIdx < worker.posts.length) {
        const post = worker.posts[forwardedPostIdx++]!
        await panelRef.post(post.event as never, post.payload as never)
      }
      await panelRef.settled()
    }
  }

  const assertStrictJsonValue = (val: unknown, trail = 'root'): void => {
    if (val === null || typeof val === 'string' || typeof val === 'boolean') return
    if (typeof val === 'number') {
      assert.ok(Number.isFinite(val), `Non-finite number at ${trail}`)
      return
    }
    if (Array.isArray(val)) {
      val.forEach((item, i) => assertStrictJsonValue(item, `${trail}[${i}]`))
      return
    }
    if (typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        assert.notEqual(v, undefined, `Orca IPC rejects undefined value at ${trail}.${k}`)
        assertStrictJsonValue(v, `${trail}.${k}`)
      }
      return
    }
    assert.fail(`Non-JSON value (${typeof val}) at ${trail}`)
  }

  const bridgedRequests: MockRequests = {}
  for (const method of ALL_HUB_METHODS) {
    bridgedRequests[method] = (async (input: unknown) => {
      const rawRes = await worker.request(method as never, input as never)
      // Enforce Orca's strict JSON-value IPC invariant (zero `undefined` property values!)
      assertStrictJsonValue(rawRes, method)
      const res = JSON.parse(JSON.stringify(rawRes))
      // Deliver any events posted by the worker during this request (e.g. hub.detailsUpdated)
      if (panelRef) {
        while (forwardedPostIdx < worker.posts.length) {
          const post = worker.posts[forwardedPostIdx++]!
          void panelRef.post(post.event as never, JSON.parse(JSON.stringify(post.payload)) as never)
        }
      }
      return res
    }) as never
  }

  const panelHost = mockHost({
    requests: bridgedRequests
  })

  const panel = await mount(panelModule, {
    host: panelHost,
    visible: options.visible ?? true,
    persisted: options.persistedPlugin ? { plugin: options.persistedPlugin } : undefined
  })
  panelRef = panel
  activePanel = panel
  await flushPosts()

  return { worker, panel, flushPosts }
}

test('E2E worker+panel: cached empty-DB test entries self-heal on initial snapshot with 0 observe calls and zero PRO leak', async () => {
  const repoDir = await createCbankLikeRepo()
  const fixedNow = 1_798_200_000_000
  let observeCalls = 0

  const execFileRunner: ExecFileRunner = async (_file, args) => {
    if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
    if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }
    if (args[0] === 'observe') {
      observeCalls++
      return { stdout: '{"data":{"dependencies":[]}}', stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'detail') {
      const appId = args[args.indexOf('--app-id') + 1]
      if (appId === 'app-cbank-fatone') {
        return { stdout: JSON.stringify({ data: { versions: [] } }), stderr: '', exitCode: 0 }
      }
      return {
        stdout: JSON.stringify({
          data: {
            versions: [
              {
                appVersionId: `ver-${appId}`,
                versionNum: 1,
                versionName: 'v1',
                scenario: 'RELEASE',
                trafficState: 'ENABLE',
                trafficWeight: 100,
                replicaNum: 2,
                readyReplicaNum: 2,
                availableReplicas: 2,
                unavailableReplicas: 0,
                imageName: 'encloud-cbank-schedule-server',
                imageTag: `tag-${appId}`
              }
            ]
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'app' && args[1] === 'pods') {
      return { stdout: JSON.stringify({ data: [] }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'images') {
      return { stdout: JSON.stringify({ data: [] }), stderr: '', exitCode: 0 }
    }
    return { stdout: '{}', stderr: '', exitCode: 0 }
  }

  // Exact real-device cache state: all cluster-50 test entries cached with databases: [],
  // while cluster-101 PRO entry has PolarDB resource_library.
  const emptyCachedSummary = (appId: string, clusterId: number, databases: unknown[]) => ({
    appId,
    clusterId,
    namespace: 'ns',
    clusterName: clusterId === 50 ? '内网集群' : '阿里云新集群',
    appType: 'Java',
    apolloAppId: 'en-cbank-server',
    apolloSource: 'local',
    apolloUrl: 'http://inner-portal.conf.cvte.com/config.html?appid=en-cbank-server',
    logSystemUrl: 'https://ccloud.gz.cvte.cn/coop/log-query',
    apmUrl: 'http://ccloud.gz.cvte.cn/apm',
    containerMonitorUrl: null,
    grafanaContainerMonitorUrl: null,
    nginxAccessLogUrl: null,
    databases,
    fetchedAt: fixedNow - 60_000,
    fromCache: true,
    error: null
  })

  const preSeededStorage = {
    [DETAILS_STORAGE_KEY]: {
      v: 6,
      entries: {
        '50:app-cbank-dev': emptyCachedSummary('app-cbank-dev', 50, []),
        '50:app-cbank-fat': emptyCachedSummary('app-cbank-fat', 50, []),
        '50:app-cbank-fatone': emptyCachedSummary('app-cbank-fatone', 50, []),
        '101:app-cbank-pro': emptyCachedSummary('app-cbank-pro', 101, [
          {
            engine: 'PolarDB',
            name: 'resource_library',
            identity: 'resource_library',
            host: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com',
            port: 3306,
            clusterId: 101,
            instanceId: 57731,
            resourceId: 4542,
            source: 'apm'
          }
        ])
      }
    }
  }

  const { panel, flushPosts } = await mountRealWorkerAndPanel({
    repoDir,
    execFileRunner,
    storage: preSeededStorage,
    persistedPlugin: { 'ccloud-hub:env-filter': 'test' },
    now: () => fixedNow
  })

  // Test env `dev` IMMEDIATELY displays cluster-50 test MySQL DB (0 observe CLI calls, zero PRO host leak!)
  assert.equal(observeCalls, 0)
  assert.ok(panel.find({ text: 'resource_library' }))
  assert.ok(panel.find({ text: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com:3472' }))
  assert.equal(panel.find({ text: /rds\.aliyuncs\.com/ }), null, 'PRO endpoint must never leak to test env')
  assert.ok(panel.find({ text: '2/2 Ready' }))

  // Single click to `fat` -> displays cluster-50 DB and 2/2 Ready
  await panel.press({ role: 'button', text: 'fat' })
  await flushPosts()
  assert.ok(panel.find({ text: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com:3472' }))
  assert.ok(panel.find({ text: '2/2 Ready' }))

  // Single click to `FATONE` (0 deployed versions) -> displays cluster-50 DB and explicit `0 实例 / 未部署`
  await panel.press({ role: 'button', text: 'FATONE' })
  await flushPosts()
  assert.ok(panel.find({ text: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com:3472' }))
  assert.ok(panel.find({ text: '0 实例 / 未部署' }))

  // Single click to `正式` filter -> automatically loads PRO runtime & shows PRO PolarDB
  await panel.press({ role: 'button', text: /^正式/ })
  await flushPosts()
  assert.ok(panel.find({ text: '2/2 Ready' }))
  assert.ok(panel.find({ text: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com:3306' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('E2E worker+panel: cold cache incremental detailsUpdated + concurrent getAppRuntime + hidden->visible catch-up + 1-click Retry', async () => {
  const repoDir = await createCbankLikeRepo()
  let fatDetailAttempts = 0

  const execFileRunner: ExecFileRunner = async (_file, args) => {
    if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
    if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }

    const appId = args[args.indexOf('--app-id') + 1]
    if (args[0] === 'app' && args[1] === 'comprehensive') {
      return {
        stdout: JSON.stringify({
          data: {
            appType: 'Java',
            deployK8sDcName: appId === 'app-cbank-pro' ? '阿里云新集群' : '内网集群',
            appOtherConfig: { apolloAppId: 'en-cbank-server' },
            accessInfo: {
              apolloUrl: 'http://inner-portal.conf.cvte.com/config.html?appid=en-cbank-server',
              logSystemUrl: 'https://ccloud.gz.cvte.cn/coop/log-query'
            }
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'observe' && args[1] === 'dependencies') {
      // Only `fat` has live APM traffic; `dev` and `fatone` are idle!
      if (appId === 'app-cbank-fat') {
        return {
          stdout: JSON.stringify({
            data: {
              dependencies: [
                {
                  callTypeName: 'MYSQL',
                  calleeHost: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com',
                  db: 'resource_library',
                  calleeMetadata: {
                    host: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com',
                    port: 3472,
                    db: 'resource_library'
                  }
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: JSON.stringify({ data: { dependencies: [] } }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'detail') {
      if (appId === 'app-cbank-fat') {
        fatDetailAttempts++
        if (fatDetailAttempts === 1) {
          return { stdout: '', stderr: 'upstream timeout', exitCode: 1, timedOut: true }
        }
      }
      return {
        stdout: JSON.stringify({
          data: {
            versions: [
              {
                appVersionId: `ver-${appId}`,
                versionNum: 1,
                versionName: 'v1',
                scenario: 'RELEASE',
                trafficState: 'ENABLE',
                trafficWeight: 100,
                replicaNum: appId === 'app-cbank-fat' ? 1 : 2,
                readyReplicaNum: appId === 'app-cbank-fat' ? 1 : 2,
                availableReplicas: appId === 'app-cbank-fat' ? 1 : 2,
                unavailableReplicas: 0,
                imageName: 'encloud-cbank-schedule-server',
                imageTag: `tag-${appId}`
              }
            ]
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'app' && args[1] === 'pods') {
      return { stdout: JSON.stringify({ data: [] }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'images') {
      return { stdout: JSON.stringify({ data: [] }), stderr: '', exitCode: 0 }
    }
    return { stdout: '{}', stderr: '', exitCode: 0 }
  }

  // Mount panel initially hidden (visible: false) — simulates reload while another sidebar tab is active!
  const { panel, flushPosts } = await mountRealWorkerAndPanel({
    repoDir,
    execFileRunner,
    visible: false,
    persistedPlugin: { 'ccloud-hub:env-filter': 'test' }
  })

  // Becoming visible MUST automatically trigger details + runtime fetch without needing manual clicks!
  await panel.setVisible(true)
  await flushPosts()

  assert.ok(
    panel.find({ text: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com:3472' }),
    'Idle dev env must receive reconciled cluster-50 DB once fat discovers it'
  )
  assert.ok(panel.find({ text: '2/2 Ready' }), 'Concurrent detailsUpdated must not clobber runtime')

  // Switch to `fat`: first attempt simulates timeout -> explicit failure banner + Retry button (not blank!)
  await panel.press({ role: 'button', text: 'fat' })
  await flushPosts()
  assert.ok(panel.find({ text: /节点状态失败/ }))
  assert.ok(panel.find({ role: 'button', text: '重试' }))

  // Single click on Retry immediately recovers to `1/1 Ready`
  await panel.press({ role: 'button', text: '重试' })
  await flushPosts()
  assert.ok(panel.find({ text: '1/1 Ready' }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('Worker resilience: runtime in-flight coalescing, abort-isolated ensureEnvStatus, and non-poisoning APM failure cache', async () => {
  const repoDir = await createCbankLikeRepo()
  let appDetailCalls = 0
  let observeFailFirst = true

  const execFileRunner: ExecFileRunner = async (_file, args, opts) => {
    if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
    if (args[0] === 'team') {
      await new Promise((r) => setTimeout(r, 30))
      if (opts.signal?.aborted) {
        return { stdout: '', stderr: '', exitCode: 1, aborted: true }
      }
      return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'detail') {
      appDetailCalls++
      await new Promise((r) => setTimeout(r, 25))
      return {
        stdout: JSON.stringify({
          data: {
            versions: [
              {
                appVersionId: 'ver-1',
                versionNum: 1,
                scenario: 'RELEASE',
                trafficState: 'ENABLE',
                trafficWeight: 100,
                replicaNum: 2,
                readyReplicaNum: 2,
                availableReplicas: 2,
                unavailableReplicas: 0,
                imageTag: 'v1'
              }
            ]
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'app' && (args[1] === 'pods' || args[1] === 'images')) {
      return { stdout: JSON.stringify({ data: [] }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'comprehensive') {
      return {
        stdout: JSON.stringify({
          data: {
            appType: 'Java',
            deployK8sDcName: '内网集群',
            accessInfo: {}
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'observe' && args[1] === 'dependencies') {
      if (observeFailFirst) {
        return { stdout: '', stderr: 'temporary 503', exitCode: 1 }
      }
      const appId = args[args.indexOf('--app-id') + 1]
      if (appId === 'app-cbank-fat') {
        return {
          stdout: JSON.stringify({
            data: {
              dependencies: [
                {
                  callTypeName: 'MYSQL',
                  calleeHost: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com',
                  db: 'resource_library',
                  calleeMetadata: {
                    host: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com',
                    port: 3472,
                    db: 'resource_library'
                  }
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: JSON.stringify({ data: { dependencies: [] } }), stderr: '', exitCode: 0 }
    }
    return { stdout: '{}', stderr: '', exitCode: 0 }
  }

  const host = mockHost({
    results: {
      'project.list': {
        projects: [{ id: 'p1', name: 'encloud-cbank', kind: 'git', hostId: 'local', path: repoDir }],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'main',
            project: 'encloud-cbank',
            projectId: 'p1',
            path: repoDir,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'main',
        terminals: []
      }
    }
  })

  const worker = await mountWorker(
    {
      default: (orca) => {
        activateWithDeps(orca, {
          findBinary: async () => '/usr/local/bin/ccloud-cli',
          execFileRunner
        })
      }
    },
    { host }
  )
  activeWorker = worker

  // 1. Concurrent loadAppDetails aborting the first call while env probe is running MUST NOT poison cliStatus!
  const firstBatch = worker.request('hub.loadAppDetails', {
    projectPath: repoDir,
    requestToken: 'tok-1'
  })
  await new Promise((r) => setTimeout(r, 5))
  const secondBatch = worker.request('hub.loadAppDetails', {
    projectPath: repoDir,
    requestToken: 'tok-2'
  })
  await firstBatch
  const res2 = await secondBatch
  assert.equal(res2.cliStatus?.state, 'ready')

  // Because observe dependencies failed with exitCode=1 on ALL apps, empty-DB test entries MUST NOT be cached!
  const storedAfterFailure = host.data().storage[DETAILS_STORAGE_KEY] as
    | { entries?: Record<string, unknown> }
    | undefined
  assert.equal(
    Boolean(storedAfterFailure?.entries?.['50:app-cbank-dev']),
    false,
    'Failed APM must not poison 20-minute cache with empty DBs'
  )

  // Once APM recovers, next non-forced loadAppDetails fetches and reconciles all 3 cluster-50 test envs!
  observeFailFirst = false
  const recovered = await worker.request('hub.loadAppDetails', {
    projectPath: repoDir,
    requestToken: 'tok-3'
  })
  assert.equal(recovered.details['50:app-cbank-dev']?.databases[0]?.identity, 'resource_library')
  assert.equal(recovered.details['50:app-cbank-fat']?.databases[0]?.identity, 'resource_library')
  assert.equal(recovered.details['50:app-cbank-fatone']?.databases[0]?.identity, 'resource_library')

  // 2. Concurrent hub.getAppRuntime calls for the same app coalesce into a single `app detail` spawn!
  const [rtA, rtB] = await Promise.all([
    worker.request('hub.getAppRuntime', {
      projectPath: repoDir,
      appId: 'app-cbank-dev',
      clusterId: 50
    }),
    worker.request('hub.getAppRuntime', {
      projectPath: repoDir,
      appId: 'app-cbank-dev',
      clusterId: 50
    })
  ])
  assert.equal(rtA.ok, true)
  assert.equal(rtB.ok, true)
  assert.equal(rtA.runtime?.primaryVersion?.availableReplicas, 2)
  assert.equal(rtB.runtime?.primaryVersion?.availableReplicas, 2)
  assert.equal(appDetailCalls, 1, 'Concurrent runtime calls must coalesce in worker')
})

test('E2E worker+panel: pipelines overview removed with DB-change retained, build target app switch, lastParamFound=false gate & push-image image:null success', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-e2e-push-'))
  tempDirs.push(tmp)
  const repoDir = path.join(tmp, 'encloud-cbank')
  await mkdir(path.join(repoDir, '.git'), { recursive: true })
  await writeFile(
    path.join(repoDir, '.git', 'config'),
    `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/encloud-cbank.git\n`
  )
  await writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/test\n')
  await writeFile(
    path.join(repoDir, '.ccloud.yml'),
    `version: 1
apps:
  - appId: dubbo-pro
    appName: encloud-courseware-bank-dubbo-provider
    teamId: tid-pro
    teamName: EN-Web
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
    appUrl: http://ccloud.cvte.com/project/apps?appid=dubbo-pro
  - appId: dubbo-fat
    appName: encloud-courseware-bank-dubbo-provider-test
    teamId: tid-inner
    teamName: EN-CLOUD
    clusterId: 50
    envType: fat
    envName: fat
    displayName: fat
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=dubbo-fat
  - appId: dubbo-dev
    appName: encloud-courseware-bank-dubbo-provider-test
    teamId: tid-inner
    teamName: EN-CLOUD
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=dubbo-dev
  - appId: sched-fat
    appName: encloud-cbank-schedule-server-test
    teamId: tid-inner
    teamName: EN-CLOUD
    clusterId: 50
    envType: fat
    envName: fat
    displayName: fat
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=sched-fat
buildTemplates:
  - templateId: "5236"
    name: encloud-cbank-dubbo-provider
    buildHistoryUrl: http://ccloud.gz.cvte.cn/coop/build-template?templateId=5236
    editUrl: http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/5236
clusters:
  - id: 50
    name: 内网集群
  - id: 101
    name: 阿里云新集群
resources:
  MySQL:
    - resourceType: MySQL
      clusterId: 50
      instanceId: 33624
      resourceId: 3142
      name: resource_library
      identity: resource_library
      masterHost: encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com
      teamId: tid-inner
`
  )

  const cliCalls: string[][] = []
  let allowPushParam = false

  const execFileRunner: ExecFileRunner = async (file, args) => {
    if (file === 'git') {
      return { stdout: '## test...origin/test\n', stderr: '', exitCode: 0 }
    }
    cliCalls.push([...args])
    if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
    if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }
    if (args[0] === 'app' && args[1] === 'comprehensive') {
      return { stdout: JSON.stringify({ data: { appType: 'Java', accessInfo: {} } }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'observe' && args[1] === 'dependencies') {
      return { stdout: JSON.stringify({ data: { dependencies: [] } }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'detail') {
      return { stdout: JSON.stringify({ data: { versions: [] } }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'pods') {
      return { stdout: JSON.stringify({ data: [] }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'app' && args[1] === 'images') {
      return {
        stdout: JSON.stringify({ data: [{ tag: 'test-e2e-1228', buildTime: 1798200000000 }] }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'build-template' && args[1] === 'detail') {
      return {
        stdout: JSON.stringify({
          data: {
            templateId: 5236,
            teamId: 'tid-inner',
            name: 'encloud-cbank-dubbo-provider',
            buildName: 'MavenJarBuild',
            taskCode: 'BUILD_MAVEN_JAR_IMAGE',
            branch: 'test',
            imageRepo: 'encloud_cbank_test',
            imageName: 'encloud-courseware-bank-dubbo-provider'
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'build' && args[1] === 'history') {
      const appId = args[args.indexOf('--app-id') + 1]
      if (appId === 'dubbo-fat') {
        return {
          stdout: JSON.stringify({
            data: {
              appId,
              tplId: 5236,
              tasks: [{ taskId: 2833665, state: 50, stateDesc: '成功', appId }]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: JSON.stringify({ data: { appId, tplId: 5236, tasks: [] } }), stderr: '', exitCode: 0 }
    }
    if (args[0] === 'build' && args[1] === 'status') {
      const taskId = Number(args[args.indexOf('--task-id') + 1])
      if (taskId === 2833665) {
        return {
          stdout: JSON.stringify({
            data: {
              taskId,
              state: 50,
              stateDesc: '成功',
              image: {
                imageRepo: 'encloud_cbank_test',
                imageName: 'encloud-courseware-bank-dubbo-provider',
                imageTag: 'test-e2e-1228',
                imageDigest: 'sha256:abcdef0123456789'
              }
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return {
        stdout: JSON.stringify({ data: { taskId, state: 50, stateDesc: '成功', image: null, error: null } }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'build' && args[1] === 'image-push-parameter') {
      const appId = args[args.indexOf('--app-id') + 1]
      return {
        stdout: JSON.stringify({
          data: allowPushParam
            ? {
                appId,
                imageName: 'encloud-courseware-bank-dubbo-provider',
                remoteRepo: 'encloud_cbank',
                lastParamFound: true
              }
            : { appId, imageName: null, remoteRepo: null, lastParamFound: false }
        }),
        stderr: '',
        exitCode: 0
      }
    }
    if (args[0] === 'build' && args[1] === 'push-image') {
      return {
        stdout: JSON.stringify({ data: { taskId: 88009, state: 50, stateDesc: '成功' } }),
        stderr: '',
        exitCode: 0
      }
    }
    return { stdout: '{}', stderr: '', exitCode: 0 }
  }

  const { panel, flushPosts } = await mountRealWorkerAndPanel({
    repoDir,
    execFileRunner
  })

  // 1. Pipelines overview is gone, while build template 5236 bound accurately to dubbo-fat (never sched-fat)
  assert.equal(panel.find({ text: /^流水线/ }), null)
  assert.ok(
    panel.find({
      text: 'registry.gz.cvte.cn/encloud_cbank_test/encloud-courseware-bank-dubbo-provider:test-e2e-1228'
    })
  )
  assert.ok(panel.find({ text: 'sha256:abcdef012345' }))

  // 2. Open push-image from Docker artifact strip when lastParamFound=false -> hard-blocked!
  const pushBtns = panel.findAll({ role: 'button', text: '推镜像' })
  await panel.press(pushBtns[pushBtns.length - 1])
  await flushPosts()
  assert.ok(panel.find({ text: /lastParamFound=false/ }))
  assert.equal(cliCalls.filter((c) => c[1] === 'push-image').length, 0)

  // 3. Re-open with lastParamFound=true -> secondary confirmation -> push-image succeeds cleanly with image: null!
  await panel.press({ label: '关闭推镜像抽屉' })
  allowPushParam = true
  const pushBtnsAfter = panel.findAll({ role: 'button', text: '推镜像' })
  await panel.press(pushBtnsAfter[pushBtnsAfter.length - 1])
  await flushPosts()
  await panel.press({ role: 'button', text: '下一步：确认推送' })
  await panel.press({ role: 'button', text: '确认推送镜像' })
  await flushPosts()
  assert.equal(cliCalls.filter((c) => c[1] === 'push-image').length, 1)
  assert.ok(
    panel.find({
      text: '已推送 encloud_cbank/encloud-courseware-bank-dubbo-provider:test-e2e-1228 → 阿里云新集群 (#101)'
    })
  )

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

// Worker integration tests using Orca's mountWorker + mockHost + temp local repos.
// Covers pure-fs project/template loading (0 CLI spawns), app comprehensive + DB port merging,
// build template detail/history/search, one-click build trigger/status/log/cancel,
// 155003/155004 & [AUTH_REQUIRED] handling, and path security.
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { BUILD_TEMPLATES_STORAGE_KEY, DETAILS_STORAGE_KEY } from './cache.ts'
import type { ExecFileRunner } from './ccloud-cli.ts'
import { HARBOR_PROJECTS_URL } from './url.ts'
import { activateWithDeps } from './worker.ts'

async function createTempRepo(
  baseDir: string,
  name: string,
  opts: {
    gitConfig: string
    head?: string
    ccloudYml?: string
    applicationProps?: string
  }
): Promise<string> {
  const dir = path.join(baseDir, name)
  await mkdir(path.join(dir, '.git'), { recursive: true })
  await writeFile(path.join(dir, '.git', 'config'), opts.gitConfig)
  await writeFile(path.join(dir, '.git', 'HEAD'), opts.head ?? 'ref: refs/heads/main\n')
  if (opts.ccloudYml !== undefined) {
    await writeFile(path.join(dir, '.ccloud.yml'), opts.ccloudYml)
  }
  if (opts.applicationProps !== undefined) {
    await mkdir(path.join(dir, 'src', 'main', 'resources'), { recursive: true })
    await writeFile(
      path.join(dir, 'src', 'main', 'resources', 'application.properties'),
      opts.applicationProps
    )
  }
  return dir
}

test('hub.loadProject performs 0 CLI spawns while returning cluster names, buildTemplates, and DB host:port', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-worker-'))
  try {
    const repoDir = await createTempRepo(tmp, 'demo-mars', {
      gitConfig: `[remote "origin"]\n\turl = https://gitlab.gz.cvte.cn/t/demo-mars.git\n[remote "ccloud"]\n\turl = git@gitlab.gz.cvte.cn:t/demo-mars.git\n`,
      head: 'ref: refs/heads/release\n',
      applicationProps: 'app.id=class-pro-server\napollo.bootstrap.enabled=true\n',
      ccloudYml: `version: 1
apps:
  - appId: app-eur
    appName: demo-mars-server
    teamId: tid-pro
    teamName: EN-Web
    projectName: class-pro-server
    clusterId: 977
    envType: pro
    envName: eur
    displayName: eur
    appUrl: http://ccloud.cvte.com/project/apps?appid=app-eur
  - appId: app-test
    appName: demo-mars-server
    teamId: tid-inner
    teamName: EN-CLOUD
    projectName: class-pro-server
    clusterId: 50
    envType: fat
    envName: fat
    displayName: test
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-test
buildTemplates:
  - templateId: "11951"
    name: demo-mars-server-obm
    buildHistoryUrl: http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951
    editUrl: http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/11951
clusters:
  - id: 50
    name: 内网集群
  - id: 977
    name: azure德国新集群
resources:
  MySQL:
    - resourceType: MySQL
      clusterId: 977
      instanceId: 54183
      resourceId: 7330
      name: class_pro_server_eur
      identity: class_pro_server_eur
      masterHost: mysql-rds-2.azure.cvte.eus
      teamId: tid-pro
`
    })

    let cliSpawns = 0
    const execFileRunner: ExecFileRunner = async () => {
      cliSpawns++
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const host = mockHost({
      results: {
        'project.list': {
          projects: [{ id: 'p1', name: 'demo-mars', kind: 'git', hostId: 'local', path: repoDir }],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'release-branch-worktree',
              project: 'demo-mars',
              projectId: 'p1',
              path: repoDir,
              branch: 'release',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'release',
          displayName: 'release-branch-worktree',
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

    const snap = await worker.request('hub.loadProject', { mode: 'auto', workspaceId: 'ws-1' })
    assert.equal(cliSpawns, 0, 'Workspace/project load must spawn 0 CLI processes')
    assert.equal(snap.project?.name, 'demo-mars')
    assert.equal(snap.ccloudStatus, 'ok')
    assert.equal(snap.apps.length, 2)
    assert.equal(snap.apps[1].databases[0].host, 'mysql-rds-2.azure.cvte.eus')
    assert.equal(snap.apps[1].databases[0].port, 3306)
    assert.equal(snap.buildTemplates.length, 1)
    assert.equal(snap.buildTemplates[0].templateId, 11951)
    assert.equal(snap.buildTemplates[0].matchedAppId, 'app-test')
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('hub.loadAppDetails reconciles Apollo app.id, pairs APM DB host+port, caches v4 without secrets, and cancels stale requests', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-details-'))
  try {
    const repoA = await createTempRepo(tmp, 'repo-a', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/repo-a.git\n`,
      ccloudYml: `version: 1
apps:
  - appId: a1
    appName: svc-a1
    clusterId: 101
    envType: pro
    envName: pro
    appUrl: http://ccloud.cvte.com/project/apps?appid=a1
`
    })
    const repoB = await createTempRepo(tmp, 'repo-b', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/repo-b.git\n`,
      applicationProps: 'app.id=local-apollo-b\n',
      ccloudYml: `version: 1
apps:
  - appId: b1
    appName: svc-b1
    teamId: tid-b
    clusterId: 101
    envType: pro
    envName: eur
    displayName: eur
    appUrl: http://ccloud.cvte.com/project/apps?appid=b1
resources:
  MySQL:
    - resourceType: MySQL
      clusterId: 101
      instanceId: 7001
      resourceId: 901
      name: orders_db
      identity: orders_db
      masterHost: orders-mysql-master-3456.hz.paas.cvtecs.com
      teamId: tid-b
`
    })

    const calls: string[][] = []
    const execFileRunner: ExecFileRunner = async (_file, args, opts) => {
      calls.push([...args])
      if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }

      const appId = args[args.indexOf('--app-id') + 1]
      if (appId === 'a1') {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 60)
          opts.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true }
          )
        })
        if (opts.signal?.aborted) return { stdout: '', stderr: '', exitCode: 1, aborted: true }
      }

      if (args[0] === 'observe' && args[1] === 'dependencies') {
        return {
          stdout: JSON.stringify({
            data: {
              dependencies: [
                {
                  callTypeName: 'MYSQL',
                  calleeHost: 'orders-rwsplit.rds.aliyuncs.com',
                  db: 'orders_db',
                  calleeMetadata: {
                    host: 'orders-rwsplit.rds.aliyuncs.com',
                    port: 3306,
                    db: 'orders_db'
                  }
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      return {
        stdout: JSON.stringify({
          data: {
            appType: 'Java',
            namespace: 'team-pro-eur',
            deployK8sDcName: 'Azure德国新集群',
            appConfig: { envConfigList: [{ key: 'SECRET_KEY', value: 'do-not-store' }] },
            appOtherConfig: { apolloAppId: 'stale-ccloud-id' },
            accessInfo: {
              apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=stale-ccloud-id',
              logSystemUrl: `https://ccloud.cvte.com/coop/log-query?app=${appId}`
            }
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }

    const host = mockHost({
      results: {
        'project.list': {
          projects: [
            { id: 'pa', name: 'repo-a', kind: 'git', hostId: 'local', path: repoA },
            { id: 'pb', name: 'repo-b', kind: 'git', hostId: 'local', path: repoB }
          ],
          truncated: false
        },
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null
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

    await worker.request('hub.checkEnvironment', { force: true })
    const slowA = worker.request('hub.loadAppDetails', {
      projectPath: repoA,
      requestToken: 'tok-a'
    })
    await new Promise((r) => setTimeout(r, 10))
    const fastB = await worker.request('hub.loadAppDetails', {
      projectPath: repoB,
      requestToken: 'tok-b'
    })
    const resA = await slowA

    assert.equal(resA.cancelled, true)
    const detailB = fastB.details['101:b1']!
    assert.equal(detailB.apolloAppId, 'local-apollo-b')
    assert.equal(detailB.databases[0].host, 'orders-rwsplit.rds.aliyuncs.com')
    assert.equal(detailB.databases[0].port, 3306)

    const stored = host.data().storage[DETAILS_STORAGE_KEY]
    assert.ok(stored)
    assert.equal(JSON.stringify(stored).includes('do-not-store'), false)

    const callsBefore = calls.length
    const cachedB = await worker.request('hub.loadAppDetails', {
      projectPath: repoB,
      requestToken: 'tok-b2'
    })
    assert.equal(calls.length, callsBefore)
    assert.equal(cachedB.details['101:b1']?.fromCache, true)

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('hub.loadBuildTemplates, searchBuildTemplates, triggerBuild, getBuildStatus, getBuildLog, cancelBuild & error handling', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-build-'))
  try {
    const initialYaml = `version: 1
apps:
  - appId: app-front
    appName: graph-front
    teamId: team-1
    clusterId: 50
    envType: dev
    envName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-front
buildTemplates:
  - templateId: "14562"
    name: graph-front-nginx-build
    buildHistoryUrl: http://ccloud.gz.cvte.cn/coop/build-template?templateId=14562
    editUrl: http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/14562
  - templateId: "99001"
    name: standalone-sdk-npm
    buildHistoryUrl: http://ccloud.gz.cvte.cn/coop/build-template?templateId=99001
    editUrl: http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/99001
`
    const repoDir = await createTempRepo(tmp, 'seewo-easygraph', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:media/hve/dev/seewo-easygraph.git\n`,
      ccloudYml: initialYaml
    })

    const cliCalls: string[][] = []
    let triggerMode: 'ok' | '155003' | '155004' | 'auth' = 'ok'
    let statusMode: 'running' | 'succeeded' | 'transient' = 'running'

    const execFileRunner: ExecFileRunner = async (file, args) => {
      if (file === 'git') {
        return {
          stdout: '## main...origin/main [ahead 1]\n M src/index.ts\n',
          stderr: '',
          exitCode: 0
        }
      }
      cliCalls.push([...args])
      if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }

      if (args[0] === 'build-template' && args[1] === 'detail') {
        const tplId = Number(args[args.indexOf('--tpl-id') + 1])
        if (tplId === 14562) {
          return {
            stdout: JSON.stringify({
              data: {
                templateId: 14562,
                teamId: 'team-1',
                name: 'graph-front-nginx-build',
                buildName: 'NginxBuild',
                taskCode: 'BUILD_NGINX_IMAGE',
                branch: 'main',
                imageRepo: 'seewo-easygraph',
                imageName: 'graph-front',
                buildCommand: 'SECRET_BUILD_TOKEN=never_cache'
              }
            }),
            stderr: '',
            exitCode: 0
          }
        }
        return {
          stdout: JSON.stringify({
            data: {
              templateId: 99001,
              teamId: 'team-1',
              name: 'standalone-sdk-npm',
              buildName: 'NpmJsBuild',
              taskCode: 'BUILD_NPM_JS_IMAGE',
              branch: 'release',
              imageRepo: '',
              imageName: ''
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      if (args[0] === 'build' && args[1] === 'history') {
        return {
          stdout: JSON.stringify({
            data: {
              appId: 'app-front',
              tplId: 14562,
              tasks: [
                {
                  taskId: 3036192,
                  state: 50,
                  stateDesc: '成功',
                  triggerTime: 1798183801000,
                  caller: 'tester',
                  appId: 'app-front'
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      if (args[0] === 'search' && args[1] === 'build-template') {
        return {
          stdout: JSON.stringify({
            data: {
              result: [
                {
                  templateId: 14562,
                  name: 'graph-front-nginx-build',
                  teamId: 'team-1',
                  repositoryPath: 'media/hve/dev/seewo-easygraph',
                  branch: 'main',
                  taskCode: 'BUILD_NGINX_IMAGE'
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      if (args[0] === 'build' && args[1] === 'trigger-build') {
        if (triggerMode === '155003') {
          return { stdout: '', stderr: 'code 155003: build image invalid', exitCode: 1 }
        }
        if (triggerMode === '155004') {
          return { stdout: '', stderr: 'code 155004: base image invalid', exitCode: 1 }
        }
        if (triggerMode === 'auth') {
          return { stdout: '', stderr: '[AUTH_REQUIRED] 当前未登录', exitCode: 1 }
        }
        const hasApp = args.includes('--app-id')
        return {
          stdout: JSON.stringify({
            data: {
              taskId: hasApp ? 5001 : 5002,
              appId: hasApp ? 'app-front' : null,
              tplId: Number(args[args.indexOf('--tpl-id') + 1]),
              state: 0,
              stateDesc: '调度中'
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      if (args[0] === 'build' && args[1] === 'status') {
        const taskId = Number(args[args.indexOf('--task-id') + 1])
        if (taskId === 3036192) {
          return {
            stdout: JSON.stringify({
              data: {
                taskId: 3036192,
                state: 50,
                stateDesc: '成功',
                image: {
                  imageRepo: 'seewo-easygraph',
                  imageName: 'graph-front',
                  imageTag: 'main-ff9117c2c-12251540'
                },
                error: null
              }
            }),
            stderr: '',
            exitCode: 0
          }
        }
        if (statusMode === 'transient') {
          return { stdout: '', stderr: 'socket hang up', exitCode: 1 }
        }
        if (statusMode === 'succeeded') {
          return {
            stdout: JSON.stringify({
              data: {
                taskId,
                state: 50,
                stateDesc: '成功',
                image: {
                  imageRepo: 'seewo-easygraph',
                  imageName: 'graph-front',
                  imageTag: 'feat-ui-123456'
                },
                error: null
              }
            }),
            stderr: '',
            exitCode: 0
          }
        }
        return {
          stdout: JSON.stringify({
            data: { taskId, state: 30, stateDesc: '执行中', image: null, error: null }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      if (args[0] === 'build' && args[1] === 'log') {
        const pos = Number(args[args.indexOf('--position') + 1])
        return {
          stdout: JSON.stringify({
            data: {
              taskId: 5001,
              state: 30,
              stateDesc: '执行中',
              position: pos + 12,
              content: pos === 0 ? '[step 1] ok\n' : '[step 2] ok\n'
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      if (args[0] === 'build' && args[1] === 'cancel') {
        return { stdout: '{"data":{"cancelled":true}}', stderr: '', exitCode: 0 }
      }

      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const host = mockHost({
      results: {
        'project.list': {
          projects: [
            { id: 'p-eg', name: 'seewo-easygraph', kind: 'git', hostId: 'local', path: repoDir }
          ],
          truncated: false
        },
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null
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

    await worker.request('hub.checkEnvironment', { force: true })

    // 1. Load build templates (app-bound 14562 fetches detail + history + status; standalone 99001 skips history)
    const loadTpl = await worker.request('hub.loadBuildTemplates', {
      projectPath: repoDir,
      requestToken: 'tpl-1'
    })
    assert.equal(loadTpl.cancelled, false)
    assert.equal(loadTpl.templateDetails['14562']?.latestBuild?.image?.imageTag, 'main-ff9117c2c-12251540')
    assert.equal(loadTpl.templateDetails['14562']?.artifactUrl, HARBOR_PROJECTS_URL)
    assert.equal(loadTpl.templateDetails['99001']?.matchedAppId, null)
    assert.equal(loadTpl.templateDetails['99001']?.artifactKind, 'npm')
    // Verify standalone template did NOT call `build history`
    const historyCalls = cliCalls.filter((c) => c[0] === 'build' && c[1] === 'history')
    assert.equal(historyCalls.length, 1)
    assert.equal(historyCalls[0].includes('14562'), true)
    // Verify buildCommand secret was NOT cached in storage
    const storedTpls = host.data().storage[BUILD_TEMPLATES_STORAGE_KEY]
    assert.ok(storedTpls)
    assert.equal(JSON.stringify(storedTpls).includes('never_cache'), false)

    // 2. On-demand search NEVER writes back to .ccloud.yml
    const searchRes = await worker.request('hub.searchBuildTemplates', {
      projectPath: repoDir,
      keyword: 'graph-front'
    })
    assert.equal(searchRes.ok, true)
    assert.equal(searchRes.templates[0]?.templateId, 14562)
    assert.equal(await readFile(path.join(repoDir, '.ccloud.yml'), 'utf8'), initialYaml)

    // 3. Git build hint warning
    const gitHint = await worker.request('hub.checkGitBuildHint', { projectPath: repoDir })
    assert.equal(gitHint.dirtyCount, 1)
    assert.equal(gitHint.aheadCount, 1)
    assert.ok(gitHint.warning)

    // 4. App-bound triggerBuild with --incremental
    const appBuild = await worker.request('hub.triggerBuild', {
      projectPath: repoDir,
      templateId: 14562,
      branch: 'feat/ui',
      appId: 'app-front',
      incremental: true
    })
    assert.equal(appBuild.ok, true)
    assert.equal(appBuild.task?.taskId, 5001)
    const lastTrigger = cliCalls[cliCalls.length - 1]
    assert.deepEqual(lastTrigger.slice(0, 9), [
      'build',
      'trigger-build',
      '--branch',
      'feat/ui',
      '--tpl-id',
      '14562',
      '--app-id',
      'app-front',
      '--incremental'
    ])

    // 5. Standalone template triggerBuild (no --app-id)
    const standaloneBuild = await worker.request('hub.triggerBuild', {
      projectPath: repoDir,
      templateId: 99001,
      branch: 'release'
    })
    assert.equal(standaloneBuild.ok, true)
    assert.equal(standaloneBuild.task?.taskId, 5002)
    assert.equal(cliCalls[cliCalls.length - 1].includes('--app-id'), false)

    // 6. Status polling: transient error keeps taskId, then terminal success updates artifact & cache
    statusMode = 'transient'
    const stTransient = await worker.request('hub.getBuildStatus', {
      taskId: 5001,
      templateId: 14562
    })
    assert.equal(stTransient.ok, false)
    assert.equal(stTransient.transient, true)

    statusMode = 'succeeded'
    const stOk = await worker.request('hub.getBuildStatus', {
      taskId: 5001,
      templateId: 14562,
      branch: 'feat/ui'
    })
    assert.equal(stOk.ok, true)
    assert.equal(stOk.task?.phase, 'succeeded')
    assert.equal(stOk.task?.image?.imageTag, 'feat-ui-123456')

    // 7. Incremental log cursor
    const log1 = await worker.request('hub.getBuildLog', { taskId: 5001, position: 0 })
    assert.equal(log1.ok, true)
    assert.equal(log1.position, 12)
    assert.equal(log1.content, '[step 1] ok\n')
    const log2 = await worker.request('hub.getBuildLog', { taskId: 5001, position: log1.position })
    assert.equal(log2.position, 24)
    assert.equal(log2.content, '[step 2] ok\n')

    // 8. Cancel build
    const cancelRes = await worker.request('hub.cancelBuild', { taskId: 5001 })
    assert.equal(cancelRes.ok, true)

    // 9. Image registration errors 155003 & 155004 + [AUTH_REQUIRED] + invalid branch
    const badBranch = await worker.request('hub.triggerBuild', {
      projectPath: repoDir,
      templateId: 14562,
      branch: '--bad-flag'
    })
    assert.equal(badBranch.ok, false)

    triggerMode = '155003'
    const err155003 = await worker.request('hub.triggerBuild', {
      projectPath: repoDir,
      templateId: 14562,
      branch: 'main'
    })
    assert.equal(err155003.ok, false)
    assert.equal(err155003.errorCode, '155003')
    assert.ok(err155003.message.includes('155003'))

    triggerMode = '155004'
    const err155004 = await worker.request('hub.triggerBuild', {
      projectPath: repoDir,
      templateId: 14562,
      branch: 'main'
    })
    assert.equal(err155004.ok, false)
    assert.equal(err155004.errorCode, '155004')

    triggerMode = 'auth'
    const errAuth = await worker.request('hub.triggerBuild', {
      projectPath: repoDir,
      templateId: 14562,
      branch: 'main'
    })
    assert.equal(errAuth.ok, false)
    assert.equal(errAuth.authRequired, true)

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('blocks out-of-allowlist paths and runs hub.initCcloudConfig only on explicit request', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-init-'))
  try {
    const repoDir = await createTempRepo(tmp, 'encloud-courseware', {
      gitConfig: `[remote "origin"]\n\turl = https://gitlab.gz.cvte.cn/t/encloud-courseware.git\n`
    })
    const outsider = path.join(tmp, 'outside-repo')
    await mkdir(outsider, { recursive: true })

    let initCalledWith: string[] | null = null
    const execFileRunner: ExecFileRunner = async (_file, args, opts) => {
      if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }
      if (args[0] === 'config' && args[1] === 'init') {
        initCalledWith = [...args]
        await writeFile(
          path.join(opts.cwd!, '.ccloud.yml'),
          'version: 1\napps:\n  - appId: cw-1\n    appName: courseware-api\n    clusterId: 50\n    envType: dev\n    envName: dev\n    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=cw-1\n'
        )
        return { stdout: 'ok', stderr: '', exitCode: 0 }
      }
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const host = mockHost({
      results: {
        'project.list': {
          projects: [
            { id: 'pcw', name: 'encloud-courseware', kind: 'git', hostId: 'local', path: repoDir }
          ],
          truncated: false
        },
        'workspace.list': { workspaces: [], truncated: false },
        'workspace.readContext': null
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

    await assert.rejects(
      () => worker.request('hub.loadProject', { mode: 'manual', path: outsider }),
      (err: unknown) => (err as { code?: string })?.code === 'not_permitted'
    )
    await assert.rejects(
      () =>
        worker.request('hub.triggerBuild', {
          projectPath: outsider,
          templateId: 1,
          branch: 'main'
        }),
      (err: unknown) => (err as { code?: string })?.code === 'not_permitted'
    )

    const initRes = await worker.request('hub.initCcloudConfig', { projectPath: repoDir })
    assert.equal(initRes.ok, true)
    assert.deepEqual(initCalledWith, ['config', 'init'])
    assert.equal(initRes.snapshot?.ccloudStatus, 'ok')

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('worker broadcasts deduplicated hub.workspaceChanged and resolves project:<id> auto targets', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-ws-'))
  try {
    const repoA = await createTempRepo(tmp, 'repo-alpha', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/repo-alpha.git\n`
    })
    const repoB = await createTempRepo(tmp, 'repo-beta', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/repo-beta.git\n`
    })

    const host = mockHost({
      results: {
        'project.list': {
          projects: [
            { id: 'proj-a', name: 'repo-alpha', kind: 'git', hostId: 'local', path: repoA },
            { id: 'proj-b', name: 'repo-beta', kind: 'git', hostId: 'local', path: repoB }
          ],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-a',
              kind: 'worktree',
              name: 'main',
              project: 'repo-alpha',
              projectId: 'proj-a',
              path: repoA,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'ws-a',
          branch: 'main',
          displayName: 'main',
          terminals: []
        }
      }
    })

    const worker = await mountWorker(
      {
        default: (orca) => {
          activateWithDeps(orca, { findBinary: async () => null })
        }
      },
      { host, events: ['workspace.changed', 'workspace.created', 'workspace.removed'] }
    )

    const projSnap = await worker.request('hub.loadProject', {
      mode: 'auto',
      workspaceId: 'project:proj-b'
    })
    assert.equal(projSnap.project?.name, 'repo-beta')

    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-a', branch: 'main', displayName: 'main', terminals: [] }
    })
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-a',
        branch: 'main',
        displayName: 'main',
        terminals: [{ id: 't1', title: 'zsh' }]
      }
    })
    await new Promise((r) => setTimeout(r, 120))
    const firstPosts = worker.posts.filter((p) => p.event === 'hub.workspaceChanged')
    assert.equal(firstPosts.length, 1)

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

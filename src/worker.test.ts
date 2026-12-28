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

    // 3. Git build hint warning + on-demand branch list RPC (with path allowlist)
    const gitHint = await worker.request('hub.checkGitBuildHint', { projectPath: repoDir })
    assert.equal(gitHint.dirtyCount, 1)
    assert.equal(gitHint.aheadCount, 1)
    assert.ok(gitHint.warning)

    await mkdir(path.join(repoDir, '.git', 'refs', 'heads', 'feat'), { recursive: true })
    await mkdir(path.join(repoDir, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
    await writeFile(path.join(repoDir, '.git', 'refs', 'heads', 'main'), '1111111\n')
    await writeFile(path.join(repoDir, '.git', 'refs', 'heads', 'feat', 'ui'), '2222222\n')
    await writeFile(
      path.join(repoDir, '.git', 'refs', 'remotes', 'origin', 'HEAD'),
      'ref: refs/remotes/origin/main\n'
    )
    await writeFile(path.join(repoDir, '.git', 'refs', 'remotes', 'origin', 'release'), '3333333\n')
    const branchList = await worker.request('hub.listGitBranches', { projectPath: repoDir })
    assert.deepEqual(branchList.branches, ['feat/ui', 'main', 'release'])
    await assert.rejects(
      () => worker.request('hub.listGitBranches', { projectPath: path.join(tmp, 'not-allowed') }),
      /拒绝访问/
    )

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

test('Features 1-5: runtime/deploy PRO hard guard, local-debug PRO guard, routes, pipelines, and sql-audit/db-change safety', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-ops-'))
  try {
    const repoDir = await createTempRepo(tmp, 'ops-demo', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/ops-demo.git\n`,
      ccloudYml: `version: 1
apps:
  - appId: app-dev-1
    appName: ops-demo-server-test
    teamId: team-inner
    teamName: EN-CLOUD
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-dev-1
  - appId: app-pro-1
    appName: ops-demo-server
    teamId: team-pro
    teamName: EN-Web
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
    appUrl: http://ccloud.cvte.com/project/apps?appid=app-pro-1
`
    })

    const invokedArgs: string[][] = []
    let nowMs = 1_700_000_000_000
    const execFileRunner: ExecFileRunner = async (_file, args) => {
      invokedArgs.push([...args])
      if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'team' && args[1] === 'list') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }
      if (args[0] === 'app' && args[1] === 'detail') {
        return {
          stdout: JSON.stringify({
            data: {
              versions: [
                {
                  appVersionId: 'ver-1',
                  versionNum: 1,
                  versionName: 'v1',
                  scenario: 'RELEASE',
                  trafficState: 'ENABLE',
                  trafficWeight: 100,
                  replicaNum: 2,
                  availableReplicas: 2,
                  unavailableReplicas: 0,
                  imageName: 'ops-demo',
                  imageTag: 'dev-aaa-1225'
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'app' && args[1] === 'pods') {
        return {
          stdout: JSON.stringify({
            data: [
              { podName: 'p1', appVersionId: 'ver-1', phase: 'Running', ready: true, restartCount: 1 }
            ]
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'app' && args[1] === 'images') {
        return {
          stdout: JSON.stringify({
            data: [{ tag: 'dev-bbb-1225', buildTime: 1700000001000 }]
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'app' && args[1] === 'deploy') {
        return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'app' && args[1] === 'get-local-debug-config') {
        return {
          stdout: JSON.stringify({
            data: [{ matchExpression: 'http_x_debug==dev', localIp: '10.1.2.3:8080', enabled: false }]
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'app' && args[1] === 'add-local-debug-config') {
        return {
          stdout: JSON.stringify({
            data: [{ matchExpression: 'http_x_debug==dev', localIp: '10.1.2.3:8080', enabled: true }]
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'app' && args[1] === 'disable-local-debug-config') {
        return {
          stdout: JSON.stringify({
            data: [{ matchExpression: 'http_x_debug==dev', localIp: '10.1.2.3:8080', enabled: false }]
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'lb' && args[1] === 'list-l5') {
        return {
          stdout: JSON.stringify({
            data: [{ hostName: 'ops.test.cvte.cn', requestPath: '/api', ssl: true, containerPort: 8080 }]
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'lb' && args[1] === 'list-l4') {
        return {
          stdout: JSON.stringify({
            data: [{ lbType: 'tcp', hostName: 'tcp.test.cvte.cn', lbPort: 9001, containerPort: 8080 }]
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'pipeline' && args[1] === 'search') {
        return {
          stdout: JSON.stringify({
            data: {
              count: 1,
              data: [
                {
                  psdcloudId: 50,
                  pipelineId: 9901,
                  name: '数据库变更-201',
                  teamId: 'team-inner',
                  templateCode: 'DATABASE_CHANGE',
                  state: 'RUNNING',
                  currentNode: { title: 'DBA审批', state: 'RUNNING', processorName: 'bob', nodeId: 2 }
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'pipeline' && args[1] === 'sql-audit') {
        return {
          stdout: JSON.stringify({
            data: { passed: true, summary: 'SQL 预审通过', warnings: [] }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'pipeline' && args[1] === 'database-change') {
        return {
          stdout: JSON.stringify({
            data: {
              psdcloudId: 50,
              pipelineId: 9901,
              pipelineState: 'RUNNING',
              templateCode: 'DATABASE_CHANGE',
              pipelineUrl: 'http://ccloud.gz.cvte.cn/coop/pipeline/detail/9901',
              resultState: 'STARTED_UNCONFIRMED',
              warning: '后置摘要读取失败'
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const host = mockHost({
      results: {
        'project.list': {
          projects: [{ id: 'p1', name: 'ops-demo', kind: 'git', hostId: 'local', path: repoDir }],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'main',
              project: 'ops-demo',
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
            execFileRunner,
            networkInterfacesFn: () => ({
              en0: [
                {
                  address: '10.88.1.25',
                  netmask: '255.255.255.0',
                  family: 'IPv4',
                  mac: '00:00:00:00:00:00',
                  internal: false,
                  cidr: '10.88.1.25/24'
                }
              ]
            }),
            now: () => nowMs
          })
        }
      },
      { host }
    )

    // Feature 1: Runtime health + 60s cache + non-PRO deploy + PRO hard guard
    const rt1 = await worker.request('hub.getAppRuntime', {
      projectPath: repoDir,
      appId: 'app-dev-1',
      clusterId: 50
    })
    assert.equal(rt1.ok, true)
    assert.equal(rt1.runtime?.primaryVersion?.availableReplicas, 2)
    assert.equal(rt1.runtime?.totalRestarts, 1)
    assert.equal(rt1.runtime?.images[0].tag, 'dev-bbb-1225')

    const countBeforeCache = invokedArgs.length
    const rtCached = await worker.request('hub.getAppRuntime', {
      projectPath: repoDir,
      appId: 'app-dev-1',
      clusterId: 50
    })
    assert.equal(rtCached.runtime?.fromCache, true)
    assert.equal(invokedArgs.length, countBeforeCache)

    // PRO hard guard MUST block even if caller spoofs envCategory: 'test'!
    const proDeployBlocked = await worker.request('hub.deployApp', {
      projectPath: repoDir,
      appId: 'app-pro-1',
      clusterId: 101,
      appVersionId: 'ver-1',
      imageTag: 'dev-bbb-1225',
      envCategory: 'test',
      envType: 'dev',
      envName: 'dev'
    })
    assert.equal(proDeployBlocked.ok, false)
    assert.equal(proDeployBlocked.blocked, true)
    assert.equal(invokedArgs.filter((a) => a[1] === 'deploy').length, 0)

    // Non-PRO deploy succeeds and invalidates runtime cache
    const devDeploy = await worker.request('hub.deployApp', {
      projectPath: repoDir,
      appId: 'app-dev-1',
      clusterId: 50,
      appVersionId: 'ver-1',
      imageTag: 'dev-bbb-1225'
    })
    assert.equal(devDeploy.ok, true)
    assert.equal(invokedArgs.filter((a) => a[1] === 'deploy').length, 1)

    // Feature 2: Local debug PRO hard guard + LAN IPv4 + add/disable
    const proDebugBlocked = await worker.request('hub.getLocalDebugConfig', {
      projectPath: repoDir,
      appId: 'app-pro-1',
      clusterId: 101
    })
    assert.equal(proDebugBlocked.blocked, true)
    assert.equal(invokedArgs.filter((a) => a[1] === 'get-local-debug-config').length, 0)

    const dbgGet = await worker.request('hub.getLocalDebugConfig', {
      projectPath: repoDir,
      appId: 'app-dev-1',
      clusterId: 50
    })
    assert.equal(dbgGet.ok, true)
    assert.equal(dbgGet.suggestedLocalIp, '10.88.1.25')
    assert.equal(dbgGet.rules.length, 1)

    const dbgAdd = await worker.request('hub.addLocalDebugConfig', {
      projectPath: repoDir,
      appId: 'app-dev-1',
      clusterId: 50,
      matchExpression: 'http_x_debug==dev',
      localAddr: '10.1.2.3:8080'
    })
    assert.equal(dbgAdd.ok, true)
    assert.equal(dbgAdd.rules[0].enabled, true)

    const dbgDisable = await worker.request('hub.disableLocalDebugConfig', {
      projectPath: repoDir,
      appId: 'app-dev-1',
      clusterId: 50,
      matchExpression: 'http_x_debug==dev'
    })
    assert.equal(dbgDisable.ok, true)
    assert.equal(dbgDisable.rules[0].enabled, false)

    // Feature 3: L5 + L4 routes
    const routesRes = await worker.request('hub.getAppRoutes', {
      projectPath: repoDir,
      appId: 'app-dev-1',
      clusterId: 50
    })
    assert.equal(routesRes.ok, true)
    assert.equal(routesRes.routes?.l5[0].url, 'https://ops.test.cvte.cn/api')
    assert.equal(routesRes.routes?.l4[0].endpoint, 'TCP tcp.test.cvte.cn:9001 → :8080')

    // DB-change fallback search remains available while pipelines overview RPC is removed
    const dbChangeSearch = await worker.request('hub.searchDatabaseChangePipelines', {
      projectPath: repoDir,
      teamId: 'team-inner',
      resourceId: 201
    })
    assert.equal(dbChangeSearch.ok, true)
    assert.equal(dbChangeSearch.pipelines.length, 1)
    assert.equal(dbChangeSearch.pipelines[0].pipelineId, 9901)

    // Feature 5: SQL audit & DB change (refuse EdgeMySQL/Redis, refuse confirmed:false, no retry on STARTED_UNCONFIRMED)
    const edgeRefused = await worker.request('hub.auditDatabaseSql', {
      projectPath: repoDir,
      clusterId: 50,
      resourceId: 201,
      engine: 'EdgeMySQL',
      sql: 'ALTER TABLE t ADD COLUMN c INT;'
    })
    assert.equal(edgeRefused.ok, false)

    const unconfirmedReq = await worker.request('hub.startDatabaseChange', {
      projectPath: repoDir,
      clusterId: 50,
      resourceId: 201,
      engine: 'MySQL',
      sql: 'ALTER TABLE t ADD COLUMN c INT;',
      confirmed: false
    })
    assert.equal(unconfirmedReq.ok, false)

    const auditCallsBefore = invokedArgs.filter((a) => a[1] === 'sql-audit').length
    const missingVerifyAudit = await worker.request('hub.auditDatabaseSql', {
      projectPath: repoDir,
      clusterId: 101,
      resourceId: 301,
      engine: 'PolarDB',
      sql: 'ALTER TABLE t ADD COLUMN c INT;',
      needVerify: true,
      verifyStep: '  '
    })
    assert.equal(missingVerifyAudit.ok, false)
    assert.match(missingVerifyAudit.error ?? '', /verifyStep/)
    assert.equal(invokedArgs.filter((a) => a[1] === 'sql-audit').length, auditCallsBefore)

    const dbChangeCallsBeforeMissing = invokedArgs.filter((a) => a[1] === 'database-change').length
    const missingVerifyChange = await worker.request('hub.startDatabaseChange', {
      projectPath: repoDir,
      clusterId: 101,
      resourceId: 301,
      engine: 'PolarDB',
      sql: 'ALTER TABLE t ADD COLUMN c INT;',
      needVerify: true,
      confirmed: true
    })
    assert.equal(missingVerifyChange.ok, false)
    assert.equal(missingVerifyChange.outcome, 'failed')
    assert.match(missingVerifyChange.message, /verifyStep/)
    assert.equal(invokedArgs.filter((a) => a[1] === 'database-change').length, dbChangeCallsBeforeMissing)

    // PRO DB audit & change work without DBA approval or verify flags and must NOT inject defaults
    const proAuditOk = await worker.request('hub.auditDatabaseSql', {
      projectPath: repoDir,
      clusterId: 101,
      resourceId: 301,
      engine: 'PolarDB',
      sql: 'ALTER TABLE t ADD COLUMN c INT;'
    })
    assert.equal(proAuditOk.ok, true)
    const lastProAuditArgs = invokedArgs.filter((a) => a[1] === 'sql-audit').at(-1) ?? []
    assert.ok(!lastProAuditArgs.includes('--need-dba-approval'))
    assert.ok(!lastProAuditArgs.includes('--no-need-dba-approval'))
    assert.ok(!lastProAuditArgs.includes('--need-verify'))
    assert.ok(!lastProAuditArgs.includes('--no-need-verify'))
    assert.ok(!lastProAuditArgs.includes('--verify-step'))

    const dbChangeCallsBefore = invokedArgs.filter((a) => a[1] === 'database-change').length
    const dbChangeRes = await worker.request('hub.startDatabaseChange', {
      projectPath: repoDir,
      clusterId: 101,
      resourceId: 301,
      engine: 'PolarDB',
      sql: 'ALTER TABLE t ADD COLUMN c INT;',
      confirmed: true
    })
    assert.equal(dbChangeRes.outcome, 'started_unconfirmed')
    assert.equal(dbChangeRes.pipelineUrl, 'http://ccloud.gz.cvte.cn/coop/pipeline/detail/9901')
    assert.equal(
      invokedArgs.filter((a) => a[1] === 'database-change').length - dbChangeCallsBefore,
      1,
      'Must NEVER auto-retry database-change on STARTED_UNCONFIRMED'
    )
    const lastDbChangeArgs = invokedArgs.filter((a) => a[1] === 'database-change').at(-1) ?? []
    assert.ok(!lastDbChangeArgs.includes('--need-dba-approval'))
    assert.ok(!lastDbChangeArgs.includes('--no-need-dba-approval'))
    assert.ok(!lastDbChangeArgs.includes('--need-verify'))
    assert.ok(!lastDbChangeArgs.includes('--no-need-verify'))
    assert.ok(!lastDbChangeArgs.includes('--verify-step'))

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('Feature 6: hub.openInDbStudio creates .gitignore, writes exact v2 .dbstudio handoff without secrets, and calls editor.open', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-dbstudio-'))
  try {
    const repoDir = await createTempRepo(tmp, 'handoff-repo', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/handoff-repo.git\n`
    })

    const editorOpenCalls: Array<{ workspaceId: string; path: string }> = []
    const host = mockHost({
      results: {
        'project.list': {
          projects: [{ id: 'p1', name: 'handoff-repo', kind: 'git', hostId: 'local', path: repoDir }],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-handoff',
              kind: 'worktree',
              name: 'main',
              project: 'handoff-repo',
              projectId: 'p1',
              path: repoDir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'ws-handoff',
          branch: 'main',
          displayName: 'main',
          terminals: []
        },
        'editor.open': (params: { workspaceId: string; path: string }) => {
          editorOpenCalls.push(params)
          return { opened: true as const }
        }
      }
    })

    const fixedNow = 1_798_200_000_000
    const worker = await mountWorker(
      {
        default: (orca) => {
          activateWithDeps(orca, {
            findBinary: async () => null,
            now: () => fixedNow
          })
        }
      },
      { host }
    )

    // Redis must be rejected
    const redisRes = await worker.request('hub.openInDbStudio', {
      projectPath: repoDir,
      workspaceId: 'ws-handoff',
      clusterId: 50,
      resourceId: 4157,
      engine: 'Redis',
      database: 'cache:',
      env: 'fat',
      host: 'redis.local',
      port: 6379,
      appName: 'demo-app',
      instanceId: 100
    })
    assert.equal(redisRes.ok, false)
    assert.equal(editorOpenCalls.length, 0)

    // SQL DB creates .gitignore + v2 .dbstudio handoff and opens in DB Studio
    const res = await worker.request('hub.openInDbStudio', {
      projectPath: repoDir,
      workspaceId: 'ws-handoff',
      clusterId: 50,
      resourceId: 4156,
      engine: 'MySQL',
      database: 'class_pro_server_test',
      env: 'fat',
      host: 'mysql8-3-mysql-master-3476.ot1.gz.paas.cvtecs.com',
      port: 3476,
      appName: 'bytello-class-mars-server',
      instanceId: 51150
    })
    assert.equal(res.ok, true)
    assert.equal(res.relativePath, '.orca/db-studio/class_pro_server_test-fat-r4156.dbstudio')
    assert.equal(res.message, '已在 DB Studio 打开 class_pro_server_test')
    assert.equal(editorOpenCalls.length, 1)
    assert.deepEqual(editorOpenCalls[0], {
      workspaceId: 'ws-handoff',
      path: '.orca/db-studio/class_pro_server_test-fat-r4156.dbstudio'
    })

    const gitignore = await readFile(path.join(repoDir, '.orca', 'db-studio', '.gitignore'), 'utf8')
    assert.equal(gitignore, '*\n')

    const rawFile = await readFile(
      path.join(repoDir, '.orca', 'db-studio', 'class_pro_server_test-fat-r4156.dbstudio'),
      'utf8'
    )
    const parsed = JSON.parse(rawFile)
    assert.deepEqual(parsed, {
      version: 2,
      dbKey: 'ccloud:50:4156:class_pro_server_test',
      ccloudHandoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 50,
        resourceId: 4156,
        resourceType: 'MySQL',
        database: 'class_pro_server_test',
        name: 'class_pro_server_test (fat)',
        env: 'fat',
        host: 'mysql8-3-mysql-master-3476.ot1.gz.paas.cvtecs.com',
        port: 3476,
        appName: 'bytello-class-mars-server',
        instanceId: '51150',
        requestedAt: fixedNow
      }
    })
    assert.ok(!/password|secret|token/i.test(rawFile), 'Zero secrets persisted in .dbstudio file')

    // Optional fields omitted cleanly when null/empty (no `port: null` or `host: ""` in ccloudHandoff)
    const minimalRes = await worker.request('hub.openInDbStudio', {
      projectPath: repoDir,
      workspaceId: 'ws-handoff',
      clusterId: 50,
      resourceId: 4158,
      engine: 'MySQL',
      database: 'minimal_db',
      env: 'dev',
      host: null,
      port: null,
      appName: '',
      instanceId: null
    })
    assert.equal(minimalRes.ok, true)
    const minimalParsed = JSON.parse(
      await readFile(path.join(repoDir, '.orca', 'db-studio', 'minimal_db-dev-r4158.dbstudio'), 'utf8')
    )
    assert.equal('host' in minimalParsed.ccloudHandoff, false)
    assert.equal('port' in minimalParsed.ccloudHandoff, false)
    assert.equal('appName' in minimalParsed.ccloudHandoff, false)
    assert.equal('instanceId' in minimalParsed.ccloudHandoff, false)

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('Feature 6b: hub.openInDbStudio focuses target workspace via workspace.open when jumping across workspaces', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-cross-ws-'))
  try {
    const repoA = await createTempRepo(tmp, 'repo-a', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/repo-a.git\n`
    })
    const repoB = await createTempRepo(tmp, 'repo-b', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/repo-b.git\n`
    })

    const callOrder: string[] = []
    const host = mockHost({
      results: {
        'project.list': {
          projects: [
            { id: 'pa', name: 'repo-a', kind: 'git', hostId: 'local', path: repoA },
            { id: 'pb', name: 'repo-b', kind: 'git', hostId: 'local', path: repoB }
          ],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-a',
              kind: 'worktree',
              name: 'main',
              project: 'repo-a',
              projectId: 'pa',
              path: repoA,
              branch: 'main',
              hostId: 'local'
            },
            {
              id: 'ws-b',
              kind: 'worktree',
              name: 'main',
              project: 'repo-b',
              projectId: 'pb',
              path: repoB,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'ws-a',
          branch: 'main',
          displayName: 'repo-a',
          terminals: []
        },
        'workspace.open': (params: { workspaceId: string }) => {
          callOrder.push(`workspace.open:${params.workspaceId}`)
          return { opened: true as const }
        },
        'editor.open': (params: { workspaceId: string; path: string }) => {
          callOrder.push(`editor.open:${params.workspaceId}:${params.path}`)
          return { opened: true as const }
        }
      }
    })

    const worker = await mountWorker(
      {
        default: (orca) => {
          activateWithDeps(orca, {
            findBinary: async () => null,
            now: () => 1_798_200_000_000
          })
        }
      },
      { host }
    )

    const res = await worker.request('hub.openInDbStudio', {
      projectPath: repoB,
      workspaceId: 'ws-a', // stale focused workspace hint — worker resolves ws-b and focuses it!
      clusterId: 50,
      resourceId: 3142,
      engine: 'MySQL',
      database: 'resource_library',
      env: 'fat',
      host: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com',
      port: 3472,
      appName: 'encloud-courseware-bank-api_test',
      instanceId: 33624
    })
    assert.equal(res.ok, true)
    assert.deepEqual(callOrder, [
      'workspace.open:ws-b',
      'editor.open:ws-b:.orca/db-studio/resource_library-fat-r3142.dbstudio'
    ])

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('Multi-env build history fallback (fat -> fatone -> dev), Android callbackOutput extraction, standalone local persistence & cross-cluster push-image guards', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-push-fallback-'))
  try {
    const repoDir = await createTempRepo(tmp, 'encloud-cbank', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/encloud-cbank.git\n`,
      ccloudYml: `version: 1
apps:
  - appId: dubbo-pro
    appName: encloud-courseware-bank-dubbo-provider
    teamId: tid-pro
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
    appUrl: http://ccloud.cvte.com/project/apps?appid=dubbo-pro
  - appId: dubbo-fat
    appName: encloud-courseware-bank-dubbo-provider-test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fat
    displayName: fat
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=dubbo-fat
  - appId: dubbo-fatone
    appName: encloud-courseware-bank-dubbo-provider-test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fatone
    displayName: FATONE
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=dubbo-fatone
  - appId: dubbo-dev
    appName: encloud-courseware-bank-dubbo-provider-test
    teamId: tid-inner
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=dubbo-dev
buildTemplates:
  - templateId: "5236"
    name: encloud-cbank-dubbo-provider
  - templateId: "99002"
    name: standalone-android-app
clusters:
  - id: 50
    name: 内网集群
  - id: 101
    name: 阿里云新集群
`
    })

    const historyProbeOrder: string[] = []
    const pushCalls: string[][] = []
    let clock = 1_798_300_000_000
    let pushParamMode: 'ok' | 'missing' = 'missing'

    const execFileRunner: ExecFileRunner = async (_file, args) => {
      if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }

      if (args[0] === 'build-template' && args[1] === 'detail') {
        const tplId = Number(args[args.indexOf('--tpl-id') + 1])
        if (tplId === 5236) {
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
        return {
          stdout: JSON.stringify({
            data: {
              templateId: 99002,
              teamId: 'tid-inner',
              name: 'standalone-android-app',
              buildName: 'AndroidBuild',
              taskCode: 'BUILD_ANDROID_IMAGE',
              branch: 'main',
              imageRepo: '',
              imageName: ''
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      if (args[0] === 'build' && args[1] === 'history') {
        const appId = args[args.indexOf('--app-id') + 1]
        historyProbeOrder.push(appId)
        // fat has 0 tasks; fatone has a task -> must stop immediately without probing dev!
        if (appId === 'dubbo-fatone') {
          return {
            stdout: JSON.stringify({
              data: {
                appId,
                tplId: 5236,
                tasks: [
                  {
                    taskId: 2833665,
                    state: 50,
                    stateDesc: '成功',
                    triggerTime: clock,
                    caller: 'dev',
                    appId
                  }
                ]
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
                  imageTag: 'fatone-abc123-1228',
                  imageDigest: 'sha256:11223344556677889900aabbccddeeff'
                },
                error: null
              }
            }),
            stderr: '',
            exitCode: 0
          }
        }
        if (taskId === 66001) {
          // Android succeeded build with image: null -> triggers 1x build log read for callbackOutput
          return {
            stdout: JSON.stringify({
              data: { taskId, state: 50, stateDesc: '成功', image: null, error: null }
            }),
            stderr: '',
            exitCode: 0
          }
        }
        if (taskId === 77001) {
          // push-image succeeded with image: null -> MUST NOT call build log, MUST keep pushMeta
          return {
            stdout: JSON.stringify({
              data: { taskId, state: 50, stateDesc: '成功', image: null, error: null }
            }),
            stderr: '',
            exitCode: 0
          }
        }
      }

      if (args[0] === 'build' && args[1] === 'log') {
        const taskId = Number(args[args.indexOf('--task-id') + 1])
        if (taskId === 66001) {
          return {
            stdout: JSON.stringify({
              data: {
                taskId,
                state: 50,
                stateDesc: '成功',
                position: 100,
                content:
                  'callbackOutput[{"downloadUrl":"https://artifactory.gz.cvte.cn/android/app-1.apk","apkList":["app-1.apk"]}]'
              }
            }),
            stderr: '',
            exitCode: 0
          }
        }
      }

      if (args[0] === 'build' && args[1] === 'image-push-parameter') {
        const appId = args[args.indexOf('--app-id') + 1]
        if (pushParamMode === 'missing') {
          return {
            stdout: JSON.stringify({
              data: { appId, imageName: null, remoteRepo: null, lastParamFound: false }
            }),
            stderr: '',
            exitCode: 0
          }
        }
        return {
          stdout: JSON.stringify({
            data: {
              appId,
              imageName: 'encloud-courseware-bank-dubbo-provider',
              remoteRepo: 'encloud_cbank',
              lastParamFound: true
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }

      if (args[0] === 'build' && args[1] === 'push-image') {
        pushCalls.push([...args])
        return {
          stdout: JSON.stringify({ data: { taskId: 77001, state: 0, stateDesc: '调度中' } }),
          stderr: '',
          exitCode: 0
        }
      }

      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const host = mockHost({
      results: {
        'project.list': {
          projects: [{ id: 'p1', name: 'encloud-cbank', kind: 'git', hostId: 'local', path: repoDir }],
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
            execFileRunner,
            now: () => clock,
            buildTemplatesTtlMs: 1_000
          })
        }
      },
      { host }
    )

    await worker.request('hub.checkEnvironment', { force: true })

    // 1. Multi-env history fallback: probes fat -> fatone (hit!) and STOPS before dev
    const loaded = await worker.request('hub.loadBuildTemplates', {
      projectPath: repoDir,
      requestToken: 'fb-1'
    })
    assert.deepEqual(historyProbeOrder, ['dubbo-fat', 'dubbo-fatone'])
    assert.equal(loaded.templateDetails['5236']?.matchedAppId, 'dubbo-fat')
    assert.equal(loaded.templateDetails['5236']?.latestBuild?.image?.imageTag, 'fatone-abc123-1228')

    // 2. Android succeeded build with image: null extracts callbackOutput & persists independently of 10-min TTL
    const androidStatus = await worker.request('hub.getBuildStatus', {
      taskId: 66001,
      kind: 'build',
      templateId: 99002,
      taskCode: 'BUILD_ANDROID_IMAGE'
    })
    assert.equal(androidStatus.ok, true)
    assert.equal(
      androidStatus.task?.logArtifacts?.downloadUrl,
      'https://artifactory.gz.cvte.cn/android/app-1.apk'
    )
    assert.deepEqual(androidStatus.task?.logArtifacts?.apkList, ['app-1.apk'])

    // Advance clock past detail cache TTL -> standalone local build record STILL survives in loadProject & loadBuildTemplates!
    clock += 5_000
    const snapAfterExpiry = await worker.request('hub.loadProject', {
      mode: 'manual',
      path: repoDir
    })
    assert.equal(snapAfterExpiry.localLatestBuilds?.['99002']?.taskId, 66001)
    assert.equal(
      snapAfterExpiry.localLatestBuilds?.['99002']?.logArtifacts?.downloadUrl,
      'https://artifactory.gz.cvte.cn/android/app-1.apk'
    )

    // 3. Push-image guards: PRO blocked, unconfirmed blocked, same-cluster blocked, lastParamFound=false hard-blocked!
    const proPushParam = await worker.request('hub.getImagePushParameter', {
      projectPath: repoDir,
      sourceAppId: 'dubbo-pro'
    })
    assert.equal(proPushParam.ok, false)
    assert.equal(proPushParam.blocked, true)

    const unconfirmedPush = await worker.request('hub.pushAppImage', {
      confirmed: false,
      projectPath: repoDir,
      sourceAppId: 'dubbo-fat',
      imageTag: 'fatone-abc123-1228',
      dstClusterId: 101
    })
    assert.equal(unconfirmedPush.blocked, true)

    const sameClusterPush = await worker.request('hub.pushAppImage', {
      confirmed: true,
      projectPath: repoDir,
      sourceAppId: 'dubbo-fat',
      imageTag: 'fatone-abc123-1228',
      dstClusterId: 50
    })
    assert.equal(sameClusterPush.blocked, true)

    const missingParamPush = await worker.request('hub.pushAppImage', {
      confirmed: true,
      projectPath: repoDir,
      sourceAppId: 'dubbo-fat',
      imageTag: 'fatone-abc123-1228',
      dstClusterId: 101
    })
    assert.equal(missingParamPush.ok, false)
    assert.equal(missingParamPush.blocked, true)
    assert.equal(missingParamPush.lastParamMissing, true)
    assert.equal(missingParamPush.sourceAppUrl, 'http://ccloud.gz.cvte.cn/project/apps?appid=dubbo-fat')
    assert.equal(pushCalls.length, 0, 'lastParamFound=false MUST hard-block before calling push-image')

    // 4. When lastParamFound=true -> pushAppImage executes once with --yes & getBuildStatus preserves pushMeta on image:null
    pushParamMode = 'ok'
    const okPush = await worker.request('hub.pushAppImage', {
      confirmed: true,
      projectPath: repoDir,
      sourceAppId: 'dubbo-fat',
      imageTag: 'fatone-abc123-1228',
      dstClusterId: 101
    })
    assert.equal(okPush.ok, true)
    assert.equal(okPush.task?.taskId, 77001)
    assert.equal(okPush.task?.kind, 'push-image')
    assert.equal(pushCalls.length, 1)
    assert.deepEqual(pushCalls[0].slice(0, 9), [
      'build',
      'push-image',
      '--yes',
      '--app-id',
      'dubbo-fat',
      '--image-tag',
      'fatone-abc123-1228',
      '--dst-cluster-id',
      '101'
    ])

    const pushStatus = await worker.request('hub.getBuildStatus', {
      taskId: 77001,
      kind: 'push-image',
      appId: 'dubbo-fat',
      pushMeta: okPush.task?.pushMeta ?? null
    })
    assert.equal(pushStatus.ok, true)
    assert.equal(pushStatus.task?.kind, 'push-image')
    assert.equal(pushStatus.task?.phase, 'succeeded')
    assert.equal(pushStatus.task?.image, null)
    assert.equal(pushStatus.task?.pushMeta?.remoteRepo, 'encloud_cbank')
    assert.equal(pushStatus.task?.pushMeta?.dstClusterName, '阿里云新集群')

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('Feature 1b: canary status/start/control, app version create/delete, traffic weights, PRO guard, validation, auth and runtime cache invalidation', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-canary-'))
  try {
    const repoDir = await createTempRepo(tmp, 'canary-demo', {
      gitConfig: `[remote "origin"]\n\turl = git@gitlab.gz.cvte.cn:t/canary-demo.git\n`,
      ccloudYml: `version: 1
apps:
  - appId: app-dev-1
    appName: canary-demo-server-test
    teamId: team-inner
    teamName: EN-CLOUD
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-dev-1
  - appId: app-pro-1
    appName: canary-demo-server
    teamId: team-pro
    teamName: EN-Web
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
    appUrl: http://ccloud.cvte.com/project/apps?appid=app-pro-1
`
    })

    const allCalls: string[][] = []
    const runtimeDetailCalls: string[][] = []
    let authExpired = false
    const execFileRunner: ExecFileRunner = async (_file, args) => {
      allCalls.push([...args])
      if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'team' && args[1] === 'list') {
        return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }
      }
      if (args[0] === 'app' && args[1] === 'detail') {
        runtimeDetailCalls.push([...args])
        return {
          stdout: JSON.stringify({
            data: {
              versions: [
                {
                  appVersionId: 'ver-1',
                  versionNum: 1,
                  versionName: 'v1',
                  scenario: 'RELEASE',
                  trafficState: 'ENABLE',
                  trafficWeight: 100,
                  replicaNum: 2,
                  availableReplicas: 2,
                  unavailableReplicas: 0,
                  imageName: 'canary-demo',
                  imageTag: 'dev-tag-1'
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'app' && args[1] === 'pods') {
        return {
          stdout: JSON.stringify({
            data: [{ podName: 'p1', appVersionId: 'ver-1', phase: 'Running', ready: true, restartCount: 0 }]
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'app' && args[1] === 'images') {
        return {
          stdout: JSON.stringify({ data: [{ tag: 'dev-tag-1', buildTime: 1700000001000 }] }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'app' && args[1] === 'canary-status') {
        if (authExpired) {
          return { stdout: '', stderr: '[AUTH_REQUIRED] 登录已失效', exitCode: 1 }
        }
        if (args.includes('--job-id')) {
          return {
            stdout: JSON.stringify({
              data: {
                jobId: 501,
                status: 'RUNNING',
                retainAppVersionId: 'ver-1',
                canaryAppVersionId: 'ver-2',
                executions: [{ step: 1, trafficWeight: 10, status: 'DONE' }],
                log: 'canary running'
              }
            }),
            stderr: '',
            exitCode: 0
          }
        }
        return { stdout: '', stderr: '当前应用没有进行中的 canary 发布', exitCode: 1 }
      }
      if (args[0] === 'app' && args[1] === 'canary') {
        return {
          stdout: JSON.stringify({ data: { jobId: 601, canaryAppVersionId: 'ver-canary-9' } }),
          stderr: '',
          exitCode: 0
        }
      }
      if (
        args[0] === 'app' &&
        ['canary-pause', 'canary-resume', 'canary-step-up', 'canary-cancel'].includes(args[1])
      ) {
        return { stdout: JSON.stringify({ data: { jobId: 501 } }), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'app' && args[1] === 'new-app-version') {
        return { stdout: JSON.stringify({ data: { appVersionId: 'abcdef1234567890' } }), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'app' && args[1] === 'delete-app-version') {
        return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '', exitCode: 0 }
      }
      if (args[0] === 'app' && args[1] === 'traffic') {
        return { stdout: JSON.stringify({ data: { ok: true } }), stderr: '', exitCode: 0 }
      }
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }

    const host = mockHost({
      results: {
        'project.list': {
          projects: [{ id: 'p1', name: 'canary-demo', kind: 'git', hostId: 'local', path: repoDir }],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'main',
              project: 'canary-demo',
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
            execFileRunner,
            now: () => 1_700_000_000_000
          })
        }
      },
      { host }
    )

    const base = { projectPath: repoDir, appId: 'app-dev-1', clusterId: 50 }

    // hub.getCanaryStatus: no active job, then active job parsing
    const idle = await worker.request('hub.getCanaryStatus', base)
    assert.equal(idle.ok, true)
    assert.equal(idle.active, false)
    assert.equal(idle.status, null)

    const active = await worker.request('hub.getCanaryStatus', { ...base, jobId: 501 })
    assert.equal(active.ok, true)
    assert.equal(active.active, true)
    assert.equal(active.status?.jobId, 501)
    assert.equal(active.status?.status, 'RUNNING')
    assert.equal(active.status?.canaryAppVersion?.appVersionId, 'ver-2')
    assert.equal(active.status?.executions[0]?.trafficWeight, 10)
    assert.equal(active.status?.log, 'canary running')
    const statusCall = allCalls.filter((a) => a[1] === 'canary-status').pop() ?? []
    assert.ok(statusCall.includes('--job-id') && statusCall.includes('501'))

    // Mutating RPCs MUST hard-block PRO even when caller spoofs envCategory/envType/envName
    const spoof = { envCategory: 'test', envType: 'dev', envName: 'dev' }
    const mutatingBefore = allCalls.filter((a) =>
      ['canary', 'canary-pause', 'canary-resume', 'canary-step-up', 'canary-cancel', 'new-app-version', 'delete-app-version', 'traffic'].includes(a[1])
    ).length
    const proBlockedCases: Array<[string, Record<string, unknown>]> = [
      ['hub.startCanary', { retainAppVersionId: 'ver-1', imageTag: 'dev-tag-1', replicas: 2 }],
      ['hub.controlCanary', { action: 'pause', jobId: 501 }],
      ['hub.createAppVersion', { imageTag: 'dev-tag-1', replicas: 2 }],
      ['hub.deleteAppVersion', { appVersionId: 'ver-old' }],
      ['hub.setAppTraffic', { traffic: [{ appVersionId: 'ver-1', weight: 70 }, { appVersionId: 'ver-2', weight: 30 }] }]
    ]
    for (const [rpc, extra] of proBlockedCases) {
      const res = await worker.request(rpc, { projectPath: repoDir, appId: 'app-pro-1', clusterId: 101, ...spoof, ...extra })
      assert.equal(res.ok, false, `${rpc} PRO blocked ok=false`)
      assert.equal(res.blocked, true, `${rpc} PRO blocked flag`)
      assert.ok(String(res.message ?? '').includes('生产环境（PRO'), `${rpc} blocked message mentions PRO`)
    }
    const mutatingAfter = allCalls.filter((a) =>
      ['canary', 'canary-pause', 'canary-resume', 'canary-step-up', 'canary-cancel', 'new-app-version', 'delete-app-version', 'traffic'].includes(a[1])
    ).length
    assert.equal(mutatingAfter, mutatingBefore, 'PRO-blocked mutating RPCs must not spawn CLI')

    // Client-side validation errors must not spawn CLI mutations
    const invalidCases: Array<[string, Record<string, unknown>, string]> = [
      ['hub.startCanary', { retainAppVersionId: 'ver-1', imageTag: 'dev-tag-1', replicas: 2, trafficSteps: '1,120' }, '流量阶梯'],
      ['hub.startCanary', { retainAppVersionId: 'bad id', imageTag: 'dev-tag-1', replicas: 2 }, '有效的旧版本'],
      ['hub.startCanary', { retainAppVersionId: 'ver-1', imageTag: 'bad tag', replicas: 2 }, '无效的镜像 Tag'],
      ['hub.startCanary', { retainAppVersionId: 'ver-1', imageTag: 'dev-tag-1', replicas: 0 }, '副本数'],
      ['hub.startCanary', { retainAppVersionId: 'ver-1', imageTag: 'dev-tag-1', replicas: 2, intervalSecond: 0 }, '间隔秒数'],
      ['hub.controlCanary', { action: 'explode' as 'pause', jobId: 501 }, '无效的灰发控制动作'],
      ['hub.controlCanary', { action: 'pause', jobId: -5 }, '无效的 jobId'],
      ['hub.createAppVersion', { imageTag: 'bad tag', replicas: 2 }, '无效的镜像 Tag'],
      ['hub.createAppVersion', { imageTag: 'dev-tag-1', replicas: 1001 }, '副本数'],
      ['hub.deleteAppVersion', { appVersionId: 'bad id' }, '无效的 appVersionId'],
      ['hub.setAppTraffic', { traffic: [{ appVersionId: 'ver-1', weight: 70 }, { appVersionId: 'ver-2', weight: 20 }] }, '合计必须为 100（当前 90）'],
      ['hub.setAppTraffic', { traffic: [{ appVersionId: 'ver-1', weight: 50 }, { appVersionId: 'ver-1', weight: 50 }] }, '不能重复'],
      ['hub.setAppTraffic', { traffic: [{ appVersionId: 'ver-1', weight: 100 }] }, '恰好包含两个'],
      ['hub.setAppTraffic', { traffic: [{ appVersionId: 'ver-1', weight: 101 }, { appVersionId: 'ver-2', weight: 0 }] }, '0-100 的整数']
    ]
    for (const [rpc, extra, expected] of invalidCases) {
      const res = await worker.request(rpc, { ...base, ...extra })
      assert.equal(res.ok, false, `${rpc} invalid input rejected`)
      assert.ok(String(res.message ?? '').includes(expected), `${rpc} error mentions "${expected}" (got: ${res.message})`)
    }
    assert.equal(
      allCalls.filter((a) =>
        ['canary', 'canary-pause', 'canary-resume', 'canary-step-up', 'canary-cancel', 'new-app-version', 'delete-app-version', 'traffic'].includes(a[1])
      ).length,
      mutatingBefore,
      'invalid RPC inputs must not spawn CLI mutations'
    )

    // hub.startCanary success: --yes, normalized traffic steps, parsed IDs
    const started = await worker.request('hub.startCanary', {
      ...base,
      retainAppVersionId: 'ver-1',
      imageTag: 'dev-tag-1',
      replicas: 3,
      trafficSteps: '20,10',
      intervalSecond: 15,
      canaryAppVersionId: 'ver-pre-3'
    })
    assert.equal(started.ok, true)
    assert.equal(started.jobId, 601)
    assert.equal(started.canaryAppVersionId, 'ver-canary-9')
    assert.ok(started.message.includes('已创建灰发发布 #601'))
    const startCall = allCalls.filter((a) => a[1] === 'canary').pop() ?? []
    assert.deepEqual(startCall.slice(0, 19), [
      'app',
      'canary',
      '--yes',
      '--app-id',
      'app-dev-1',
      '--cluster-id',
      '50',
      '--retain-app-version-id',
      'ver-1',
      '--image-tag',
      'dev-tag-1',
      '--replicas',
      '3',
      '--traffic-steps',
      '10,20,100',
      '--interval-second',
      '15',
      '--canary-app-version-id',
      'ver-pre-3'
    ])

    // hub.controlCanary: pause has no --yes; other control actions require --yes
    const controlCases: Array<['pause' | 'resume' | 'step-up' | 'cancel', string, boolean, string]> = [
      ['pause', 'canary-pause', false, '暂停灰发'],
      ['resume', 'canary-resume', true, '恢复灰发'],
      ['step-up', 'canary-step-up', true, '推进灰发阶梯'],
      ['cancel', 'canary-cancel', true, '取消灰发']
    ]
    for (const [action, command, expectYes, label] of controlCases) {
      const res = await worker.request('hub.controlCanary', { ...base, action, jobId: 501 })
      assert.equal(res.ok, true, `controlCanary ${action} ok`)
      assert.equal(res.jobId, 501)
      assert.ok(res.message.includes(label), `controlCanary ${action} message label`)
      const call = allCalls.filter((a) => a[1] === command).pop() ?? []
      assert.equal(call[2] === '--yes', expectYes, `controlCanary ${action} --yes flag`)
      assert.ok(call.includes('--job-id') && call.includes('501'), `controlCanary ${action} jobId flag`)
    }

    // hub.createAppVersion: pre flag only for PRE_RELEASE
    const createdRelease = await worker.request('hub.createAppVersion', {
      ...base,
      imageTag: 'dev-tag-1',
      replicas: 2
    })
    assert.equal(createdRelease.ok, true)
    assert.equal(createdRelease.appVersionId, 'abcdef1234567890')
    assert.ok(createdRelease.message.includes('发布版本（RELEASE）'))
    assert.ok(createdRelease.message.includes('abcdef12'))
    const releaseCall = allCalls.filter((a) => a[1] === 'new-app-version').pop() ?? []
    assert.deepEqual(releaseCall.slice(0, 14), [
      'app',
      'new-app-version',
      '--yes',
      '--app-id',
      'app-dev-1',
      '--cluster-id',
      '50',
      '--replicas',
      '2',
      '--image-tag',
      'dev-tag-1',
      '--request-timeout',
      '25'
    ])
    assert.ok(!releaseCall.includes('--pre'))

    const createdPre = await worker.request('hub.createAppVersion', {
      ...base,
      imageTag: 'dev-tag-1',
      replicas: 2,
      pre: true
    })
    assert.equal(createdPre.ok, true)
    assert.ok(createdPre.message.includes('预发版本（PRE_RELEASE）'))
    const preCall = allCalls.filter((a) => a[1] === 'new-app-version').pop() ?? []
    assert.ok(preCall.includes('--pre'))

    // hub.deleteAppVersion
    const deleted = await worker.request('hub.deleteAppVersion', { ...base, appVersionId: 'abcdef1234567890' })
    assert.equal(deleted.ok, true)
    assert.ok(deleted.message.includes('已删除应用版本 abcdef12'))
    const deleteCall = allCalls.filter((a) => a[1] === 'delete-app-version').pop() ?? []
    assert.deepEqual(deleteCall.slice(0, 12), [
      'app',
      'delete-app-version',
      '--yes',
      '--app-id',
      'app-dev-1',
      '--cluster-id',
      '50',
      '--app-version-id',
      'abcdef1234567890',
      '--request-timeout',
      '25'
    ])

    // hub.setAppTraffic
    const trafficRes = await worker.request('hub.setAppTraffic', {
      ...base,
      traffic: [{ appVersionId: 'ver-1', weight: 70 }, { appVersionId: 'ver-2', weight: 30 }]
    })
    assert.equal(trafficRes.ok, true)
    assert.ok(trafficRes.message.includes('ver-1=70%'))
    assert.ok(trafficRes.message.includes('ver-2=30%'))
    const trafficCall = allCalls.filter((a) => a[1] === 'traffic').pop() ?? []
    assert.deepEqual(trafficCall.slice(0, 14), [
      'app',
      'traffic',
      '--yes',
      '--app-id',
      'app-dev-1',
      '--cluster-id',
      '50',
      '--traffic',
      'ver-1=70,ver-2=30',
      '--traffic-type',
      'WEIGHT',
      '--request-timeout',
      '25'
    ])

    // Each successful mutation invalidates the runtime cache
    const runtimeMutations: Array<[string, Record<string, unknown>]> = [
      ['hub.startCanary', { retainAppVersionId: 'ver-1', imageTag: 'dev-tag-1', replicas: 2 }],
      ['hub.controlCanary', { action: 'resume', jobId: 501 }],
      ['hub.createAppVersion', { imageTag: 'dev-tag-1', replicas: 2 }],
      ['hub.deleteAppVersion', { appVersionId: 'ver-old' }],
      ['hub.setAppTraffic', { traffic: [{ appVersionId: 'ver-1', weight: 50 }, { appVersionId: 'ver-2', weight: 50 }] }]
    ]
    for (const [rpc, extra] of runtimeMutations) {
      const warm = await worker.request('hub.getAppRuntime', base)
      assert.equal(warm.ok, true, `getAppRuntime before ${rpc}`)
      const cached = await worker.request('hub.getAppRuntime', base)
      assert.equal(cached.runtime?.fromCache, true, `runtime cached before ${rpc}`)
      const detailBefore = runtimeDetailCalls.length
      const res = await worker.request(rpc, { ...base, ...extra })
      assert.equal(res.ok, true, `${rpc} succeeds for cache invalidation check`)
      const after = await worker.request('hub.getAppRuntime', base)
      assert.ok(after.ok && after.runtime?.fromCache !== true, `${rpc} invalidates runtime cache`)
      assert.equal(runtimeDetailCalls.length, detailBefore + 1, `${rpc} forces runtime refetch`)
    }

    // [AUTH_REQUIRED] 401 marks CLI unauthenticated and subsequent RPCs short-circuit without spawning CLI
    authExpired = true
    const statusSpawnsBefore = allCalls.filter((a) => a[1] === 'canary-status').length
    const authFail = await worker.request('hub.getCanaryStatus', base)
    assert.equal(authFail.ok, false)
    assert.equal(authFail.authRequired, true)
    assert.ok(String(authFail.error ?? '').includes('登录已失效'))
    const statusSpawnsAfterFail = allCalls.filter((a) => a[1] === 'canary-status').length
    assert.equal(statusSpawnsAfterFail, statusSpawnsBefore + 1)
    const authShortCircuit = await worker.request('hub.getCanaryStatus', base)
    assert.equal(authShortCircuit.ok, false)
    assert.equal(authShortCircuit.authRequired, true)
    assert.equal(
      allCalls.filter((a) => a[1] === 'canary-status').length,
      statusSpawnsAfterFail,
      'Unauthenticated status must short-circuit subsequent CLI calls'
    )

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

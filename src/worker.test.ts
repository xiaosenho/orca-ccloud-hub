// Worker integration tests using Orca's mountWorker + mockHost + temp local repos.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { DETAILS_STORAGE_KEY } from './cache.ts'
import type { ExecFileRunner } from './ccloud-cli.ts'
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

test('hub.loadProject performs 0 CLI spawns while returning cluster names and .ccloud.yml DB links', async () => {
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

    const listRes = await worker.request('hub.listProjects')
    assert.equal(listRes.projects.length, 1)
    assert.equal(listRes.projects[0].name, 'demo-mars')

    const snap = await worker.request('hub.loadProject', { mode: 'auto', workspaceId: 'ws-1' })
    assert.equal(cliSpawns, 0, 'Workspace/project load must spawn 0 CLI processes')
    assert.equal(snap.project?.name, 'demo-mars')
    assert.equal(snap.focusedBranch, 'release')
    assert.equal(snap.git?.webUrl, 'https://gitlab.gz.cvte.cn/t/demo-mars')
    assert.equal(snap.ccloudStatus, 'ok')
    assert.equal(snap.apps.length, 2)
    assert.equal(snap.apps[0].clusterName, '内网集群')
    assert.equal(snap.apps[1].clusterName, 'azure德国新集群')
    assert.equal(snap.apps[1].databases.length, 1)
    assert.equal(snap.apps[1].databases[0].identity, 'class_pro_server_eur')
    assert.equal(snap.apps[1].databases[0].exactDeepLink, true)
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('hub.loadAppDetails reconciles local Apollo app.id, merges APM DB deps, caches v2 without secrets, and cancels stale requests', async () => {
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
  - appId: a2
    appName: svc-a2
    clusterId: 50
    envType: dev
    envName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=a2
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
      masterHost: orders-mysql-master.hz.cvte.cn
      teamId: tid-b
`
    })

    const calls: string[][] = []
    const execFileRunner: ExecFileRunner = async (_file, args, opts) => {
      calls.push([...args])
      if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }

      const appId = args[args.indexOf('--app-id') + 1]
      if (appId === 'a1' || appId === 'a2') {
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
        if (opts.signal?.aborted) {
          return { stdout: '', stderr: '', exitCode: 1, aborted: true }
        }
      }

      if (args[0] === 'observe' && args[1] === 'dependencies') {
        return {
          stdout: JSON.stringify({
            data: {
              dependencies: [
                {
                  callTypeName: 'MYSQL',
                  calleeHost: 'orders-mysql-master.hz.cvte.cn',
                  db: 'orders_db'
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
              logSystemUrl: `https://ccloud.cvte.com/coop/log-query?app=${appId}`,
              apmUrl: `/cloud/api/v1/apps/${appId}/redirect/apm`,
              containerMonitorUrl: `/cloud/api/v1/apps/${appId}/redirect/app-monitor`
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

    const env = await worker.request('hub.checkEnvironment', { force: true })
    assert.equal(env.state, 'ready')

    // Start slow fetch for repoA, then immediately switch to repoB -> repoA must be cancelled!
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
    assert.equal(fastB.cancelled, false)
    const detailB = fastB.details['101:b1']
    assert.ok(detailB)
    // Local repo `app.id` overrode stale CCloud apolloAppId and rewrote apolloUrl!
    assert.equal(detailB.apolloAppId, 'local-apollo-b')
    assert.equal(detailB.apolloSource, 'local')
    assert.equal(detailB.apolloUrl, 'http://portal.conf.cvte.com/config.html?appid=local-apollo-b')
    assert.equal(detailB.namespace, 'team-pro-eur')
    // APM DB merged with `.ccloud.yml` resource -> exact FastQuery deep-link!
    assert.equal(detailB.databases.length, 1)
    assert.equal(detailB.databases[0].identity, 'orders_db')
    assert.equal(detailB.databases[0].instanceId, 7001)
    assert.equal(detailB.databases[0].exactDeepLink, true)
    assert.equal(
      detailB.databases[0].fastQueryUrl,
      'http://ccloud.cvte.com/coop/fast-query?clusterId=101&teamId=tid-b&resourceType=MySQL&instanceId=7001&identity=orders_db'
    )

    // Verify storage contains cached summary and ZERO secret leakage
    const stored = host.data().storage[DETAILS_STORAGE_KEY]
    assert.ok(stored)
    assert.equal(JSON.stringify(stored).includes('do-not-store'), false)
    assert.equal(JSON.stringify(stored).includes('envConfigList'), false)

    // Second request for repoB hits TTL cache (0 new CLI calls!)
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
      () => worker.request('hub.initCcloudConfig', { projectPath: outsider }),
      (err: unknown) => (err as { code?: string })?.code === 'not_permitted'
    )

    const before = await worker.request('hub.loadProject', { mode: 'manual', path: repoDir })
    assert.equal(before.ccloudStatus, 'missing')
    assert.equal(before.git?.hasStandardScpSshRemote, false)
    assert.equal(
      before.git?.suggestedSshRemoteCommand,
      'git remote add ccloud git@gitlab.gz.cvte.cn:t/encloud-courseware.git'
    )
    assert.equal(initCalledWith, null)

    const initRes = await worker.request('hub.initCcloudConfig', { projectPath: repoDir })
    assert.equal(initRes.ok, true)
    assert.deepEqual(initCalledWith, ['config', 'init'])
    assert.equal(initRes.snapshot?.ccloudStatus, 'ok')
    assert.equal(initRes.snapshot?.apps.length, 1)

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
          activateWithDeps(orca, {
            findBinary: async () => null
          })
        }
      },
      { host, events: ['workspace.changed', 'workspace.created', 'workspace.removed'] }
    )

    // Resolve `project:<projectId>` style workspaceId emitted by Orca for project-root contexts
    const projSnap = await worker.request('hub.loadProject', {
      mode: 'auto',
      workspaceId: 'project:proj-b'
    })
    assert.equal(projSnap.project?.name, 'repo-beta')

    // Emit duplicate terminal updates on ws-a, then switch to project:proj-b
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
    assert.deepEqual(firstPosts[0]?.payload, {
      workspaceId: 'ws-a',
      branch: 'main',
      displayName: 'main'
    })

    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'project:proj-b',
        branch: 'release',
        displayName: 'repo-beta',
        terminals: []
      }
    })
    await new Promise((r) => setTimeout(r, 120))
    const allPosts = worker.posts.filter((p) => p.event === 'hub.workspaceChanged')
    assert.equal(allPosts.length, 2)
    assert.deepEqual(allPosts[1]?.payload, {
      workspaceId: 'project:proj-b',
      branch: 'release',
      displayName: 'repo-beta'
    })

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

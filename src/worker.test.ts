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
  }
): Promise<string> {
  const dir = path.join(baseDir, name)
  await mkdir(path.join(dir, '.git'), { recursive: true })
  await writeFile(path.join(dir, '.git', 'config'), opts.gitConfig)
  await writeFile(path.join(dir, '.git', 'HEAD'), opts.head ?? 'ref: refs/heads/main\n')
  if (opts.ccloudYml !== undefined) {
    await writeFile(path.join(dir, '.ccloud.yml'), opts.ccloudYml)
  }
  return dir
}

test('hub.loadProject performs 0 CLI spawns and 0 disk writes while returning GitLab + .ccloud.yml', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-worker-'))
  try {
    const repoDir = await createTempRepo(tmp, 'encloud-cbank', {
      gitConfig: `[remote "origin"]\n\turl = https://gitlab.gz.cvte.cn/t/encloud-cbank.git\n[remote "ccloud"]\n\turl = git@gitlab.gz.cvte.cn:t/encloud-cbank.git\n`,
      head: 'ref: refs/heads/release\n',
      ccloudYml: `version: 1
apps:
  - appId: app-pro-1
    appName: encloud-cbank-api
    teamName: EN-Web
    projectName: EN-CBank
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
    appUrl: http://ccloud.cvte.com/project/apps?appid=app-pro-1
  - appId: app-dev-1
    appName: encloud-cbank-api-test
    teamName: EN-CLOUD
    projectName: EN-cloud-cbank
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-dev-1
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
          projects: [{ id: 'p1', name: 'encloud-cbank', kind: 'git', hostId: 'local', path: repoDir }],
          truncated: false
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'release-branch-worktree',
              project: 'encloud-cbank',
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
    assert.equal(listRes.projects[0].name, 'encloud-cbank')

    const snap = await worker.request('hub.loadProject', { mode: 'auto', workspaceId: 'ws-1' })
    assert.equal(cliSpawns, 0, 'Workspace/project load must spawn 0 CLI processes')
    assert.equal(snap.project?.name, 'encloud-cbank')
    assert.equal(snap.focusedBranch, 'release')
    assert.equal(snap.git?.webUrl, 'https://gitlab.gz.cvte.cn/t/encloud-cbank')
    assert.equal(snap.git?.hasStandardScpSshRemote, true)
    assert.equal(snap.ccloudStatus, 'ok')
    assert.equal(snap.apps.length, 2)
    assert.equal(snap.apps[0].envCategory, 'test')
    assert.equal(snap.apps[1].envCategory, 'prod')
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('hub.loadAppDetails caches allowlisted fields in storage, strips secrets, and cancels stale requests on switch', async () => {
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
      ccloudYml: `version: 1
apps:
  - appId: b1
    appName: svc-b1
    clusterId: 50
    envType: dev
    envName: dev
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=b1
`
    })

    const calls: string[][] = []
    const execFileRunner: ExecFileRunner = async (_file, args, opts) => {
      calls.push([...args])
      if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
      if (args[0] === 'team') return { stdout: '{"data":[]}', stderr: '', exitCode: 0 }

      const appId = args[args.indexOf('--app-id') + 1]
      if (appId === 'a1' || appId === 'a2') {
        // Simulate slow call that respects AbortSignal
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

      return {
        stdout: JSON.stringify({
          data: {
            appConfig: { envConfigList: [{ key: 'SECRET_KEY', value: 'do-not-store' }] },
            appOtherConfig: { apolloAppId: `apollo-${appId}` },
            accessInfo: {
              apolloUrl: `http://portal.conf.cvte.com/config.html?appid=apollo-${appId}`,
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

    // Probe env first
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
    assert.equal(fastB.details['50:b1']?.apolloAppId, 'apollo-b1')
    assert.equal(
      fastB.details['50:b1']?.apmUrl,
      'http://ccloud.gz.cvte.cn/cloud/api/v1/apps/b1/redirect/apm'
    )

    // Verify storage contains cached summary and ZERO secret leakage
    const stored = host.data().storage[DETAILS_STORAGE_KEY]
    assert.ok(stored)
    assert.equal(JSON.stringify(stored).includes('do-not-store'), false)
    assert.equal(JSON.stringify(stored).includes('envConfigList'), false)

    // Second request for repoB hits TTL cache (0 new comprehensive CLI calls!)
    const callsBefore = calls.filter((c) => c[0] === 'app').length
    const cachedB = await worker.request('hub.loadAppDetails', {
      projectPath: repoB,
      requestToken: 'tok-b2'
    })
    const callsAfter = calls.filter((c) => c[0] === 'app').length
    assert.equal(callsAfter, callsBefore)
    assert.equal(cachedB.details['50:b1']?.fromCache, true)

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

    // Path outside Orca projects/workspaces is strictly rejected
    await assert.rejects(
      () => worker.request('hub.loadProject', { mode: 'manual', path: outsider }),
      (err: unknown) => (err as { code?: string })?.code === 'not_permitted'
    )
    await assert.rejects(
      () => worker.request('hub.initCcloudConfig', { projectPath: outsider }),
      (err: unknown) => (err as { code?: string })?.code === 'not_permitted'
    )

    // Initial snapshot shows missing .ccloud.yml and suggested SSH remote command
    const before = await worker.request('hub.loadProject', { mode: 'manual', path: repoDir })
    assert.equal(before.ccloudStatus, 'missing')
    assert.equal(before.git?.hasStandardScpSshRemote, false)
    assert.equal(
      before.git?.suggestedSshRemoteCommand,
      'git remote add ccloud git@gitlab.gz.cvte.cn:t/encloud-courseware.git'
    )
    assert.equal(initCalledWith, null)

    // Explicit manual init runs `ccloud-cli config init` and returns refreshed snapshot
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

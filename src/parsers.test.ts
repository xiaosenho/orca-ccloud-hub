// Unit tests for URL safety, Git remote normalization, .git reader, .ccloud.yml parser & cache,
// app comprehensive allowlist extraction, TTL cache, and project deduplication/security.
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, test } from 'orca/testing'
import { appDetailKey, ComprehensiveDetailsCache, DETAILS_STORAGE_KEY } from './cache.ts'
import {
  findCCloudCliBinary,
  parseAppComprehensiveOutput,
  probeCCloudCliEnvironment,
  runWithConcurrency
} from './ccloud-cli.ts'
import { CCloudYamlCache, classifyEnvCategory, parseCCloudYaml } from './ccloud-yml.ts'
import { parseGitConfigRemotes, parseGitHead, readLocalGitInfo } from './git.ts'
import { buildLocalProjectCatalog, validateAllowedProjectPath } from './projects.ts'
import {
  buildSuggestedCcloudRemoteCommand,
  isStandardScpSshRemote,
  normalizeGitRemoteUrl,
  resolveExternalUrl,
  sanitizeExternalUrl
} from './url.ts'

describe('url.ts — external URL safety & Git remote normalization', () => {
  test('allows only http: and https: and rejects unsafe protocols and embedded credentials', () => {
    assert.equal(sanitizeExternalUrl('https://gitlab.gz.cvte.cn/a/b'), 'https://gitlab.gz.cvte.cn/a/b')
    assert.equal(
      sanitizeExternalUrl('http://portal.conf.cvte.com/config.html?appid=en-cbank-server'),
      'http://portal.conf.cvte.com/config.html?appid=en-cbank-server'
    )
    assert.equal(sanitizeExternalUrl('javascript:alert(1)'), null)
    assert.equal(sanitizeExternalUrl('file:///etc/passwd'), null)
    assert.equal(sanitizeExternalUrl('data:text/html,<script>alert(1)</script>'), null)
    assert.equal(sanitizeExternalUrl('ftp://files.cvte.com/a'), null)
    assert.equal(sanitizeExternalUrl('https://user:secret@gitlab.gz.cvte.cn/a/b'), null)
    assert.equal(sanitizeExternalUrl('https://gitlab.gz.cvte.cn/a\nb'), null)
  })

  test('resolves single-slash relative URLs against appUrl origin and blocks protocol-relative URLs', () => {
    const resolved = resolveExternalUrl(
      '/cloud/api/v1/team/t1/apps/a1/redirect/apm',
      'http://ccloud.cvte.com/project/apps?appid=a1'
    )
    assert.equal(resolved, 'http://ccloud.cvte.com/cloud/api/v1/team/t1/apps/a1/redirect/apm')
    assert.equal(resolveExternalUrl('//evil.example/steal', 'http://ccloud.cvte.com/project/apps'), null)
    assert.equal(resolveExternalUrl('javascript:void(0)', 'http://ccloud.cvte.com/project/apps'), null)
    assert.equal(resolveExternalUrl('/cloud/api/apm', null), null)
  })

  test('normalizes SCP SSH, ssh:// with port, and https/http Git remotes', () => {
    const scp = normalizeGitRemoteUrl('git@gitlab.gz.cvte.cn:media/hve/dev/seewo-easygraph.git')
    assert.deepEqual(scp, {
      host: 'gitlab.gz.cvte.cn',
      repoPath: 'media/hve/dev/seewo-easygraph',
      webUrl: 'https://gitlab.gz.cvte.cn/media/hve/dev/seewo-easygraph',
      mergeRequestsUrl: 'https://gitlab.gz.cvte.cn/media/hve/dev/seewo-easygraph/-/merge_requests',
      pipelinesUrl: 'https://gitlab.gz.cvte.cn/media/hve/dev/seewo-easygraph/-/pipelines'
    })

    const sshUrl = normalizeGitRemoteUrl('ssh://git@gitlab.gz.cvte.cn:2222/t/team/repo.git')
    assert.equal(sshUrl?.webUrl, 'https://gitlab.gz.cvte.cn/t/team/repo')
    assert.equal(sshUrl?.mergeRequestsUrl, 'https://gitlab.gz.cvte.cn/t/team/repo/-/merge_requests')

    const httpsNoGit = normalizeGitRemoteUrl(
      'https://oauth2:glpat-secret@gitlab.gz.cvte.cn/t/encloud-cbank'
    )
    assert.equal(httpsNoGit?.webUrl, 'https://gitlab.gz.cvte.cn/t/encloud-cbank')
    assert.equal(httpsNoGit?.pipelinesUrl, 'https://gitlab.gz.cvte.cn/t/encloud-cbank/-/pipelines')

    const httpWithPort = normalizeGitRemoteUrl('http://git.local:8080/org/app.git')
    assert.equal(httpWithPort?.webUrl, 'http://git.local:8080/org/app')
  })

  test('detects standard SCP SSH remote and builds git remote add ccloud command', () => {
    assert.equal(isStandardScpSshRemote('git@gitlab.gz.cvte.cn:t/encloud/cbank.git'), true)
    assert.equal(isStandardScpSshRemote('https://gitlab.gz.cvte.cn/t/encloud/cbank.git'), false)
    assert.equal(isStandardScpSshRemote('ssh://git@gitlab.gz.cvte.cn:2222/t/encloud/cbank.git'), false)
    assert.equal(isStandardScpSshRemote('git@gitlab.gz.cvte.cn:t/encloud/cbank'), false)

    assert.equal(
      buildSuggestedCcloudRemoteCommand('gitlab.gz.cvte.cn', 't/encloud/cbank'),
      'git remote add ccloud git@gitlab.gz.cvte.cn:t/encloud/cbank.git'
    )
  })
})

describe('git.ts — pure fs .git/config & worktree reader', () => {
  test('parses remotes, HEAD, and missing SCP SSH remote warning in normal repo and worktree', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-git-'))
    try {
      // Standard repo with HTTPS origin only (missing SCP SSH remote)
      const repoDir = path.join(tmp, 'my-service')
      await mkdir(path.join(repoDir, '.git'), { recursive: true })
      await writeFile(
        path.join(repoDir, '.git', 'config'),
        `[core]\n\tbare = false\n[remote "origin"]\n\turl = https://gitlab.gz.cvte.cn/t/team/my-service.git\n`
      )
      await writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/nav\n')

      const info = await readLocalGitInfo(repoDir)
      assert.equal(info.repoName, 'my-service')
      assert.equal(info.branch, 'feat/nav')
      assert.equal(info.webUrl, 'https://gitlab.gz.cvte.cn/t/team/my-service')
      assert.equal(info.hasStandardScpSshRemote, false)
      assert.equal(
        info.suggestedSshRemoteCommand,
        'git remote add ccloud git@gitlab.gz.cvte.cn:t/team/my-service.git'
      )

      // Worktree whose .git is a file pointing to gitdir + commondir
      const wtMetaDir = path.join(repoDir, '.git', 'worktrees', 'wt-1')
      const wtDir = path.join(tmp, 'my-service-wt')
      await mkdir(wtMetaDir, { recursive: true })
      await mkdir(wtDir, { recursive: true })
      await writeFile(path.join(wtMetaDir, 'HEAD'), 'ref: refs/heads/hotfix/123\n')
      await writeFile(path.join(wtMetaDir, 'commondir'), '../..\n')
      await writeFile(path.join(wtDir, '.git'), `gitdir: ${wtMetaDir}\n`)

      const wtInfo = await readLocalGitInfo(wtDir)
      assert.equal(wtInfo.branch, 'hotfix/123')
      assert.equal(wtInfo.webUrl, 'https://gitlab.gz.cvte.cn/t/team/my-service')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('parseGitConfigRemotes and parseGitHead handle edge cases', () => {
    const remotes = parseGitConfigRemotes(
      '[remote "origin"]\n  url = "git@gitlab.gz.cvte.cn:a/b.git"\n[remote "ccloud"]\n  url = git@gitlab.gz.cvte.cn:a/b.git\n'
    )
    assert.equal(remotes.length, 2)
    assert.equal(parseGitHead('0123456789abcdef0123456789abcdef01234567\n'), '0123456')
  })
})

describe('ccloud-yml.ts — parser, nested resources isolation, env grouping & mtimeMs/size cache', () => {
  test('parses apps accurately while ignoring nested resources and sibling top-level sections', () => {
    const sample = `version: 1
apps:
  - appId: app-pro
    appName: cbank-api
    teamId: tid-pro
    teamName: EN-Web
    projectId: pid-pro
    projectName: EN-CBank
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
    appUrl: http://ccloud.cvte.com/project/apps?appid=app-pro
    resources:
      - resourceType: RocketMQ
        clusterId: 50
        teamId: wrong-team
        appName: should-be-ignored
  - appId: app-fat
    appName: cbank-api-test
    teamName: EN-CLOUD
    projectName: EN-cloud-cbank
    clusterId: 50
    envType: fat
    envName: fatone
    displayName: FATONE
    appUrl: http://ccloud.gz.cvte.cn/project/apps?appid=app-fat
  - appId: app-dev
    appName: cbank-api-dev
    clusterId: 50
    envType: dev
    envName: dev
    appUrl: javascript:alert(1)
buildTemplates:
  - templateId: "14562"
    appName: not-an-app
clusters:
  - id: 50
    name: 内网集群
`
    const apps = parseCCloudYaml(sample)
    assert.equal(apps.length, 3)

    // Sorted: dev -> fatone -> pro
    assert.equal(apps[0].appId, 'app-dev')
    assert.equal(apps[0].envCategory, 'test')
    assert.equal(apps[0].appUrl, null) // unsafe javascript: URL stripped!

    assert.equal(apps[1].appId, 'app-fat')
    assert.equal(apps[1].envCategory, 'test')
    assert.equal(apps[1].displayName, 'FATONE')

    assert.equal(apps[2].appId, 'app-pro')
    assert.equal(apps[2].envCategory, 'prod')
    assert.equal(apps[2].clusterId, 101) // NOT overwritten by nested resource clusterId: 50!
    assert.equal(apps[2].teamId, 'tid-pro') // NOT overwritten by nested resource teamId!
    assert.equal(apps[2].appName, 'cbank-api')
  })

  test('handles empty apps: [] and classifies environments cleanly', () => {
    assert.deepEqual(parseCCloudYaml('version: 1\napps: []\n'), [])
    assert.equal(classifyEnvCategory('pro', 'pro'), 'prod')
    assert.equal(classifyEnvCategory('PROD', 'prod'), 'prod')
    assert.equal(classifyEnvCategory('dev', 'dev'), 'test')
    assert.equal(classifyEnvCategory('fat', 'fatone'), 'test')
    assert.equal(classifyEnvCategory('uat', 'uat'), 'test')
  })

  test('caches parsed result by mtimeMs/size and refreshes when modified', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-yml-'))
    try {
      const cache = new CCloudYamlCache()
      const missing = await cache.readProject(tmp)
      assert.equal(missing.status, 'missing')

      const filePath = path.join(tmp, '.ccloud.yml')
      await writeFile(
        filePath,
        'version: 1\napps:\n  - appId: a1\n    appName: svc\n    clusterId: 50\n    envType: dev\n    envName: dev\n'
      )
      const first = await cache.readProject(tmp)
      assert.equal(first.status, 'ok')
      assert.equal(first.fromCache, false)
      assert.equal(first.apps.length, 1)

      const second = await cache.readProject(tmp)
      assert.equal(second.fromCache, true)
      assert.equal(second.apps.length, 1)

      // Modify content and bump mtime
      await writeFile(filePath, 'version: 1\napps: []\n')
      const future = new Date(Date.now() + 5000)
      await utimes(filePath, future, future)

      const third = await cache.readProject(tmp)
      assert.equal(third.fromCache, false)
      assert.equal(third.status, 'empty')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('ccloud-cli.ts — allowlist parser, env probe & concurrency cap', () => {
  test('extracts only allowlisted links/apolloAppId and drops envConfigList & unsafe URLs', () => {
    const raw = JSON.stringify({
      resource: 'app',
      action: 'comprehensive',
      data: {
        appId: 'app-1',
        appConfig: {
          envConfigList: [
            { key: 'DB_PASSWORD', value: 'super-secret-password' },
            { key: 'ACCESS_TOKEN', value: 'tok_live_123' }
          ]
        },
        appOtherConfig: {
          apolloAppId: 'en-cbank-server'
        },
        accessInfo: {
          apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=en-cbank-server',
          logSystemUrl: 'https://ccloud.cvte.com/coop/log-query?cluster=101',
          apmUrl: '/cloud/api/v1/team/t1/apps/app-1/redirect/apm',
          containerMonitorUrl: '/cloud/api/v1/team/t1/apps/app-1/redirect/app-monitor',
          nginxAccessLogUrl: 'javascript:alert(9)',
          monitorDetailInfo: {
            containerMonitorUrl: 'https://monitor.cvte.com/grafana/d/abc?orgId=22'
          }
        }
      }
    })

    const summary = parseAppComprehensiveOutput(
      raw,
      'app-1',
      101,
      'http://ccloud.cvte.com/project/apps?appid=app-1',
      1000
    )
    assert.ok(summary)
    assert.equal(summary.apolloAppId, 'en-cbank-server')
    assert.equal(summary.apolloUrl, 'http://portal.conf.cvte.com/config.html?appid=en-cbank-server')
    assert.equal(summary.apmUrl, 'http://ccloud.cvte.com/cloud/api/v1/team/t1/apps/app-1/redirect/apm')
    assert.equal(
      summary.containerMonitorUrl,
      'http://ccloud.cvte.com/cloud/api/v1/team/t1/apps/app-1/redirect/app-monitor'
    )
    assert.equal(summary.grafanaContainerMonitorUrl, 'https://monitor.cvte.com/grafana/d/abc?orgId=22')
    assert.equal(summary.nginxAccessLogUrl, null) // javascript: rejected!

    const serialized = JSON.stringify(summary)
    assert.equal(serialized.includes('super-secret-password'), false)
    assert.equal(serialized.includes('envConfigList'), false)
    assert.equal(serialized.includes('tok_live_123'), false)

    // Unresolved Apollo placeholder URL when apolloAppId is null must be ignored
    const unresolvedRaw = JSON.stringify({
      data: {
        appOtherConfig: { apolloAppId: null },
        accessInfo: {
          apolloUrl: 'http://inner-portal.conf.cvte.com/config.html?appid=${app.appOtherConfig.apolloAppId}'
        }
      }
    })
    const unresolvedSummary = parseAppComprehensiveOutput(
      unresolvedRaw,
      'app-front',
      50,
      'http://ccloud.gz.cvte.cn/project/apps?appid=app-front',
      1000
    )
    assert.equal(unresolvedSummary?.apolloAppId, null)
    assert.equal(unresolvedSummary?.apolloUrl, null)
  })

  test('detects missing CLI and [AUTH_REQUIRED] cleanly', async () => {
    const missing = await probeCCloudCliEnvironment({
      findBinary: async () => null
    })
    assert.equal(missing.state, 'missing')

    const unauth = await probeCCloudCliEnvironment({
      findBinary: async () => '/Users/dev/.local/bin/ccloud-cli',
      execFileRunner: async (_file, args) => {
        if (args[0] === '--version') return { stdout: '2.2.1\n', stderr: '', exitCode: 0 }
        return {
          stdout: '',
          stderr: '[AUTH_REQUIRED] 当前未登录 | 请先执行 ccloud-cli auth login\n',
          exitCode: 1
        }
      }
    })
    assert.equal(unauth.state, 'unauthenticated')
    assert.equal(unauth.version, '2.2.1')

    const binPath = await findCCloudCliBinary(
      { PATH: '/custom/bin' },
      '/Users/tester',
      async (p) => p === '/Users/tester/.local/bin/ccloud-cli'
    )
    assert.equal(binPath, '/Users/tester/.local/bin/ccloud-cli')
  })

  test('runWithConcurrency enforces concurrency limit and respects AbortSignal', async () => {
    let active = 0
    let maxActive = 0
    const completed: number[] = []
    const ac = new AbortController()

    await runWithConcurrency(
      [1, 2, 3, 4, 5],
      2,
      async (item) => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 15))
        completed.push(item)
        active--
        if (item === 2) ac.abort()
      },
      ac.signal
    )

    assert.ok(maxActive <= 2)
    assert.ok(completed.length < 5)
  })
})

describe('cache.ts & projects.ts — TTL cache, repo-name deduplication & path allowlist', () => {
  test('ComprehensiveDetailsCache persists to storage and expires past TTL', async () => {
    let clock = 10_000
    const host = mockHost()
    const storageApi = {
      get: async (key: string) => {
        const data = host.data().storage as Record<string, unknown>
        return (data[key] ?? null) as never
      },
      set: async (key: string, value: unknown) => {
        ;(host.data().storage as Record<string, unknown>)[key] = value
      },
      delete: async (key: string) => {
        delete (host.data().storage as Record<string, unknown>)[key]
      },
      keys: async () => Object.keys(host.data().storage),
      onDidChange: () => ({ dispose() {} })
    }

    const backing: Record<string, unknown> = {}
    const fakeStorage = {
      ...storageApi,
      get: async (k: string) => (backing[k] ?? null) as never,
      set: async (k: string, v: unknown) => {
        backing[k] = v
      }
    }

    const cache1 = new ComprehensiveDetailsCache(fakeStorage, { ttlMs: 1000, now: () => clock })
    cache1.set({
      appId: 'a1',
      clusterId: 101,
      apolloAppId: 'en-cbank-server',
      apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=en-cbank-server',
      logSystemUrl: null,
      apmUrl: null,
      containerMonitorUrl: null,
      grafanaContainerMonitorUrl: null,
      nginxAccessLogUrl: null,
      fetchedAt: clock,
      fromCache: false,
      error: null
    })
    await cache1.persist()
    assert.ok(backing[DETAILS_STORAGE_KEY])

    // Hydrate a second instance within TTL
    const cache2 = new ComprehensiveDetailsCache(fakeStorage, { ttlMs: 1000, now: () => clock })
    await cache2.hydrate()
    const hit = cache2.getValid(101, 'a1')
    assert.equal(hit?.apolloAppId, 'en-cbank-server')
    assert.equal(hit?.fromCache, true)

    // Advance clock beyond TTL -> cache miss
    clock += 1500
    assert.equal(cache2.getValid(101, 'a1'), null)
    assert.equal(appDetailKey(101, 'a1'), '101:a1')
  })

  test('deduplicates projects by projectId/realpath, never uses branch as title, and blocks path traversal', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-proj-'))
    try {
      const repoA = path.join(tmp, 'encloud-cbank')
      const repoAWt = path.join(tmp, 'encloud-cbank-wt')
      const outside = path.join(tmp, 'secret-outside')
      await mkdir(repoA, { recursive: true })
      await mkdir(repoAWt, { recursive: true })
      await mkdir(outside, { recursive: true })

      const catalog = await buildLocalProjectCatalog(
        [
          { id: 'p1', name: 'encloud-cbank', kind: 'git', hostId: 'local', path: repoA },
          { id: 'p-ssh', name: 'remote-repo', kind: 'git', hostId: 'ssh:box', path: '/remote/repo' }
        ],
        [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'feat/cbank-user-ban',
            project: 'encloud-cbank',
            projectId: 'p1',
            path: repoAWt,
            branch: 'feat/cbank-user-ban',
            hostId: 'local'
          }
        ]
      )

      // Remote SSH project ignored, worktree deduplicated under p1, primary title is repo name (NOT branch!)
      assert.equal(catalog.projects.length, 1)
      assert.equal(catalog.projects[0].name, 'encloud-cbank')
      assert.notEqual(catalog.projects[0].name, 'feat/cbank-user-ban')
      assert.equal(catalog.projects[0].branch, 'feat/cbank-user-ban')
      assert.deepEqual(catalog.projects[0].workspaceIds, ['ws-1'])

      // Allowed paths pass
      assert.ok(await validateAllowedProjectPath(repoA, catalog))
      assert.ok(await validateAllowedProjectPath(repoAWt, catalog))

      // Outside / traversal path rejected with not_permitted
      await assert.rejects(
        () => validateAllowedProjectPath(outside, catalog),
        (err: unknown) => (err as { code?: string })?.code === 'not_permitted'
      )
      await assert.rejects(
        () => validateAllowedProjectPath(path.join(repoA, '..', 'secret-outside'), catalog),
        (err: unknown) => (err as { code?: string })?.code === 'not_permitted'
      )
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

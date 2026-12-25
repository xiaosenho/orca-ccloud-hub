// Unit tests for URL safety, Apollo URL synthesis, verified FastQuery URL builder,
// local Apollo scanner, .git reader, .ccloud.yml parser (apps/clusters/resources),
// app comprehensive allowlist & Apollo priority, observe dependencies merging,
// TTL cache v2, and project deduplication/security.
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, test } from 'orca/testing'
import {
  parseApolloAppIdFromProperties,
  parseApolloAppIdFromYaml,
  resolveLocalApolloAppId,
  scanLocalApolloConfig
} from './apollo-local.ts'
import { appDetailKey, ComprehensiveDetailsCache, DETAILS_STORAGE_KEY } from './cache.ts'
import {
  findCCloudCliBinary,
  mergeAppDatabases,
  parseAppComprehensiveOutput,
  parseObserveDependenciesOutput,
  probeCCloudCliEnvironment,
  runWithConcurrency
} from './ccloud-cli.ts'
import {
  CCloudYamlCache,
  classifyEnvCategory,
  parseCCloudYaml,
  parseCCloudYamlDocument
} from './ccloud-yml.ts'
import { parseGitConfigRemotes, parseGitHead, readLocalGitInfo } from './git.ts'
import { buildLocalProjectCatalog, validateAllowedProjectPath } from './projects.ts'
import {
  buildApolloUrlWithAppId,
  buildCCloudFastQueryUrl,
  buildSuggestedCcloudRemoteCommand,
  isStandardScpSshRemote,
  normalizeGitRemoteUrl,
  resolveExternalUrl,
  sanitizeApolloAppId,
  sanitizeExternalUrl
} from './url.ts'

describe('url.ts — external URL safety, Apollo URL synthesis & verified FastQuery builder', () => {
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

  test('synthesizes clean Apollo URLs, rewrites stale/empty appid, and filters placeholders', () => {
    assert.equal(sanitizeApolloAppId('${app.appOtherConfig.apolloAppId}'), null)
    assert.equal(sanitizeApolloAppId('null'), null)
    assert.equal(sanitizeApolloAppId('class-pro-server'), 'class-pro-server')

    // Rewrites stale PRO appid
    assert.equal(
      buildApolloUrlWithAppId(
        'http://portal.conf.cvte.com/config.html?appid=bytello-class-mars-server',
        'class-pro-server'
      ),
      'http://portal.conf.cvte.com/config.html?appid=class-pro-server'
    )
    // Rewrites empty TEST appid=
    assert.equal(
      buildApolloUrlWithAppId('http://inner-portal.conf.cvte.com/config.html?appid=', 'class-pro-server'),
      'http://inner-portal.conf.cvte.com/config.html?appid=class-pro-server'
    )
    // Rejects unresolved placeholder & empty appid when no Apollo AppId is resolved
    assert.equal(
      buildApolloUrlWithAppId(
        'http://inner-portal.conf.cvte.com/config.html?appid=${app.appOtherConfig.apolloAppId}',
        null
      ),
      null
    )
    assert.equal(
      buildApolloUrlWithAppId('http://inner-portal.conf.cvte.com/config.html?appid=', null),
      null
    )
  })

  test('builds verified CCloud /coop/fast-query deep-links for SQL DBs and honest Resource Manage links for Redis', () => {
    const exact = buildCCloudFastQueryUrl({
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=abc',
      clusterId: 977,
      teamId: 'tid-1',
      engine: 'MySQL',
      instanceId: 54183,
      identity: 'class_pro_server_eur'
    })
    assert.equal(exact.exactDeepLink, true)
    assert.equal(exact.linkKind, 'fast-query')
    assert.equal(
      exact.fastQueryUrl,
      'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=tid-1&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur'
    )
    assert.equal(exact.url, exact.fastQueryUrl)

    // Redis must NOT receive generic /coop/fast-query disguised as quick-query;
    // it receives its real team Resource Manage console URL instead.
    const redis = buildCCloudFastQueryUrl({
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=abc',
      clusterId: 977,
      teamId: 'tid-1',
      engine: 'Redis',
      instanceId: 54595,
      identity: 'classPro:'
    })
    assert.equal(redis.exactDeepLink, false)
    assert.equal(redis.linkKind, 'resource-manage')
    assert.equal(redis.fastQueryUrl, null)
    assert.equal(redis.consoleUrl, 'http://ccloud.cvte.com/product/resource-manage?tid=tid-1')

    // SQL missing instanceId (APM-only discovery) gets honest fast-query-home fallback
    const apmSql = buildCCloudFastQueryUrl({
      appUrl: 'http://ccloud.cvte.com/project/apps?appid=abc',
      clusterId: 101,
      teamId: 'tid-1',
      engine: 'PolarDB',
      instanceId: null,
      identity: 'resource_library'
    })
    assert.equal(apmSql.exactDeepLink, false)
    assert.equal(apmSql.linkKind, 'fast-query-home')
    assert.equal(apmSql.fastQueryUrl, null)
    assert.equal(apmSql.consoleUrl, 'http://ccloud.cvte.com/coop/fast-query')

    // Missing/unsafe appUrl returns null
    const unsafe = buildCCloudFastQueryUrl({
      appUrl: 'javascript:alert(1)',
      clusterId: 50,
      teamId: 'tid-1',
      engine: 'MySQL',
      instanceId: 123,
      identity: 'test_db'
    })
    assert.equal(unsafe.url, null)
    assert.equal(unsafe.fastQueryUrl, null)
    assert.equal(unsafe.consoleUrl, null)
    assert.equal(unsafe.exactDeepLink, false)
    assert.equal(unsafe.linkKind, 'none')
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

describe('apollo-local.ts — generic local Apollo app.id discovery', () => {
  test('parses app.id from properties and YAML while ignoring comments and placeholders', () => {
    assert.equal(
      parseApolloAppIdFromProperties('# app.id=commented\napp.id = class-pro-server\n'),
      'class-pro-server'
    )
    assert.equal(
      parseApolloAppIdFromProperties('app.id=${APOLLO_APP_ID}\napollo.app.id=my-svc\n'),
      'my-svc'
    )
    assert.equal(
      parseApolloAppIdFromYaml('spring:\n  application:\n    name: demo\napp:\n  id: demo-apollo\n'),
      'demo-apollo'
    )
    assert.equal(parseApolloAppIdFromYaml('app:\n  id: ${ENV_APP_ID}\n'), null)
  })

  test('scans META-INF/app.properties with higher precedence than application.properties and supports multi-module repos', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-apollo-'))
    try {
      // Single-module repo with application.properties
      const single = path.join(tmp, 'single-svc')
      await mkdir(path.join(single, 'src', 'main', 'resources'), { recursive: true })
      await writeFile(
        path.join(single, 'src', 'main', 'resources', 'application.properties'),
        '# apollo\napp.id=service-alpha\napollo.bootstrap.enabled=true\n'
      )
      const singleScan = await scanLocalApolloConfig(single)
      assert.equal(singleScan.uniqueAppId, 'service-alpha')
      assert.equal(resolveLocalApolloAppId(singleScan, 'any-app-name'), 'service-alpha')

      // Multi-module repo with distinct META-INF/app.properties per module
      const multi = path.join(tmp, 'multi-svc')
      await mkdir(path.join(multi, 'mod-api', 'src', 'main', 'resources', 'META-INF'), {
        recursive: true
      })
      await mkdir(path.join(multi, 'mod-worker', 'src', 'main', 'resources', 'META-INF'), {
        recursive: true
      })
      await writeFile(
        path.join(multi, 'mod-api', 'src', 'main', 'resources', 'META-INF', 'app.properties'),
        'app.id=apollo-api\n'
      )
      await writeFile(
        path.join(multi, 'mod-worker', 'src', 'main', 'resources', 'META-INF', 'app.properties'),
        'app.id=apollo-worker\n'
      )
      const multiScan = await scanLocalApolloConfig(multi)
      assert.equal(multiScan.uniqueAppId, null)
      assert.equal(resolveLocalApolloAppId(multiScan, 'mod-api-test'), 'apollo-api')
      assert.equal(resolveLocalApolloAppId(multiScan, 'mod-worker'), 'apollo-worker')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('git.ts — pure fs .git/config & worktree reader', () => {
  test('parses remotes, HEAD, and missing SCP SSH remote warning in normal repo and worktree', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-git-'))
    try {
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

describe('ccloud-yml.ts — apps, clusters, resources parser, DB matching & mtimeMs/size cache', () => {
  test('parses apps, cluster names, and matches per-environment DB resources without cross-contamination', () => {
    const sample = `version: 1
apps:
  - appId: app-eur
    appName: demo-mars-server
    teamId: tid-pro
    teamName: EN-Web
    projectId: pid-eur
    projectName: class-pro-server
    clusterId: 977
    envType: pro
    envName: eur
    displayName: eur
    appUrl: http://ccloud.cvte.com/project/apps?appid=app-eur
    resources:
      - resourceType: RocketMQ
        clusterId: 50
        teamId: wrong-team
        appName: should-be-ignored
  - appId: app-eur-inner
    appName: demo-mars-server
    teamId: tid-pro
    teamName: EN-Web
    projectId: pid-inner
    projectName: class-pro-server
    clusterId: 977
    envType: pro
    envName: inner
    displayName: eurInner
    appUrl: http://ccloud.cvte.com/project/apps?appid=app-eur-inner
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
  - appId: app-dev
    appName: demo-front
    teamId: tid-inner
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
    - resourceType: MySQL
      clusterId: 977
      instanceId: 99999
      resourceId: 8888
      name: unrelated_team_db
      identity: unrelated_team_db
      masterHost: other.azure.cvte.eus
      teamId: tid-pro
    - resourceType: MySQL
      clusterId: 50
      instanceId: 51150
      resourceId: 4156
      name: class_pro_server_test
      identity: class_pro_server_test
      masterHost: mysql8-3-mysql-master-3476.ot1.gz.paas.cvtecs.com
      teamId: tid-inner
    - resourceType: MySQL
      clusterId: 50
      instanceId: 45
      resourceId: 995
      name: encloud_extra_class
      identity: encloud_extra_class
      masterHost: sr-test-mysql-master-1.sr.cvte.cn
      teamId: tid-inner
  Redis:
    - resourceType: Redis
      clusterId: 977
      instanceId: 54595
      resourceId: 7333
      name: "classPro:"
      identity: "classPro:"
      masterHost: redis-master-2.azure.cvte.eus
      teamId: tid-pro
    - resourceType: Redis
      clusterId: 50
      instanceId: 36282
      resourceId: 4160
      name: "classPro:"
      identity: "classPro:"
      masterHost: redis-seewo-test-public-6624-master.paas.cvtecs.com
      teamId: tid-inner
`
    const doc = parseCCloudYamlDocument(sample)
    assert.equal(doc.apps.length, 4)
    assert.equal(doc.clusters[977], 'azure德国新集群')
    assert.equal(doc.resources.length, 6)

    const appDev = doc.apps.find((a) => a.appId === 'app-dev')!
    assert.equal(appDev.appUrl, null)
    assert.equal(appDev.databases.length, 0) // frontend app skipped

    const appTest = doc.apps.find((a) => a.appId === 'app-test')!
    assert.equal(appTest.clusterName, '内网集群')
    // Must match class_pro_server_test + classPro: Redis, and NOT over-reduce to match encloud_extra_class
    assert.equal(appTest.databases.length, 2)
    assert.equal(appTest.databases[0].identity, 'class_pro_server_test')
    assert.equal(appTest.databases[0].exactDeepLink, true)
    assert.equal(appTest.databases[1].engine, 'Redis')
    assert.equal(appTest.databases[1].identity, 'classPro:')

    const appEur = doc.apps.find((a) => a.appId === 'app-eur')!
    assert.equal(appEur.clusterId, 977)
    assert.equal(appEur.teamId, 'tid-pro')
    assert.equal(appEur.clusterName, 'azure德国新集群')
    assert.equal(appEur.databases.length, 2)
    assert.equal(appEur.databases[0].engine, 'MySQL')
    assert.equal(appEur.databases[0].identity, 'class_pro_server_eur')
    assert.equal(
      appEur.databases[0].fastQueryUrl,
      'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=tid-pro&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur'
    )
    assert.equal(appEur.databases[1].engine, 'Redis')
    assert.equal(appEur.databases[1].identity, 'classPro:')
    assert.equal(appEur.databases[1].exactDeepLink, false)
    assert.equal(appEur.databases[1].linkKind, 'resource-manage')
    assert.equal(appEur.databases[1].fastQueryUrl, null)
    assert.equal(
      appEur.databases[1].consoleUrl,
      'http://ccloud.cvte.com/product/resource-manage?tid=tid-pro'
    )

    const appEurInner = doc.apps.find((a) => a.appId === 'app-eur-inner')!
    assert.equal(appEurInner.displayName, 'eurInner')
    assert.equal(appEurInner.databases[0]?.identity, 'class_pro_server_eur')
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

describe('ccloud-cli.ts — allowlist parser, Apollo priority, APM DB merging & concurrency cap', () => {
  test('enforces Apollo priority (container env > local repo > ccloud), rewrites URL, and strips secrets', () => {
    // 1. Local repo `app.id` overrides stale CCloud `appOtherConfig.apolloAppId` and fixes PRO & TEST URLs
    const staleProRaw = JSON.stringify({
      data: {
        appId: 'app-1',
        appType: 'Java',
        namespace: 'en-web65ce938b-pro-eur',
        deployK8sDcName: 'Azure德国新集群',
        appConfig: {
          envConfigList: [
            { key: 'DB_PASSWORD', value: 'super-secret-password' },
            { key: 'ACCESS_TOKEN', value: 'tok_live_123' }
          ]
        },
        appOtherConfig: {
          apolloAppId: 'stale-default-name'
        },
        accessInfo: {
          apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=stale-default-name',
          logSystemUrl: 'https://ccloud.cvte.com/coop/log-query?cluster=977',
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
      staleProRaw,
      'app-1',
      977,
      'http://ccloud.cvte.com/project/apps?appid=app-1',
      1000,
      { localApolloAppId: 'actual-apollo-id' }
    )
    assert.ok(summary)
    assert.equal(summary.apolloAppId, 'actual-apollo-id')
    assert.equal(summary.apolloSource, 'local')
    assert.equal(summary.apolloUrl, 'http://portal.conf.cvte.com/config.html?appid=actual-apollo-id')
    assert.equal(summary.namespace, 'en-web65ce938b-pro-eur')
    assert.equal(summary.clusterName, 'Azure德国新集群')
    assert.equal(summary.nginxAccessLogUrl, null)

    const serialized = JSON.stringify(summary)
    assert.equal(serialized.includes('super-secret-password'), false)
    assert.equal(serialized.includes('envConfigList'), false)
    assert.equal(serialized.includes('tok_live_123'), false)

    // 2. Container JVM `-Dapp.id=...` override beats local repo `app.id` without leaking other JAVA_OPTS
    const jvmOverrideRaw = JSON.stringify({
      data: {
        appType: 'Java',
        appConfig: {
          envConfigList: [
            {
              key: 'JAVA_OPTS',
              value: '-Xmx2g -Ddb.pass=secret123 -Dapp.id=runtime-override-id -Dfile.encoding=UTF-8'
            }
          ]
        },
        appOtherConfig: { apolloAppId: 'stale-default' },
        accessInfo: { apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=stale-default' }
      }
    })
    const jvmSummary = parseAppComprehensiveOutput(
      jvmOverrideRaw,
      'app-jvm',
      101,
      'http://ccloud.cvte.com/project/apps?appid=app-jvm',
      1000,
      { localApolloAppId: 'local-fallback-id' }
    )
    assert.equal(jvmSummary?.apolloAppId, 'runtime-override-id')
    assert.equal(jvmSummary?.apolloSource, 'env')
    assert.equal(
      jvmSummary?.apolloUrl,
      'http://portal.conf.cvte.com/config.html?appid=runtime-override-id'
    )
    assert.equal(JSON.stringify(jvmSummary).includes('secret123'), false)

    // 3. Frontend NodeJs app with placeholder `${app.appOtherConfig.apolloAppId}` must NOT inherit sibling Java module ID
    const frontendRaw = JSON.stringify({
      data: {
        appType: 'NodeJs',
        appOtherConfig: { apolloAppId: null },
        accessInfo: {
          apolloUrl:
            'http://inner-portal.conf.cvte.com/config.html?appid=${app.appOtherConfig.apolloAppId}'
        }
      }
    })
    const frontendSummary = parseAppComprehensiveOutput(
      frontendRaw,
      'app-front',
      50,
      'http://ccloud.gz.cvte.cn/project/apps?appid=app-front',
      1000,
      { localApolloAppId: 'backend-java-apollo' }
    )
    assert.equal(frontendSummary?.apolloAppId, null)
    assert.equal(frontendSummary?.apolloUrl, null)
  })

  test('parses observe dependencies and merges APM DBs with .ccloud.yml instance metadata for exact FastQuery links', () => {
    const rawDeps = JSON.stringify({
      resource: 'observe',
      action: 'dependencies',
      data: {
        dependencies: [
          {
            callTypeName: 'DUBBO',
            calleeHost: 'some-dubbo-uid',
            db: null
          },
          {
            callTypeName: 'MYSQL',
            calleeHost: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com',
            db: 'resource_library',
            calleeMetadata: { host: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com', db: 'resource_library' }
          },
          {
            callTypeName: 'REDIS',
            calleeHost: 'redis-encloud.hz.cvte.cn',
            db: null
          }
        ]
      }
    })

    const observed = parseObserveDependenciesOutput(rawDeps)
    assert.equal(observed.length, 2)
    assert.equal(observed[0].engine, 'MySQL')
    assert.equal(observed[0].dbName, 'resource_library')

    const merged = mergeAppDatabases({
      app: {
        clusterId: 101,
        teamId: 'tid-pro',
        appUrl: 'http://ccloud.cvte.com/project/apps?appid=a1',
        databases: []
      },
      yamlResources: [
        {
          engine: 'MySQL',
          clusterId: 101,
          instanceId: 54683,
          resourceId: 3679,
          name: 'resource_library',
          identity: 'resource_library',
          masterHost: 'seewo-resource-center-core-mysql-master-3560.op2.hz.paas.cvtecs.com',
          slaveHost: null,
          teamId: 'tid-pro'
        },
        {
          engine: 'MySQL',
          clusterId: 101,
          instanceId: 54684,
          resourceId: 3680,
          name: 'resource_library',
          identity: 'resource_library',
          masterHost: 'encloud-resource-library-mysql-master-3561.op2.hz.paas.cvtecs.com',
          slaveHost: null,
          teamId: 'tid-pro'
        }
      ],
      apmDatabases: observed
    })

    assert.equal(merged.length, 2)
    // Picks instanceId 54684 by host token similarity (`encloud-resource-library`)
    assert.equal(merged[0].engine, 'MySQL')
    assert.equal(merged[0].instanceId, 54684)
    assert.equal(merged[0].exactDeepLink, true)
    assert.equal(
      merged[0].fastQueryUrl,
      'http://ccloud.cvte.com/coop/fast-query?clusterId=101&teamId=tid-pro&resourceType=MySQL&instanceId=54684&identity=resource_library'
    )
    // Redis gets honest Resource Manage URL (never generic /coop/fast-query)
    assert.equal(merged[1].engine, 'Redis')
    assert.equal(merged[1].exactDeepLink, false)
    assert.equal(merged[1].linkKind, 'resource-manage')
    assert.equal(merged[1].fastQueryUrl, null)
    assert.equal(
      merged[1].consoleUrl,
      'http://ccloud.cvte.com/product/resource-manage?tid=tid-pro'
    )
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

describe('cache.ts & projects.ts — TTL cache v2, repo-name deduplication & path allowlist', () => {
  test('ComprehensiveDetailsCache persists v2 allowlisted fields (incl. namespace & DBs) and expires past TTL', async () => {
    let clock = 10_000
    const host = mockHost()
    const backing: Record<string, unknown> = {}
    const fakeStorage = {
      get: async (k: string) => (backing[k] ?? null) as never,
      set: async (k: string, v: unknown) => {
        backing[k] = v
      },
      delete: async (k: string) => {
        delete backing[k]
      },
      keys: async () => Object.keys(backing),
      onDidChange: () => ({ dispose() {} })
    }
    assert.ok(host)

    const cache1 = new ComprehensiveDetailsCache(fakeStorage, { ttlMs: 1000, now: () => clock })
    cache1.set({
      appId: 'a1',
      clusterId: 977,
      namespace: 'en-web-pro-eur',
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
            'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t1&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur',
          consoleUrl:
            'http://ccloud.cvte.com/coop/fast-query?clusterId=977&teamId=t1&resourceType=MySQL&instanceId=54183&identity=class_pro_server_eur',
          linkKind: 'fast-query',
          exactDeepLink: true,
          source: 'config'
        }
      ],
      fetchedAt: clock,
      fromCache: false,
      error: null
    })
    await cache1.persist()
    assert.ok(backing[DETAILS_STORAGE_KEY])

    const cache2 = new ComprehensiveDetailsCache(fakeStorage, { ttlMs: 1000, now: () => clock })
    await cache2.hydrate()
    const hit = cache2.getValid(977, 'a1')
    assert.equal(hit?.apolloAppId, 'class-pro-server')
    assert.equal(hit?.namespace, 'en-web-pro-eur')
    assert.equal(hit?.databases.length, 1)
    assert.equal(hit?.databases[0].exactDeepLink, true)
    assert.equal(hit?.fromCache, true)

    clock += 1500
    assert.equal(cache2.getValid(977, 'a1'), null)
    assert.equal(appDetailKey(977, 'a1'), '977:a1')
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

      assert.equal(catalog.projects.length, 1)
      assert.equal(catalog.projects[0].name, 'encloud-cbank')
      assert.notEqual(catalog.projects[0].name, 'feat/cbank-user-ban')
      assert.equal(catalog.projects[0].branch, 'feat/cbank-user-ban')
      assert.deepEqual(catalog.projects[0].workspaceIds, ['ws-1'])

      assert.ok(await validateAllowedProjectPath(repoA, catalog))
      assert.ok(await validateAllowedProjectPath(repoAWt, catalog))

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

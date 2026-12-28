// Unit tests for URL safety, Apollo URL synthesis, verified Build Template / Task / Artifact URLs,
// local Apollo scanner, .git reader & status hint parser, .ccloud.yml parser (apps/buildTemplates/clusters/resources),
// DB host/port extraction & copy target formatting, build-template/trigger/status/log CLI parsers,
// TTL caches (v4 comprehensive + v1 build-templates), and project deduplication/security.
import { access, mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, test } from 'orca/testing'
import {
  parseApolloAppIdFromProperties,
  parseApolloAppIdFromYaml,
  resolveLocalApolloAppId,
  scanLocalApolloConfig
} from './apollo-local.ts'
import {
  appDetailKey,
  BUILD_TEMPLATES_STORAGE_KEY,
  BuildTemplatesCache,
  buildTemplateKey,
  ComprehensiveDetailsCache,
  DETAILS_STORAGE_KEY,
  LOCAL_BUILD_HISTORY_STORAGE_KEY,
  LocalBuildHistoryStore
} from './cache.ts'
import {
  classifyBuildState,
  DEFAULT_DEPENDENCIES_LOOKBACK_MS,
  detectImageRegistryErrorCode,
  findCCloudCliBinary,
  isValidBranchName,
  mergeAppDatabases,
  NO_IMAGE_BUILD_NOTICE,
  parseAppComprehensiveOutput,
  parseBuildHistoryLatestTask,
  parseBuildLogArtifacts,
  parseBuildLogOutput,
  parseBuildStatusOutput,
  parseBuildTemplateDetailOutput,
  parseBuildTriggerOutput,
  parseObserveDependenciesOutput,
  parseSearchBuildTemplatesOutput,
  probeCCloudCliEnvironment,
  reconcileProjectDatabases,
  runWithConcurrency
} from './ccloud-cli.ts'
import {
  buildDatabaseChangeCliArgs,
  detectLocalLanIpv4,
  isValidLocalDebugAddr,
  parseAppDetailOutput,
  parseAppImagesOutput,
  parseAppPodsOutput,
  parseDatabaseChangeOutput,
  parseImagePushParameterOutput,
  parseLbListL4Output,
  parseLbListL5Output,
  parseLocalDebugConfigOutput,
  parsePipelineSearchOutput,
  parsePushImageTriggerOutput,
  parseSqlAuditOutput,
  runPipelineDatabaseChange,
  runPipelineSqlAudit,
  runPushAppImage
} from './ccloud-ops.ts'
import {
  appPreferenceScore,
  CCloudYamlCache,
  classifyEnvCategory,
  computeImagePushTargetClusters,
  formatDatabaseAddress,
  formatDatabaseCopyTarget,
  getNonProCandidateAppsForBuildTemplate,
  inferPortFromHost,
  matchAppForBuildTemplate,
  parseCCloudYaml,
  parseCCloudYamlDocument
} from './ccloud-yml.ts'
import {
  parseGitConfigRemotes,
  parseGitHead,
  parseGitStatusPorcelain,
  readLocalGitBranches,
  readLocalGitInfo
} from './git.ts'
import { buildLocalProjectCatalog, validateAllowedProjectPath } from './projects.ts'
import type { AppComprehensiveSummary, AppDatabaseInfo } from './protocol.ts'
import {
  ARTIFACTORY_HOME_URL,
  buildApolloUrlWithAppId,
  buildCCloudBuildTaskUrl,
  buildCCloudPipelineUrl,
  buildCCloudTemplateUrls,
  buildDbStudioFileName,
  buildFullImageRef,
  buildL5RouteUrl,
  buildSuggestedCcloudRemoteCommand,
  containsCreateIndexStatement,
  HARBOR_PROJECTS_URL,
  isEligibleDatabaseChangeRow,
  isEligibleDbStudioRow,
  isInternalCloudApp,
  isProEnvironment,
  isStandardScpSshRemote,
  normalizeGitRemoteUrl,
  resolveExternalUrl,
  sanitizeApolloAppId,
  sanitizeExternalUrl
} from './url.ts'

describe('url.ts — external URL safety, Apollo URL synthesis & verified Build/Artifact URLs', () => {
  test('allows only http: and https: and rejects unsafe protocols and embedded credentials', () => {
    assert.equal(
      sanitizeExternalUrl('https://gitlab.gz.cvte.cn/a/b'),
      'https://gitlab.gz.cvte.cn/a/b'
    )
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
    assert.equal(
      resolveExternalUrl('//evil.example/steal', 'http://ccloud.cvte.com/project/apps'),
      null
    )
    assert.equal(
      resolveExternalUrl('javascript:void(0)', 'http://ccloud.cvte.com/project/apps'),
      null
    )
    assert.equal(resolveExternalUrl('/cloud/api/apm', null), null)
  })

  test('synthesizes clean Apollo URLs, rewrites stale/empty appid, and filters placeholders', () => {
    assert.equal(sanitizeApolloAppId('${app.appOtherConfig.apolloAppId}'), null)
    assert.equal(sanitizeApolloAppId('null'), null)
    assert.equal(sanitizeApolloAppId('class-pro-server'), 'class-pro-server')

    assert.equal(
      buildApolloUrlWithAppId(
        'http://portal.conf.cvte.com/config.html?appid=bytello-class-mars-server',
        'class-pro-server'
      ),
      'http://portal.conf.cvte.com/config.html?appid=class-pro-server'
    )
    assert.equal(
      buildApolloUrlWithAppId(
        'http://inner-portal.conf.cvte.com/config.html?appid=',
        'class-pro-server'
      ),
      'http://inner-portal.conf.cvte.com/config.html?appid=class-pro-server'
    )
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

  test('builds verified CCloud Build Template, Build Task, and Harbor/Artifactory/Build-Log artifact URLs', () => {
    // 1. Container image build template -> Harbor projects console + CCloud template edit/history
    const imgUrls = buildCCloudTemplateUrls({
      templateId: 14562,
      ccloudOrigin: 'http://ccloud.gz.cvte.cn',
      taskCode: 'BUILD_NGINX_IMAGE',
      imageRepo: 'seewo-easygraph',
      imageName: 'graph-front'
    })
    assert.equal(
      imgUrls.templateUrl,
      'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/14562'
    )
    assert.equal(
      imgUrls.buildHistoryUrl,
      'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14562'
    )
    assert.equal(imgUrls.artifactKind, 'image')
    assert.equal(imgUrls.artifactUrl, HARBOR_PROJECTS_URL)
    assert.equal(imgUrls.artifactLabel, 'Harbor')

    // 2. NPM package build template -> Artifactory
    const npmUrls = buildCCloudTemplateUrls({
      templateId: 9001,
      ccloudOrigin: 'http://ccloud.gz.cvte.cn',
      taskCode: 'BUILD_NPM_JS_IMAGE'
    })
    assert.equal(npmUrls.artifactKind, 'npm')
    assert.equal(npmUrls.artifactUrl, ARTIFACTORY_HOME_URL)
    assert.equal(npmUrls.artifactLabel, 'Artifactory')

    // 3. No-image / Android build -> verified task log or build history page
    const noImgUrls = buildCCloudTemplateUrls({
      templateId: 9002,
      ccloudOrigin: 'http://ccloud.gz.cvte.cn',
      taskCode: 'BUILD_WITHOUT_IMAGE_AMD64',
      latestTaskId: 3036192
    })
    assert.equal(noImgUrls.artifactKind, 'build-log')
    assert.equal(
      noImgUrls.artifactUrl,
      'http://ccloud.gz.cvte.cn/coop/build-template?templateId=9002&taskId=3036192'
    )

    // 4. Verified task deep-link auto-opening ShortcutTaskModal & selecting taskId
    assert.equal(
      buildCCloudBuildTaskUrl({
        templateId: 14562,
        taskId: 3036192,
        ccloudOrigin: 'http://ccloud.gz.cvte.cn'
      }),
      'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14562&taskId=3036192'
    )
    assert.equal(buildCCloudBuildTaskUrl({ templateId: 14562, taskId: 0 }), null)

    // 5. Full Docker image reference formatter
    assert.equal(
      buildFullImageRef({
        imageRepo: 'seewo-easygraph',
        imageName: 'graph-front',
        imageTag: 'main-ff9117c2c-12251540'
      }),
      'registry.gz.cvte.cn/seewo-easygraph/graph-front:main-ff9117c2c-12251540'
    )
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
    assert.equal(
      isStandardScpSshRemote('ssh://git@gitlab.gz.cvte.cn:2222/t/encloud/cbank.git'),
      false
    )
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
      const single = path.join(tmp, 'single-svc')
      await mkdir(path.join(single, 'src', 'main', 'resources'), { recursive: true })
      await writeFile(
        path.join(single, 'src', 'main', 'resources', 'application.properties'),
        '# apollo\napp.id=service-alpha\napollo.bootstrap.enabled=true\n'
      )
      const singleScan = await scanLocalApolloConfig(single)
      assert.equal(singleScan.uniqueAppId, 'service-alpha')
      assert.equal(resolveLocalApolloAppId(singleScan, 'any-app-name'), 'service-alpha')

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

describe('git.ts — pure fs .git/config, worktree reader & git status hint parser', () => {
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

  test('parseGitStatusPorcelain reports clean, dirty, and ahead warning without hard-blocking', () => {
    const clean = parseGitStatusPorcelain('## main...origin/main\n')
    assert.equal(clean.branch, 'main')
    assert.equal(clean.dirtyCount, 0)
    assert.equal(clean.aheadCount, 0)
    assert.equal(clean.warning, null)

    const dirtyAhead = parseGitStatusPorcelain(
      '## feat/build...origin/feat/build [ahead 2]\n M src/panel.tsx\n?? tmp.txt\n'
    )
    assert.equal(dirtyAhead.branch, 'feat/build')
    assert.equal(dirtyAhead.dirtyCount, 2)
    assert.equal(dirtyAhead.aheadCount, 2)
    assert.ok(dirtyAhead.warning?.includes('2 处未提交改动'))
    assert.ok(dirtyAhead.warning?.includes('2 个未推送提交'))
  })

  test('parseGitConfigRemotes and parseGitHead handle edge cases', () => {
    const remotes = parseGitConfigRemotes(
      '[remote "origin"]\n  url = "git@gitlab.gz.cvte.cn:a/b.git"\n[remote "ccloud"]\n  url = git@gitlab.gz.cvte.cn:a/b.git\n'
    )
    assert.equal(remotes.length, 2)
    assert.equal(parseGitHead('0123456789abcdef0123456789abcdef01234567\n'), '0123456')
  })

  test('readLocalGitBranches reads loose refs, nested names, origin remotes, packed-refs, worktree commonDir, skips origin/HEAD, deduplicates and caps without spawning git', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-git-branches-'))
    try {
      const repoDir = path.join(tmp, 'demo-repo')
      await mkdir(path.join(repoDir, '.git', 'refs', 'heads', 'feat', 'a'), { recursive: true })
      await mkdir(path.join(repoDir, '.git', 'refs', 'remotes', 'origin', 'release'), {
        recursive: true
      })
      await mkdir(path.join(repoDir, '.git', 'refs', 'remotes', 'upstream'), { recursive: true })
      await writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
      await writeFile(path.join(repoDir, '.git', 'refs', 'heads', 'main'), '1111111\n')
      await writeFile(path.join(repoDir, '.git', 'refs', 'heads', 'main.lock'), '1111111\n')
      await writeFile(path.join(repoDir, '.git', 'refs', 'heads', 'feat', 'a', 'b'), '2222222\n')
      await writeFile(
        path.join(repoDir, '.git', 'refs', 'remotes', 'origin', 'HEAD'),
        'ref: refs/remotes/origin/main\n'
      )
      await writeFile(path.join(repoDir, '.git', 'refs', 'remotes', 'origin', 'main'), '1111111\n')
      await writeFile(
        path.join(repoDir, '.git', 'refs', 'remotes', 'origin', 'release', 'v1.2'),
        '3333333\n'
      )
      await writeFile(
        path.join(repoDir, '.git', 'refs', 'remotes', 'upstream', 'ignored-upstream'),
        '4444444\n'
      )
      await writeFile(
        path.join(repoDir, '.git', 'packed-refs'),
        [
          '# pack-refs with: peeled fully-peeled sorted',
          '1111111111111111111111111111111111111111 refs/heads/main',
          '5555555555555555555555555555555555555555 refs/heads/packed/local',
          '6666666666666666666666666666666666666666 refs/remotes/origin/HEAD',
          '7777777777777777777777777777777777777777 refs/remotes/origin/packed/remote',
          '8888888888888888888888888888888888888888 refs/tags/v0.1.0',
          '^9999999999999999999999999999999999999999'
        ].join('\n') + '\n'
      )

      let spawnCount = 0
      const noSpawnRunner = async () => {
        spawnCount += 1
        return { stdout: '', stderr: '', exitCode: 0, timedOut: false, aborted: false }
      }

      const branches = await readLocalGitBranches(repoDir, { execFileRunner: noSpawnRunner })
      assert.equal(spawnCount, 0)
      assert.deepEqual(branches, [
        'feat/a/b',
        'main',
        'packed/local',
        'release/v1.2',
        'packed/remote'
      ])

      // Linked worktree resolves branches from shared commonDir
      const wtMetaDir = path.join(repoDir, '.git', 'worktrees', 'wt-branches')
      const wtDir = path.join(tmp, 'demo-repo-wt')
      await mkdir(wtMetaDir, { recursive: true })
      await mkdir(wtDir, { recursive: true })
      await writeFile(path.join(wtMetaDir, 'HEAD'), 'ref: refs/heads/feat/a/b\n')
      await writeFile(path.join(wtMetaDir, 'commondir'), '../..\n')
      await writeFile(path.join(wtDir, '.git'), `gitdir: ${wtMetaDir}\n`)

      const wtBranches = await readLocalGitBranches(wtDir, { execFileRunner: noSpawnRunner })
      assert.equal(spawnCount, 0)
      assert.deepEqual(wtBranches, branches)

      // Respects maxBranches cap
      const capped = await readLocalGitBranches(repoDir, {
        maxBranches: 3,
        execFileRunner: noSpawnRunner
      })
      assert.equal(capped.length, 3)
      assert.deepEqual(capped, ['feat/a/b', 'main', 'packed/local'])
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  test('readLocalGitBranches falls back to read-only git for-each-ref only when pure-fs yields empty and swallows errors', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-git-reftable-'))
    try {
      const repoDir = path.join(tmp, 'reftable-repo')
      await mkdir(path.join(repoDir, '.git', 'reftable'), { recursive: true })
      await writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/.invalid\n')

      const calls: Array<{ file: string; args: readonly string[] }> = []
      const fallbackBranches = await readLocalGitBranches(repoDir, {
        execFileRunner: async (file, args) => {
          calls.push({ file, args })
          return {
            stdout: [
              'refs/heads/main',
              'refs/heads/feat/reftable/one',
              'refs/remotes/origin/HEAD',
              'refs/remotes/origin/main',
              'refs/remotes/origin/release/v2'
            ].join('\n'),
            stderr: '',
            exitCode: 0,
            timedOut: false,
            aborted: false
          }
        }
      })
      assert.equal(calls.length, 1)
      assert.equal(calls[0].file, 'git')
      assert.deepEqual(calls[0].args, [
        'for-each-ref',
        '--format=%(refname)',
        'refs/heads',
        'refs/remotes/origin'
      ])
      assert.deepEqual(fallbackBranches, ['main', 'feat/reftable/one', 'release/v2'])

      // Swallows fallback failure cleanly
      const failed = await readLocalGitBranches(repoDir, {
        execFileRunner: async () => {
          throw new Error('git unavailable')
        }
      })
      assert.deepEqual(failed, [])
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('ccloud-yml.ts — apps, buildTemplates, clusters, DB host/port & mtimeMs/size cache', () => {
  test('parses apps, buildTemplates, cluster names, and DB host/port without cross-contamination', () => {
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
  - templateId: "11951"
    name: demo-mars-server-obm
    buildHistoryUrl: http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951
    editUrl: http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/11951
  - tplId: 14562
    name: demo-front-nginx-build
    branch: main
    imageRepo: demo-repo
    imageName: demo-front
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
    assert.equal(doc.buildTemplates.length, 2)
    assert.equal(doc.clusters[977], 'azure德国新集群')
    assert.equal(doc.resources.length, 6)

    // Verify parsed buildTemplates and matched apps (preferring test/cluster 50 app)
    const marsTpl = doc.buildTemplates.find((t) => t.templateId === 11951)!
    assert.equal(marsTpl.name, 'demo-mars-server-obm')
    assert.equal(
      marsTpl.templateUrl,
      'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/11951'
    )
    assert.equal(
      marsTpl.buildHistoryUrl,
      'http://ccloud.gz.cvte.cn/coop/build-template?templateId=11951'
    )
    assert.equal(marsTpl.matchedAppId, 'app-test')

    const frontTpl = doc.buildTemplates.find((t) => t.templateId === 14562)!
    assert.equal(frontTpl.branch, 'main')
    assert.equal(frontTpl.imageRepo, 'demo-repo')
    assert.equal(frontTpl.imageName, 'demo-front')
    assert.equal(frontTpl.artifactUrl, HARBOR_PROJECTS_URL)
    assert.equal(frontTpl.matchedAppId, 'app-dev')

    // Verify DB host + verified port inference and copy target formatting
    const appTest = doc.apps.find((a) => a.appId === 'app-test')!
    assert.equal(appTest.databases.length, 2)
    assert.equal(appTest.databases[0].identity, 'class_pro_server_test')
    assert.equal(appTest.databases[0].host, 'mysql8-3-mysql-master-3476.ot1.gz.paas.cvtecs.com')
    assert.equal(appTest.databases[0].port, 3476)
    assert.equal(
      formatDatabaseCopyTarget(appTest.databases[0]),
      'mysql8-3-mysql-master-3476.ot1.gz.paas.cvtecs.com:3476/class_pro_server_test'
    )
    assert.equal(appTest.databases[1].engine, 'Redis')
    assert.equal(appTest.databases[1].port, 6624)
    assert.equal(
      formatDatabaseCopyTarget(appTest.databases[1]),
      'redis-seewo-test-public-6624-master.paas.cvtecs.com:6624'
    )

    const appEur = doc.apps.find((a) => a.appId === 'app-eur')!
    assert.equal(appEur.databases[0].host, 'mysql-rds-2.azure.cvte.eus')
    assert.equal(appEur.databases[0].port, 3306)
    assert.equal(
      formatDatabaseCopyTarget(appEur.databases[0]),
      'mysql-rds-2.azure.cvte.eus:3306/class_pro_server_eur'
    )
    assert.equal(formatDatabaseAddress(appEur.databases[0]), 'mysql-rds-2.azure.cvte.eus:3306')
    // Non-PaaS custom Redis host doesn't fabricate a guessed port
    assert.equal(appEur.databases[1].port, null)
    assert.equal(formatDatabaseCopyTarget(appEur.databases[1]), 'redis-master-2.azure.cvte.eus')

    // Never guess port for arbitrary custom hosts
    assert.equal(inferPortFromHost('redis-encloud.hz.cvte.cn', 'Redis'), null)
    assert.equal(inferPortFromHost('ob-proxy-01.gz.cvte.cn', 'Oceanbase'), null)
  })

  test('matches standalone templates to null app when no app shares the service name', () => {
    const matched = matchAppForBuildTemplate(
      { name: 'shared-sdk-npm-package', imageName: null, teamId: null },
      [
        {
          appId: 'a1',
          appName: 'unrelated-billing-server',
          clusterId: 50,
          clusterName: null,
          teamId: null,
          teamName: null,
          projectId: null,
          projectName: null,
          envName: 'dev',
          envType: 'dev',
          displayName: 'dev',
          envCategory: 'test',
          appUrl: null,
          databases: []
        }
      ]
    )
    assert.equal(matched, null)
  })

  test('binds encloud-cbank 4 build templates to their exact fat apps without cross-role leakage & prioritizes fat > fatone > dev', () => {
    const cbankYaml = `version: 1
apps:
  - appId: pro-api
    appName: encloud-cbank-api
    teamId: tid-pro
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
  - appId: pro-sched
    appName: encloud-cbank-schedule-server
    teamId: tid-pro
    clusterId: 101
    envType: pro
    envName: pro
    displayName: pro
  - appId: sched-dev
    appName: encloud-cbank-schedule-server-test
    teamId: tid-inner
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
  - appId: sched-fat
    appName: encloud-cbank-schedule-server-test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fat
    displayName: fat
  - appId: sched-fatone
    appName: encloud-cbank-schedule-server-test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fatone
    displayName: FATONE
  - appId: api-dev
    appName: encloud-courseware-bank-api_test
    teamId: tid-inner
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
  - appId: api-fat
    appName: encloud-courseware-bank-api_test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fat
    displayName: fat
  - appId: api-fatone
    appName: encloud-courseware-bank-api_test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fatone
    displayName: FATONE
  - appId: dubbo-dev
    appName: encloud-courseware-bank-dubbo-provider-test
    teamId: tid-inner
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
  - appId: dubbo-fat
    appName: encloud-courseware-bank-dubbo-provider-test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fat
    displayName: fat
  - appId: dubbo-fatone
    appName: encloud-courseware-bank-dubbo-provider-test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fatone
    displayName: FATONE
  - appId: mq-dev
    appName: encloud-courseware-bank-mq-consumer-test
    teamId: tid-inner
    clusterId: 50
    envType: dev
    envName: dev
    displayName: dev
  - appId: mq-fat
    appName: encloud-courseware-bank-mq-consumer-test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fat
    displayName: fat
  - appId: mq-fatone
    appName: encloud-courseware-bank-mq-consumer-test
    teamId: tid-inner
    clusterId: 50
    envType: fat
    envName: fatone
    displayName: FATONE
buildTemplates:
  - templateId: "5236"
    name: encloud-cbank-dubbo-provider
  - templateId: "5234"
    name: encloud-cbank-mq-consumer
  - templateId: "5235"
    name: encloud-cbank-schedule-server
  - templateId: "5233"
    name: encloud-courseware-bank-api
clusters:
  - id: 50
    name: 内网集群
  - id: 101
    name: 阿里云新集群
  - id: 270
    name: Azure 新加坡集群
`
    const doc = parseCCloudYamlDocument(cbankYaml)
    const byId = new Map(doc.buildTemplates.map((t) => [t.templateId, t]))
    assert.equal(byId.get(5236)?.matchedAppId, 'dubbo-fat')
    assert.equal(byId.get(5234)?.matchedAppId, 'mq-fat')
    assert.equal(byId.get(5235)?.matchedAppId, 'sched-fat')
    assert.equal(byId.get(5233)?.matchedAppId, 'api-fat')

    // Verify fat > fatone > dev preference order
    const fatApp = doc.apps.find((a) => a.appId === 'dubbo-fat')!
    const fatoneApp = doc.apps.find((a) => a.appId === 'dubbo-fatone')!
    const devApp = doc.apps.find((a) => a.appId === 'dubbo-dev')!
    assert.ok(appPreferenceScore(fatApp) > appPreferenceScore(fatoneApp))
    assert.ok(appPreferenceScore(fatoneApp) > appPreferenceScore(devApp))

    // Verify non-PRO candidate ordering for multi-env build history fallback
    const candidates = getNonProCandidateAppsForBuildTemplate(
      { name: 'encloud-cbank-dubbo-provider', imageName: 'encloud-courseware-bank-dubbo-provider', teamId: 'tid-inner' },
      doc.apps
    )
    assert.deepEqual(
      candidates.map((a) => a.appId),
      ['dubbo-fat', 'dubbo-fatone', 'dubbo-dev']
    )

    // Verify cross-cluster target candidates prioritize cluster 101 and exclude source cluster 50
    const targets = computeImagePushTargetClusters({
      sourceApp: doc.apps.find((a) => a.appId === 'api-fat')!,
      apps: doc.apps,
      clusters: doc.clusters
    })
    assert.equal(targets[0]?.clusterId, 101)
    assert.equal(targets[0]?.isPro, true)
    assert.equal(targets[0]?.sameService, true)
    assert.equal(targets.some((c) => c.clusterId === 50), false)
  })

  test('handles empty apps: [] with buildTemplates as status ok and caches by mtimeMs/size', async () => {
    assert.deepEqual(parseCCloudYaml('version: 1\napps: []\n'), [])
    assert.equal(classifyEnvCategory('pro', 'pro'), 'prod')
    assert.equal(classifyEnvCategory('dev', 'dev'), 'test')

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-yml-'))
    try {
      const cache = new CCloudYamlCache()
      const missing = await cache.readProject(tmp)
      assert.equal(missing.status, 'missing')

      const filePath = path.join(tmp, '.ccloud.yml')
      await writeFile(
        filePath,
        'version: 1\napps: []\nbuildTemplates:\n  - templateId: "777"\n    name: sdk-npm\n'
      )
      const first = await cache.readProject(tmp)
      assert.equal(first.status, 'ok')
      assert.equal(first.fromCache, false)
      assert.equal(first.buildTemplates.length, 1)

      const second = await cache.readProject(tmp)
      assert.equal(second.fromCache, true)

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

describe('ccloud-cli.ts — allowlist parsers, DB port pairing, build lifecycle & validation', () => {
  test('enforces Apollo priority (container env > local repo > ccloud) and strips secrets', () => {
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
        appOtherConfig: { apolloAppId: 'stale-default-name' },
        accessInfo: {
          apolloUrl: 'http://portal.conf.cvte.com/config.html?appid=stale-default-name',
          logSystemUrl: 'https://ccloud.cvte.com/coop/log-query?cluster=977',
          apmUrl: '/cloud/api/v1/team/t1/apps/app-1/redirect/apm',
          nginxAccessLogUrl: 'javascript:alert(9)'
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
    assert.equal(summary.nginxAccessLogUrl, null)
    const serialized = JSON.stringify(summary)
    assert.equal(serialized.includes('super-secret-password'), false)
    assert.equal(serialized.includes('tok_live_123'), false)
  })

  test('parses observe dependencies with port and pairs APM host+port cleanly when merging', () => {
    const rawDeps = JSON.stringify({
      resource: 'observe',
      action: 'dependencies',
      data: {
        dependencies: [
          {
            callTypeName: 'MYSQL',
            calleeHost: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com',
            db: 'resource_library',
            calleeMetadata: {
              host: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com',
              port: 3306,
              db: 'resource_library'
            }
          },
          {
            callTypeName: 'REDIS',
            calleeHost: 'redis-encloud.hz.cvte.cn',
            db: null,
            calleeMetadata: {
              host: 'redis-encloud.hz.cvte.cn',
              port: 19001,
              db: ''
            }
          }
        ]
      }
    })

    const observed = parseObserveDependenciesOutput(rawDeps)
    assert.equal(observed.length, 2)
    assert.equal(observed[0].port, 3306)
    assert.equal(observed[1].port, 19001)

    const merged = mergeAppDatabases({
      app: { clusterId: 101, teamId: 'tid-pro', databases: [] },
      yamlResources: [
        {
          engine: 'MySQL',
          clusterId: 101,
          instanceId: 54684,
          resourceId: 3680,
          name: 'resource_library',
          identity: 'resource_library',
          masterHost: 'encloud-resource-library-mysql-master-3561.op2.hz.paas.cvtecs.com',
          slaveHost: null,
          port: 3561,
          teamId: 'tid-pro'
        }
      ],
      apmDatabases: observed
    })

    assert.equal(merged.length, 2)
    // Must pair live APM host with live APM port (never mixing PaaS host with RDS port!)
    assert.equal(merged[0].host, 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com')
    assert.equal(merged[0].port, 3306)
    assert.equal(
      formatDatabaseCopyTarget(merged[0]),
      'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com:3306/resource_library'
    )
    assert.equal(merged[1].host, 'redis-encloud.hz.cvte.cn')
    assert.equal(merged[1].port, 19001)
    assert.equal(formatDatabaseCopyTarget(merged[1]), 'redis-encloud.hz.cvte.cn:19001')
  })

  test('parses build-template detail strictly allowlisted (strips buildCommand/shell scripts), history, search, trigger, status & log', () => {
    const detailRaw = JSON.stringify({
      resource: 'build-template',
      action: 'detail',
      data: {
        templateId: 14562,
        teamId: 'f00d4bfff1904e8993650510',
        name: 'graph-front-nginx-build',
        gitlabUrl: 'git@gitlab.gz.cvte.cn:media/hve/dev/cube1-backend/seewo-easygraph.git',
        buildName: 'NginxBuild',
        taskCode: 'BUILD_NGINX_IMAGE',
        branch: 'main',
        imageRepo: 'seewo-easygraph',
        imageName: 'graph-front',
        enableIncrementalBuild: true,
        buildCommand: 'SECRET_TOKEN=topsecret pnpm build',
        prefixShell: 'export PASS=123'
      }
    })

    const detail = parseBuildTemplateDetailOutput(detailRaw, {
      ccloudOrigin: 'http://ccloud.gz.cvte.cn',
      now: 2000
    })
    assert.ok(detail)
    assert.equal(detail.templateId, 14562)
    assert.equal(detail.buildName, 'NginxBuild')
    assert.equal(detail.taskCode, 'BUILD_NGINX_IMAGE')
    assert.equal(detail.enableIncrementalBuild, true)
    assert.equal(detail.artifactUrl, HARBOR_PROJECTS_URL)
    // Verify shell commands/secrets are NEVER retained
    const detailJson = JSON.stringify(detail)
    assert.equal(detailJson.includes('topsecret'), false)
    assert.equal(detailJson.includes('buildCommand'), false)
    assert.equal(detailJson.includes('PASS=123'), false)

    const hist = parseBuildHistoryLatestTask(
      JSON.stringify({
        data: {
          appId: 'app-1',
          tplId: 14562,
          tasks: [
            {
              taskId: 3036192,
              state: 50,
              stateDesc: '成功',
              triggerTime: 1798183801000,
              caller: 'dev',
              appId: 'app-1'
            }
          ]
        }
      }),
      { templateId: 14562, ccloudOrigin: 'http://ccloud.gz.cvte.cn' }
    )
    assert.equal(hist?.taskId, 3036192)
    assert.equal(hist?.phase, 'succeeded')
    assert.equal(
      hist?.taskUrl,
      'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14562&taskId=3036192'
    )

    const searched = parseSearchBuildTemplatesOutput(
      JSON.stringify({
        data: {
          result: [
            {
              templateId: 1,
              name: 'other-repo',
              repositoryPath: 'a/b/other-repo',
              branch: 'dev'
            },
            {
              templateId: 14562,
              name: 'graph-front-nginx-build',
              repositoryPath: 'media/hve/dev/cube1-backend/seewo-easygraph',
              branch: 'main',
              taskCode: 'BUILD_NGINX_IMAGE'
            }
          ]
        }
      }),
      { gitRepoPath: 'media/hve/dev/cube1-backend/seewo-easygraph' }
    )
    assert.equal(searched[0]?.templateId, 14562) // exact repo match ranked first

    const triggered = parseBuildTriggerOutput(
      JSON.stringify({ data: { taskId: 4001, appId: null, tplId: 14562, state: 0, stateDesc: '调度中' } }),
      { templateId: 14562, branch: 'feat/test', ccloudOrigin: 'http://ccloud.gz.cvte.cn' }
    )
    assert.equal(triggered?.taskId, 4001)
    assert.equal(triggered?.appId, null)
    assert.equal(triggered?.phase, 'running')
    assert.equal(triggered?.terminal, false)

    const status = parseBuildStatusOutput(
      JSON.stringify({
        data: {
          taskId: 4001,
          state: 50,
          stateDesc: '成功',
          image: {
            imageRepo: 'seewo-easygraph',
            imageName: 'graph-front',
            imageTag: 'feat-test-abc123-1225',
            imageDigest: 'sha256:1234'
          },
          error: null
        }
      }),
      { taskId: 4001, templateId: 14562, ccloudOrigin: 'http://ccloud.gz.cvte.cn' }
    )
    assert.equal(status?.phase, 'succeeded')
    assert.equal(status?.terminal, true)
    assert.equal(status?.image?.imageTag, 'feat-test-abc123-1225')
    assert.equal(
      status?.image?.fullImageRef,
      'registry.gz.cvte.cn/seewo-easygraph/graph-front:feat-test-abc123-1225'
    )
    assert.equal(status?.artifactUrl, HARBOR_PROJECTS_URL)

    const log = parseBuildLogOutput(
      JSON.stringify({
        data: { taskId: 4001, state: 30, stateDesc: '执行中', position: 256, content: 'line1\n' }
      }),
      4001,
      0
    )
    assert.equal(log?.position, 256)
    assert.equal(log?.content, 'line1\n')
    assert.equal(log?.terminal, false)

    // Android callbackOutput[...] extraction (with nested JSON arrays) + no-image script notice
    const androidArtifacts = parseBuildLogArtifacts(
      `[INFO] uploading apk...\ncallbackOutput[{"downloadUrl":"https://artifactory.gz.cvte.cn/artifactory/android/app-v1.apk","apkList":["app-release.apk","app-debug.apk"]}]\nFinished: SUCCESS`,
      { taskCode: 'BUILD_ANDROID_IMAGE' }
    )
    assert.equal(
      androidArtifacts?.downloadUrl,
      'https://artifactory.gz.cvte.cn/artifactory/android/app-v1.apk'
    )
    assert.deepEqual(androidArtifacts?.apkList, ['app-release.apk', 'app-debug.apk'])
    assert.equal(androidArtifacts?.noImageNotice, null)

    const npmNoImage = parseBuildLogArtifacts(
      `+ @cvte/demo-sdk@1.2.3\nPublished to https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/@cvte/demo-sdk/-/demo-sdk-1.2.3.tgz`,
      { taskCode: 'BUILD_NPM_JS_IMAGE' }
    )
    assert.equal(npmNoImage?.noImageNotice, NO_IMAGE_BUILD_NOTICE)
    assert.equal(
      npmNoImage?.publishUrls[0],
      'https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/@cvte/demo-sdk/-/demo-sdk-1.2.3.tgz'
    )

    const scriptNoImage = parseBuildLogArtifacts('Build script completed cleanly.', {
      taskCode: 'BUILD_WITHOUT_IMAGE_AMD64'
    })
    assert.equal(scriptNoImage?.noImageNotice, NO_IMAGE_BUILD_NOTICE)

    // Validation & error classification helpers
    assert.equal(isValidBranchName('feature/v2.8.5'), true)
    assert.equal(isValidBranchName('--malicious'), false)
    assert.equal(isValidBranchName('feat;rm -rf /'), false)
    assert.equal(isValidBranchName('feat bad'), false)
    assert.equal(isValidBranchName('a..b'), false)
    assert.equal(detectImageRegistryErrorCode('code: 155003 build image invalid'), '155003')
    assert.equal(detectImageRegistryErrorCode('code: 155004 base image invalid'), '155004')
    assert.deepEqual(classifyBuildState(30, '执行中'), { phase: 'running', terminal: false })
    assert.deepEqual(classifyBuildState(50, '成功'), { phase: 'succeeded', terminal: true })
    assert.deepEqual(classifyBuildState(90, '失败'), { phase: 'failed', terminal: true })
    assert.deepEqual(classifyBuildState(100, '已取消'), { phase: 'cancelled', terminal: true })
  })

  test('detects missing CLI, [AUTH_REQUIRED], and enforces concurrency cap', async () => {
    const missing = await probeCCloudCliEnvironment({ findBinary: async () => null })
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

    const binPath = await findCCloudCliBinary(
      { PATH: '/custom/bin' },
      '/Users/tester',
      async (p) => p === '/Users/tester/.local/bin/ccloud-cli'
    )
    assert.equal(binPath, '/Users/tester/.local/bin/ccloud-cli')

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
        await new Promise((r) => setTimeout(r, 10))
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

describe('cache.ts & projects.ts — TTL caches (v4 comprehensive + v1 build-templates) & path allowlist', () => {
  test('ComprehensiveDetailsCache v4 and BuildTemplatesCache persist allowlisted fields and expire past TTL', async () => {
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
          port: 3306,
          clusterId: 977,
          instanceId: 54183,
          resourceId: 7330,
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
    assert.equal(hit?.databases[0]?.host, 'mysql-rds-2.azure.cvte.eus')
    assert.equal(hit?.databases[0]?.port, 3306)
    assert.equal(hit?.fromCache, true)
    assert.equal(appDetailKey(977, 'a1'), '977:a1')

    const tplCache1 = new BuildTemplatesCache(fakeStorage, { ttlMs: 1000, now: () => clock })
    tplCache1.set({
      templateId: 14562,
      teamId: 't1',
      name: 'graph-front-nginx-build',
      gitlabUrl: 'git@gitlab.gz.cvte.cn:a/b.git',
      buildName: 'NginxBuild',
      taskCode: 'BUILD_NGINX_IMAGE',
      branch: 'main',
      imageRepo: 'seewo-easygraph',
      imageName: 'graph-front',
      enableIncrementalBuild: false,
      templateUrl: 'http://ccloud.gz.cvte.cn/coop/build-template/detail/edit/14562',
      buildHistoryUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=14562',
      artifactUrl: HARBOR_PROJECTS_URL,
      artifactKind: 'image',
      artifactLabel: 'Harbor',
      matchedAppId: 'app-1',
      matchedAppName: 'graph-front',
      latestBuild: null,
      fetchedAt: clock,
      fromCache: false,
      error: null
    })
    await tplCache1.persist()
    assert.ok(backing[BUILD_TEMPLATES_STORAGE_KEY])
    assert.equal(buildTemplateKey(14562), '14562')

    const tplCache2 = new BuildTemplatesCache(fakeStorage, { ttlMs: 1000, now: () => clock })
    await tplCache2.hydrate()
    assert.equal(tplCache2.getValid(14562)?.name, 'graph-front-nginx-build')

    // LocalBuildHistoryStore persists terminal build artifacts independently of 10-min detail TTL!
    const localHistory1 = new LocalBuildHistoryStore(fakeStorage)
    localHistory1.set(99001, {
      taskId: 88001,
      templateId: 99001,
      appId: null,
      branch: 'release',
      state: 50,
      stateDesc: '成功',
      phase: 'succeeded',
      terminal: true,
      triggerTime: clock,
      caller: 'me',
      image: null,
      logArtifacts: {
        downloadUrl: 'https://artifactory.gz.cvte.cn/android/release.apk',
        apkList: ['release.apk'],
        publishUrls: [],
        noImageNotice: null
      },
      error: null,
      taskUrl: 'http://ccloud.gz.cvte.cn/coop/build-template?templateId=99001&taskId=88001',
      artifactUrl: 'https://artifactory.gz.cvte.cn/android/release.apk'
    })
    await localHistory1.persist()
    assert.ok(backing[LOCAL_BUILD_HISTORY_STORAGE_KEY])

    clock += 1500
    assert.equal(cache2.getValid(977, 'a1'), null)
    assert.equal(tplCache2.getValid(14562), null)

    const localHistory2 = new LocalBuildHistoryStore(fakeStorage)
    await localHistory2.hydrate()
    assert.equal(localHistory2.get(99001)?.taskId, 88001)
    assert.equal(
      localHistory2.get(99001)?.logArtifacts?.downloadUrl,
      'https://artifactory.gz.cvte.cn/android/release.apk'
    )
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

describe('url.ts & ccloud-ops.ts — guards, runtime, local-debug, routes, pipelines, SQL audit/db-change & DB Studio helpers', () => {
  test('enforces PRO hard guard, internal-cloud detection, DB eligibility, CREATE INDEX warning, and safe filenames', () => {
    assert.equal(isProEnvironment({ envCategory: 'prod', envType: 'dev', envName: 'dev' }), true)
    assert.equal(isProEnvironment({ envCategory: 'test', envType: 'PRO', envName: 'eur' }), true)
    assert.equal(isProEnvironment({ envCategory: 'test', envType: 'fat', envName: 'prod' }), true)
    assert.equal(isProEnvironment({ envCategory: 'test', envType: 'dev', envName: 'dev' }), false)
    assert.equal(isProEnvironment({ envCategory: 'test', envType: 'fat', envName: 'fatone' }), false)

    assert.equal(
      isInternalCloudApp({
        clusterId: 50,
        envCategory: 'test',
        envType: 'fat',
        envName: 'fat',
        displayName: 'test',
        appUrl: 'http://ccloud.gz.cvte.cn/project/apps?appid=a1'
      }),
      true
    )
    assert.equal(
      isInternalCloudApp({
        clusterId: 101,
        envCategory: 'prod',
        envType: 'pro',
        envName: 'pro',
        displayName: 'pro',
        appUrl: 'http://ccloud.cvte.com/project/apps?appid=a2'
      }),
      false
    )

    // Eligible for database-change: MySQL / Oceanbase / PolarDB with positive clusterId & resourceId ONLY
    assert.equal(isEligibleDatabaseChangeRow({ engine: 'MySQL', clusterId: 50, resourceId: 201 }), true)
    assert.equal(isEligibleDatabaseChangeRow({ engine: 'Oceanbase', clusterId: 50, resourceId: 202 }), true)
    assert.equal(isEligibleDatabaseChangeRow({ engine: 'PolarDB', clusterId: 101, resourceId: 203 }), true)
    assert.equal(isEligibleDatabaseChangeRow({ engine: 'EdgeMySQL', clusterId: 50, resourceId: 204 }), false)
    assert.equal(isEligibleDatabaseChangeRow({ engine: 'Redis', clusterId: 50, resourceId: 205 }), false)
    assert.equal(isEligibleDatabaseChangeRow({ engine: 'PostgreSQL', clusterId: 50, resourceId: 206 }), false)
    assert.equal(isEligibleDatabaseChangeRow({ engine: 'MySQL', clusterId: 50, resourceId: null }), false)

    // Eligible for DB Studio: SQL engines (including EdgeMySQL & PostgreSQL), NOT Redis or empty identity
    assert.equal(isEligibleDbStudioRow({ engine: 'MySQL', clusterId: 50, resourceId: 201 }), true)
    assert.equal(isEligibleDbStudioRow({ engine: 'EdgeMySQL', clusterId: 50, resourceId: 204 }), true)
    assert.equal(isEligibleDbStudioRow({ engine: 'PostgreSQL', clusterId: 50, resourceId: 206 }), true)
    assert.equal(isEligibleDbStudioRow({ engine: 'Redis', clusterId: 50, resourceId: 205 }), false)
    assert.equal(
      isEligibleDbStudioRow({ engine: 'MySQL', clusterId: 50, resourceId: 201, identity: '   ' }),
      false
    )
    assert.equal(DEFAULT_DEPENDENCIES_LOOKBACK_MS, 7 * 24 * 60 * 60 * 1000)

    // CREATE INDEX warning
    assert.equal(containsCreateIndexStatement('CREATE INDEX idx_user ON t_user(uid);'), true)
    assert.equal(containsCreateIndexStatement('create unique index idx_u on t_user(uid);'), true)
    assert.equal(containsCreateIndexStatement('-- CREATE INDEX commented\nALTER TABLE t_user ADD INDEX idx_u (uid);'), false)

    // Safe L5 route URL, Pipeline URL, and .dbstudio filename
    assert.equal(buildL5RouteUrl('bloom.test.bytello.com', '/api', false), 'http://bloom.test.bytello.com/api')
    assert.equal(buildL5RouteUrl('bloom.test.bytello.com', '/api', true), 'https://bloom.test.bytello.com/api')
    assert.equal(buildL5RouteUrl('javascript:alert(1)', '/', false), null)
    assert.equal(
      buildCCloudPipelineUrl({ psdcloudId: 50, pipelineId: 70608 }),
      'http://ccloud.gz.cvte.cn/coop/pipeline/detail/70608'
    )
    assert.equal(
      buildCCloudPipelineUrl({
        psdcloudId: 101,
        pipelineId: 88,
        pipelineUrl: 'https://ccloud.cvte.com/coop/pipeline/detail/88'
      }),
      'https://ccloud.cvte.com/coop/pipeline/detail/88'
    )
    assert.equal(
      buildDbStudioFileName('class_pro_server/../../etc', 'PRO · eur', 7330),
      'class_pro_server-etc-pro-eur-r7330.dbstudio'
    )
  })

  test('parses app detail/pods/images, local-debug rules, LAN IPv4, L5/L4 routes, and image push parameters/triggers', async () => {
    const detail = parseAppDetailOutput(
      JSON.stringify({
        data: {
          versions: [
            {
              appVersionId: 'ver-old',
              versionNum: 22,
              versionName: 'v22',
              scenario: 'RELEASE',
              trafficState: 'ENABLE',
              trafficWeight: 0,
              replicaNum: 1,
              availableReplicas: 1,
              imageName: 'mars',
              imageTag: 'old-tag'
            },
            {
              appVersionId: 'ver-live',
              versionNum: 23,
              versionName: 'v23',
              scenario: 'RELEASE',
              trafficState: 'ENABLE',
              trafficWeight: 100,
              replicaNum: 2,
              availableReplicas: 2,
              imageName: 'mars',
              imageTag: 'live-tag'
            }
          ]
        }
      })
    )
    assert.equal(detail?.primaryVersion?.appVersionId, 'ver-live')
    assert.equal(detail?.primaryVersion?.imageTag, 'live-tag')

    const pods = parseAppPodsOutput(
      JSON.stringify({
        data: [
          { podName: 'p1', appVersionId: 'ver-live', phase: 'Running', ready: true, restartCount: 2 },
          { podName: 'p2', appVersionId: 'ver-live', phase: 'Running', ready: true, restartCount: 1 }
        ]
      })
    )
    assert.equal(pods.length, 2)
    assert.equal(pods[0].restartCount, 2)

    const images = parseAppImagesOutput(
      JSON.stringify({
        data: [
          { tag: 'older', buildTime: 1000 },
          { tag: 'newer', buildTime: 2000 }
        ]
      })
    )
    assert.equal(images[0].tag, 'newer')

    const debugRules = parseLocalDebugConfigOutput(
      JSON.stringify({
        data: [{ matchExpression: 'http_x_debug==alice', localIp: '10.20.1.9:8080', enabled: true }]
      })
    )
    assert.equal(debugRules.length, 1)
    assert.equal(debugRules[0].enabled, true)
    assert.equal(isValidLocalDebugAddr('10.20.1.9:8080'), true)
    assert.equal(isValidLocalDebugAddr('http://10.20.1.9:8080'), false)
    assert.equal(isValidLocalDebugAddr('10.20.1.9:99999'), false)

    const lanIp = detectLocalLanIpv4({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: null }],
      utun0: [{ address: '198.18.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '', internal: false, cidr: null }],
      en0: [{ address: '172.20.10.5', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: null }]
    })
    assert.equal(lanIp, '172.20.10.5')

    const l5 = parseLbListL5Output(
      JSON.stringify({
        data: [
          { hostName: 'bloom.test.bytello.com', requestPath: '/api', ssl: false, containerPort: 8080 }
        ]
      })
    )
    assert.equal(l5[0].url, 'http://bloom.test.bytello.com/api')

    const l4 = parseLbListL4Output(
      JSON.stringify({
        data: [{ lbType: 'tcp', hostName: 'tcp.test.local', lbPort: 9000, containerPort: 8080 }]
      })
    )
    assert.equal(l4[0].endpoint, 'TCP tcp.test.local:9000 → :8080')

    const search = parsePipelineSearchOutput(
      JSON.stringify({
        data: {
          count: 1,
          data: [
            {
              psdcloudId: 50,
              pipelineId: 70608,
              name: '【产品需求】锁机管理',
              teamId: 't1',
              state: 'RUNNING',
              currentSeq: 2,
              currentNode: { title: '开发', state: 'RUNNING', processorName: 'alice', nodeId: 322 }
            }
          ]
        }
      })
    )
    assert.equal(search.count, 1)
    assert.equal(search.items[0].psdcloudId, 50)
    assert.equal(search.items[0].pipelineId, 70608)
    assert.equal(search.items[0].currentNode?.processorName, 'alice')
    assert.equal(search.items[0].pipelineUrl, 'http://ccloud.gz.cvte.cn/coop/pipeline/detail/70608')

    // Image push parameter & push-image trigger parsing + timeout non-retry validation
    const pushParamOk = parseImagePushParameterOutput(
      JSON.stringify({
        data: {
          appId: 'app-fat-1',
          imageName: 'bytello-class-mars-server',
          remoteRepo: 'bytello-class-mars-server',
          lastParamFound: true
        }
      })
    )
    assert.deepEqual(pushParamOk, {
      appId: 'app-fat-1',
      imageName: 'bytello-class-mars-server',
      remoteRepo: 'bytello-class-mars-server',
      lastParamFound: true
    })

    const pushParamMissing = parseImagePushParameterOutput(
      JSON.stringify({
        data: {
          appId: 'app-dev-1',
          imageName: null,
          remoteRepo: null,
          lastParamFound: false
        }
      })
    )
    assert.equal(pushParamMissing?.lastParamFound, false)

    const pushMeta = {
      sourceAppId: 'app-fat-1',
      sourceAppName: 'bytello-class-mars-server',
      remoteRepo: 'bytello-class-mars-server',
      imageName: 'bytello-class-mars-server',
      imageTag: 'release-a1b2c3-1225',
      dstClusterId: 977,
      dstClusterName: 'azure德国新集群'
    }
    const pushTriggered = parsePushImageTriggerOutput(
      JSON.stringify({ data: { taskId: 40991, state: 0, stateDesc: '调度中' } }),
      { pushMeta }
    )
    assert.equal(pushTriggered?.kind, 'push-image')
    assert.equal(pushTriggered?.taskId, 40991)
    assert.equal(pushTriggered?.pushMeta?.dstClusterId, 977)

    let pushCalls = 0
    const timeoutPush = await runPushAppImage({
      cliPath: '/usr/local/bin/ccloud-cli',
      sourceAppId: 'app-fat-1',
      imageTag: 'release-a1b2c3-1225',
      dstClusterId: 977,
      pushMeta,
      execFileRunner: async () => {
        pushCalls++
        return { stdout: '', stderr: '', exitCode: 1, timedOut: true }
      }
    })
    assert.equal(pushCalls, 1, 'Must NEVER auto-retry push-image on timeout')
    assert.equal(timeoutPush.ok, false)
    assert.equal(timeoutPush.outcomeUnknown, true)
  })

  test('builds sql-audit/database-change args without fabricating flags, cleans up temp SQL file, and handles STARTED_UNCONFIRMED / UNKNOWN', async () => {
    const defaultArgs = buildDatabaseChangeCliArgs('sql-audit', {
      clusterId: 50,
      resourceId: 201,
      sqlFilePath: '/tmp/change.sql'
    })
    assert.ok(!defaultArgs.includes('--need-dba-approval'))
    assert.ok(!defaultArgs.includes('--no-need-dba-approval'))
    assert.ok(!defaultArgs.includes('--need-verify'))
    assert.ok(!defaultArgs.includes('--no-need-verify'))
    assert.ok(!defaultArgs.includes('--yes'))

    const explicitArgs = buildDatabaseChangeCliArgs('database-change', {
      clusterId: 50,
      resourceId: 201,
      sqlFilePath: '/tmp/change.sql',
      needDbaApproval: true,
      needVerify: true,
      verifyStep: '核对字段'
    })
    assert.ok(explicitArgs.includes('--need-dba-approval'))
    assert.ok(explicitArgs.includes('--need-verify'))
    assert.ok(explicitArgs.includes('--verify-step'))
    assert.ok(explicitArgs.includes('--yes'))

    // When needVerify === true, empty/missing verifyStep MUST be rejected before running CLI
    let rejectedAuditCalls = 0
    const missingStepAudit = await runPipelineSqlAudit({
      cliPath: '/usr/local/bin/ccloud-cli',
      clusterId: 101,
      resourceId: 301,
      sql: 'ALTER TABLE demo ADD COLUMN remark VARCHAR(64) NULL;',
      needVerify: true,
      verifyStep: '   ',
      execFileRunner: async () => {
        rejectedAuditCalls++
        return { stdout: '{}', stderr: '', exitCode: 0 }
      }
    })
    assert.equal(missingStepAudit.ok, false)
    assert.match(missingStepAudit.error ?? '', /verifyStep/)
    assert.equal(rejectedAuditCalls, 0)

    let rejectedChangeCalls = 0
    const missingStepChange = await runPipelineDatabaseChange({
      cliPath: '/usr/local/bin/ccloud-cli',
      clusterId: 101,
      resourceId: 301,
      sql: 'ALTER TABLE demo ADD COLUMN remark VARCHAR(64) NULL;',
      needVerify: true,
      execFileRunner: async () => {
        rejectedChangeCalls++
        return { stdout: '{}', stderr: '', exitCode: 0 }
      }
    })
    assert.equal(missingStepChange.ok, false)
    assert.equal(missingStepChange.outcome, 'failed')
    assert.match(missingStepChange.message, /verifyStep/)
    assert.equal(rejectedChangeCalls, 0)

    // Verify temp SQL file exists during CLI execution and is deleted in finally!
    let observedSqlFile = ''
    let observedContent = ''
    let observedAuditArgs: string[] = []
    const auditRes = await runPipelineSqlAudit({
      cliPath: '/usr/local/bin/ccloud-cli',
      clusterId: 50,
      resourceId: 201,
      sql: 'ALTER TABLE demo ADD COLUMN remark VARCHAR(64) NULL;',
      execFileRunner: async (_file, args) => {
        observedAuditArgs = [...args]
        const idx = args.indexOf('--sql-file')
        observedSqlFile = args[idx + 1] ?? ''
        observedContent = await readFile(observedSqlFile, 'utf8')
        return {
          stdout: JSON.stringify({
            data: { passed: true, summary: '预审通过', warnings: [], templateCode: 'DATABASE_CHANGE' }
          }),
          stderr: '',
          exitCode: 0
        }
      }
    })
    assert.equal(auditRes.ok, true)
    assert.equal(auditRes.passed, true)
    assert.equal(observedContent, 'ALTER TABLE demo ADD COLUMN remark VARCHAR(64) NULL;')
    assert.ok(!observedAuditArgs.includes('--need-dba-approval'))
    assert.ok(!observedAuditArgs.includes('--no-need-dba-approval'))
    assert.ok(!observedAuditArgs.includes('--need-verify'))
    assert.ok(!observedAuditArgs.includes('--no-need-verify'))
    assert.ok(!observedAuditArgs.includes('--verify-step'))
    await assert.rejects(() => access(observedSqlFile), /ENOENT/)

    const parsedAudit = parseSqlAuditOutput(
      JSON.stringify({ data: { passed: false, warnings: [{ level: 'WARN', message: '缺少注释' }] } })
    )
    assert.equal(parsedAudit.passed, false)
    assert.ok(parsedAudit.warnings[0].includes('缺少注释'))

    // STARTED_UNCONFIRMED & DATABASE_CHANGE_START_OUTCOME_UNKNOWN: strictly 1 call, never retried
    const unconfirmed = parseDatabaseChangeOutput(
      JSON.stringify({
        data: {
          psdcloudId: 50,
          pipelineId: 8899,
          resultState: 'STARTED_UNCONFIRMED',
          pipelineUrl: 'http://ccloud.gz.cvte.cn/coop/pipeline/detail/8899',
          warning: '状态读取失败'
        }
      })
    )
    assert.equal(unconfirmed.outcome, 'started_unconfirmed')
    assert.equal(unconfirmed.pipelineId, 8899)
    assert.equal(unconfirmed.pipelineUrl, 'http://ccloud.gz.cvte.cn/coop/pipeline/detail/8899')

    let dbChangeCalls = 0
    let dbChangeTmpFile = ''
    const unknownRes = await runPipelineDatabaseChange({
      cliPath: '/usr/local/bin/ccloud-cli',
      clusterId: 50,
      resourceId: 201,
      sql: 'ALTER TABLE demo ADD INDEX idx_a (a);',
      execFileRunner: async (_file, args) => {
        dbChangeCalls++
        const idx = args.indexOf('--sql-file')
        dbChangeTmpFile = args[idx + 1] ?? ''
        return {
          stdout: '',
          stderr: 'DATABASE_CHANGE_START_OUTCOME_UNKNOWN: gateway timeout',
          exitCode: 1
        }
      }
    })
    assert.equal(dbChangeCalls, 1, 'Must NEVER auto-retry on DATABASE_CHANGE_START_OUTCOME_UNKNOWN')
    assert.equal(unknownRes.outcome, 'outcome_unknown')
    await assert.rejects(() => access(dbChangeTmpFile), /ENOENT/)
  })

  test('reconcileProjectDatabases populates idle test/dev envs safely without PRO leak or env-suffix conflict', () => {
    const mkDetail = (
      clusterId: number,
      appId: string,
      databases: AppDatabaseInfo[]
    ): AppComprehensiveSummary => ({
      appId,
      clusterId,
      namespace: null,
      clusterName: clusterId === 50 ? '内网集群' : '阿里云新集群',
      appType: 'Java',
      apolloAppId: 'en-cbank-server',
      apolloSource: 'local',
      apolloUrl: null,
      logSystemUrl: null,
      apmUrl: null,
      containerMonitorUrl: null,
      grafanaContainerMonitorUrl: null,
      nginxAccessLogUrl: null,
      databases,
      fetchedAt: 1_700_000_000_000,
      fromCache: false,
      error: null
    })

    const yamlResources = [
      {
        engine: 'MySQL' as const,
        clusterId: 50,
        instanceId: 33624,
        resourceId: 3142,
        name: 'resource_library',
        identity: 'resource_library',
        masterHost: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com',
        slaveHost: null,
        port: 3472,
        teamId: 'team-test'
      },
      {
        engine: 'PolarDB' as const,
        clusterId: 101,
        instanceId: 57731,
        resourceId: 4542,
        name: 'resource_library',
        identity: 'resource_library',
        masterHost: 'encloud-resource-library-rwsplit.rwlb.rds.aliyuncs.com',
        slaveHost: null,
        port: 3306,
        teamId: 'team-pro'
      },
      {
        engine: 'MySQL' as const,
        clusterId: 50,
        instanceId: 85,
        resourceId: 1386,
        name: 'demo_db_dev',
        identity: 'demo_db_dev',
        masterHost: 'sr-dev-mysql8-master-2.sr.cvte.cn',
        slaveHost: null,
        port: null,
        teamId: 'team-split'
      },
      {
        engine: 'MySQL' as const,
        clusterId: 50,
        instanceId: 84,
        resourceId: 1387,
        name: 'demo_db_fat',
        identity: 'demo_db_fat',
        masterHost: 'sr-test-mysql8-3-master.sr.cvte.cn',
        slaveHost: null,
        port: null,
        teamId: 'team-split'
      }
    ]

    const apps = [
      {
        appId: 'api-dev',
        appName: 'encloud-courseware-bank-api_test',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 'team-test',
        teamName: 'EN-CLOUD',
        projectId: 'p1',
        projectName: 'EN-cloud-cbank',
        envName: 'dev',
        envType: 'dev',
        displayName: 'dev',
        envCategory: 'test' as const,
        appUrl: null,
        databases: []
      },
      {
        appId: 'api-fat',
        appName: 'encloud-courseware-bank-api_test',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 'team-test',
        teamName: 'EN-CLOUD',
        projectId: 'p1',
        projectName: 'EN-cloud-cbank',
        envName: 'fat',
        envType: 'fat',
        displayName: 'fat',
        envCategory: 'test' as const,
        appUrl: null,
        databases: []
      },
      {
        appId: 'sched-fatone',
        appName: 'encloud-cbank-schedule-server-test',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 'team-test',
        teamName: 'EN-CLOUD',
        projectId: 'p1',
        projectName: 'EN-cloud-cbank',
        envName: 'fatone',
        envType: 'fat',
        displayName: 'FATONE',
        envCategory: 'test' as const,
        appUrl: null,
        databases: []
      },
      {
        appId: 'api-pro',
        appName: 'encloud-cbank-api',
        clusterId: 101,
        clusterName: '阿里云新集群',
        teamId: 'team-pro',
        teamName: 'EN-Web',
        projectId: 'p2',
        projectName: 'EN-CBank',
        envName: 'pro',
        envType: 'pro',
        displayName: 'pro',
        envCategory: 'prod' as const,
        appUrl: null,
        databases: []
      },
      {
        appId: 'frontend-dev',
        appName: 'encloud-cbank-frontend',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 'team-test',
        teamName: 'EN-CLOUD',
        projectId: 'p1',
        projectName: 'EN-cloud-cbank',
        envName: 'dev',
        envType: 'dev',
        displayName: 'dev',
        envCategory: 'test' as const,
        appUrl: null,
        databases: []
      },
      // Separate env-suffixed DBs on the same cluster: fat has demo_db_fat, dev MUST get demo_db_dev (never demo_db_fat)
      {
        appId: 'split-dev',
        appName: 'split-service-test',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 'team-split',
        teamName: 'SPLIT',
        projectId: 'p3',
        projectName: 'Split',
        envName: 'dev',
        envType: 'dev',
        displayName: 'dev',
        envCategory: 'test' as const,
        appUrl: null,
        databases: []
      },
      {
        appId: 'split-fat',
        appName: 'split-service-test',
        clusterId: 50,
        clusterName: '内网集群',
        teamId: 'team-split',
        teamName: 'SPLIT',
        projectId: 'p3',
        projectName: 'Split',
        envName: 'fat',
        envType: 'fat',
        displayName: 'fat',
        envCategory: 'test' as const,
        appUrl: null,
        databases: []
      }
    ]

    // Case 1: Only PRO observed resource_library (all cluster-50 test envs had 0 traffic) -> Tier 3 bridges via .ccloud.yml!
    const reconciledFromProOnly = reconcileProjectDatabases({
      apps: apps.slice(0, 5),
      yamlResources,
      detailsByKey: {
        '50:api-dev': mkDetail(50, 'api-dev', []),
        '50:api-fat': mkDetail(50, 'api-fat', []),
        '50:sched-fatone': mkDetail(50, 'sched-fatone', []),
        '101:api-pro': mkDetail(101, 'api-pro', [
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
        ]),
        '50:frontend-dev': mkDetail(50, 'frontend-dev', [])
      }
    })
    assert.equal(reconciledFromProOnly['50:api-dev']?.databases[0]?.resourceId, 3142)
    assert.equal(reconciledFromProOnly['50:api-dev']?.databases[0]?.clusterId, 50)
    assert.equal(reconciledFromProOnly['50:api-dev']?.databases[0]?.engine, 'MySQL')
    assert.equal(reconciledFromProOnly['50:sched-fatone']?.databases[0]?.resourceId, 3142)
    assert.equal(reconciledFromProOnly['50:frontend-dev'], undefined, 'Frontend app must remain skipped')

    // Case 2: Split env-suffixed DBs (`demo_db_fat` on fat -> `demo_db_dev` on dev, never copying `_fat` to `dev`)
    const reconciledSplit = reconcileProjectDatabases({
      apps: apps.slice(5),
      yamlResources,
      detailsByKey: {
        '50:split-dev': mkDetail(50, 'split-dev', []),
        '50:split-fat': mkDetail(50, 'split-fat', [
          {
            engine: 'MySQL',
            name: 'demo_db_fat',
            identity: 'demo_db_fat',
            host: 'sr-test-mysql8-3-master.sr.cvte.cn',
            port: null,
            clusterId: 50,
            instanceId: 84,
            resourceId: 1387,
            source: 'apm'
          }
        ])
      }
    })
    assert.equal(reconciledSplit['50:split-dev']?.databases.length, 1)
    assert.equal(reconciledSplit['50:split-dev']?.databases[0]?.identity, 'demo_db_dev')
    assert.equal(reconciledSplit['50:split-dev']?.databases[0]?.resourceId, 1386)
  })
})

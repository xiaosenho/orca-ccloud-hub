import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'

const html = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
const css = readFileSync(new URL('./panel.css', import.meta.url), 'utf8')
const js = readFileSync(new URL('./panel.js', import.meta.url), 'utf8')

describe('HTML Webview shell', () => {
  test('uses a standalone HTML entry and the existing worker bridge', () => {
    assert.match(html, /<main id="app"/)
    assert.match(html, /src="\.\/panel\.js"/)
    assert.match(js, /orca\.plugin\.request/)
    assert.doesNotMatch(js, /fetch\s*\(/)
  })

  test('syncs fonts with Orca settings and uses only real Orca color variables', () => {
    assert.match(css, /--hub-font:\s*var\(--orca-font-sans/)
    assert.match(css, /--hub-mono:\s*var\(--orca-font-mono/)
    assert.doesNotMatch(css, /--orca-success\s*[,)]/)
    assert.doesNotMatch(css, /--orca-warning\s*[,)]/)
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i)
    assert.doesNotMatch(css, /rgba?\s*\(/i)
    assert.doesNotMatch(css, /!important\s*;\s*font-family/i)
  })

  test('keeps service and build tabs, environment filters and one expanded service', () => {
    assert.match(js, /data-tab="services"/)
    assert.match(js, /data-tab="builds"/)
    assert.match(js, /\['all', 'test', 'prod'\]/)
    assert.match(js, /state\.expanded = groups\.length \? groups\[0\]\[0\] : ''/)
    assert.match(js, /state\.expanded !== null/)
    assert.match(js, /role="tablist"/)
    assert.match(js, /aria-selected="\$\{state\.tab === 'services'\}"/)
  })

  test('uses one drawer and a popover while hard-blocking PRO deploy/push/debug controls', () => {
    assert.match(js, /state\.drawer = \{ type/)
    assert.match(js, /class="popover"/)
    assert.match(js, /PRO 环境禁止本地调试/)
    assert.match(js, /PRO 环境禁止从 Hub 发布/)
    assert.match(js, /PRO 环境禁止从 Hub 推送镜像/)
    assert.match(js, /isInternalCloudApp/)
    assert.match(js, /\[正式\]/)
  })

  test('confirms every mutating workflow and caps displayed logs', () => {
    for (const title of ['确认开始构建', '确认发布到非 PRO 环境', '确认推送镜像', '确认创建数据库变更', '确认取消任务']) {
      assert.match(js, new RegExp(title))
    }
    assert.match(js, /slice\(-20000\)/)
    assert.match(css, /\.log \{ max-height: 220px/)
  })

  test('is narrow-safe, reduced-motion aware and traps focus in dialogs', () => {
    assert.match(css, /@media \(max-width: 320px\)/)
    assert.match(css, /overflow-x: hidden/)
    assert.match(css, /prefers-reduced-motion: reduce/)
    assert.match(css, /:focus-visible/)
    assert.match(js, /event\.key === 'Tab'/)
    assert.match(js, /focusableIn\(scope\)/)
    assert.match(html, /<main id="app"(?![^>]*aria-live)/)
  })

  test('deduplicates Apollo links by app id and prioritizes copyable image tags', () => {
    assert.match(js, /const scope = String\(detail\.apolloAppId\)/)
    assert.match(js, /镜像标签优先/)
    assert.match(js, /复制完整值/)
  })

  test('surfaces CLI/.ccloud.yml onboarding and build template search', () => {
    assert.match(js, /data-action="env-recheck"/)
    assert.match(js, /data-action="init-config"/)
    assert.match(js, /ccloud-cli auth login/)
    assert.match(js, /data-action="search-templates"/)
    assert.match(js, /hub\.searchBuildTemplates/)
    assert.match(js, /extraTemplateIds/)
  })

  test('guards image push parameters, deployment polling and DB change pre-audit', () => {
    assert.match(js, /function pushGated\(parameter\)/)
    assert.match(js, /lastParamFound !== true/)
    assert.match(js, /data-stop-deploy-poll/)
    assert.match(js, /scheduleDeployPoll/)
    assert.match(js, /hub\.auditDatabaseSql/)
    assert.match(js, /hub\.startDatabaseChange/)
    assert.match(js, /data-db-audit/)
    assert.match(js, /data-db-status/)
    assert.match(js, /outcome_unknown/)
    assert.match(js, /containsCreateIndex/)
    assert.match(js, /data-debug-enable/)
    assert.match(js, /必须包含端口/)
  })

  test('cleans up polling timers when drawers close', () => {
    assert.match(js, /function closeDrawer\(\)/)
    assert.match(js, /clearTaskTimer\(\)/)
    assert.match(js, /clearDeployTimer\(\)/)
    assert.match(js, /function stopAllPolling\(\)/)
    assert.match(js, /timers\.build\.clear\(\)/)
  })
})

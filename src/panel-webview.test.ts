import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
const html = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
const css = readFileSync(new URL('./panel.css', import.meta.url), 'utf8')
const js = readFileSync(new URL('./panel.js', import.meta.url), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')) as {
  capabilities?: Array<{ kind?: string }>
  contributes?: { panels?: Array<{ entry?: string; ui?: string; whenHidden?: string }> }
}
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

describe('HTML Webview shell (static gates)', () => {
  test('uses a standalone HTML entry, same 3 capabilities and the existing worker bridge', () => {
    assert.match(html, /<main id="app"/)
    assert.match(html, /src="\.\/panel\.js"/)
    assert.doesNotMatch(html, /<(?:script|link)[^>]+(?:src|href)="https?:/i)
    assert.deepEqual(
      manifest.capabilities?.map((item) => item.kind),
      ['workspace:read', 'storage:own', 'workspace:write']
    )
    const panel = manifest.contributes?.panels?.[0]
    assert.equal(panel?.entry, 'src/panel.html')
    assert.equal(panel?.ui, 'html')
    assert.equal(panel?.whenHidden, 'keep')
    assert.match(js, /orca\.plugin\.request/)
    assert.doesNotMatch(js, /\bfetch\s*\(/)
  })

  test('typography follows Orca font family, editor mono font and font scale (0.8–1.5)', () => {
    assert.match(css, /--hub-font:\s*var\(--orca-font-sans/)
    assert.match(css, /--hub-mono:\s*var\(--orca-font-mono/)
    assert.match(css, /--hub-font-scale:\s*1;/)
    assert.match(css, /code,\s*pre,\s*kbd,\s*samp\s*\{\s*font-family:\s*var\(--hub-mono\);\s*\}/)
    assert.match(css, /font-family:\s*var\(--hub-font\);/)
    const fontSizes = [...css.matchAll(/font-size:\s*([^;]+);/g)].map((match) => match[1].trim())
    assert.ok(fontSizes.length >= 20, `expected many scaled font-size rules, got ${fontSizes.length}`)
    for (const size of fontSizes) {
      assert.match(size, /^calc\(\d+(?:\.\d+)?px \* var\(--hub-font-scale\)\)$/, `unscaled font-size: ${size}`)
    }
    assert.match(js, /host\?\.has\?\.\('editor\.readTypography'\)/)
    assert.match(js, /host\.call\('editor\.readTypography'\)/)
    assert.match(js, /Math\.max\(0\.8,\s*Math\.min\(1\.5,\s*t\.fontSize \/ 13\)\)/)
    assert.match(js, /rootStyle\.setProperty\('--hub-font-scale'/)
    assert.match(js, /rootStyle\.setProperty\('--hub-mono',\s*t\.cssFontFamily\)/)
    assert.match(js, /rootStyle\.removeProperty\('--hub-mono'\)/)
    assert.match(js, /orca\.on\('theme'/)
    assert.match(js, /orca\.on\('editor\.typography\.changed'/)
  })

  test('uses explicit light/dark semantic tokens instead of missing Orca success/warning vars', () => {
    assert.doesNotMatch(css, /--orca-success\s*[,)]/)
    assert.doesNotMatch(css, /--orca-warning\s*[,)]/)
    assert.doesNotMatch(css, /rgba?\s*\(/i)
    const lightRoot = css.match(/:root,\s*html\.light\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    const darkRoot = css.match(/html\.dark\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    assert.match(lightRoot, /color-scheme:\s*light;/)
    assert.match(darkRoot, /color-scheme:\s*dark;/)
    const tokens = ['--hub-success', '--hub-warn', '--hub-dev', '--hub-fat', '--hub-log-bg', '--hub-log-fg']
    const valueOf = (block: string, token: string) =>
      block.match(new RegExp(`${token}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1]?.toLowerCase()
    for (const token of tokens) {
      const light = valueOf(lightRoot, token)
      const dark = valueOf(darkRoot, token)
      assert.ok(light, `${token} must be an explicit hex token in light theme`)
      assert.ok(dark, `${token} must be an explicit hex token in dark theme`)
      assert.notEqual(light, dark, `${token} should adapt between light and dark`)
    }
    assert.match(css, /\.selected-env-body\s*\{[^}]*border-left:\s*3px solid/)
    assert.match(css, /:where\(button, select, input, textarea, \[tabindex\]\):focus-visible\s*\{[^}]*--orca-ring/s)
    assert.match(css, /\.content\s*\{[^}]*padding:\s*10px 12px calc\(68px \* var\(--hub-font-scale\)\);/s)
    assert.match(css, /\.pod-meta[^{]*\{[^}]*flex-wrap:\s*wrap/s)
    assert.match(css, /\.helper-text\s*\{[^}]*overflow-wrap:\s*anywhere;/s)
    assert.match(css, /\.toast\.above-drawer\s*\{[^}]*top:\s*12px;\s*bottom:\s*auto;/s)
  })

  test('persists UI state through orca.storage instead of localStorage', () => {
    assert.doesNotMatch(js, /localStorage/)
    assert.doesNotMatch(html, /localStorage/)
    assert.match(js, /STORE_KEY = 'ccloud-hub:webview:v4'/)
    assert.match(js, /orca\.storage\?\.get\?\.\(STORE_KEY\)/)
    assert.match(js, /orca\.storage\?\.set\?\.\(STORE_KEY/)
    assert.match(js, /state\.settings\.__selected = state\.selected/)
    assert.match(js, /async function boot\(\)\s*\{\s*await loadStore\(\)\s*await loadProjects\(\)/s)
  })

  test('keeps service/build tabs, accessible dialogs, focus management and narrow layout', () => {
    assert.match(js, /data-tab="services"/)
    assert.match(js, /data-tab="builds"/)
    assert.match(js, /\['all', 'test', 'prod'\]/)
    assert.match(js, /state\.expanded = groups\.length \? groups\[0\]\[0\] : ''/)
    assert.match(js, /state\.expanded !== null/)
    assert.match(js, /role="tablist"/)
    assert.match(js, /role="tabpanel"/)
    assert.match(js, /aria-controls="panel-content"/)
    assert.match(js, /aria-selected="\$\{state\.tab === 'services'\}"/)
    assert.match(js, /class="popover"/)
    assert.match(js, /role="dialog"/)
    assert.match(js, /aria-modal="true"/)
    assert.match(js, /event\.key === 'Tab'/)
    assert.match(js, /focusableIn\(scope\)/)
    assert.match(js, /returnFocusStack/)
    assert.match(js, /const dialogOpened =/)
    assert.match(js, /const closingLayer =/)
    assert.match(js, /class="check-row"/)
    assert.match(html, /<main id="app"(?![^>]*aria-live)/)
    assert.match(html, /<div id="toast"[^>]*role="status"[^>]*aria-live="polite"/)
    assert.match(html, /<div id="hub-tooltip" class="hub-tooltip" role="tooltip" aria-hidden="true">/)
    assert.doesNotMatch(js, /aria-live/)
    assert.match(css, /@media \(max-width: 320px\)/)
    assert.match(css, /overflow-x: hidden/)
    assert.match(css, /prefers-reduced-motion: reduce/)
  })

  test('hard-blocks PRO deploy/push/debug and surfaces multi-PRO env disambiguation', () => {
    assert.match(js, /PRO 环境禁止从 Hub 发布/)
    assert.match(js, /PRO 环境禁止本地调试/)
    assert.match(js, /PRO 环境禁止从 Hub 推送镜像/)
    assert.match(js, /isInternalCloudApp/)
    assert.match(js, /\[正式\]/)
    assert.match(js, /function formatBaseEnvLabel/)
    assert.match(js, /function envTabLabels/)
    assert.match(js, /candidate = `\$\{base\} · \$\{clusterTag\}`/)
    assert.match(js, /candidate = `\$\{base\} · #\$\{String\(item\.appId \|\| ''\)\.slice\(0, 6\)\}`/)
  })

  test('uses explicit confirm verbs, busy modal state and no stale toast across views', () => {
    for (const title of ['确认开始构建', '确认发布到非 PRO 环境', '确认推送镜像', '确认创建数据库变更', '确认取消任务']) {
      assert.match(js, new RegExp(title))
    }
    for (const label of [
      '确认发布',
      '确认创建版本',
      '确认删除版本',
      '确认调整流量',
      '确认开始灰发',
      '确认暂停',
      '确认恢复',
      '确认推进',
      '确认取消',
      '确认推送',
      '确认停用',
      '确认启用',
      '确认创建变更',
      '确认取消任务'
    ]) {
      assert.ok(js.includes(label), `missing explicit confirm verb: ${label}`)
    }
    assert.match(js, /askConfirm\(title, message, detail, action, confirmLabel = '确认执行'\)/)
    assert.match(js, /data-confirm\$\{m\.busy \? ' disabled' : ''\}/)
    assert.match(js, /处理中…/)
    assert.match(js, /function hideToast\(\)/)
    assert.match(js, /function currentViewKey\(\)/)
    assert.match(js, /const TOAST_TIMEOUT = 2600/)
    assert.match(js, /toastViewKey = currentViewKey\(\)/)
    assert.match(js, /toast\('已复制到剪贴板'\)/)
    assert.match(css, /\.toast \{[^}]*pointer-events:\s*none;/s)
    assert.match(css, /\.toast\.show \{[^}]*pointer-events:\s*auto;/s)
    assert.match(js, /slice\(-20000\)/)
    assert.match(css, /\.log \{\s*max-height: 220px/)
  })

  test('guards push parameters, DB target/grouping, SQL audit states and local debug validation', () => {
    assert.match(js, /function pushGated\(parameter\)/)
    assert.match(js, /lastParamFound !== true/)
    assert.match(js, /data-stop-deploy-poll/)
    assert.match(js, /scheduleDeployPoll/)
    assert.match(js, /推送成功/)
    assert.match(js, /已推送 \$\{esc\(pushImageText\)\}/)
    assert.match(js, /function normalizeImageTag/)
    assert.match(js, /normalizeImageTag\(tag\)[\s\S]{0,80}replace\(\/\^:\+\//)
    assert.match(js, /★ 本次构建/)
    assert.match(js, /const defaultBranch = detail\?\.branch\?\.trim\(\) \|\| template\.branch\?\.trim\(\) \|\| ''/)
    assert.match(js, /details class="db-more"/)
    assert.match(js, /其余数据库\/缓存/)
    assert.match(js, /hub\.auditDatabaseSql/)
    assert.match(js, /hub\.startDatabaseChange/)
    assert.match(js, /data-db-audit/)
    assert.match(js, /data-db-status/)
    assert.match(js, /started_unconfirmed/)
    assert.match(js, /outcome_unknown/)
    assert.match(js, /containsCreateIndex/)
    assert.match(js, /PRO 环境数据库变更（高危）/)
    assert.match(js, /needDbaApproval:\s*false,\s*needVerify:\s*false/)
    assert.doesNotMatch(js, /needDbaApproval:\s*isPro\(item\)/)
    assert.doesNotMatch(js, /PRO 环境必须/)
    assert.doesNotMatch(js, /isPro\(item\)\s*\?\s*true\s*:/)
    assert.match(js, /已勾选执行后验证，请填写验收步骤（verifyStep）/)
    assert.match(js, /data-debug-enable/)
    assert.match(js, /function isValidLocalAddr/)
    assert.match(js, /必须包含端口（1-65535）/)
    assert.match(js, /function ensureRuntime\(item, force = false\)/)
    assert.match(js, /state\.runtime\.get\(key\)\?\.ok === true/)
    assert.match(js, /data-reload-drawer/)
    assert.match(js, /forceRefresh: true/)
  })

  test('compacts header repo strip and build cards with on-demand remote search and task drawer artifacts', () => {
    assert.match(js, /class="repo-strip"/)
    assert.doesNotMatch(js, /class="repo-card"/)
    assert.match(js, /aria-label="复制仓库路径"/)
    assert.doesNotMatch(js, />复制路径</)
    assert.doesNotMatch(js, /共享 Apollo/)
    assert.match(js, /class="strip-link apollo-chip"/)
    assert.match(js, /class="build-card\$\{focused \? ' is-focused' : ''\}"/)
    assert.match(js, /class="build-taskline"/)
    assert.match(js, /class="build-task-button tone-\$\{status\.tone\}"/)
    assert.match(js, /class="copy-full"/)
    assert.match(js, /详情与日志 ›/)
    assert.doesNotMatch(js, /class="image-box"/)
    assert.doesNotMatch(js, /class="build-log-box/)
    assert.doesNotMatch(js, /class="image-tag"/)
    assert.match(js, /复制完整镜像/)
    assert.match(js, /artifact-links/)
    assert.match(js, /class="section-title">完整产物</)
    assert.match(js, /meta\.buildHistoryUrl\)\}">构建记录</)
    assert.match(js, /meta\.templateUrl\)\}">模板页 ↗</)
    assert.match(js, /data-action="toggle-remote-search"/)
    assert.match(js, /\+ 搜远端/)
    assert.match(js, /remoteSearchOpen/)
    assert.match(js, /function templateMeta\(template, detail\)/)
    assert.match(js, /hub\.searchBuildTemplates/)
    assert.match(js, /function taskStatusMeta\(task\)/)
    assert.match(js, /const FOCUS_TASK_TTL = 5 \* 60 \* 1000/)
  })

  test('deduplicates Apollo links, preserves drafts and cleans up polling timers', () => {
    assert.match(js, /const scope = String\(detail\.apolloAppId\)/)
    assert.match(js, /镜像标签优先/)
    assert.match(js, /复制 Tag/)
    assert.match(js, /复制镜像/)
    assert.doesNotMatch(js, />复制完整值</)
    assert.match(js, /data-action="env-recheck"/)
    assert.match(js, /data-action="init-config"/)
    assert.match(js, /ccloud-cli auth login/)
    assert.match(js, /data-action="search-templates"/)
    assert.match(js, /hub\.searchBuildTemplates/)
    assert.match(js, /extraTemplateIds/)
    assert.match(js, /function closeDrawer\(\)/)
    assert.match(js, /clearTaskTimer\(\)/)
    assert.match(js, /clearDeployTimer\(\)/)
    assert.match(js, /function stopAllPolling\(\)/)
    assert.match(js, /timers\.build\.clear\(\)/)
    assert.match(js, /function captureRenderState/)
    assert.match(js, /function restoreRenderState/)
  })

  test('adds a global ellipsis tooltip, compact KV layout, ANSI cleanup and finishing UX fixes', () => {
    // global tooltip root + CSS constraints
    assert.match(html, /id="hub-tooltip"[^>]*role="tooltip"/)
    const tipCss = css.match(/\.hub-tooltip\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    assert.match(tipCss, /position:\s*fixed/)
    assert.match(tipCss, /z-index:\s*200/)
    assert.match(tipCss, /pointer-events:\s*none/)
    assert.match(tipCss, /max-width:\s*min\(300px,\s*calc\(100vw - 20px\)\)/)
    assert.match(tipCss, /background:\s*var\(--orca-popover\)/)
    assert.match(tipCss, /color:\s*var\(--orca-popover-foreground\)/)
    assert.match(tipCss, /border:\s*1px solid var\(--orca-border\)/)
    assert.match(tipCss, /font-family:\s*var\(--hub-font\)/)
    assert.match(tipCss, /font-size:\s*calc\(11px \* var\(--hub-font-scale\)\)/)
    assert.doesNotMatch(css, /localStorage/)
    assert.match(css, /\.hub-tooltip\.is-mono\s*\{[^}]*font-family:\s*var\(--hub-mono\);/s)
    assert.match(css, /\.hub-tooltip\.is-break-all\s*\{[^}]*word-break:\s*break-all;/s)

    // tooltip behavior: delegated hover delay, focusin, hide on out/scroll/Escape, truncation only
    assert.match(js, /function applyTooltips\(\)/)
    assert.match(js, /el\.removeAttribute\('title'\)/)
    assert.match(js, /el\.setAttribute\('data-full-text', selected\)/)
    assert.match(js, /const full = explicit !== null \? normalizeTooltipText\(explicit\) : text/)
    assert.match(js, /return el\.scrollWidth > el\.clientWidth \+ 1 \? full : ''/)
    assert.match(js, /function scheduleTooltip\(el, delay = 180\)/)
    assert.match(js, /scheduleTooltip\(target, 180\)/)
    assert.match(js, /scheduleTooltip\(target, 0\)/)
    assert.match(js, /app\.addEventListener\('mouseover'/)
    assert.match(js, /app\.addEventListener\('mouseout'/)
    assert.match(js, /app\.addEventListener\('focusin'/)
    assert.match(js, /app\.addEventListener\('focusout'/)
    assert.match(js, /document\.addEventListener\('scroll', \(\) => \{ if \(tooltipTarget\) hideTooltip\(\) \}, true\)/)
    assert.match(js, /event\.key === 'Escape'\) hideTooltip\(\)/)
    assert.match(js, /const margin = 10/)
    assert.match(js, /window\.innerWidth - margin - tipRect\.width/)
    assert.match(js, /window\.innerHeight - margin - tipRect\.height/)

    // coverage nodes carry data-full-text without native titles
    for (const fragment of [
      'class="strip-branch" data-full-text=',
      'class="icon-button strip-copy" data-copy=',
      'class="service-name" data-full-text=',
      'class="service-title-button" data-service=',
      'class="env-tab env-',
      'class="strip-link apollo-chip"',
      'class="meta mono" data-full-text=',
      'class="build-template-name" data-full-text=',
      'class="build-target" data-full-text=',
      'class="build-task-text" data-full-text=',
      'class="copy-full" data-copy=',
      'class="image-full" data-full-text=',
      'class="image-digest" data-full-text=',
      'class="pod-head"><strong data-full-text=',
      'class="copy-row value"><code data-full-text=',
      'data-full-text="${attr(rule.localIp)}"',
      'data-full-text="${attr(rule.matchExpression)}"',
      'data-full-text="${attr(version.appVersionId)}"',
      'data-full-text="${attr(url)}"',
      'data-full-text="${attr(row.endpoint)}"'
    ]) {
      assert.ok(js.includes(fragment), `missing tooltip coverage: ${fragment}`)
    }
    assert.match(js, /const TOOLTIP_SELECTOR = \[/)
    assert.match(js, /'\.build-template-name', '\.build-target'/)
    assert.match(js, /'\.kv > span', '\.kv b\.value'/)
    assert.match(js, /\.field select', '\[data-full-text\]'/)
    assert.doesNotMatch(js, /class="strip-branch" title=/)
    assert.doesNotMatch(js, /class="service-name" title=/)

    // collapsed service single-span ellipsis (no double ellipsis lead/tail)
    assert.doesNotMatch(js, /name-lead/)
    assert.doesNotMatch(js, /name-tail/)
    assert.match(css, /\.service-name \{[^}]*display:\s*block;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s)

    // compact KV left column + copy alignment + deduped copy-row block
    assert.match(css, /\.kv \{[^}]*grid-template-columns:\s*max-content minmax\(0, 1fr\);/s)
    assert.match(css, /\.kv > \.value, \.kv > b\.value, \.kv > code\.value \{[^}]*justify-self:\s*stretch;[^}]*text-align:\s*left;/s)
    assert.match(css, /\.copy-row code \{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*text-align:\s*left;/s)
    assert.match(css, /\.copy-row \.button, \.copy-row > button \{[^}]*flex:\s*0 0 auto;/s)
    assert.equal((css.match(/^\.copy-row\s*\{[^}]*\}/gm) || []).length, 1, 'duplicate .copy-row block should be deduped')

    // empty config notice hides init button and uses distinct copy
    assert.match(js, /const empty = snap\.ccloudStatus === 'empty'/)
    assert.match(js, /\.ccloud\.yml 已存在，但文件中暂无关联应用与构建模板。请核对文件内容后点击“重新读取”，或通过 ccloud-cli 补充配置。/)
    assert.match(js, /!empty \? `<button class="button primary" data-action="init-config"/)

    // toast above drawer or modal unified
    assert.doesNotMatch(js, /hostToastAboveDrawer/)
    assert.match(js, /host\.classList\.toggle\('above-drawer', Boolean\(state\.drawer \|\| state\.modal\)\)/)
    assert.match(js, /toastEl\.classList\.toggle\('above-drawer', Boolean\(state\.drawer \|\| state\.modal\)\)/)

    // push success merged into single status notice
    assert.match(js, /const pushDoneText = pushSucceeded/)
    assert.match(js, /<strong>\$\{esc\(statusTitle\)\}\$\{!task\.terminal \? ' · 自动轮询中' : ''\}<\/strong><span>任务 #\$\{task\.taskId\}.*\$\{pushDoneText\}<\/span>/s)

    // ANSI stripping across preview/build/canary logs
    assert.match(js, /function stripAnsi\(value\)/)
    assert.match(js, /stripAnsi\(cached\.content \|\| ''\)/)
    assert.match(js, /esc\(stripAnsi\(status\.log\)\.slice\(-4000\)\)/)
    assert.match(js, /esc\(stripAnsi\(execution\.log\)\.slice\(-2000\)\)/)
    assert.match(js, /esc\(stripAnsi\(d\.data\?\.log \|\| /)
    assert.ok((js.match(/stripAnsi\(/g) || []).length >= 5)

    // task drawer template/binding metadata
    assert.match(js, /<div class="task-meta">/)
    assert.match(js, /模板 \$\{esc\(templateName\)\}/)
    assert.match(js, /绑定 \$\{esc\(bindingTarget\)\}/)
    assert.match(css, /\.task-meta \{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/s)

    // running build tab stays single line
    assert.match(css, /\.tabs \{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(0, 1fr\);/s)
    assert.match(css, /\.tab \{[^}]*white-space:\s*nowrap;/s)
    assert.match(css, /\.tab \{[^}]*padding:\s*4px 8px;/s)
  })

  test('loads full git branches on demand in build modal and renders build-card template link button', () => {
    // On-demand git branches merge, priority sorting, race protection, non-disruptive menu refresh
    assert.match(js, /const COMMON_TRUNK_BRANCHES = \['main', 'master', 'develop', 'dev', 'fat', 'test', 'release'\]/)
    assert.match(js, /function mergeBuildBranches\(/)
    assert.match(js, /function branchMenuInnerHtml\(/)
    assert.match(js, /request\('hub\.listGitBranches', \{ projectPath \}\)/)
    assert.match(js, /state\.modal\.modalId !== modalId/)
    assert.match(js, /const wasOpen = !menu\.hidden/)
    assert.match(js, /menu\.innerHTML = branchMenuInnerHtml\(state\.modal\.branches\)/)
    assert.match(js, /if \(input\) syncBranchMenu\(input, wasOpen\)/)
    assert.match(js, /branchMenuOpen:\s*Boolean\(document\.querySelector\('#build-branch-list:not\(\[hidden\]\)'\)\)/)

    // External icon & build card .build-tpl-open button with URL safety check and #hub-tooltip (no native title)
    assert.match(js, /external:\s*'<path /)
    assert.match(js, /function isSafeExternalUrl\(url\)/)
    assert.match(
      js,
      /<button type="button" class="build-tpl-open" data-open="\$\{attr\(safeTemplateUrl\)\}" data-full-text="打开模板页" aria-label="打开模板页">\$\{icon\('external'\)\}<\/button>/
    )
    assert.doesNotMatch(js, /class="build-tpl-open"[^>]*\btitle=/)
    assert.match(js, /'\.build-card h3', '\.build-tpl-open'/)

    // CSS ghost icon button using only --orca-* tokens
    const tplBtnCss = css.match(/\.build-tpl-open\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
    assert.match(tplBtnCss, /width:\s*20px;/)
    assert.match(tplBtnCss, /height:\s*20px;/)
    assert.match(tplBtnCss, /flex:\s*0 0 20px;/)
    assert.match(tplBtnCss, /border:\s*0;/)
    assert.match(tplBtnCss, /background:\s*transparent;/)
    assert.match(tplBtnCss, /color:\s*var\(--orca-muted-foreground\);/)
    assert.doesNotMatch(tplBtnCss, /#[0-9a-f]{3,6}/i)
    assert.match(css, /\.build-tpl-open \.ui-icon\s*\{\s*width:\s*12px;\s*height:\s*12px;\s*\}/)
    assert.match(css, /\.build-tpl-open:hover:not\(:disabled\)\s*\{[^}]*var\(--orca-accent\)[^}]*var\(--orca-foreground\)/)
    assert.match(css, /\.build-tpl-open:focus-visible\s*\{[^}]*var\(--orca-ring,\s*var\(--orca-primary\)\)/)
  })
})

describe('HTML Webview behavior (headless Chrome)', () => {
  test(
    'passes the --quick real-browser audit (narrow light/dark, typography, themes, storage, flows)',
    { skip: existsSync(CHROME_PATH) ? false : 'Google Chrome is not installed', timeout: 180_000 },
    async () => {
      const shotDir = mkdtempSync(join(tmpdir(), 'ccloud-hub-quick-shots-'))
      try {
        const result = await new Promise<{ code: number | null; output: string }>((resolve) => {
          const child = spawn(process.execPath, [join(repoRoot, 'scripts', 'headless', 'audit.mjs'), '--quick'], {
            cwd: repoRoot,
            env: { ...process.env, AUDIT_SHOT_DIR: shotDir },
            stdio: ['ignore', 'pipe', 'pipe']
          })
          let output = ''
          const timer = setTimeout(() => {
            output += '\n[panel-webview.test] audit timeout after 170s'
            child.kill('SIGKILL')
          }, 170_000)
          child.stdout.on('data', (chunk) => { output += String(chunk) })
          child.stderr.on('data', (chunk) => { output += String(chunk) })
          child.on('error', (error) => {
            clearTimeout(timer)
            resolve({ code: -1, output: `${output}\n${String(error)}` })
          })
          child.on('close', (code) => {
            clearTimeout(timer)
            resolve({ code, output })
          })
        })
        assert.equal(result.code, 0, `headless quick audit failed:\n${result.output.slice(-5000)}`)
        assert.match(result.output, /TOTAL passes=\d+ failures=0/)
      } finally {
        rmSync(shotDir, { recursive: true, force: true })
      }
    }
  )
})

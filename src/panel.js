// CCloud Hub HTML Webview. All CCloud operations stay in the existing trusted worker RPC layer.
const AUTO = '__auto__'
const STORE_KEY = 'ccloud-hub:webview:v3'
const app = document.getElementById('app')
const state = {
  loading: true, refreshing: false, projects: [], selected: AUTO, snapshot: null, cli: null,
  tab: 'services', env: 'all', search: '', expanded: '', activeEnv: {}, menu: '', drawer: null, modal: null,
  runtime: new Map(), routes: new Map(), debug: new Map(), tasks: new Map(), buildLogs: new Map(), buildLogPending: new Set(), buildLogOpen: new Set(), requestToken: '',
  workspace: { workspaceId: null, branch: null, displayName: null }, error: '', settings: readStore()
}

function readStore() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {} } catch { return {} }
}
function saveStore() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state.settings)) } catch { /* storage is optional */ }
}
function scopeKey() {
  return state.snapshot?.project?.path || state.workspace.workspaceId || state.selected || AUTO
}
function scoped() {
  const key = scopeKey()
  return state.settings[key] || (state.settings[key] = {})
}
function persistUi() {
  Object.assign(scoped(), { tab: state.tab, env: state.env, expanded: state.expanded, search: state.search, activeEnv: state.activeEnv })
  saveStore()
}
function restoreUi() {
  const saved = scoped()
  state.tab = saved.tab === 'builds' ? 'builds' : 'services'
  state.env = ['all', 'test', 'prod'].includes(saved.env) ? saved.env : 'all'
  state.search = typeof saved.search === 'string' ? saved.search : ''
  state.expanded = typeof saved.expanded === 'string' ? saved.expanded : ''
  state.activeEnv = saved.activeEnv && typeof saved.activeEnv === 'object' ? saved.activeEnv : {}
}
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}
function attr(value) { return esc(value) }
const ICONS = {
  gitlab: '<path d="m22 13.3-3.3-10a.45.45 0 0 0-.9 0L15.6 10H8.4L6.2 3.3a.45.45 0 0 0-.9 0L2 13.3a.9.9 0 0 0 .3 1L12 21.7l9.7-7.4a.9.9 0 0 0 .3-1Z"/><path d="m8.4 10 3.6 11.7L15.6 10Z"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>',
  refresh: '<path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M6.1 8a7 7 0 0 1 11.5-2.6L20 8M4 16l2.4 2.6A7 7 0 0 0 17.9 16"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  copy: '<rect width="12" height="12" x="9" y="9" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>'
}
function icon(name) { return `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>` }
function selectHtml(options, { id = '', name = '', className = '', required = false, ariaLabel = '', title = '', disabled = false } = {}) {
  const attrs = [
    id ? `id="${attr(id)}"` : '',
    name ? `name="${attr(name)}"` : '',
    className ? `class="${attr(className)}"` : '',
    ariaLabel ? `aria-label="${attr(ariaLabel)}"` : '',
    title ? `title="${attr(title)}"` : '',
    required ? 'required' : '',
    disabled ? 'disabled' : ''
  ].filter(Boolean).join(' ')
  const wrapClass = className === 'project-select' ? 'select-wrap project-select-wrap' : 'select-wrap'
  return `<span class="${wrapClass}"><select${attrs ? ` ${attrs}` : ''}>${options}</select>${icon('chevron')}</span>`
}
const ELLIPSIS_SELECTOR = '.project-select, .branch, .service-name, .service-title-button, .env-meta span, .app-label, .meta, .db-copy strong, .db-copy code, .drawer-title small, .copy-row code, .build-card h3, .build-target, .image-tag, .image-full, .image-digest, .build-log-toggle span, .build-log-meta > span, .image-ref strong, .version-line span, .pod-head strong, .version-head strong, .execution-head strong, .state-badge'
function applyTooltips() {
  app.querySelectorAll(ELLIPSIS_SELECTOR).forEach(el => {
    if (el.getAttribute('title')) return
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
    if (text) el.setAttribute('title', text)
  })
  app.querySelectorAll('select').forEach(select => {
    const text = (select.selectedOptions?.[0]?.textContent || '').trim()
    if (text) select.setAttribute('title', text)
  })
  app.querySelectorAll('.combo-wrap input').forEach(input => { if (input.value) input.setAttribute('title', input.value) })
}
function syncBranchMenu(input, open) {
  const menu = input?.closest('.combo-wrap')?.querySelector('.combo-menu')
  if (!menu) return
  if (!open) { menu.hidden = true; input.setAttribute('aria-expanded', 'false'); return }
  const query = String(input.value || '').trim().toLowerCase()
  let visible = 0
  menu.querySelectorAll('.combo-option').forEach(option => {
    const branch = option.dataset.branchOption || ''
    const match = !query || branch.toLowerCase().includes(query)
    option.hidden = !match
    option.setAttribute('aria-selected', String(branch === input.value))
    if (match) visible += 1
  })
  const empty = menu.querySelector('.combo-empty')
  if (empty) empty.hidden = visible > 0
  menu.hidden = false
  input.setAttribute('aria-expanded', 'true')
}
function envTone(appItem) {
  const value = `${appItem.envName || ''} ${appItem.envType || ''}`.toLowerCase()
  if (appItem.envCategory === 'prod' || /\b(pro|prod|production)\b/.test(value)) return 'pro'
  if (/\b(dev|development)\b/.test(value)) return 'dev'
  return 'fat'
}
function envLabel(item) { return String(item.displayName || item.envName || item.envType || '环境').toUpperCase() }
function appKey(item) { return `${item.clusterId}:${item.appId}` }
function serviceName(item) {
  return (item.appName || item.displayName || item.appId)
    .replace(/[-_](test|dev|fat|fatone|sit|uat|pre|pro|prod|production)$/i, '')
}
function groupServices(items) {
  const groups = new Map()
  for (const item of items) {
    const name = serviceName(item)
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push(item)
  }
  return [...groups.entries()].sort(([a, aItems], [b, bItems]) => bItems.length - aItems.length || a.localeCompare(b, 'zh-CN'))
}
function jsonInput(value) {
  if (Array.isArray(value)) return value.map(jsonInput)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = jsonInput(item)
    return out
  }
  return value
}
function request(name, input) { return input === undefined ? orca.plugin.request(name) : orca.plugin.request(name, jsonInput(input)) }
function openExternal(url) {
  if (!url) return
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('unsafe')
  } catch { toast('已拦截不安全的外部链接'); return }
  if (!orca.shell) { toast('当前宿主不支持打开外部链接'); return }
  orca.shell.openExternal(url).catch(error => toast(error?.message || '无法打开链接'))
}
async function copy(text) {
  if (!text) return
  try {
    const result = await request('hub.copyText', { text })
    if (!result?.ok) throw new Error(result?.error || '复制失败')
    toast('已复制完整值')
  } catch (error) { toast(error?.message || '复制失败') }
}
let toastTimer = 0
function toast(message) {
  const host = document.getElementById('toast')
  if (!host) return
  host.textContent = message
  host.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => host.classList.remove('show'), 2600)
}
function detailFor(item) { return state.snapshot?.details?.[appKey(item)] || null }
function isPro(item) { return envTone(item) === 'pro' }
function filteredApps() {
  const q = state.search.trim().toLowerCase()
  return (state.snapshot?.apps || []).filter(item => {
    if (state.env === 'prod' && !isPro(item)) return false
    if (state.env === 'test' && isPro(item)) return false
    return !q || [item.appName, item.displayName, item.envName, item.clusterName, item.teamName].some(x => String(x || '').toLowerCase().includes(q))
  })
}
function ensureExpanded() {
  const groups = groupServices(filteredApps())
  if (!groups.length) { state.expanded = ''; return }
  if (!groups.some(([name]) => name === state.expanded)) state.expanded = groups[0][0]
}
function render() {
  ensureExpanded()
  const snapshot = state.snapshot
  const project = snapshot?.project
  const projectOptions = [`<option value="${AUTO}"${state.selected === AUTO ? ' selected' : ''}>自动跟随当前工作区</option>`]
    .concat(state.projects.map(p => `<option value="${attr(p.path)}"${state.selected === p.path ? ' selected' : ''}>${esc(p.name)}</option>`)).join('')
  const activeProjectLabel = state.selected === AUTO ? '自动跟随当前工作区' : (state.projects.find(p => p.path === state.selected)?.name || String(state.selected))
  const serviceCount = groupServices(state.snapshot?.apps || []).length
  const buildCount = state.snapshot?.buildTemplates?.length || 0
  const gitUrl = snapshot?.git?.webUrl || ''
  app.innerHTML = `<div class="app">
    <header class="sticky">
      <div class="project-row">
        <label class="sr-only" for="project-select">项目</label>
        ${selectHtml(projectOptions, { id: 'project-select', className: 'project-select', ariaLabel: '选择项目', title: activeProjectLabel })}
        <button class="icon-button" data-open="${attr(gitUrl)}" aria-label="打开 Git 仓库" title="Git 仓库"${gitUrl ? '' : ' disabled'}>${icon('gitlab')}</button>
        <button class="icon-button" data-tab-jump="builds" aria-label="查看构建记录" title="构建记录">${icon('history')}</button>
        <button class="icon-button ${state.refreshing ? 'is-spinning' : ''}" data-action="refresh" aria-label="刷新当前项目" title="刷新">${icon('refresh')}</button>
      </div>
      <nav class="tabs" role="tablist" aria-label="CCloud Hub 功能">
        <button class="tab" role="tab" data-tab="services" aria-selected="${state.tab === 'services'}">服务 · ${serviceCount}</button>
        <button class="tab" role="tab" data-tab="builds" aria-selected="${state.tab === 'builds'}"><i class="tab-dot"></i>构建 · ${buildCount}</button>
      </nav>
    </header>
    <section class="content" role="tabpanel">${contentHtml()}</section>
    ${drawerHtml()}
    ${modalHtml()}
  </div>`
  applyTooltips()
  if (state.tab === 'builds') queueBuildLogPreviews()
}
function noticesHtml() {
  const rows = []
  if (state.error) rows.push(`<div class="notice error"><b>⛔</b><div><strong>加载失败</strong><span>${esc(state.error)}</span></div></div>`)
  if (state.cli && state.cli.state !== 'ready') rows.push(`<div class="notice ${state.cli.state === 'error' ? 'error' : ''}"><b>⚠</b><div><strong>CCloud CLI ${esc(state.cli.state)}</strong><span>${esc(state.cli.message || '请检查 CLI 安装和登录状态')}</span></div></div>`)
  if (state.snapshot?.ccloudStatus && state.snapshot.ccloudStatus !== 'ok') rows.push(`<div class="notice"><b>⚠</b><div><strong>.ccloud.yml ${esc(state.snapshot.ccloudStatus)}</strong><span>${esc(state.snapshot.ccloudError || '当前项目暂无可用 CCloud 配置')}</span></div></div>`)
  return rows.join('')
}
function contentHtml() {
  if (state.loading) return `<div class="skeleton" aria-label="正在加载"><i></i><i></i><i></i></div>`
  const notices = noticesHtml()
  if (!state.snapshot) return `${notices}<div class="empty">未找到可显示的项目。<br>切换 Orca 工作区或手动选择项目后重试。</div>`
  return notices + (state.tab === 'builds' ? buildsHtml() : servicesHtml())
}
function servicesHtml() {
  const groups = groupServices(filteredApps())
  if (!groups.length) return `<div class="empty">没有匹配的服务或环境。</div>`
  return groups.map(([name, items]) => {
    const open = name === state.expanded
    if (open) return `<article class="service expanded"><div class="service-body">${serviceDetailHtml(name, items)}</div></article>`
    return `<article class="service collapsed"><button class="collapsed-service" data-service="${attr(name)}" aria-expanded="false"><i></i><span class="service-name" title="${attr(name)}">${esc(name)}</span><span class="count">${items.length} 环境 ›</span></button></article>`
  }).join('')
}
function apolloLinks(items) {
  const seen = new Set()
  const rows = []
  for (const item of items) {
    const detail = detailFor(item)
    if (!detail?.apolloUrl || !detail.apolloAppId) continue
    let origin = ''
    try { origin = new URL(detail.apolloUrl).origin } catch { origin = detail.apolloUrl }
    const scope = `${origin}|${detail.apolloAppId}`
    if (seen.has(scope)) continue
    seen.add(scope)
    rows.push({ url: detail.apolloUrl, label: detail.apolloAppId })
  }
  return rows
}
function sortedEnvironments(items) {
  const rank = item => envTone(item) === 'dev' ? 0 : envTone(item) === 'fat' ? 1 : 2
  return [...items].sort((a, b) => rank(a) - rank(b) || envLabel(a).localeCompare(envLabel(b), 'zh-CN'))
}
function selectedEnvironment(service, items) {
  const sorted = sortedEnvironments(items)
  const saved = state.activeEnv[service]
  return sorted.find(item => appKey(item) === saved) || sorted.find(item => envTone(item) === 'fat') || sorted[0]
}
function serviceDetailHtml(service, items) {
  const item = selectedEnvironment(service, items)
  if (!item) return ''
  const key = appKey(item)
  const detail = detailFor(item)
  const runtime = state.runtime.get(key)
  const tone = envTone(item)
  const openMenu = state.menu === key
  const primary = runtime?.runtime?.primaryVersion
  const healthy = primary ? `${primary.readyReplicaNum}/${primary.replicaNum}` : '运行态'
  const unhealthy = runtime?.runtime && (runtime.runtime.unreadyPods > 0 || runtime.runtime.error)
  const shortHash = primary?.imageTag?.match(/[0-9a-f]{4,10}/i)?.[0] || ''
  const databases = detail?.databases?.length ? detail.databases : item.databases || []
  const db = databases[0]
  const address = db ? [db.host, db.port].filter(Boolean).join(':') : ''
  return `<section class="env-card selected-${tone}" data-app-key="${attr(key)}">
    <div class="service-title-row"><button class="service-title-button" data-service="${attr(service)}" aria-expanded="true" title="折叠 ${attr(service)}">${esc(service)}</button><button class="health-pill ${unhealthy ? 'is-unhealthy' : ''}" data-drawer="runtime" data-key="${attr(key)}"><i></i>${esc(healthy)}</button></div>
    <div class="env-tabs" role="group" aria-label="切换 ${attr(service)} 环境">${sortedEnvironments(items).map(envItem => {
      const envKey = appKey(envItem), envToneValue = envTone(envItem), active = envKey === key
      return `<button class="env-tab env-${envToneValue}" data-active-env="${attr(envKey)}" data-service-name="${attr(service)}" aria-pressed="${active}">${esc(envLabel(envItem))}</button>`
    }).join('')}</div>
    <div class="selected-env-body">
      <div class="env-meta"><span title="${attr([item.clusterName, item.teamName, item.envName].filter(Boolean).join(' · '))}">${esc([item.clusterName || `集群 ${item.clusterId}`, item.teamName, item.envName].filter(Boolean).join(' · '))}</span><code>${esc(shortHash)}</code></div>
      ${primary ? imageMetaHtml(primary) : ''}
      <div class="primary-actions">
        <button class="hero-button env-${tone}" data-open="${attr(item.appUrl || '')}"${item.appUrl ? '' : ' disabled'}>控制台</button>
        <button class="hero-button deploy-button" data-drawer="deploy" data-key="${attr(key)}"${isPro(item) ? ' disabled title="PRO 环境禁止从 Hub 发布"' : ''}>${isPro(item) ? 'PRO 禁止发布' : '部署'}</button>
        <span class="more-wrap"><button class="menu-button icon-more" data-menu="${attr(key)}" aria-label="更多操作" aria-haspopup="menu" aria-expanded="${openMenu}">${icon('more')}</button>${openMenu ? moreMenuHtml(item, detail) : ''}</span>
      </div>
      ${db ? `<div class="db-summary"><div class="db-copy"><span><b class="db-kind">${esc(db.engine === 'Redis' ? 'CACHE' : 'SQL')}</b><strong title="${attr(db.identity)}">${esc(db.identity)}</strong></span><code title="${attr(address)}">${esc(address || '未提供地址')}</code></div>${address ? `<button class="copy-icon" data-copy="${attr(address)}" aria-label="复制完整数据库地址">${icon('copy')}</button>` : ''}${db.resourceId && db.engine !== 'Redis' ? `<button class="db-button" data-db-studio="0" data-key="${attr(key)}">DB</button>` : ''}</div>` : ''}
    </div>
  </section>`
}
function imageMetaHtml(version) {
  const full = [version.imageName, version.imageTag].filter(Boolean).join(':')
  if (!full) return ''
  return `<div class="meta mono" title="${attr(full)}">镜像 ${esc(version.imageTag || full)}</div>`
}
function shortVersionId(id) {
  const value = String(id || '')
  return value.length > 10 ? `${value.slice(0, 8)}…` : value
}
function versionLabel(version) {
  if (!version) return ''
  const name = version.versionName || (version.versionNum !== null && version.versionNum !== undefined ? `v${version.versionNum}` : '')
  if (name) return String(name)
  const id = String(version.appVersionId || '')
  return id ? shortVersionId(id) : '未知版本'
}
function versionOptionLabel(version) {
  if (!version) return ''
  const parts = [versionLabel(version)]
  if (version.scenario) parts.push(String(version.scenario))
  if (version.trafficWeight !== null && version.trafficWeight !== undefined) parts.push(`流量 ${version.trafficWeight}%`)
  if (version.imageTag) parts.push(String(version.imageTag))
  return parts.join(' · ')
}
function deployImageChoices(runtime, primary) {
  const rows = [], seen = new Set()
  const add = (tag, extra = {}) => {
    const clean = String(tag || '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    rows.push({ tag: clean, buildTime: null, ...extra })
  }
  for (const image of runtime?.images || []) {
    const clean = String(image?.tag || '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    rows.push({ tag: clean, buildTime: image.buildTime || null, current: clean === primary?.imageTag })
  }
  if (primary?.imageTag) add(primary.imageTag, { current: true })
  return rows
}
function imageTagFieldHtml(name, rows, label = '镜像 Tag') {
  if (rows.length) {
    const options = rows.map(row => `<option value="${attr(row.tag)}">${esc(row.tag)}${row.current ? ' (当前运行)' : ''}${row.buildTime ? ` · ${new Date(row.buildTime).toLocaleString()}` : ''}</option>`).join('')
    return `<label class="field">${esc(label)}${selectHtml(options, { name, required: true })}</label>`
  }
  return `<label class="field">${esc(label)}<input name="${attr(name)}" required placeholder="输入镜像 Tag…"></label>`
}
function formatTimestamp(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
function canaryStatusLabel(status) {
  const value = String(status || '').toUpperCase()
  const map = { EXECUTING: '执行中', RUNNING: '执行中', PAUSE: '已暂停', PAUSED: '已暂停', PENDING: '等待中', WAITING: '等待中', COMPLETE: '已完成', COMPLETED: '已完成', FAILED: '失败', CANCELED: '已取消', CANCELLED: '已取消' }
  return map[value] || value || '未知'
}
function isCanaryActiveStatus(status) {
  if (!status) return false
  const value = String(status.status || '').toUpperCase()
  return ['EXECUTING', 'PAUSE', 'PAUSED', 'RUNNING', 'PENDING', 'WAITING'].includes(value)
}
function runtimeHealthHtml(runtime) {
  if (runtime.error) return `<span class="health error" title="${attr(runtime.error)}">⛔ 异常</span>`
  if (runtime.unreadyPods > 0 || runtime.totalRestarts > 0) return `<span class="health warn">⚠ ${runtime.unreadyPods} 未就绪 · ${runtime.totalRestarts} 重启</span>`
  return `<span class="health">✓ 健康</span>`
}
function moreMenuHtml(item, detail) {
  const key = appKey(item)
  return `<div class="popover" role="menu">
    ${detail?.apolloUrl ? `<button role="menuitem" data-open="${attr(detail.apolloUrl)}">Apollo 配置</button>` : ''}
    ${detail?.apmUrl ? `<button role="menuitem" data-open="${attr(detail.apmUrl)}">APM</button>` : ''}
    ${detail?.nginxAccessLogUrl ? `<button role="menuitem" data-open="${attr(detail.nginxAccessLogUrl)}">Nginx 日志</button>` : ''}
    <button role="menuitem" data-drawer="routes" data-key="${attr(key)}">域名与路由</button>
    <button role="menuitem" data-drawer="runtime" data-key="${attr(key)}">容器状态监控</button>
    <button role="menuitem" data-drawer="versions" data-key="${attr(key)}">版本管理</button>
    <button role="menuitem" data-drawer="canary" data-key="${attr(key)}">灰发${isPro(item) ? '（PRO 只读）' : ''}</button>
    <button role="menuitem" data-drawer="debug" data-key="${attr(key)}"${isPro(item) ? ' disabled title="PRO 环境禁止本地调试"' : ''}>本地调试${isPro(item) ? '（PRO 禁止）' : ''}</button>
    <button role="menuitem" data-drawer="push" data-key="${attr(key)}">推送镜像</button>
    <button role="menuitem" data-drawer="databases" data-key="${attr(key)}">数据库与缓存</button>
    <button role="menuitem" class="${isPro(item) ? 'danger' : ''}" data-drawer="deploy" data-key="${attr(key)}"${isPro(item) ? ' disabled title="PRO 环境禁止从 Hub 发布"' : ''}>发布${isPro(item) ? '（PRO 禁止）' : ''}</button>
  </div>`
}
function shortBuildType(buildName, taskCode) {
  const code = String(taskCode || '').toUpperCase()
  if (code.includes('MAVEN_JAR')) return 'Maven'
  if (code.includes('MAVEN_WAR')) return 'War'
  if (code.includes('NGINX')) return 'Nginx'
  if (code.includes('NPM')) return 'NPM'
  if (code.includes('NODE')) return 'Node'
  if (code.includes('GOLANG')) return 'Go'
  if (code.includes('PYTHON')) return 'Python'
  if (code.includes('RUST')) return 'Rust'
  if (code.includes('ANDROID')) return 'Android'
  if (code.includes('WITHOUT_IMAGE')) return 'NoImage'
  if (code.includes('DOT_NET')) return '.NET'
  if (code.includes('CPP')) return 'C++'
  if (/docker/i.test(String(buildName || ''))) return 'Docker'
  return String(buildName || '').replace(/Build$/i, '') || '构建'
}
function relativeTime(ms) {
  if (!ms) return ''
  const diff = Date.now() - ms
  if (diff < 0) return ''
  if (diff < 60000) return '刚刚'
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  if (diff < 2592000000) return `${Math.floor(diff / 86400000)} 天前`
  const d = new Date(ms)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function shortDigest(digest) {
  if (!digest) return ''
  const value = String(digest)
  const body = value.replace(/^sha256:/, '')
  if (body.length <= 10) return value
  return `sha256:${body.slice(0, 4)}…${body.slice(-4)}`
}
function previewLogText(task, templateId) {
  if (!task) return '暂无构建记录'
  const key = String(task.taskId)
  const cached = state.buildLogs.get(key)
  if (!cached) return state.buildLogPending.has(key) ? '正在加载最近构建日志…' : `任务 #${task.taskId} · ${task.stateDesc || '状态未知'}`
  if (cached.error) return `任务 #${task.taskId} · ${cached.error}`
  const lines = String(cached.content || '').split(/\r?\n/).map(line => line
    .replace(/^\[(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z\]\s*/, '[$4] ')
  ).filter(line => line.trim())
  return lines.slice(-5).join('\n') || `任务 #${task.taskId} · 日志为空`
}
function queueBuildLogPreviews() {
  if (state.tab !== 'builds' || state.loading || !state.snapshot) return
  if (!state.buildLogs) state.buildLogs = new Map()
  if (!state.buildLogPending) state.buildLogPending = new Set()
  if (!state.buildLogOpen) state.buildLogOpen = new Set()
  const templates = state.snapshot.buildTemplates || []
  for (const template of templates) {
    const detail = state.snapshot.templateDetails?.[String(template.templateId)]
    const latest = state.tasks.get(template.templateId) || detail?.latestBuild || state.snapshot.localLatestBuilds?.[String(template.templateId)]
    const taskId = latest?.taskId
    if (!taskId) continue
    const key = String(taskId)
    if (!state.buildLogOpen.has(key)) continue
    if (state.buildLogs.has(key) || state.buildLogPending.has(key)) continue
    state.buildLogPending.add(key)
    request('hub.getBuildLog', { taskId, position: 0 }).then(result => {
      state.buildLogPending.delete(key)
      state.buildLogs.set(key, result?.ok ? { content: String(result.content || '') } : { error: result?.error || '日志加载失败' })
    }).catch(error => {
      state.buildLogPending.delete(key)
      state.buildLogs.set(key, { error: error?.message || String(error) })
    }).finally(() => { if (state.tab === 'builds') render() })
  }
}
function toggleBuildLog(taskId) {
  const key = String(taskId)
  if (!state.buildLogOpen) state.buildLogOpen = new Set()
  if (state.buildLogOpen.has(key)) state.buildLogOpen.delete(key)
  else state.buildLogOpen.add(key)
  render()
}
function buildsHtml() {
  const q = state.search.trim().toLowerCase()
  const templates = (state.snapshot?.buildTemplates || []).filter(t => !q || [t.name, t.branch, t.buildName, t.taskCode].some(x => String(x || '').toLowerCase().includes(q)))
  if (!templates.length) return `<div class="empty">没有匹配的构建模板。</div>`
  return templates.map(template => {
    const detail = state.snapshot?.templateDetails?.[String(template.templateId)]
    const latest = state.tasks.get(template.templateId) || detail?.latestBuild || state.snapshot?.localLatestBuilds?.[String(template.templateId)]
    const image = latest?.image || null
    const tag = image?.imageTag || ''
    const fullRef = image?.fullImageRef || [image?.imageName || template.imageName, tag].filter(Boolean).join(':')
    const digest = shortDigest(image?.imageDigest)
    const buildType = shortBuildType(detail?.buildName || template.buildName, detail?.taskCode || template.taskCode)
    const targetName = detail?.matchedAppName || template.matchedAppName || '独立模板'
    const targetEnv = detail?.matchedAppEnvName || ''
    const targetTime = relativeTime(latest?.triggerTime)
    const targetParts = [targetName, targetEnv, targetTime].filter(Boolean)
    const artifactUrl = latest?.artifactUrl || detail?.artifactUrl || template.artifactUrl
    const artifactLabel = detail?.artifactLabel || template.artifactLabel || '产物'
    const artifactKind = detail?.artifactKind || template.artifactKind
    const artifactText = artifactKind === 'image' || /harbor/i.test(artifactLabel) ? 'Harbor' : artifactLabel
    const buildHistoryUrl = template.buildHistoryUrl || detail?.buildHistoryUrl
    const matchedAppId = detail?.matchedAppId || template.matchedAppId
    const matchedApp = matchedAppId ? (state.snapshot?.apps || []).find(item => item.appId === matchedAppId) : null
    const logText = previewLogText(latest, template.templateId)
    const logState = latest ? state.buildLogs?.get(String(latest.taskId)) : null
    const logPending = latest ? state.buildLogPending?.has(String(latest.taskId)) : false
    const logOpen = latest?.taskId ? state.buildLogOpen?.has(String(latest.taskId)) : false
    const logTone = latest?.phase === 'failed' || logState?.error ? ' is-error' : latest && !latest.terminal ? ' is-running' : ''
    return `<article class="build-card" data-template-id="${template.templateId}">
      <div class="build-head">
        <h3 title="${attr(template.name)}">${esc(template.name)}</h3>
        <span class="build-badge">${esc(buildType)}</span>
      </div>
      <p class="build-target" title="${attr(targetParts.join(' · '))}">绑定目标：${esc(targetParts.join(' · '))}</p>
      <div class="image-box">
        <div class="image-head">
          <strong class="image-tag" title="${attr(tag ? `:${tag}` : latest?.stateDesc || '暂无镜像标签')}">${esc(tag ? `:${tag}` : latest?.stateDesc || '暂无镜像标签')}</strong>
          <button class="copy-full" data-copy="${attr(fullRef)}"${fullRef ? '' : ' disabled'} aria-label="复制完整镜像引用">复制全量</button>
        </div>
        ${fullRef ? `<code class="image-full" title="${attr(fullRef)}">${esc(fullRef)}</code>` : ''}
        ${digest ? `<code class="image-digest" title="${attr(image.imageDigest)}">${esc(digest)}</code>` : ''}
      </div>
      ${latest?.taskId ? (logOpen ? `<div class="build-log-box${logTone}">
        <div class="build-log-meta">
          <span>任务 #${latest.taskId} · ${esc(latest.stateDesc || '')}</span>
          <div class="build-log-actions">
            <button class="log-open" data-build-log="${latest.taskId}">收起</button>
            <button class="log-open" data-task="${latest.taskId}" data-template="${template.templateId}">${logPending ? '加载中…' : '状态与日志 ›'}</button>
          </div>
        </div>
        <pre class="build-log" aria-label="最近构建日志预览">${esc(logText)}</pre>
      </div>` : `<div class="build-log-box is-collapsed">
        <button class="build-log-toggle" data-build-log="${latest.taskId}" aria-expanded="false">
          <span>任务 #${latest.taskId} · ${esc(latest.stateDesc || '')}</span>
          <strong>查看日志 ›</strong>
        </button>
      </div>`) : ''}
      <div class="build-footer">
        <div class="build-links">
          ${artifactUrl ? `<button class="button build-link" data-open="${attr(artifactUrl)}" title="打开 ${attr(artifactText)}">${esc(artifactText)} ↗</button>` : ''}
          ${buildHistoryUrl ? `<button class="button build-link" data-open="${attr(buildHistoryUrl)}">构建记录</button>` : ''}
        </div>
        <div class="build-actions">
          <button class="button push-template-button" data-push-template="${template.templateId}" data-push-tag="${attr(tag)}"${matchedApp ? '' : ' disabled title="未找到绑定应用，暂不能从模板推镜像"'}>推镜像</button>
          <button class="button primary build-start-button" data-build="${template.templateId}">一键构建</button>
        </div>
      </div>
    </article>`
  }).join('')
}

function itemByKey(key) { return state.snapshot?.apps?.find(item => appKey(item) === key) || null }
function drawerHtml() {
  if (!state.drawer) return ''
  const d = state.drawer
  const item = d.key ? itemByKey(d.key) : null
  const subtitle = item ? `${envLabel(item)} · ${item.appName}` : (d.subtitle || '')
  return `<div class="drawer-backdrop" data-close="drawer"><aside class="drawer" role="dialog" aria-modal="true" aria-label="${attr(d.title)}" data-stop>
    <header class="drawer-head"><div class="drawer-title"><strong>${esc(d.title)}</strong><small title="${attr(subtitle)}">${esc(subtitle)}</small></div><button class="icon-button" data-close="drawer" aria-label="关闭">×</button></header>
    ${d.loading ? `<div class="skeleton"><i></i><i></i></div>` : d.error ? `<div class="notice error"><b>⛔</b><div><strong>操作失败</strong><span>${esc(d.error)}</span></div></div>` : drawerBodyHtml(d, item)}
  </aside></div>`
}
function drawerBodyHtml(d, item) {
  if (d.type === 'runtime') return runtimeDrawerHtml(d, item)
  if (d.type === 'versions') return versionsDrawerHtml(d, item)
  if (d.type === 'canary') return canaryDrawerHtml(d, item)
  if (d.type === 'routes') return routesDrawerHtml(d)
  if (d.type === 'debug') return debugDrawerHtml(d, item)
  if (d.type === 'push') return pushDrawerHtml(d, item)
  if (d.type === 'databases') return databasesDrawerHtml(d, item)
  if (d.type === 'deploy') return deployDrawerHtml(d, item)
  if (d.type === 'task') return taskDrawerHtml(d)
  return ''
}
function runtimeDrawerHtml(d, item) {
  const runtime = d.data?.runtime
  if (!runtime) return `<div class="empty">暂无容器运行态数据。</div>`
  const detail = detailFor(item) || {}
  const primary = runtime.primaryVersion
  const versions = runtime.versions?.length ? runtime.versions : primary ? [primary] : []
  const versionMap = new Map(versions.map(version => [version.appVersionId, version]))
  const image = primary ? [primary.imageName, primary.imageTag].filter(Boolean).join(':') : ''
  const links = []
  const addLink = (label, url) => {
    if (!url || links.some(row => row.url === url)) return
    links.push({ label, url })
  }
  addLink('容器监控平台 ↗', detail.containerMonitorUrl)
  addLink('Grafana 容器监控 ↗', detail.grafanaContainerMonitorUrl)
  addLink('CCloud 控制台 ↗', item?.appUrl)
  const pods = runtime.pods || []
  return `${runtimeHealthHtml(runtime)}
    <div class="section"><div class="section-title">容器监控入口</div>
      <div class="actions">${links.map(link => `<button class="button" data-open="${attr(link.url)}">${esc(link.label)}</button>`).join('') || '<span class="meta">未配置外部容器监控地址</span>'}</div>
      <div class="meta">未就绪 Pod ${runtime.unreadyPods ?? 0} · 总重启 ${runtime.totalRestarts ?? 0}</div>
    </div>
    <div class="section"><div class="section-title">当前版本</div>
      ${primary ? `<div class="kv"><span>版本</span><b class="value">${esc(versionLabel(primary))}</b><span>镜像</span><b class="value mono" title="${attr(image)}">${esc(primary.imageTag || image || '—')}</b><span>副本</span><b>${primary.readyReplicaNum}/${primary.replicaNum}</b><span>流量</span><b>${esc(primary.trafficState || '—')} ${primary.trafficWeight !== null && primary.trafficWeight !== undefined ? `${primary.trafficWeight}%` : ''}</b></div>` : '<div class="empty">暂无主版本</div>'}
      ${image ? `<div class="image-ref"><span class="section-title">镜像标签优先</span><div class="copy-row"><strong title="${attr(image)}">${esc(primary.imageTag || image)}</strong><button class="button" data-copy="${attr(image)}">复制完整值</button></div></div>` : ''}
    </div>
    ${versions.length > 1 ? `<div class="section"><div class="section-title">全部版本（${versions.length}）</div>${versions.map(version => `<div class="version-line"><span title="${attr(versionOptionLabel(version))}">${esc(versionLabel(version))} · ${esc(version.scenario || '—')}</span><b>${version.readyReplicaNum}/${version.replicaNum} · 流量 ${version.trafficWeight ?? 0}%</b></div>`).join('')}</div>` : ''}
    <div class="section"><div class="section-title">Pod（${pods.length}）</div>
      ${pods.map(pod => {
        const version = pod.appVersionId ? versionMap.get(pod.appVersionId) : null
        const versionText = version ? versionLabel(version) : pod.appVersionId ? shortVersionId(pod.appVersionId) : '—'
        const startText = formatTimestamp(pod.startTime)
        return `<div class="pod-card">
          <div class="pod-head"><strong title="${attr(pod.podName)}">${esc(pod.podName)}</strong><span class="state-badge ${pod.ready ? 'is-ok' : 'is-bad'}">${pod.ready ? '就绪' : '未就绪'}</span></div>
          <div class="pod-meta"><span>版本 ${esc(versionText)}</span><span>${esc(pod.phase)}</span><span>重启 ${pod.restartCount}</span></div>
          <div class="pod-meta"><span>IP ${esc(pod.podIP || '—')}</span>${startText ? `<span>启动 ${esc(startText)}</span>` : ''}</div>
        </div>`
      }).join('') || '<div class="empty">暂无 Pod</div>'}
    </div>
    <div class="form-actions"><button class="button" data-reload-drawer="runtime" data-key="${attr(appKey(item))}">刷新容器状态</button><button class="button" data-drawer="versions" data-key="${attr(appKey(item))}">版本管理</button><button class="button" data-drawer="canary" data-key="${attr(appKey(item))}">灰发</button></div>`
}
function routesDrawerHtml(d) {
  const routes = d.data?.routes
  if (!routes) return `<div class="empty">暂无路由。</div>`
  return `<div class="section"><div class="section-title">HTTP / HTTPS</div>${routes.l5.map(row => `<div class="kv"><span>${row.ssl ? 'HTTPS' : 'HTTP'}</span><div class="copy-row value"><code title="${attr(row.url || `${row.hostName}${row.requestPath}`)}">${esc(row.url || `${row.hostName}${row.requestPath}`)}</code><button class="button" data-copy="${attr(row.url || `${row.hostName}${row.requestPath}`)}">复制</button></div></div>`).join('') || '<div class="empty">无 L5 路由</div>'}</div>
  <div class="section"><div class="section-title">TCP / UDP</div>${routes.l4.map(row => `<div class="kv"><span>${esc(row.protocol)}</span><div class="copy-row value"><code title="${attr(row.endpoint)}">${esc(row.endpoint)}</code><button class="button" data-copy="${attr(row.endpoint)}">复制</button></div></div>`).join('') || '<div class="empty">无 L4 路由</div>'}</div>`
}
function debugDrawerHtml(d, item) {
  const data = d.data || {}
  return `<div class="notice"><b>⚠</b><div><strong>仅支持非 PRO 环境</strong><span>规则通过现有 Worker RPC 写入，停用前请确认影响范围。</span></div></div>
    <div class="section"><div class="section-title">现有规则</div>${(data.rules || []).map(rule => `<div class="kv"><span title="${attr(rule.matchExpression)}">${esc(rule.matchExpression)}</span><div class="value">${esc(rule.localIp)} · ${rule.enabled ? '启用' : '停用'} ${rule.enabled ? `<button class="button danger" data-debug-disable="${attr(rule.matchExpression)}" data-key="${attr(appKey(item))}">停用</button>` : ''}</div></div>`).join('') || '<div class="empty">暂无规则</div>'}</div>
    <form class="form" data-form="debug" data-key="${attr(appKey(item))}">
      <label class="field">匹配表达式<input name="matchExpression" required placeholder="例如 x-debug-user=zhangsan"></label>
      <label class="field">本地地址<input name="localAddr" required value="${attr(data.suggestedLocalIp || '')}" placeholder="127.0.0.1:8080"></label>
      <div class="form-actions"><button class="button primary" type="submit">添加规则</button></div>
    </form>`
}
function pushTagChoices(d) {
  const runtime = d.data?.runtime
  const rows = [], seen = new Set()
  const add = (tag, label) => {
    const clean = String(tag || '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    rows.push({ value: clean, label: label || clean })
  }
  const prefill = String(d.prefillTag || '').trim()
  if (prefill) add(prefill, `★ ${prefill} (最近构建)`)
  for (const image of runtime?.images || []) add(image.tag, image.tag + (image.buildTime ? ` · ${new Date(image.buildTime).toLocaleString()}` : ''))
  const current = runtime?.primaryVersion?.imageTag
  if (current) add(current, `${current} (当前运行)`)
  return rows
}
function pushDrawerHtml(d, item) {
  const data = d.data || {}
  const parameter = data.parameter
  const tags = pushTagChoices(d)
  const selectedTag = String(d.prefillTag || '').trim() || tags[0]?.value || ''
  const choices = (data.targetClusters || []).map(row => `<option value="${row.clusterId}">${esc(row.clusterName)}${row.isPro ? ' · PRO' : ''}${row.sameService ? ' · 同服务' : ''}</option>`).join('')
  const tagField = tags.length
    ? `<label class="field">镜像 Tag${selectHtml(tags.map(row => `<option value="${attr(row.value)}"${row.value === selectedTag ? ' selected' : ''}>${esc(row.label)}</option>`).join(''), { name: 'imageTag', required: true })}</label>`
    : `<label class="field">镜像 Tag<input name="imageTag" required placeholder="输入要推送的镜像 Tag…"></label>`
  return `<div class="notice"><b>⚠</b><div><strong>高风险操作</strong><span>推送镜像会创建远程任务，提交前必须二次确认。</span></div></div>
    ${parameter ? `<div class="kv"><span>镜像仓库</span><b class="value">${esc(parameter.remoteRepo || '—')}</b><span>镜像名</span><b class="value">${esc(parameter.imageName || '—')}</b></div>` : ''}
    <form class="form" data-form="push" data-key="${attr(appKey(item))}">
      ${tagField}
      <label class="field">目标集群${selectHtml(`<option value="">请选择目标集群</option>${choices}`, { name: 'dstClusterId', required: true })}</label>
      <div class="form-actions"><button class="button danger" type="submit"${choices ? '' : ' disabled'}>确认推送…</button></div>
    </form>`
}
function databasesDrawerHtml(d, item) {
  const detail = detailFor(item)
  const rows = detail?.databases?.length ? detail.databases : item.databases || []
  if (!rows.length) return `<div class="empty">未发现数据库或缓存依赖。</div>`
  return rows.map((db, index) => {
    const address = [db.host, db.port].filter(Boolean).join(':')
    const eligible = ['MySQL', 'Oceanbase', 'PolarDB'].includes(db.engine) && db.resourceId
    return `<div class="section"><div class="section-title">${esc(db.engine)} · ${esc(db.name)}</div>
      <div class="kv"><span>地址</span><div class="copy-row value"><code title="${attr(address)}">${esc(address || '未提供')}</code>${address ? `<button class="button" data-copy="${attr(address)}">复制</button>` : ''}</div><span>标识</span><div class="copy-row value"><code title="${attr(db.identity)}">${esc(db.identity)}</code><button class="button" data-copy="${attr(db.identity)}">复制</button></div></div>
      <div class="actions">${db.resourceId && db.engine !== 'Redis' ? `<button class="button" data-db-studio="${index}" data-key="${attr(appKey(item))}">在 DB Studio 打开</button>` : ''}${eligible ? `<button class="button danger" data-db-change="${index}" data-key="${attr(appKey(item))}">数据库变更…</button>` : ''}</div>
    </div>`
  }).join('')
}
function deployDrawerHtml(d, item) {
  const runtime = d.data?.runtime
  const primary = runtime?.primaryVersion
  const versions = runtime?.versions?.length ? runtime.versions : primary ? [primary] : []
  const tags = deployImageChoices(runtime, primary)
  if (!primary && !versions.length) return `<div class="empty">未找到可发布的主版本。</div>`
  const selectedVersionId = versions.some(version => version.appVersionId === d.versionId)
    ? d.versionId
    : primary?.appVersionId || versions[0]?.appVersionId || ''
  const selectedTag = tags[0]?.tag || ''
  return `<div class="notice"><b>⚠</b><div><strong>仅支持非 PRO 环境</strong><span>发布会更新远端应用镜像，提交前必须二次确认。</span></div></div>
    <form class="form" data-form="deploy" data-key="${attr(appKey(item))}">
      <label class="field">应用版本${selectHtml(versions.map(version => `<option value="${attr(version.appVersionId)}"${version.appVersionId === selectedVersionId ? ' selected' : ''}>${esc(versionOptionLabel(version))}</option>`).join(''), { name: 'appVersionId', required: true })}</label>
      <label class="field">镜像 Tag${selectHtml(tags.map(row => `<option value="${attr(row.tag)}"${row.tag === selectedTag ? ' selected' : ''}>${esc(row.tag)}${row.current ? ' (当前运行)' : ''}${row.buildTime ? ` · ${new Date(row.buildTime).toLocaleString()}` : ''}</option>`).join(''), { name: 'imageTag', required: true })}</label>
      <div class="form-actions"><button class="button danger" type="submit"${tags.length ? '' : ' disabled'}>确认发布…</button></div>
    </form>
    <div class="section"><div class="section-title">相关操作</div><div class="actions">
      <button class="button" data-drawer="versions" data-key="${attr(appKey(item))}">版本管理</button>
      <button class="button" data-drawer="canary" data-key="${attr(appKey(item))}">灰发</button>
      <button class="button" data-drawer="runtime" data-key="${attr(appKey(item))}">容器状态监控</button>
    </div></div>`
}
function trafficFormHtml(releases, item, disabled) {
  let weight0 = Number(releases[0].trafficWeight)
  let weight1 = Number(releases[1].trafficWeight)
  if (!Number.isFinite(weight0) || !Number.isFinite(weight1) || weight0 + weight1 !== 100) {
    weight0 = 100
    weight1 = 0
  }
  return `<div class="meta">提交终态权重；WEIGHT 模式会清除两个版本当前的 HTTP 自定义灰发规则。</div>
    <form class="form" data-form="traffic" data-key="${attr(appKey(item))}" data-v0="${attr(releases[0].appVersionId)}" data-v1="${attr(releases[1].appVersionId)}">
      <label class="field">${esc(versionLabel(releases[0]))} 权重（%）<input name="weight0" type="number" min="0" max="100" step="1" required value="${weight0}"></label>
      <label class="field">${esc(versionLabel(releases[1]))} 权重（%）<input name="weight1" type="number" min="0" max="100" step="1" required value="${weight1}"></label>
      <div class="form-actions"><button class="button danger" type="submit"${disabled ? ' disabled' : ''}>调整流量…</button></div>
    </form>`
}
function versionsDrawerHtml(d, item) {
  const runtime = d.data?.runtime
  const versions = runtime?.versions?.length ? runtime.versions : runtime?.primaryVersion ? [runtime.primaryVersion] : []
  const primary = runtime?.primaryVersion
  const canary = d.data?.canary
  const canaryActive = Boolean(canary?.active)
  const proBlocked = isPro(item)
  const releases = versions.filter(version => String(version.scenario || '').toUpperCase() === 'RELEASE')
  const tags = deployImageChoices(runtime, primary)
  return `${proBlocked ? `<div class="notice"><b>🔒</b><div><strong>PRO 环境只读</strong><span>PRO 环境禁止从 Hub 新建/删除版本或调整流量。</span></div></div>` : `<div class="notice"><b>⚠</b><div><strong>版本变更需二次确认</strong><span>新建/删除版本与流量权重调整均会修改远端应用配置。</span></div></div>`}
    ${canaryActive ? `<div class="notice"><b>⚠</b><div><strong>灰发进行中</strong><span>灰度任务进行中时不能直接调整流量权重，请先到「灰发」抽屉完成或取消当前任务。</span></div></div>` : ''}
    <div class="section"><div class="section-title">版本列表（${versions.length}）</div>
      ${versions.map(version => `<div class="version-card">
        <div class="version-head"><strong title="${attr(versionOptionLabel(version))}">${esc(versionLabel(version))}</strong><span class="state-badge">${esc(version.scenario || 'VERSION')}</span></div>
        <div class="version-meta">镜像 ${esc(version.imageTag || '—')} · 副本 ${version.readyReplicaNum}/${version.replicaNum} · 流量 ${version.trafficWeight ?? 0}%</div>
        <div class="version-meta mono" title="${attr(version.appVersionId)}">ID ${esc(shortVersionId(version.appVersionId))}</div>
        <div class="actions">
          <button class="button" data-version-deploy="${attr(version.appVersionId)}" data-key="${attr(appKey(item))}"${proBlocked ? ' disabled title="PRO 环境禁止从 Hub 发布"' : ''}>发布此版本…</button>
          <button class="button danger" data-version-delete="${attr(version.appVersionId)}" data-key="${attr(appKey(item))}"${proBlocked ? ' disabled title="PRO 环境禁止从 Hub 删除版本"' : ''}>删除…</button>
        </div>
      </div>`).join('') || '<div class="empty">暂无版本信息，请刷新运行态。</div>'}
    </div>
    <div class="section"><div class="section-title">新建应用版本</div>
      <div class="meta">基于最近发布配置创建；每个应用最多 1 个 PRE_RELEASE、2 个 RELEASE。</div>
      <form class="form" data-form="create-version" data-key="${attr(appKey(item))}">
        ${imageTagFieldHtml('imageTag', tags, '镜像 Tag')}
        <label class="field">副本数<input name="replicas" type="number" min="1" max="1000" step="1" required value="${primary?.replicaNum || 1}"></label>
        <label class="check-row"><input type="checkbox" name="pre"> 创建为 PRE_RELEASE 预发版本（--pre）</label>
        <div class="form-actions"><button class="button danger" type="submit"${proBlocked ? ' disabled' : ''}>新建版本…</button></div>
      </form>
    </div>
    <div class="section"><div class="section-title">流量权重（WEIGHT）</div>
      ${releases.length === 2 ? trafficFormHtml(releases, item, proBlocked || canaryActive) : `<div class="meta">仅支持在两个 RELEASE 版本之间调整权重（当前 RELEASE 版本数：${releases.length}）。</div>`}
    </div>
    <div class="form-actions"><button class="button" data-reload-drawer="versions" data-key="${attr(appKey(item))}">刷新版本列表</button><button class="button" data-drawer="canary" data-key="${attr(appKey(item))}">灰发</button><button class="button" data-drawer="runtime" data-key="${attr(appKey(item))}">容器状态监控</button></div>`
}
function canaryVersionDetailHtml(label, version) {
  if (!version) return `<div class="kv"><span>${esc(label)}</span><b>—</b></div>`
  const id = version.appVersionId || ''
  return `<div class="kv"><span>${esc(label)}</span><b class="value">${esc(versionLabel(version))}</b><span>镜像</span><b class="value mono">${esc(version.imageTag || '—')}</b><span>流量/副本</span><b>${version.trafficWeight !== null && version.trafficWeight !== undefined ? `流量 ${version.trafficWeight}%` : '流量 —'} · ${version.readyReplicaNum ?? '—'}/${version.replicaNum ?? '—'}</b>${id ? `<span>版本 ID</span><code class="value mono" title="${attr(id)}">${esc(shortVersionId(id))}</code>` : ''}</div>`
}
function canaryDrawerHtml(d, item) {
  const canary = d.data?.canary || {}
  const status = canary.status || null
  const active = Boolean(canary.active || isCanaryActiveStatus(status))
  const runtime = d.data?.runtime
  const proBlocked = isPro(item)
  const versions = runtime?.versions?.length ? runtime.versions : runtime?.primaryVersion ? [runtime.primaryVersion] : []
  const releases = versions.filter(version => String(version.scenario || '').toUpperCase() === 'RELEASE')
  const retainChoices = releases.length ? releases : versions
  const primary = runtime?.primaryVersion
  const defaultRetain = retainChoices.some(version => version.appVersionId === primary?.appVersionId)
    ? primary.appVersionId
    : retainChoices[0]?.appVersionId || ''
  const tags = deployImageChoices(runtime, primary)
  const statusHtml = status ? `<div class="section"><div class="section-title">当前灰发任务</div>
      <div class="kv"><span>任务状态</span><b class="value"><span class="state-badge ${active ? 'is-active' : 'is-done'}">${esc(canaryStatusLabel(status.status))}</span> ${status.status && canaryStatusLabel(status.status) !== status.status ? `<span class="meta">${esc(status.status)}</span>` : ''}</b><span>Job ID</span><b class="value mono">${status.jobId ?? d.jobId ?? '—'}</b></div>
      ${canaryVersionDetailHtml('旧版本', status.retainAppVersion)}
      ${canaryVersionDetailHtml('灰发版本', status.canaryAppVersion)}
      ${status.log ? `<div class="section-title">任务日志</div><pre class="log compact">${esc(String(status.log).slice(-4000))}</pre>` : ''}
      <div class="section-title">执行阶梯（${status.executions?.length || 0}）</div>
      ${(status.executions || []).map(execution => `<div class="execution-card">
        <div class="execution-head"><strong>阶梯 ${execution.step ?? '—'}${execution.trafficWeight !== null && execution.trafficWeight !== undefined ? ` · 流量 ${execution.trafficWeight}%` : ''}</strong><span class="state-badge">${esc(execution.status ? canaryStatusLabel(execution.status) : '—')}</span></div>
        <div class="version-meta">${[execution.startTime ? `开始 ${formatTimestamp(execution.startTime)}` : '', execution.endTime ? `结束 ${formatTimestamp(execution.endTime)}` : '', execution.estimatedRemainSeconds !== null && execution.estimatedRemainSeconds !== undefined ? `预计剩余 ${execution.estimatedRemainSeconds}s` : ''].filter(Boolean).join(' · ') || '—'}</div>
        ${execution.log ? `<pre class="log compact">${esc(String(execution.log).slice(-2000))}</pre>` : ''}
      </div>`).join('') || '<div class="meta">暂无执行阶梯明细。</div>'}
      <div class="actions">
        <button class="button" data-canary-control="pause" data-key="${attr(appKey(item))}"${active && !proBlocked ? '' : ' disabled'}>暂停…</button>
        <button class="button" data-canary-control="resume" data-key="${attr(appKey(item))}"${active && !proBlocked ? '' : ' disabled'}>恢复…</button>
        <button class="button" data-canary-control="step-up" data-key="${attr(appKey(item))}"${active && !proBlocked ? '' : ' disabled'}>推进阶梯…</button>
        <button class="button danger" data-canary-control="cancel" data-key="${attr(appKey(item))}"${active && !proBlocked ? '' : ' disabled'}>取消灰发…</button>
      </div>
    </div>` : `<div class="section"><div class="section-title">当前灰发任务</div><div class="meta">当前应用没有进行中的灰发任务。</div></div>`
  const createHtml = !active ? `<div class="section"><div class="section-title">创建灰发发布</div>
      ${runtime ? `<form class="form" data-form="start-canary" data-key="${attr(appKey(item))}">
        <label class="field">旧版本（承载当前流量）${selectHtml(retainChoices.map(version => `<option value="${attr(version.appVersionId)}"${version.appVersionId === defaultRetain ? ' selected' : ''}>${esc(versionOptionLabel(version))}</option>`).join(''), { name: 'retainAppVersionId', required: true })}</label>
        ${imageTagFieldHtml('imageTag', tags, '目标镜像 Tag')}
        <label class="field">目标版本（可选）${selectHtml(`<option value="">自动创建新版本</option>${versions.map(version => `<option value="${attr(version.appVersionId)}">${esc(versionOptionLabel(version))}</option>`).join('')}`, { name: 'canaryAppVersionId' })}</label>
        <label class="field">副本数<input name="replicas" type="number" min="1" max="1000" step="1" required value="${primary?.replicaNum || 1}"></label>
        <label class="field">流量阶梯（逗号分隔，%）<input name="trafficSteps" required value="1,10,50,100" placeholder="1,10,50,100"></label>
        <label class="field">间隔秒数<input name="intervalSecond" type="number" min="1" max="86400" step="1" required value="30"></label>
        <div class="form-actions"><button class="button danger" type="submit"${proBlocked || !retainChoices.length ? ' disabled' : ''}>创建灰发…</button></div>
      </form>` : `<div class="notice"><b>⚠</b><div><strong>暂无运行态版本数据</strong><span>无法创建灰发发布，请刷新运行态后重试。</span></div></div>`}
    </div>` : ''
  return `${proBlocked ? `<div class="notice"><b>🔒</b><div><strong>PRO 环境只读</strong><span>PRO 环境禁止从 Hub 创建或控制灰发任务。</span></div></div>` : `<div class="notice"><b>⚠</b><div><strong>灰发属于高风险发布</strong><span>创建前请确认旧版本、目标镜像、副本数、流量阶梯和间隔；所有创建与控制动作均需二次确认。</span></div></div>`}
    ${statusHtml}
    ${createHtml}
    <div class="form-actions"><button class="button" data-reload-drawer="canary" data-key="${attr(appKey(item))}">刷新灰发状态</button><button class="button" data-drawer="versions" data-key="${attr(appKey(item))}">版本管理</button><button class="button" data-drawer="runtime" data-key="${attr(appKey(item))}">容器状态监控</button></div>`
}
function taskDrawerHtml(d) {
  const task = d.data?.task
  if (!task) return `<div class="empty">未找到任务状态。</div>`
  const full = task.image?.fullImageRef || [task.image?.imageName, task.image?.imageTag].filter(Boolean).join(':')
  return `<div class="notice ${task.phase === 'failed' ? 'error' : ''}"><b>${task.phase === 'failed' ? '⛔' : task.terminal ? '✓' : '◌'}</b><div><strong>${esc(task.stateDesc)}</strong><span>任务 #${task.taskId}${task.error ? ` · ${esc(task.error)}` : ''}</span></div></div>
    ${full ? `<div class="image-ref"><span class="section-title">镜像标签优先</span><div class="copy-row"><strong title="${attr(full)}">${esc(task.image?.imageTag || full)}</strong><button class="button" data-copy="${attr(full)}">复制完整值</button></div></div>` : ''}
    <div class="section"><div class="section-title">日志（限高，可滚动）</div><pre class="log">${esc(d.data?.log || '点击“刷新日志”加载。')}</pre></div>
    <div class="form-actions">${!task.terminal ? `<button class="button danger" data-cancel-task="${task.taskId}">取消任务…</button>` : ''}<button class="button" data-refresh-task="${task.taskId}">刷新状态</button><button class="button" data-log-task="${task.taskId}">刷新日志</button>${task.taskUrl ? `<button class="button link" data-open="${attr(task.taskUrl)}">CCloud 任务</button>` : ''}</div>`
}

function buildCandidateApps(template, detail) {
  const apps = (state.snapshot?.apps || []).filter(item => !isPro(item))
  const byId = new Map(apps.map(item => [item.appId, item]))
  const ordered = [], seen = new Set()
  const add = app => {
    if (!app || isPro(app) || seen.has(app.appId)) return
    seen.add(app.appId)
    ordered.push(app)
  }
  for (const id of detail?.candidateAppIds || []) add(byId.get(id))
  const primary = byId.get(detail?.matchedAppId || template?.matchedAppId)
  if (primary) {
    add(primary)
    const logical = serviceName(primary)
    const siblings = apps.filter(app => serviceName(app) === logical || app.appName === primary.appName)
      .sort((a, b) => {
        const rank = item => {
          const value = `${item.envName || ''} ${item.displayName || ''}`.toLowerCase()
          if (/\b(fat|test)\b/.test(value)) return 3
          if (/\b(fatone|test1)\b/.test(value)) return 2
          if (/\bdev\b/.test(value)) return 1
          return 0
        }
        return rank(b) - rank(a)
      })
    for (const sibling of siblings) add(sibling)
  }
  return ordered
}
function buildModalHtml(m) {
  const candidates = m.candidates || []
  const appOptions = candidates.map(app => `<option value="${attr(app.appId)}"${m.appId === app.appId ? ' selected' : ''}>${esc(`${envLabel(app)} · ${app.appName}`)}</option>`).join('')
    + `<option value="__standalone__"${m.appId === '__standalone__' ? ' selected' : ''}>独立模板构建（不绑定应用）</option>`
  const branchOptions = (m.branches || []).map(branch => `<button type="button" class="combo-option" role="option" data-branch-option="${attr(branch)}" title="${attr(branch)}">${esc(branch)}</button>`).join('')
  return `<div class="modal-backdrop" data-close="modal"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" data-stop>
    <h2 id="modal-title">确认开始构建</h2>
    <p>此操作会在 CCloud 创建真实构建任务。</p>
    ${m.error ? `<div class="notice error"><b>⛔</b><div><strong>触发失败</strong><span>${esc(m.error)}</span></div></div>` : ''}
    <form class="form" data-form="build">
      <label class="field">构建模板<input readonly value="${attr(m.templateName)}"></label>
      <label class="field">绑定应用${selectHtml(appOptions, { name: 'buildAppId' })}</label>
      <label class="field">构建分支<span class="combo-wrap"><input name="buildBranch" required role="combobox" autocomplete="off" aria-expanded="false" aria-controls="build-branch-list" aria-autocomplete="list" value="${attr(m.branch ?? m.defaultBranch)}" placeholder="输入 Git 分支名…" title="${attr(m.branch ?? m.defaultBranch)}">${icon('chevron')}<div class="combo-menu" id="build-branch-list" role="listbox" hidden>${branchOptions || '<div class="combo-empty">暂无已知分支，可直接输入</div>'}<div class="combo-empty" hidden>无匹配分支，可直接输入</div></div></span></label>
      <div class="branch-default-row"><span>默认分支：<code>${esc(m.defaultBranch)}</code></span><button type="button" class="button build-link" data-build-default-branch="${attr(m.defaultBranch)}">用默认分支</button></div>
      <label class="check-row"><input type="checkbox" name="incremental"${m.incremental ? ' checked' : ''}> 增量构建（--incremental）</label>
      ${m.gitHint?.warning ? `<div class="notice"><b>⚠</b><div><span>${esc(m.gitHint.warning)}</span></div></div>` : ''}
      <div class="form-actions"><button type="button" class="button" data-close="modal">取消</button><button class="button primary" type="submit"${m.submitting ? ' disabled' : ''}>${m.submitting ? '触发中…' : '确认构建'}</button></div>
    </form>
  </section></div>`
}
function modalHtml() {
  const m = state.modal
  if (!m) return ''
  if (m.kind === 'db') return dbModalHtml(m)
  if (m.kind === 'build') return buildModalHtml(m)
  return `<div class="modal-backdrop" data-close="modal"><section class="modal" role="alertdialog" aria-modal="true" aria-labelledby="modal-title" data-stop>
    <h2 id="modal-title">${esc(m.title)}</h2><p>${esc(m.message)}</p>${m.detail ? `<p class="danger-copy">${esc(m.detail)}</p>` : ''}
    <div class="form-actions"><button class="button" data-close="modal">取消</button><button class="button danger" data-confirm>确认执行</button></div>
  </section></div>`
}

async function loadProjects() {
  state.loading = true; state.error = ''; render()
  try {
    const result = await request('hub.listProjects')
    state.projects = result.projects || []
    state.cli = result.cliStatus || state.cli
    state.workspace.workspaceId = result.focusedWorkspaceId
    state.workspace.branch = result.focusedBranch
    await loadProject(false)
  } catch (error) {
    state.error = error?.message || String(error); state.loading = false; render()
  }
}
async function loadProject(force) {
  const previous = scopeKey()
  state.loading = !state.snapshot; state.refreshing = Boolean(force); state.error = ''; state.drawer = null; state.menu = ''; render()
  try {
    const input = state.selected === AUTO
      ? { mode: 'auto', workspaceId: state.workspace.workspaceId, branch: state.workspace.branch, displayName: state.workspace.displayName }
      : { mode: 'manual', path: state.selected }
    const snapshot = await request('hub.loadProject', input)
    state.snapshot = snapshot
    state.cli = state.cli || null
    if (previous !== scopeKey()) {
      state.buildLogs = new Map(); state.buildLogPending = new Set(); state.buildLogOpen = new Set()
      restoreUi()
    }
    state.requestToken = `web-${Date.now()}-${Math.random().toString(36).slice(2)}`
    state.loading = false; state.refreshing = false; render()
    if (snapshot?.project?.path) void loadSecondary(snapshot.project.path, force)
  } catch (error) {
    state.error = error?.message || String(error); state.loading = false; state.refreshing = false; render()
  }
}
async function loadSecondary(projectPath, force) {
  const token = state.requestToken
  const [details, templates] = await Promise.allSettled([
    request('hub.loadAppDetails', { projectPath, requestToken: token, forceRefresh: Boolean(force) }),
    request('hub.loadBuildTemplates', { projectPath, requestToken: token, forceRefresh: Boolean(force) })
  ])
  if (token !== state.requestToken || !state.snapshot) return
  if (details.status === 'fulfilled' && !details.value.cancelled) {
    state.snapshot.details = details.value.details || state.snapshot.details
    state.cli = details.value.cliStatus || state.cli
  }
  if (templates.status === 'fulfilled' && !templates.value.cancelled) {
    state.snapshot.templateDetails = templates.value.templateDetails || state.snapshot.templateDetails
    state.cli = templates.value.cliStatus || state.cli
  }
  render()
}

async function openDrawer(type, key, extra = {}) {
  state.menu = ''
  const titles = { runtime: '容器状态监控', versions: '版本管理', canary: '灰发', routes: '域名与路由', debug: '本地调试', push: '推送镜像', databases: '数据库与缓存', deploy: '发布', task: '任务状态与日志' }
  state.drawer = { type, key, title: titles[type] || type, loading: !['databases'].includes(type), error: '', data: null, ...extra }
  render()
  const item = key ? itemByKey(key) : null
  if (type === 'databases') { state.drawer.loading = false; render(); return }
  if (type === 'task') {
    await refreshTask(extra.taskId, true)
    if (state.drawer?.type === 'task' && !state.drawer.error) await loadTaskLog(extra.taskId)
    return
  }
  if (!item || !state.snapshot?.project?.path) return
  const projectPath = state.snapshot.project.path
  try {
    let result
    if (type === 'runtime' || type === 'deploy') {
      result = await request('hub.getAppRuntime', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: false })
      if (!result.ok) throw new Error(result.error || '运行态加载失败')
      state.runtime.set(key, result)
    } else if (type === 'versions') {
      const [runtimeRes, canaryRes] = await Promise.all([
        request('hub.getAppRuntime', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: false }),
        request('hub.getCanaryStatus', { projectPath, appId: item.appId, clusterId: item.clusterId }).catch(error => ({ ok: false, status: null, active: false, error: error?.message || String(error) }))
      ])
      if (!runtimeRes.ok) throw new Error(runtimeRes.error || '运行态加载失败')
      state.runtime.set(key, runtimeRes)
      result = { ...runtimeRes, canary: canaryRes?.ok ? canaryRes : { ok: false, status: null, active: false, error: canaryRes?.error || null } }
    } else if (type === 'canary') {
      const jobId = extra.jobId ?? null
      const [runtimeRes, canaryRes] = await Promise.all([
        request('hub.getAppRuntime', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: false }).catch(error => ({ ok: false, runtime: null, error: error?.message || String(error) })),
        request('hub.getCanaryStatus', { projectPath, appId: item.appId, clusterId: item.clusterId, ...(jobId ? { jobId } : {}) })
      ])
      if (!canaryRes.ok) throw new Error(canaryRes.error || '灰发状态加载失败')
      if (runtimeRes?.ok && runtimeRes.runtime) state.runtime.set(key, runtimeRes)
      result = {
        canary: canaryRes,
        runtime: runtimeRes?.runtime || state.runtime.get(key)?.runtime || null,
        runtimeError: runtimeRes?.ok ? null : (runtimeRes?.error || '运行态加载失败')
      }
    } else if (type === 'routes') {
      result = await request('hub.getAppRoutes', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: false })
      if (!result.ok) throw new Error(result.error || '路由加载失败')
      state.routes.set(key, result)
    } else if (type === 'debug') {
      result = await request('hub.getLocalDebugConfig', { projectPath, appId: item.appId, clusterId: item.clusterId, envCategory: item.envCategory, envType: item.envType, envName: item.envName })
      if (!result.ok) throw new Error(result.error || '本地调试配置加载失败')
      state.debug.set(key, result)
    } else if (type === 'push') {
      const cachedRuntime = state.runtime.get(key)
      const runtimePromise = cachedRuntime?.runtime && !cachedRuntime.runtime.error
        ? Promise.resolve(cachedRuntime)
        : request('hub.getAppRuntime', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: false }).catch(error => ({ ok: false, runtime: null, error: error?.message || String(error) }))
      const [paramRes, runtimeRes] = await Promise.all([
        request('hub.getImagePushParameter', { projectPath, sourceAppId: item.appId }),
        runtimePromise
      ])
      if (!paramRes.ok) throw new Error(paramRes.error || '镜像参数加载失败')
      if (runtimeRes?.ok && runtimeRes.runtime) state.runtime.set(key, runtimeRes)
      result = { ...paramRes, runtime: runtimeRes?.runtime || cachedRuntime?.runtime || null }
    }
    if (!state.drawer || state.drawer.type !== type || state.drawer.key !== key) return
    state.drawer.data = result; state.drawer.loading = false; render()
  } catch (error) {
    if (!state.drawer || state.drawer.type !== type || state.drawer.key !== key) return
    state.drawer.error = error?.message || String(error); state.drawer.loading = false; render()
  }
}
function askConfirm(title, message, detail, action) {
  state.modal = { title, message, detail, action }
  render()
}
async function runConfirmed() {
  const modal = state.modal
  if (!modal) return
  state.modal = null; render()
  try { await modal.action() } catch (error) { toast(error?.message || String(error)) }
}
async function refreshTask(taskId, initial = false) {
  if (!state.drawer || state.drawer.type !== 'task') return
  if (!initial) { state.drawer.loading = true; render() }
  try {
    const known = state.drawer.data?.task
    const result = await request('hub.getBuildStatus', { taskId, kind: known?.kind, templateId: state.drawer.templateId || known?.templateId, appId: known?.appId, branch: known?.branch })
    if (!result.ok || !result.task) throw new Error(result.error || '任务状态加载失败')
    state.drawer.data = { ...(state.drawer.data || {}), task: result.task }
    state.drawer.loading = false
    if (state.drawer.templateId) state.tasks.set(state.drawer.templateId, result.task)
    render()
  } catch (error) { state.drawer.error = error?.message || String(error); state.drawer.loading = false; render() }
}
async function loadTaskLog(taskId) {
  if (!state.drawer || state.drawer.type !== 'task') return
  try {
    const result = await request('hub.getBuildLog', { taskId, position: 0 })
    if (!result.ok) throw new Error(result.error || '日志加载失败')
    state.drawer.data = { ...(state.drawer.data || {}), log: String(result.content || '').slice(-12000) }
    render()
  } catch (error) { toast(error?.message || '日志加载失败') }
}
function openBuildConfirm(templateId) {
  const template = state.snapshot?.buildTemplates?.find(row => row.templateId === templateId)
  if (!template || !state.snapshot?.project?.path) return
  const detail = state.snapshot?.templateDetails?.[String(templateId)]
  const latest = state.tasks.get(templateId) || detail?.latestBuild || state.snapshot?.localLatestBuilds?.[String(templateId)]
  const defaultBranch = state.snapshot?.focusedBranch?.trim() || detail?.branch?.trim() || template.branch?.trim() || state.snapshot?.git?.branch?.trim() || 'main'
  const branches = [...new Set([state.snapshot?.focusedBranch, state.snapshot?.git?.branch, detail?.branch, template.branch, latest?.branch].map(value => String(value || '').trim()).filter(Boolean))]
  const candidates = buildCandidateApps(template, detail)
  state.modal = {
    kind: 'build', templateId, templateName: template.name, defaultBranch, branches,
    branch: defaultBranch, appId: candidates[0]?.appId || '__standalone__', candidates,
    incremental: Boolean(detail?.enableIncrementalBuild), gitHint: null, error: '', submitting: false
  }
  render()
  request('hub.checkGitBuildHint', { projectPath: state.snapshot.project.path }).then(hint => {
    if (!state.modal || state.modal.kind !== 'build' || state.modal.templateId !== templateId) return
    if (!hint?.warning) return
    state.modal.gitHint = hint
    render()
  }).catch(() => {})
}
async function submitBuild(form) {
  const modal = state.modal
  if (!modal || modal.kind !== 'build' || modal.submitting) return
  const template = state.snapshot?.buildTemplates?.find(row => row.templateId === modal.templateId)
  if (!template || !state.snapshot?.project?.path) return
  const values = new FormData(form)
  const branch = String(values.get('buildBranch') || '').trim()
  const appId = String(values.get('buildAppId') || '__standalone__')
  const incremental = values.has('incremental')
  if (!branch) { modal.error = '请填写要构建的分支名称'; modal.branch = ''; render(); return }
  modal.branch = branch; modal.appId = appId; modal.incremental = incremental
  modal.submitting = true; modal.error = ''
  render()
  try {
    const result = await request('hub.triggerBuild', {
      projectPath: state.snapshot.project.path,
      templateId: template.templateId,
      branch,
      appId: appId === '__standalone__' ? null : appId || null,
      incremental
    })
    if (!result.ok || !result.task) throw new Error(result.message || '构建触发失败')
    state.tasks.set(template.templateId, result.task)
    state.modal = null
    toast(result.message || `已触发构建 #${result.task.taskId}（${branch}）`)
    render()
  } catch (error) {
    if (!state.modal || state.modal.kind !== 'build') return
    state.modal.submitting = false
    state.modal.error = error?.message || String(error)
    render()
  }
}
async function submitDeploy(form) {
  const key = form.dataset.key, item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  const values = new FormData(form), appVersionId = String(values.get('appVersionId') || ''), imageTag = String(values.get('imageTag') || '')
  const runtime = state.drawer?.data?.runtime
  const versions = runtime?.versions?.length ? runtime.versions : runtime?.primaryVersion ? [runtime.primaryVersion] : []
  const version = versions.find(row => row.appVersionId === appVersionId) || null
  const versionText = version ? versionLabel(version) : shortVersionId(appVersionId)
  askConfirm('确认发布到非 PRO 环境', '发布会更新远端应用镜像并触发滚动更新。', `${envLabel(item)} · ${item.appName} · 版本 ${versionText} · ${imageTag}`, async () => {
    const result = await request('hub.deployApp', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, appVersionId, imageTag, envCategory: item.envCategory, envType: item.envType, envName: item.envName })
    if (!result.ok) throw new Error(result.message || '发布失败')
    if (result.runtime) state.runtime.set(key, { ok: true, runtime: result.runtime })
    toast(result.message || '发布已提交'); state.drawer = null; render()
  })
}
async function submitCreateVersion(form) {
  const key = form.dataset.key, item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  const values = new FormData(form)
  const imageTag = String(values.get('imageTag') || '').trim()
  const replicas = Number(values.get('replicas'))
  const pre = values.has('pre')
  if (!imageTag) throw new Error('请选择或输入镜像 Tag')
  if (!Number.isInteger(replicas) || replicas < 1 || replicas > 1000) throw new Error('副本数必须为 1-1000 的整数')
  askConfirm('确认新建应用版本', '将基于最近发布配置创建新的应用版本，创建后仍需发布或切流才会生效。', `${envLabel(item)} · ${item.appName} · ${pre ? 'PRE_RELEASE' : 'RELEASE'} · ${imageTag} · ${replicas} 副本`, async () => {
    const result = await request('hub.createAppVersion', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, imageTag, replicas, pre, envCategory: item.envCategory, envType: item.envType, envName: item.envName })
    if (!result.ok) throw new Error(result.message || '新建应用版本失败')
    toast(result.message || '应用版本已创建')
    await openDrawer('versions', key)
  })
}
async function deleteAppVersion(key, versionId) {
  const item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  const versions = state.drawer?.data?.runtime?.versions || []
  const version = versions.find(row => row.appVersionId === versionId) || null
  const detail = `${envLabel(item)} · ${item.appName} · ${version ? versionLabel(version) : shortVersionId(versionId)}${version?.scenario ? ` · ${version.scenario}` : ''}${version?.imageTag ? ` · ${version.imageTag}` : ''} · 当前流量 ${version?.trafficWeight ?? 0}%`
  askConfirm('确认删除应用版本', '删除版本属于高风险操作；若目标版本承载流量，底层可能先调整保留版本的流量再删除。删除后将刷新版本列表并核对流量结果。', detail, async () => {
    const result = await request('hub.deleteAppVersion', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, appVersionId: versionId, envCategory: item.envCategory, envType: item.envType, envName: item.envName })
    if (!result.ok) throw new Error(result.message || '删除应用版本失败')
    toast(result.message || '应用版本已删除')
    await openDrawer('versions', key)
  })
}
async function submitTraffic(form) {
  const key = form.dataset.key, item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  const values = new FormData(form)
  const raw0 = String(values.get('weight0') ?? '').trim(), raw1 = String(values.get('weight1') ?? '').trim()
  const weight0 = Number(raw0), weight1 = Number(raw1)
  if (!raw0 || !raw1 || !Number.isInteger(weight0) || !Number.isInteger(weight1) || weight0 < 0 || weight0 > 100 || weight1 < 0 || weight1 > 100) throw new Error('流量权重必须为 0-100 的整数')
  if (weight0 + weight1 !== 100) throw new Error(`流量权重合计必须为 100（当前 ${weight0 + weight1}）`)
  const v0 = form.dataset.v0, v1 = form.dataset.v1
  const runtime = state.drawer?.data?.runtime
  const versions = runtime?.versions?.length ? runtime.versions : runtime?.primaryVersion ? [runtime.primaryVersion] : []
  const a = versions.find(row => row.appVersionId === v0), b = versions.find(row => row.appVersionId === v1)
  askConfirm('确认调整流量权重', '将提交两个 RELEASE 版本的最终流量权重，WEIGHT 模式会清除 HTTP 自定义灰发规则。', `${envLabel(item)} · ${item.appName} · ${a ? versionLabel(a) : shortVersionId(v0)} ${weight0}% / ${b ? versionLabel(b) : shortVersionId(v1)} ${weight1}%`, async () => {
    const result = await request('hub.setAppTraffic', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, traffic: [{ appVersionId: v0, weight: weight0 }, { appVersionId: v1, weight: weight1 }], envCategory: item.envCategory, envType: item.envType, envName: item.envName })
    if (!result.ok) throw new Error(result.message || '调整流量失败')
    toast(result.message || '流量权重已提交')
    await openDrawer('versions', key)
  })
}
async function submitStartCanary(form) {
  const key = form.dataset.key, item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  const values = new FormData(form)
  const retainAppVersionId = String(values.get('retainAppVersionId') || '').trim()
  const imageTag = String(values.get('imageTag') || '').trim()
  const canaryAppVersionId = String(values.get('canaryAppVersionId') || '').trim()
  const replicas = Number(values.get('replicas'))
  const trafficSteps = String(values.get('trafficSteps') || '').trim()
  const intervalSecond = Number(values.get('intervalSecond'))
  if (!retainAppVersionId) throw new Error('请选择承载当前流量的旧版本')
  if (!imageTag) throw new Error('请选择或输入目标镜像 Tag')
  if (!Number.isInteger(replicas) || replicas < 1 || replicas > 1000) throw new Error('副本数必须为 1-1000 的整数')
  if (!/^\d{1,3}(,\d{1,3})*$/.test(trafficSteps)) throw new Error('流量阶梯必须是逗号分隔的 1-100 整数')
  if (!Number.isInteger(intervalSecond) || intervalSecond < 1 || intervalSecond > 86400) throw new Error('间隔秒数必须为 1-86400 的整数')
  const runtime = state.drawer?.data?.runtime
  const versions = runtime?.versions?.length ? runtime.versions : runtime?.primaryVersion ? [runtime.primaryVersion] : []
  const retain = versions.find(row => row.appVersionId === retainAppVersionId) || null
  const target = canaryAppVersionId ? versions.find(row => row.appVersionId === canaryAppVersionId) || null : null
  askConfirm('确认创建灰发发布', '灰发会按流量阶梯逐步将请求切换到目标镜像，期间可暂停、推进或取消。', `${envLabel(item)} · ${item.appName} · 旧版本 ${retain ? versionLabel(retain) : shortVersionId(retainAppVersionId)} → ${imageTag} · ${replicas} 副本 · 阶梯 ${trafficSteps} · 间隔 ${intervalSecond}s${target ? ` · 目标版本 ${versionLabel(target)}` : canaryAppVersionId ? ` · 目标版本 ${shortVersionId(canaryAppVersionId)}` : ' · 自动创建新版本'}`, async () => {
    const result = await request('hub.startCanary', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, retainAppVersionId, imageTag, replicas, trafficSteps, intervalSecond, ...(canaryAppVersionId ? { canaryAppVersionId } : {}), envCategory: item.envCategory, envType: item.envType, envName: item.envName })
    if (!result.ok) throw new Error(result.message || '创建灰发失败')
    toast(result.message || '灰发发布已创建')
    await openDrawer('canary', key, result.jobId ? { jobId: result.jobId } : {})
  })
}
async function controlCanary(key, action) {
  const item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  const drawer = state.drawer
  if (!drawer || drawer.type !== 'canary') return
  const status = drawer.data?.canary?.status || null
  const jobId = status?.jobId ?? drawer.jobId ?? null
  const titles = { pause: '确认暂停灰发', resume: '确认恢复灰发', 'step-up': '确认推进灰发阶梯', cancel: '确认取消灰发' }
  const messages = {
    pause: '暂停后流量阶梯不再自动推进，直到恢复。',
    resume: '恢复后将继续按既定流量阶梯自动推进。',
    'step-up': '手动推进会跳过当前等待间隔，立即进入下一流量阶梯。',
    cancel: '取消灰发会立即终止流量推进，属于高风险操作。'
  }
  const detail = `${envLabel(item)} · ${item.appName}${status ? ` · 状态 ${canaryStatusLabel(status.status)}` : ''}${jobId ? ` · #${jobId}` : ''}`
  askConfirm(titles[action] || '确认控制灰发', messages[action] || '请确认灰发控制动作。', detail, async () => {
    const result = await request('hub.controlCanary', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, action, ...(jobId ? { jobId } : {}), envCategory: item.envCategory, envType: item.envType, envName: item.envName })
    if (!result.ok) throw new Error(result.message || '灰发控制失败')
    toast(result.message || '灰发控制已提交')
    const nextJobId = result.jobId ?? jobId
    await openDrawer('canary', key, nextJobId ? { jobId: nextJobId } : {})
  })
}
async function submitPush(form) {
  const key = form.dataset.key, item = itemByKey(key)
  if (!item || !state.snapshot?.project?.path) return
  const values = new FormData(form), imageTag = String(values.get('imageTag') || ''), dstClusterId = Number(values.get('dstClusterId'))
  const target = state.drawer?.data?.targetClusters?.find(row => row.clusterId === dstClusterId)
  askConfirm('确认推送镜像', '推送会在目标集群创建真实任务。', `${imageTag} → ${target?.clusterName || dstClusterId}${target?.isPro ? ' · PRO' : ''}`, async () => {
    const result = await request('hub.pushAppImage', { confirmed: true, projectPath: state.snapshot.project.path, sourceAppId: item.appId, imageTag, dstClusterId })
    if (!result.ok || !result.task) throw new Error(result.message || '推送失败')
    toast(result.message || '推送任务已创建'); state.drawer = { type: 'task', title: '任务状态与日志', key: '', loading: false, data: { task: result.task, log: '' } }; render()
  })
}
async function submitDebug(form) {
  const key = form.dataset.key, item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  const values = new FormData(form), matchExpression = String(values.get('matchExpression') || ''), localAddr = String(values.get('localAddr') || '')
  const result = await request('hub.addLocalDebugConfig', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, envCategory: item.envCategory, envType: item.envType, envName: item.envName, matchExpression, localAddr })
  if (!result.ok) throw new Error(result.message || '添加失败')
  state.drawer.data = { ...(state.drawer.data || {}), rules: result.rules }; toast(result.message || '规则已添加'); render()
}
async function disableDebug(key, matchExpression) {
  const item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  askConfirm('确认停用本地调试', '停用后该流量规则将不再转发到本机。', matchExpression, async () => {
    const result = await request('hub.disableLocalDebugConfig', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, envCategory: item.envCategory, envType: item.envType, envName: item.envName, matchExpression })
    if (!result.ok) throw new Error(result.message || '停用失败')
    state.drawer.data = { ...(state.drawer.data || {}), rules: result.rules }; toast(result.message || '规则已停用'); render()
  })
}
function databaseAt(key, index) {
  const item = itemByKey(key), detail = item ? detailFor(item) : null
  const rows = detail?.databases?.length ? detail.databases : item?.databases || []
  return { item, db: rows[index] }
}
async function openDbStudio(key, index) {
  const { item, db } = databaseAt(key, index)
  if (!item || !db || !state.snapshot?.project?.path || !db.resourceId) return
  const result = await request('hub.openInDbStudio', { projectPath: state.snapshot.project.path, workspaceId: state.snapshot.focusedWorkspaceId, clusterId: item.clusterId, resourceId: db.resourceId, engine: db.engine, database: db.identity, env: item.envName, host: db.host, port: db.port, appName: item.appName, instanceId: db.instanceId })
  toast(result.message || (result.ok ? '已在 DB Studio 打开' : '打开失败'))
}
function databaseChangeModal(key, index) {
  const { item, db } = databaseAt(key, index)
  if (!item || !db) return
  state.modal = { title: '数据库变更', kind: 'db', key, index, message: `${envLabel(item)} · ${db.engine} · ${db.identity}`, detail: isPro(item) ? 'PRO 环境：提交前请完成审计并确认 DBA 审批。' : '先审计 SQL，再显式确认创建变更流水线。' }
  render()
}
function dbModalHtml(m) {
  const { item, db } = databaseAt(m.key, m.index)
  return `<div class="modal-backdrop" data-close="modal"><section class="modal" role="dialog" aria-modal="true" data-stop><h2>数据库变更</h2><p>${esc(m.message)}</p><p class="danger-copy">${esc(m.detail)}</p>
    <form class="form" data-form="db-change" data-key="${attr(m.key)}" data-index="${m.index}"><label class="field">SQL<textarea name="sql" required placeholder="输入待审计 SQL"></textarea></label><label><input type="checkbox" name="needDbaApproval"${isPro(item) ? ' checked' : ''}> 需要 DBA 审批</label><label><input type="checkbox" name="needVerify" checked> 执行后验证</label><div class="form-actions"><button type="button" class="button" data-close="modal">取消</button><button class="button danger" type="submit">审计并确认…</button></div></form>
  </section></div>`
}
async function submitDatabaseChange(form) {
  const key = form.dataset.key, index = Number(form.dataset.index), { item, db } = databaseAt(key, index)
  if (!item || !db || !state.snapshot?.project?.path || !db.resourceId) return
  const values = new FormData(form), sql = String(values.get('sql') || ''), needDbaApproval = values.has('needDbaApproval'), needVerify = values.has('needVerify')
  const audit = await request('hub.auditDatabaseSql', { projectPath: state.snapshot.project.path, clusterId: item.clusterId, resourceId: db.resourceId, engine: db.engine, sql, needDbaApproval, needVerify })
  if (!audit.ok || audit.passed === false) throw new Error(audit.summary || audit.error || 'SQL 审计未通过')
  askConfirm('确认创建数据库变更', audit.summary || 'SQL 审计已通过。', `${envLabel(item)} · ${db.identity} · ${sql.slice(0, 80)}`, async () => {
    const result = await request('hub.startDatabaseChange', { projectPath: state.snapshot.project.path, clusterId: item.clusterId, resourceId: db.resourceId, engine: db.engine, sql, needDbaApproval, needVerify, confirmed: true })
    if (!result.ok) throw new Error(result.message || '数据库变更创建失败')
    toast(result.message || '数据库变更已创建'); state.drawer = null; render()
  })
}

app.addEventListener('click', async event => {
  const comboInput = event.target.closest?.('.combo-wrap [name="buildBranch"]')
  if (comboInput) { syncBranchMenu(comboInput, true); return }
  const comboOption = event.target.closest?.('[data-branch-option]')
  if (comboOption) {
    const input = comboOption.closest('.combo-wrap')?.querySelector('[name="buildBranch"]')
    if (input) {
      input.value = comboOption.dataset.branchOption || ''
      input.title = input.value
      if (state.modal?.kind === 'build') state.modal.branch = input.value
      syncBranchMenu(input, false)
      input.focus()
    }
    return
  }
  if (!event.target.closest?.('.combo-wrap')) document.querySelectorAll('.combo-menu:not([hidden])').forEach(menu => {
    const input = menu.closest('.combo-wrap')?.querySelector('input')
    if (input) syncBranchMenu(input, false)
  })
  const clicked = event.target.closest('button, [data-close]')
  const stopper = event.target.closest('[data-stop]')
  if (stopper && (!clicked || !stopper.contains(clicked))) return
  const target = clicked
  if (!target) { if (state.menu) { state.menu = ''; render() } return }
  if (target.dataset.stop !== undefined) return
  if (target.dataset.close === 'drawer') { state.drawer = null; state.menu = ''; render(); return }
  if (target.dataset.close === 'modal') { state.modal = null; render(); return }
  if (target.dataset.confirm !== undefined) { await runConfirmed(); return }
  if (target.dataset.action === 'refresh') { await loadProject(true); return }
  if (target.dataset.tabJump) { state.tab = target.dataset.tabJump; persistUi(); render(); return }
  if (target.dataset.tab) { state.tab = target.dataset.tab; persistUi(); render(); return }
  if (target.dataset.env) { state.env = target.dataset.env; persistUi(); render(); return }
  if (target.dataset.service) { state.expanded = state.expanded === target.dataset.service ? '' : target.dataset.service; persistUi(); render(); return }
  if (target.dataset.activeEnv) { state.activeEnv[target.dataset.serviceName] = target.dataset.activeEnv; persistUi(); render(); return }
  if (target.dataset.menu) { state.menu = state.menu === target.dataset.menu ? '' : target.dataset.menu; render(); return }
  if (target.dataset.open) { openExternal(target.dataset.open); return }
  if (target.dataset.copy !== undefined) { await copy(target.dataset.copy); return }
  if (target.dataset.drawer) { await openDrawer(target.dataset.drawer, target.dataset.key); return }
  if (target.dataset.reloadDrawer) { await openDrawer(target.dataset.reloadDrawer, target.dataset.key); return }
  if (target.dataset.versionDeploy) { await openDrawer('deploy', target.dataset.key, { versionId: target.dataset.versionDeploy }); return }
  if (target.dataset.versionDelete) { await deleteAppVersion(target.dataset.key, target.dataset.versionDelete); return }
  if (target.dataset.canaryControl) { await controlCanary(target.dataset.key, target.dataset.canaryControl); return }
  if (target.dataset.pushTemplate) {
    const templateId = String(target.dataset.pushTemplate)
    const template = (state.snapshot?.buildTemplates || []).find(row => String(row.templateId) === templateId)
    const detail = state.snapshot?.templateDetails?.[templateId]
    const matchedAppId = detail?.matchedAppId || template?.matchedAppId
    const item = matchedAppId ? (state.snapshot?.apps || []).find(row => row.appId === matchedAppId) : null
    if (!item) { toast('未找到绑定应用，暂不能推镜像'); return }
    await openDrawer('push', appKey(item), { prefillTag: target.dataset.pushTag || '' })
    return
  }
  if (target.dataset.build) { openBuildConfirm(Number(target.dataset.build)); return }
  if (target.dataset.buildDefaultBranch !== undefined) {
    const input = document.querySelector('.modal [name="buildBranch"]')
    if (input) { input.value = target.dataset.buildDefaultBranch; input.title = input.value; if (state.modal?.kind === 'build') state.modal.branch = input.value; syncBranchMenu(input, false); input.focus() }
    return
  }
  if (target.dataset.buildLog) { toggleBuildLog(Number(target.dataset.buildLog)); return }
  if (target.dataset.task) { await openDrawer('task', '', { taskId: Number(target.dataset.task), templateId: Number(target.dataset.template), subtitle: `任务 #${target.dataset.task}` }); return }
  if (target.dataset.refreshTask) { await refreshTask(Number(target.dataset.refreshTask)); return }
  if (target.dataset.logTask) { await loadTaskLog(Number(target.dataset.logTask)); return }
  if (target.dataset.cancelTask) {
    const taskId = Number(target.dataset.cancelTask)
    askConfirm('确认取消任务', '取消可能中断正在运行的构建或镜像推送。', `任务 #${taskId}`, async () => { const result = await request('hub.cancelBuild', { taskId }); if (!result.ok) throw new Error(result.message || '取消失败'); toast(result.message); await refreshTask(taskId) })
    return
  }
  if (target.dataset.debugDisable) { await disableDebug(target.dataset.key, target.dataset.debugDisable); return }
  if (target.dataset.dbStudio) { await openDbStudio(target.dataset.key, Number(target.dataset.dbStudio)); return }
  if (target.dataset.dbChange) { databaseChangeModal(target.dataset.key, Number(target.dataset.dbChange)); return }
})
app.addEventListener('change', async event => {
  if (event.target.id === 'project-select') { state.selected = event.target.value; await loadProject(false); return }
  if (state.modal?.kind === 'build' && event.target.name === 'buildAppId') { state.modal.appId = event.target.value; return }
  if (state.modal?.kind === 'build' && event.target.name === 'incremental') { state.modal.incremental = event.target.checked; return }
})
app.addEventListener('input', event => {
  if (state.modal?.kind === 'build' && event.target.name === 'buildBranch') {
    state.modal.branch = event.target.value
    if (event.target.value) event.target.title = event.target.value
    else event.target.removeAttribute('title')
    syncBranchMenu(event.target, true)
    return
  }
  if (event.target.id === 'search') {
    const cursor = event.target.selectionStart
    state.search = event.target.value; persistUi(); render()
    const next = document.getElementById('search')
    next?.focus(); next?.setSelectionRange(cursor, cursor)
  }
})
app.addEventListener('submit', async event => {
  const form = event.target.closest('form')
  if (!form) return
  event.preventDefault()
  try {
    if (form.dataset.form === 'deploy') await submitDeploy(form)
    if (form.dataset.form === 'create-version') await submitCreateVersion(form)
    if (form.dataset.form === 'traffic') await submitTraffic(form)
    if (form.dataset.form === 'start-canary') await submitStartCanary(form)
    if (form.dataset.form === 'push') await submitPush(form)
    if (form.dataset.form === 'debug') await submitDebug(form)
    if (form.dataset.form === 'db-change') await submitDatabaseChange(form)
    if (form.dataset.form === 'build') await submitBuild(form)
  } catch (error) { toast(error?.message || String(error)) }
})
app.addEventListener('keydown', event => {
  const input = event.target.closest?.('.combo-wrap [name="buildBranch"]')
  if (!input) return
  const menu = input.closest('.combo-wrap')?.querySelector('.combo-menu')
  if (!menu) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (menu.hidden) syncBranchMenu(input, true)
    const options = [...menu.querySelectorAll('.combo-option')].filter(option => !option.hidden)
    if (!options.length) return
    const current = options.findIndex(option => option.getAttribute('aria-selected') === 'true')
    const nextIndex = event.key === 'ArrowDown' ? (current + 1) % options.length : (current - 1 + options.length) % options.length
    options.forEach((option, index) => option.setAttribute('aria-selected', String(index === nextIndex)))
  } else if (event.key === 'Enter' && !menu.hidden) {
    const selected = [...menu.querySelectorAll('.combo-option')].find(option => !option.hidden && option.getAttribute('aria-selected') === 'true')
    if (selected) {
      event.preventDefault()
      input.value = selected.dataset.branchOption || ''
      input.title = input.value
      if (state.modal?.kind === 'build') state.modal.branch = input.value
      syncBranchMenu(input, false)
    }
  }
})
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    const openCombo = document.querySelector('.combo-menu:not([hidden])')
    if (openCombo) {
      const input = openCombo.closest('.combo-wrap')?.querySelector('input')
      if (input) syncBranchMenu(input, false)
      return
    }
    if (state.modal) state.modal = null
    else if (state.drawer) state.drawer = null
    else state.menu = ''
    render()
  }
})

function mergeDetails(event) {
  if (!state.snapshot?.project || event.projectPath !== state.snapshot.project.path || event.requestToken !== state.requestToken) return
  state.snapshot.details = { ...state.snapshot.details, ...event.details }; render()
}
function mergeTemplates(event) {
  if (!state.snapshot?.project || event.projectPath !== state.snapshot.project.path || event.requestToken !== state.requestToken) return
  state.snapshot.templateDetails = { ...state.snapshot.templateDetails, ...event.templateDetails }; render()
}
orca.plugin.on('hub.envChanged', value => { state.cli = value; render() })
orca.plugin.on('hub.detailsUpdated', mergeDetails)
orca.plugin.on('hub.buildTemplatesUpdated', mergeTemplates)
orca.plugin.on('hub.projectsChanged', () => { void loadProjects() })
orca.plugin.on('hub.workspaceChanged', event => {
  // Intentionally no CLI calls and no file writes: only update in-memory workspace identity,
  // persist the old workspace UI, restore the new workspace UI, then use the existing pure-read loader.
  persistUi()
  state.workspace = event
  if (state.selected === AUTO) {
    state.snapshot = null
    restoreUi()
    window.clearTimeout(state.workspaceTimer)
    state.workspaceTimer = window.setTimeout(() => void loadProject(false), 90)
  } else render()
})

void loadProjects()

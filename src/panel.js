// CCloud Hub HTML Webview. All CCloud operations stay in the existing trusted worker RPC layer.
const AUTO = '__auto__'
const STORE_KEY = 'ccloud-hub:webview:v4'
const CCLOUD_CLI_NPM_CMD = 'npm install -g @cvte/ccloud-cli@latest --@cvte:registry=https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/'
const CCLOUD_CLI_PNPM_CMD = 'pnpm add -g @cvte/ccloud-cli@latest --@cvte:registry=https://artifactory.gz.cvte.cn/artifactory/api/npm/npm-local/'
const CCLOUD_CLI_LOGIN_CMD = 'ccloud-cli auth login'
const BUILTIN_INTERNAL_HOSTS = new Set(['ccloud.gz.cvte.cn', 'ccloud.cvte.com'])
const app = document.getElementById('app')
const state = {
  loading: true, refreshing: false, projects: [], selected: AUTO, snapshot: null, cli: null,
  tab: 'services', env: 'all', search: '', expanded: null, activeEnv: {}, menu: '', drawer: null, modal: null,
  runtime: new Map(), runtimeLoading: new Set(), routes: new Map(), debug: new Map(), tasks: new Map(), buildLogs: new Map(), buildLogPending: new Set(), buildLogOpen: new Set(), buildPolling: new Set(), requestToken: '',
  checkedEnv: '', envChecking: false, initializingConfig: false, initMessage: '',
  searchedTemplates: {}, templateSearchKeyword: '', templateSearching: false, templateSearchError: '', remoteSearchOpen: false,
  focusTask: null,
  workspace: { workspaceId: null, branch: null, displayName: null }, error: '', settings: {}
}
// Ephemeral timers / pollers are never persisted.
const timers = { build: new Map(), task: null, deploy: null, push: null, render: null }
const TOAST_TIMEOUT = 2600
const FOCUS_TASK_TTL = 5 * 60 * 1000
let toastTimer = 0
let toastViewKey = ''
let saveChain = Promise.resolve()
let typographySeq = 0
const CLI_STATES = ['missing', 'unauthenticated', 'error']

async function loadStore() {
  try {
    const value = await orca.storage?.get?.(STORE_KEY)
    if (value && typeof value === 'object' && !Array.isArray(value)) state.settings = value
  } catch { /* storage is optional */ }
}
function saveStore() {
  try {
    saveChain = saveChain
      .then(() => orca.storage?.set?.(STORE_KEY, jsonInput(state.settings)))
      .catch(() => { /* storage is optional */ })
  } catch { /* storage is optional */ }
}
function scopeKey() {
  return state.snapshot?.project?.path || state.workspace.workspaceId || state.selected || AUTO
}
function scoped() {
  const key = scopeKey()
  return state.settings[key] || (state.settings[key] = {})
}
function persistSelection() {
  if (state.selected === AUTO) delete state.settings.__selected
  else state.settings.__selected = state.selected
  saveStore()
}
function persistUi() {
  Object.assign(scoped(), { tab: state.tab, env: state.env, expanded: state.expanded ?? '', search: state.search, activeEnv: state.activeEnv })
  if (state.selected === AUTO) delete state.settings.__selected
  else state.settings.__selected = state.selected
  saveStore()
}
async function syncTypography() {
  const rootStyle = document.documentElement.style
  const host = orca.host
  if (!host?.has?.('editor.readTypography')) return
  const seq = ++typographySeq
  try {
    const t = await host.call('editor.readTypography')
    if (seq !== typographySeq || !t) return
    if (typeof t.fontSize === 'number' && Number.isFinite(t.fontSize) && t.fontSize > 0) {
      const scale = Math.max(0.8, Math.min(1.5, t.fontSize / 13))
      rootStyle.setProperty('--hub-font-scale', String(Number(scale.toFixed(3))))
    }
    if (t.cssFontFamily) rootStyle.setProperty('--hub-mono', t.cssFontFamily)
    else rootStyle.removeProperty('--hub-mono')
  } catch { /* typography API unavailable in this frame */ }
}
function restoreUi() {
  const saved = scoped()
  state.tab = saved.tab === 'builds' ? 'builds' : 'services'
  state.env = ['all', 'test', 'prod'].includes(saved.env) ? saved.env : 'all'
  state.search = typeof saved.search === 'string' ? saved.search : ''
  state.expanded = typeof saved.expanded === 'string' ? saved.expanded : null
  state.activeEnv = saved.activeEnv && typeof saved.activeEnv === 'object' ? saved.activeEnv : {}
}
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}
function attr(value) { return esc(value) }
function stripAnsi(value) {
  return String(value ?? '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
}
const ICONS = {
  gitlab: '<path d="m22 13.3-3.3-10a.45.45 0 0 0-.9 0L15.6 10H8.4L6.2 3.3a.45.45 0 0 0-.9 0L2 13.3a.9.9 0 0 0 .3 1L12 21.7l9.7-7.4a.9.9 0 0 0 .3-1Z"/><path d="m8.4 10 3.6 11.7L15.6 10Z"/>',
  refresh: '<path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M6.1 8a7 7 0 0 1 11.5-2.6L20 8M4 16l2.4 2.6A7 7 0 0 0 17.9 16"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  copy: '<rect width="12" height="12" x="9" y="9" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'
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
const TOOLTIP_SELECTOR = [
  '.project-select', '.strip-branch', '.strip-copy', '.service-name', '.service-title-button',
  '.env-meta span', '.env-tab', '.app-label', '.meta', '.meta.mono', '.db-copy strong', '.db-copy code',
  '.drawer-title small', '.copy-row code', '.copy-row strong', '.kv > span', '.kv b.value', '.value.mono',
  '.build-card h3', '.build-tpl-open', '.build-task-text', '.copy-full', '.build-template-name', '.build-target',
  '.image-full', '.image-digest', '.image-ref strong', '.version-line span', '.pod-head strong',
  '.version-head strong', '.execution-head strong', '.version-meta.mono', '.state-badge', '.apollo-chip',
  '.field select', '[data-full-text]'
].join(', ')
const MONO_TOOLTIP_SELECTOR = '.strip-branch, .db-copy code, .copy-row code, .copy-row strong, .kv b.value.mono, .value.mono, .image-full, .image-digest, .image-ref strong, .meta.mono, .version-meta.mono, .build-task-text, .build-template-name, .build-target, .pod-head strong, .version-line span'
const BREAK_ALL_TOOLTIP_SELECTOR = '.image-full, .image-digest, .copy-row code, .copy-row strong, .db-copy code, .kv b.value, .value.mono, .image-ref strong, .build-target'
let tooltipEl = null
let tooltipTarget = null
let tooltipTimer = 0
function normalizeTooltipText(value) { return String(value ?? '').replace(/\s+/g, ' ').trim() }
function ensureTooltipEl() {
  if (tooltipEl?.isConnected) return tooltipEl
  tooltipEl = document.getElementById('hub-tooltip')
  if (!tooltipEl) {
    tooltipEl = document.createElement('div')
    tooltipEl.id = 'hub-tooltip'
    tooltipEl.className = 'hub-tooltip'
    tooltipEl.setAttribute('role', 'tooltip')
    tooltipEl.setAttribute('aria-hidden', 'true')
    document.body.appendChild(tooltipEl)
  }
  return tooltipEl
}
function applyTooltips() {
  app.querySelectorAll(TOOLTIP_SELECTOR).forEach(el => {
    const title = el.getAttribute('title')
    if (title !== null) {
      if (!el.hasAttribute('data-full-text')) el.setAttribute('data-full-text', title)
      el.removeAttribute('title')
    }
    if (el.tagName === 'SELECT') {
      const selected = normalizeTooltipText(el.selectedOptions?.[0]?.textContent || '')
      if (selected) el.setAttribute('data-full-text', selected)
      return
    }
    if (!el.hasAttribute('data-full-text')) {
      const text = normalizeTooltipText(el.textContent || '')
      if (text) el.setAttribute('data-full-text', text)
    }
  })
}
function tooltipDisplayedText(el) {
  if (el.tagName === 'SELECT') return normalizeTooltipText(el.selectedOptions?.[0]?.textContent || '')
  return normalizeTooltipText(el.textContent || '')
}
function tooltipTargetFrom(node) {
  if (!(node instanceof Element) || !app.contains(node)) return null
  const direct = node.closest(TOOLTIP_SELECTOR)
  if (direct) return direct
  const wrapper = node.closest('.collapsed-service, .build-task-button')
  if (wrapper) return wrapper.querySelector('.service-name, .build-task-text')
  return null
}
function tooltipContentFor(el) {
  if (!el || !el.isConnected) return ''
  const explicit = el.getAttribute('data-full-text')
  const text = tooltipDisplayedText(el)
  const full = explicit !== null ? normalizeTooltipText(explicit) : text
  if (!full) return ''
  if (explicit !== null && full !== text) return full
  return el.scrollWidth > el.clientWidth + 1 ? full : ''
}
function positionTooltip(el) {
  const tip = ensureTooltipEl()
  const margin = 10
  const gap = 6
  const rect = el.getBoundingClientRect()
  const tipRect = tip.getBoundingClientRect()
  let left = rect.left + (rect.width - tipRect.width) / 2
  if (left + tipRect.width > window.innerWidth - margin) left = window.innerWidth - margin - tipRect.width
  if (left < margin) left = margin
  let top = rect.bottom + gap
  if (top + tipRect.height > window.innerHeight - margin) {
    const above = rect.top - gap - tipRect.height
    top = above >= margin ? above : Math.max(margin, Math.min(top, window.innerHeight - margin - tipRect.height))
  }
  if (top < margin) top = margin
  tip.style.left = `${Math.round(left)}px`
  tip.style.top = `${Math.round(top)}px`
}
function hideTooltip() {
  clearTimeout(tooltipTimer)
  tooltipTimer = 0
  tooltipTarget = null
  if (tooltipEl) {
    tooltipEl.classList.remove('is-visible')
    tooltipEl.setAttribute('aria-hidden', 'true')
  }
}
function showTooltipFor(el) {
  const full = tooltipContentFor(el)
  if (!full) { hideTooltip(); return }
  const tip = ensureTooltipEl()
  tooltipTarget = el
  const mono = el.matches(MONO_TOOLTIP_SELECTOR) || (!/\s/.test(full) && full.length > 24)
  const breakAll = el.matches(BREAK_ALL_TOOLTIP_SELECTOR) || (!/\s/.test(full) && full.length > 24)
  tip.textContent = full
  tip.classList.toggle('is-mono', Boolean(mono))
  tip.classList.toggle('is-break-all', Boolean(breakAll))
  tip.classList.remove('is-visible')
  tip.setAttribute('aria-hidden', 'true')
  positionTooltip(el)
  tip.classList.add('is-visible')
  tip.setAttribute('aria-hidden', 'false')
}
function scheduleTooltip(el, delay = 180) {
  clearTimeout(tooltipTimer)
  tooltipTimer = 0
  if (!el || !el.isConnected) { hideTooltip(); return }
  if (!tooltipContentFor(el)) {
    if (tooltipTarget === el) hideTooltip()
    return
  }
  if (tooltipTarget === el && tooltipEl?.classList.contains('is-visible')) return
  tooltipTimer = window.setTimeout(() => {
    tooltipTimer = 0
    showTooltipFor(el)
  }, delay)
}
const COMMON_TRUNK_BRANCHES = ['main', 'master', 'develop', 'dev', 'fat', 'test', 'release']
const MAX_BUILD_BRANCHES = 500
let buildModalSeq = 0
function mergeBuildBranches({ defaultBranches = [], headBranches = [], latestBranches = [], extraBranches = [], limit = MAX_BUILD_BRANCHES } = {}) {
  const normalize = list => (list || []).map(value => String(value || '').trim()).filter(Boolean)
  const defaults = normalize(defaultBranches)
  const heads = normalize(headBranches)
  const latests = normalize(latestBranches)
  const extras = normalize(extraBranches)
  const pool = new Set([...defaults, ...heads, ...latests, ...extras])
  const ordered = []
  const seen = new Set()
  const add = name => {
    if (!name || seen.has(name) || ordered.length >= limit) return
    seen.add(name)
    ordered.push(name)
  }
  for (const name of defaults) add(name)
  for (const name of heads) add(name)
  for (const name of latests) add(name)
  for (const name of COMMON_TRUNK_BRANCHES) if (pool.has(name)) add(name)
  const rest = [...pool].filter(name => !seen.has(name)).sort((a, b) => a.localeCompare(b))
  for (const name of rest) add(name)
  return ordered
}
function branchMenuInnerHtml(branches) {
  const list = branches || []
  if (!list.length) return '<div class="combo-empty">暂无已知分支，可直接输入</div>'
  return list.map(branch => `<button type="button" class="combo-option" role="option" data-branch-option="${attr(branch)}" title="${attr(branch)}">${esc(branch)}</button>`).join('')
    + '<div class="combo-empty" hidden>无匹配分支，可直接输入</div>'
}
function syncBranchMenu(input, open) {
  const menu = input?.closest('.combo-wrap')?.querySelector('.combo-menu')
  if (!menu) return
  if (!open) { menu.hidden = true; input.setAttribute('aria-expanded', 'false'); return }
  const query = String(input.value || '').trim().toLowerCase()
  const tokens = query ? query.split(/\s+/).filter(Boolean) : []
  let visible = 0
  menu.querySelectorAll('.combo-option').forEach(option => {
    const branch = option.dataset.branchOption || ''
    const lower = branch.toLowerCase()
    const match = !tokens.length || tokens.every(token => lower.includes(token))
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
function isSafeExternalUrl(url) {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password
  } catch { return false }
}
function openExternal(url) {
  if (!url) return
  if (!isSafeExternalUrl(url)) { toast('已拦截不安全的外部链接'); return }
  if (!orca.shell) { toast('当前宿主不支持打开外部链接'); return }
  orca.shell.openExternal(url).catch(error => toast(error?.message || '无法打开链接'))
}
async function copy(text) {
  if (!text) return
  try {
    const result = await request('hub.copyText', { text })
    if (!result?.ok) throw new Error(result?.error || '复制失败')
    toast('已复制到剪贴板')
  } catch (error) { toast(error?.message || '复制失败') }
}
function currentViewKey() { return `${scopeKey()}|${state.tab}` }
function hideToast() {
  clearTimeout(toastTimer)
  toastTimer = 0
  toastViewKey = ''
  const host = document.getElementById('toast')
  if (host) { host.classList.remove('show'); host.classList.remove('above-drawer') }
}
function toast(message, ms = TOAST_TIMEOUT) {
  const host = document.getElementById('toast')
  if (!host) return
  toastViewKey = currentViewKey()
  host.textContent = message
  host.classList.toggle('above-drawer', Boolean(state.drawer || state.modal))
  host.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toastTimer = 0
    toastViewKey = ''
    host.classList.remove('show')
  }, ms)
}
function detailFor(item) { return state.snapshot?.details?.[appKey(item)] || null }
function isPro(item) { return envTone(item) === 'pro' }
function isInternalCloudApp(item) {
  if (!item || isPro(item)) return false
  if (item.appUrl) {
    try { return BUILTIN_INTERNAL_HOSTS.has(new URL(item.appUrl).hostname.toLowerCase()) } catch { /* fall through */ }
  }
  return item.clusterId === 50
}
function databaseTarget(db) {
  if (!db) return ''
  const host = String(db.host || '').trim()
  const port = Number.isInteger(Number(db.port)) && Number(db.port) > 0 ? Number(db.port) : null
  const endpoint = host ? (port ? `${host}:${port}` : host) : ''
  const identity = String(db.identity || '').trim()
  if (db.engine === 'Redis') return endpoint || identity
  if (endpoint && identity) return `${endpoint}/${identity}`
  return endpoint || identity
}
function isDbChangeEligible(db) {
  return Boolean(db && ['MySQL', 'Oceanbase', 'PolarDB'].includes(db.engine) && Number.isInteger(db.clusterId) && db.clusterId > 0 && Number.isInteger(db.resourceId) && db.resourceId > 0)
}
function containsCreateIndex(sql) { return /\bcreate\s+(?:unique\s+)?index\b/i.test(String(sql || '')) }
function databasesFor(item) {
  const detail = detailFor(item)
  return detail?.databases?.length ? detail.databases : item?.databases || []
}
function preferredDatabase(item) {
  const rows = databasesFor(item)
  return rows.find(db => db.engine !== 'Redis') || rows[0] || null
}
function buildErrorText(result) {
  const message = String(result?.message || result?.error || '操作失败')
  if (result?.authRequired || /AUTH_REQUIRED/.test(message)) return `${message}（ccloud-cli 未登录或会话已过期，请在终端执行：${CCLOUD_CLI_LOGIN_CMD}）`
  if (result?.errorCode === '155003') return `${message}（错误码 155003：构建触发参数或分支异常，请核对分支与模板配置）`
  if (result?.errorCode === '155004') return `${message}（错误码 155004：模板配置或触发权限异常，请到鲸云核对模板）`
  return message
}
function filteredApps() {
  const q = state.search.trim().toLowerCase()
  return (state.snapshot?.apps || []).filter(item => {
    if (state.env === 'prod' && !isPro(item)) return false
    if (state.env === 'test' && isPro(item)) return false
    return !q || [item.appName, item.displayName, item.envName, item.clusterName, item.teamName].some(x => String(x || '').toLowerCase().includes(q))
  })
}
function ensureExpanded() {
  if (state.expanded !== null) return
  const groups = groupServices(filteredApps())
  state.expanded = groups.length ? groups[0][0] : ''
}
function runningBuildCount() {
  const seen = new Set()
  const add = task => { if (task && task.taskId && !task.terminal) seen.add(task.taskId) }
  for (const task of state.tasks.values()) add(task)
  for (const template of state.snapshot?.buildTemplates || []) {
    const detail = state.snapshot?.templateDetails?.[String(template.templateId)]
    add(detail?.latestBuild)
    add(state.snapshot?.localLatestBuilds?.[String(template.templateId)])
  }
  return seen.size
}
function regionOf(el) {
  if (!el?.closest) return null
  if (el.closest('#hub-header')) return 'header'
  if (el.closest('#panel-content')) return 'content'
  if (el.closest('#hub-drawer-root')) return 'drawer'
  if (el.closest('#hub-modal-root')) return 'modal'
  return null
}
function focusDescriptor(el) {
  if (!el || !(el instanceof HTMLElement) || el === document.body) return null
  const region = regionOf(el)
  const base = { region, start: el.selectionStart, end: el.selectionEnd }
  if (el.id) return { ...base, id: el.id }
  const form = el.closest('[data-form]')
  if (form && el.name) return { ...base, form: form.dataset.form, formKey: form.dataset.key || '', formIndex: form.dataset.index || '', name: el.name }
  if (el.dataset?.focusKey) return { ...base, focusKey: el.dataset.focusKey }
  if (el.dataset?.tab) return { ...base, selector: `[data-tab="${CSS.escape(el.dataset.tab)}"]` }
  if (el.dataset?.env) return { ...base, selector: `[data-env="${CSS.escape(el.dataset.env)}"]` }
  if (el.dataset?.service) return { ...base, selector: `[data-service="${CSS.escape(el.dataset.service)}"]` }
  if (el.dataset?.activeEnv) return { ...base, selector: `[data-active-env="${CSS.escape(el.dataset.activeEnv)}"]` }
  if (el.dataset?.drawer) {
    const key = el.dataset.key || ''
    return { ...base, selector: key ? `[data-drawer="${CSS.escape(el.dataset.drawer)}"][data-key="${CSS.escape(key)}"]` : `[data-drawer="${CSS.escape(el.dataset.drawer)}"]`, preferRegion: region === 'drawer' || region === 'modal' ? region : 'content' }
  }
  if (el.dataset?.reloadDrawer) return { ...base, selector: `[data-reload-drawer="${CSS.escape(el.dataset.reloadDrawer)}"]` }
  if (el.dataset?.action) return { ...base, selector: `[data-action="${CSS.escape(el.dataset.action)}"]` }
  if (el.dataset?.dbAudit !== undefined) return { ...base, selector: '[data-db-audit]' }
  if (el.dataset?.confirm !== undefined) return { ...base, selector: '[data-confirm]' }
  if (el.dataset?.close) return { ...base, selector: `[data-close="${CSS.escape(el.dataset.close)}"]` }
  if (el.dataset?.menu) return { ...base, selector: `[data-menu="${CSS.escape(el.dataset.menu)}"]` }
  if (el.dataset?.copy !== undefined) {
    const selector = `[data-copy="${CSS.escape(el.dataset.copy)}"]`
    if (document.querySelectorAll(selector).length === 1) return { ...base, selector }
  }
  return null
}
function focusableIn(root) {
  if (!root) return []
  return [...root.querySelectorAll('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
    .filter(el => el.offsetParent !== null || el === document.activeElement)
}
function captureRenderState() {
  const content = document.querySelector('#panel-content')
  const drawer = app.querySelector('.drawer')
  const modal = app.querySelector('.modal')
  const drafts = []
  app.querySelectorAll('[data-form]').forEach(form => {
    const values = {}
    form.querySelectorAll('input, textarea, select').forEach(field => {
      if (!field.name || field.type === 'file') return
      values[field.name] = field.type === 'checkbox' ? field.checked : field.value
    })
    drafts.push({
      region: regionOf(form),
      formType: form.dataset.form,
      formKey: form.dataset.key || '',
      formIndex: form.dataset.index || '',
      values
    })
  })
  return {
    contentTop: content?.scrollTop || 0,
    drawerTop: drawer?.scrollTop || 0,
    modalTop: modal?.scrollTop || 0,
    activeRegion: regionOf(document.activeElement),
    focus: focusDescriptor(document.activeElement),
    branchMenuOpen: Boolean(document.querySelector('#build-branch-list:not([hidden])')),
    drafts
  }
}
function resolveFocus(descriptor) {
  if (!descriptor) return null
  const roots = {
    header: document.querySelector('#hub-header'),
    content: document.querySelector('#panel-content'),
    drawer: document.querySelector('#hub-drawer-root'),
    modal: document.querySelector('#hub-modal-root')
  }
  const order = []
  if (descriptor.region) order.push(descriptor.region)
  if (descriptor.preferRegion && !order.includes(descriptor.preferRegion)) order.push(descriptor.preferRegion)
  for (const name of ['content', 'modal', 'drawer', 'header']) if (!order.includes(name)) order.push(name)
  for (const name of order) {
    const root = roots[name]
    if (!root) continue
    let el = null
    if (descriptor.id) el = root.querySelector(`#${CSS.escape(descriptor.id)}`)
    else if (descriptor.form) {
      const form = [...root.querySelectorAll('[data-form]')].find(node => node.dataset.form === descriptor.form && (!descriptor.formKey || (node.dataset.key || '') === descriptor.formKey) && (!descriptor.formIndex || (node.dataset.index || '') === descriptor.formIndex))
      el = form?.querySelector(`[name="${CSS.escape(descriptor.name)}"]`) || null
    } else if (descriptor.focusKey) el = root.querySelector(`[data-focus-key="${CSS.escape(descriptor.focusKey)}"]`)
    else if (descriptor.selector) {
      try { el = root.querySelector(descriptor.selector) } catch { el = null }
    }
    if (el) return el
  }
  return null
}
function focusWithSelection(el, descriptor) {
  if (!el || typeof el.focus !== 'function' || el.disabled) return false
  el.focus({ preventScroll: true })
  if (descriptor && typeof el.setSelectionRange === 'function' && descriptor.start !== null && descriptor.start !== undefined) {
    const len = String(el.value ?? '').length
    try { el.setSelectionRange(Math.min(descriptor.start, len), Math.min(descriptor.end ?? descriptor.start, len)) } catch { /* unsupported input type */ }
  }
  return true
}
function restoreRenderState(saved, changedRegions) {
  if (!saved) return
  for (const draft of saved.drafts || []) {
    if (!changedRegions.has(draft.region)) continue
    const form = [...app.querySelectorAll('[data-form]')].find(el => regionOf(el) === draft.region && el.dataset.form === draft.formType && (el.dataset.key || '') === draft.formKey && (el.dataset.index || '') === draft.formIndex)
    if (!form) continue
    form.querySelectorAll('input, textarea, select').forEach(field => {
      if (!field.name || !(field.name in draft.values)) return
      if (field.type === 'checkbox') field.checked = draft.values[field.name]
      else field.value = draft.values[field.name]
    })
  }
  const content = document.querySelector('#panel-content')
  if (content && changedRegions.has('content')) content.scrollTop = saved.contentTop
  const drawer = app.querySelector('.drawer')
  if (drawer && changedRegions.has('drawer')) drawer.scrollTop = saved.drawerTop
  const modal = app.querySelector('.modal')
  if (modal && changedRegions.has('modal')) {
    modal.scrollTop = saved.modalTop
    if (saved.branchMenuOpen) {
      const branchInput = modal.querySelector('.combo-wrap [name="buildBranch"]')
      if (branchInput) syncBranchMenu(branchInput, true)
    }
  }
  const focus = saved.focus
  if (!focus) return
  const focusRegion = focus.region || focus.preferRegion
  if (focusRegion && changedRegions.has(focusRegion)) focusWithSelection(resolveFocus(focus), focus)
}
function positionPopover() {
  app.querySelectorAll('.more-wrap .popover').forEach(menu => {
    menu.classList.remove('is-up')
    const rect = menu.getBoundingClientRect()
    if (rect.bottom > window.innerHeight - 8 && rect.top > rect.height + 8) menu.classList.add('is-up')
  })
}
const regionHtml = { header: null, content: null, drawer: null, modal: null }
const returnFocusStack = []
let dialogKey = ''
function ensureShell() {
  if (app.querySelector('.app[data-shell]')) return
  app.innerHTML = `<div class="app" data-shell><header class="sticky" id="hub-header"></header><section class="content" id="panel-content" role="tabpanel"></section><div id="hub-drawer-root"></div><div id="hub-modal-root"></div></div>`
  regionHtml.header = null; regionHtml.content = null; regionHtml.drawer = null; regionHtml.modal = null
}
function headerHtml() {
  const snapshot = state.snapshot
  const projectOptions = [`<option value="${AUTO}"${state.selected === AUTO ? ' selected' : ''}>自动跟随当前工作区</option>`]
    .concat(state.projects.map(p => `<option value="${attr(p.path)}"${state.selected === p.path ? ' selected' : ''}>${esc(p.name)}</option>`)).join('')
  const activeProjectLabel = state.selected === AUTO ? '自动跟随当前工作区' : (state.projects.find(p => p.path === state.selected)?.name || String(state.selected))
  const serviceCount = groupServices(state.snapshot?.apps || []).length
  const buildCount = state.snapshot?.buildTemplates?.length || 0
  const runningCount = runningBuildCount()
  const gitUrl = snapshot?.git?.webUrl || ''
  const branch = snapshot?.focusedBranch || snapshot?.git?.branch || ''
  const repoPath = snapshot?.git ? [snapshot.git.host, snapshot.git.repoPath].filter(Boolean).join('/') : ''
  const sharedApollo = apolloLinks(snapshot?.apps || [])
  return `<div class="project-row">
      <label class="sr-only" for="project-select">项目</label>
      ${selectHtml(projectOptions, { id: 'project-select', className: 'project-select', ariaLabel: '选择项目', title: activeProjectLabel.replace(/"/g, '&quot;') })}
      <button class="icon-button" data-open="${attr(gitUrl)}" aria-label="打开 Git 仓库" title="Git 仓库"${gitUrl ? '' : ' disabled'}>${icon('gitlab')}</button>
      <button class="icon-button ${state.refreshing ? 'is-spinning' : ''}" data-action="refresh" aria-label="刷新当前项目" title="刷新" data-focus-key="refresh">${icon('refresh')}</button>
    </div>
    ${snapshot?.project ? `<div class="repo-strip">
      <span class="strip-branch" data-full-text="${attr(branch || '未识别当前分支')}">${branch ? `⎇ ${esc(branch)}` : '未识别当前分支'}</span>
      ${repoPath || gitUrl ? `<button class="icon-button strip-copy" data-copy="${attr(repoPath || gitUrl)}" data-full-text="复制仓库路径 ${attr(repoPath || gitUrl)}" aria-label="复制仓库路径">${icon('copy')}</button>` : ''}
      <span class="strip-links">
        <button class="strip-link" data-open="${attr(gitUrl)}" title="打开 GitLab 仓库主页"${gitUrl ? '' : ' disabled'}>主页</button>
        <button class="strip-link" data-open="${attr(snapshot.git?.mergeRequestsUrl || '')}" title="Merge Requests"${snapshot.git?.mergeRequestsUrl ? '' : ' disabled'}>MR</button>
        <button class="strip-link" data-open="${attr(snapshot.git?.pipelinesUrl || '')}" title="Pipelines"${snapshot.git?.pipelinesUrl ? '' : ' disabled'}>CI</button>
      </span>
      ${sharedApollo.map(row => `<button class="strip-link apollo-chip" data-open="${attr(row.url)}" data-full-text="Apollo · ${attr(row.label)}">Apollo · ${esc(row.label)}</button>`).join('')}
    </div>` : ''}
    <nav class="tabs" role="tablist" aria-label="CCloud Hub 功能">
      <button class="tab" role="tab" id="tab-services" aria-controls="panel-content" aria-selected="${state.tab === 'services'}" tabindex="${state.tab === 'services' ? '0' : '-1'}" data-tab="services">服务 · ${serviceCount}</button>
      <button class="tab" role="tab" id="tab-builds" aria-controls="panel-content" aria-selected="${state.tab === 'builds'}" tabindex="${state.tab === 'builds' ? '0' : '-1'}" data-tab="builds">${runningCount ? `<i class="tab-dot" title="${runningCount} 个构建进行中"></i>` : ''}构建 · ${buildCount}${runningCount ? ` · ${runningCount} 进行中` : ''}</button>
    </nav>`
}
function render() {
  hideTooltip()
  if (toastViewKey && toastViewKey !== currentViewKey()) hideToast()
  ensureExpanded()
  ensureShell()
  const saved = captureRenderState()
  const nextDialogKey = state.modal ? `modal:${state.modal.kind || 'confirm'}:${state.modal.title || ''}` : state.drawer ? `drawer:${state.drawer.type}:${state.drawer.key || ''}:${state.drawer.title || ''}` : ''
  const prevKind = dialogKey.startsWith('modal:') ? 'modal' : dialogKey.startsWith('drawer:') ? 'drawer' : ''
  const nextKind = state.modal ? 'modal' : state.drawer ? 'drawer' : ''
  const modalClosedToDrawer = prevKind === 'modal' && nextKind === 'drawer'
  const dialogOpened = Boolean(nextDialogKey && nextDialogKey !== dialogKey && !modalClosedToDrawer)
  const focusWasInDialog = Boolean(document.activeElement?.closest?.('.modal, .drawer'))
  if (dialogOpened) {
    if (!prevKind || (prevKind === 'drawer' && nextKind === 'modal')) returnFocusStack.push(saved.focus)
  }
  const closingLayer = (prevKind === 'modal' && nextKind !== 'modal') || (prevKind === 'drawer' && nextKind === '')
  dialogKey = nextDialogKey

  const header = headerHtml()
  const content = contentHtml()
  const drawer = drawerHtml()
  const modal = modalHtml()
  const changedRegions = new Set()
  const shell = app.querySelector('.app[data-shell]')
  const headerEl = shell.querySelector('#hub-header')
  const contentEl = shell.querySelector('#panel-content')
  const drawerRoot = shell.querySelector('#hub-drawer-root')
  const modalRoot = shell.querySelector('#hub-modal-root')
  shell.classList.toggle('has-drawer', Boolean(state.drawer))
  for (const [name, el, html] of [['header', headerEl, header], ['content', contentEl, content], ['drawer', drawerRoot, drawer], ['modal', modalRoot, modal]]) {
    if (html === null || regionHtml[name] === html) continue
    regionHtml[name] = html
    el.innerHTML = html
    changedRegions.add(name)
  }
  contentEl.setAttribute('aria-labelledby', `tab-${state.tab}`)
  const toastEl = document.getElementById('toast')
  if (toastEl?.classList.contains('show')) toastEl.classList.toggle('above-drawer', Boolean(state.drawer || state.modal))
  applyTooltips()
  restoreRenderState(saved, changedRegions)
  if (dialogOpened) {
    const dialog = app.querySelector('.modal') || app.querySelector('.drawer')
    const first = dialog?.querySelector('[data-autofocus]') || focusableIn(dialog).find(node => !node.closest('.drawer-head') && !node.classList.contains('icon-button'))
    if (first) first.focus({ preventScroll: true })
  } else if (closingLayer) {
    const target = returnFocusStack.pop()
    if (target) focusWithSelection(resolveFocus(target), target)
    if (state.modal && state.drawer) {
      const dialog = app.querySelector('.modal')
      const first = dialog?.querySelector('[data-autofocus]') || focusableIn(dialog).find(node => !node.closest('.drawer-head') && !node.classList.contains('icon-button'))
      if (first) first.focus({ preventScroll: true })
    }
  }
  positionPopover()
  if (state.tab === 'builds') { queueBuildLogPreviews(); ensureBuildPolling() }
  if (state.drawer?.type === 'task' && state.drawer.data?.task && !state.drawer.data.task.terminal) scheduleTaskPoll(state.drawer.data.task.taskId)
}
function noticesHtml() {
  const rows = []
  if (state.error) rows.push(`<div class="notice error"><b>⛔</b><div><strong>加载失败</strong><span>${esc(state.error)}</span></div></div>`)
  const cli = state.cli
  if (cli && CLI_STATES.includes(cli.state)) {
    const missing = cli.state === 'missing'
    rows.push(`<div class="notice ${cli.state === 'error' ? 'error' : ''}"><b>⚠</b><div><strong>${missing ? '未检测到 ccloud-cli' : cli.state === 'unauthenticated' ? 'ccloud-cli 未登录或会话已过期（[AUTH_REQUIRED]）' : 'ccloud-cli 检测异常'}</strong>
      <span>${esc(cli.message || (missing ? '请先全局安装 ccloud-cli，然后重新检测环境。' : `请在终端执行登录命令：${CCLOUD_CLI_LOGIN_CMD}`))}</span>
      ${missing ? `<code>${esc(CCLOUD_CLI_NPM_CMD)}</code><code>${esc(CCLOUD_CLI_PNPM_CMD)}</code>` : `<code>${esc(CCLOUD_CLI_LOGIN_CMD)}</code>`}
      <div class="notice-actions">
        ${missing ? `<button class="button" data-copy="${attr(CCLOUD_CLI_NPM_CMD)}">复制 npm 命令</button><button class="button" data-copy="${attr(CCLOUD_CLI_PNPM_CMD)}">复制 pnpm 命令</button>` : `<button class="button" data-copy="${attr(CCLOUD_CLI_LOGIN_CMD)}">复制登录命令</button>`}
        <button class="button" data-action="env-recheck"${state.envChecking ? ' disabled' : ''}>${state.envChecking ? '检测中…' : '重新检测环境'}</button>
      </div></div></div>`)
  }
  const snap = state.snapshot
  if (snap && snap.project && snap.ccloudStatus && snap.ccloudStatus !== 'ok') {
    const missing = snap.ccloudStatus === 'missing'
    const empty = snap.ccloudStatus === 'empty'
    const cliReady = !cli || cli.state === 'ready' || !CLI_STATES.includes(cli.state)
    const git = snap.git
    const configNoticeText = missing
      ? '切工作区不会自动写入 .ccloud.yml。你可以核对 SSH remote 后手动点击下方按钮初始化。'
      : empty
        ? '.ccloud.yml 已存在，但文件中暂无关联应用与构建模板。请核对文件内容后点击“重新读取”，或通过 ccloud-cli 补充配置。'
        : ''
    rows.push(`<div class="notice"><b>⚠</b><div><strong>${missing ? '当前项目缺少 .ccloud.yml' : empty ? '.ccloud.yml 中暂无关联应用与构建模板' : '.ccloud.yml 读取异常'}</strong>
      <span>${snap.ccloudStatus === 'error' ? esc(snap.ccloudError || '请检查 .ccloud.yml 文件格式') : configNoticeText}</span>
      ${git && !git.hasStandardScpSshRemote ? `<span>ccloud-cli config init 需要标准 SCP 风格 SSH remote（git@gitlab.gz.cvte.cn:&lt;path&gt;.git），当前仓库尚未配置。</span>${git.suggestedSshRemoteCommand ? `<code>${esc(git.suggestedSshRemoteCommand)}</code>` : `<span>请在仓库内配置标准 SSH remote 后再执行初始化。</span>`}` : ''}
      <div class="notice-actions">
        ${git && !git.hasStandardScpSshRemote && git.suggestedSshRemoteCommand ? `<button class="button" data-copy="${attr(git.suggestedSshRemoteCommand)}">复制添加 remote 命令</button>` : ''}
        ${!empty ? `<button class="button primary" data-action="init-config"${state.initializingConfig || !cliReady ? ' disabled' : ''} title="${cliReady ? '在当前仓库执行 ccloud-cli config init' : '请先安装并登录 ccloud-cli'}">${state.initializingConfig ? '正在初始化…' : '初始化 .ccloud.yml'}</button>` : ''}
        <button class="button" data-action="refresh">重新读取</button>
      </div></div></div>`)
  }
  return rows.join('')
}
function contentHtml() {
  if (state.loading) return `<div class="skeleton" aria-label="正在加载"><i></i><i></i><i></i></div>`
  const notices = noticesHtml()
  if (!state.snapshot) return `${notices}<div class="empty">未找到可显示的项目。<br>切换 Orca 工作区或手动选择项目后重试。</div>`
  if (state.tab === 'builds') return notices + buildsHtml()
  const groups = groupServices(filteredApps())
  const toolbar = `<div class="toolbar">
    <label class="sr-only" for="search">搜索服务、环境、集群</label>
    <input id="search" class="search" type="search" placeholder="搜索服务、环境、集群…" value="${attr(state.search)}" autocomplete="off">
    <div class="filter" role="group" aria-label="环境筛选">
      ${[['all', '全部'], ['test', '测试'], ['prod', '正式']].map(([value, label]) => `<button class="chip" data-env="${value}" aria-pressed="${state.env === value}">${label}</button>`).join('')}
    </div>
  </div>`
  if (!groups.length) return notices + toolbar + `<div class="empty">没有匹配的服务或环境。</div>`
  const cards = groups.map(([name, items]) => {
    const open = name === state.expanded
    if (open) return `<article class="service expanded"><div class="service-body">${serviceDetailHtml(name, items)}</div></article>`
    const health = groupHealth(items)
    const tones = [...new Set(items.map(envTone))]
    return `<article class="service collapsed"><button class="collapsed-service" data-service="${attr(name)}" aria-expanded="false"><i class="${health.dot}"></i><span class="service-name" data-full-text="${attr(name)}">${esc(name)}</span><span class="collapsed-right">${health.abnormal ? `<span class="collapsed-abnormal">⚠ ${health.abnormal} 异常</span>` : ''}<span class="env-dots" aria-label="环境">${tones.map(tone => `<i class="env-dot env-${tone}" title="${tone === 'dev' ? 'DEV' : tone === 'fat' ? 'FAT' : 'PRO'}"></i>`).join('')}</span><span class="count">${items.length} 环境 ›</span></span></button></article>`
  }).join('')
  return notices + toolbar + cards
}
function groupHealth(items) {
  let bad = 0, warn = 0, ok = 0, loaded = 0
  for (const item of items) {
    const entry = state.runtime.get(appKey(item))
    const runtime = entry?.runtime
    if (entry) loaded += 1
    if (entry && entry.ok === false) { bad += 1; continue }
    if (runtime?.error) { bad += 1; continue }
    if (!runtime) continue
    const primary = runtime.primaryVersion
    if ((runtime.unreadyPods || 0) > 0 || (primary && primary.readyReplicaNum < primary.replicaNum)) bad += 1
    else if ((runtime.totalRestarts || 0) > 0 || (runtime.pods || []).some(pod => !pod.ready)) warn += 1
    else ok += 1
  }
  if (bad) return { dot: 'dot-bad', abnormal: bad }
  if (warn) return { dot: 'dot-warn', abnormal: warn }
  if (ok) return { dot: '', abnormal: 0 }
  return { dot: 'dot-idle', abnormal: 0 }
}
function apolloLinks(items) {
  const seen = new Set()
  const rows = []
  for (const item of items) {
    const detail = detailFor(item)
    if (!detail?.apolloUrl || !detail.apolloAppId) continue
    const scope = String(detail.apolloAppId)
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
function formatBaseEnvLabel(item) {
  const isGenericPro = isPro(item) && /^(pro|prod|production|正式|生产)$/i.test(String(item.displayName || item.envName || 'PRO').trim())
  return isGenericPro ? 'PRO' : envLabel(item)
}
function envTabLabels(items) {
  const counts = new Map()
  for (const item of items) {
    const label = formatBaseEnvLabel(item)
    counts.set(label, (counts.get(label) || 0) + 1)
  }
  const used = new Map()
  const labels = new Map()
  for (const item of items) {
    const base = formatBaseEnvLabel(item)
    let candidate = base
    if ((counts.get(base) || 0) > 1) {
      const detail = detailFor(item)
      const clusterTag = detail?.clusterName ?? item.clusterName ?? `C${item.clusterId}`
      candidate = `${base} · ${clusterTag}`
      if ((used.get(candidate) || 0) > 0) candidate = `${base} · #${String(item.appId || '').slice(0, 6)}`
    }
    used.set(candidate, (used.get(candidate) || 0) + 1)
    labels.set(appKey(item), candidate)
  }
  return labels
}
function serviceDetailHtml(service, items) {
  const item = selectedEnvironment(service, items)
  if (!item) return ''
  const key = appKey(item)
  const detail = detailFor(item)
  const entry = state.runtime.get(key)
  const runtime = entry?.runtime
  const loadingRuntime = state.runtimeLoading.has(key)
  const tone = envTone(item)
  const openMenu = state.menu === key
  const primary = runtime?.primaryVersion
  let healthText = '运行态', healthClass = 'is-idle'
  if (loadingRuntime && !entry) healthText = '加载中…'
  else if (entry?.ok === false) { healthText = '异常 · 重试'; healthClass = 'is-unhealthy' }
  else if (runtime?.error) { healthText = '异常 · 重试'; healthClass = 'is-unhealthy' }
  else if (primary) {
    const unready = primary.readyReplicaNum < primary.replicaNum || (runtime.unreadyPods || 0) > 0
    healthText = `${primary.readyReplicaNum}/${primary.replicaNum}`
    healthClass = unready ? 'is-unhealthy' : (runtime.totalRestarts || 0) > 0 ? 'is-warn' : ''
    if (unready) healthText += ' 未就绪'
    else if ((runtime.totalRestarts || 0) > 0) healthText += ` · ${runtime.totalRestarts} 重启`
  } else if (runtime) healthText = '无主版本 · 重试'
  const shortHash = primary?.imageTag?.match(/[0-9a-f]{4,10}/i)?.[0] || ''
  const databases = databasesFor(item)
  const db = preferredDatabase(item)
  const target = databaseTarget(db)
  const labels = envTabLabels(items)
  const pro = isPro(item)
  const consoleClass = pro ? 'hero-button primary' : 'hero-button secondary'
  const envMetaText = [item.clusterName || `集群 ${item.clusterId}`, item.teamName, item.envName].filter(Boolean).join(' · ')
  return `<section class="env-card selected-${tone}" data-app-key="${attr(key)}">
    <div class="service-title-row"><button class="service-title-button" data-service="${attr(service)}" aria-expanded="true" aria-label="折叠 ${attr(service)}" data-full-text="${attr(service)}">${esc(service)}</button><button class="health-pill ${healthClass}" data-drawer="runtime" data-key="${attr(key)}" data-focus-key="health-${attr(key)}" title="查看容器状态监控"><i></i>${esc(healthText)}</button></div>
    <div class="env-tabs" role="group" aria-label="切换 ${attr(service)} 环境">${sortedEnvironments(items).map(envItem => {
      const envKey = appKey(envItem), envToneValue = envTone(envItem), active = envKey === key
      return `<button class="env-tab env-${envToneValue}" data-active-env="${attr(envKey)}" data-service-name="${attr(service)}" aria-pressed="${active}" data-full-text="${attr(labels.get(envKey))}">${esc(labels.get(envKey))}</button>`
    }).join('')}</div>
    <div class="selected-env-body">
      <div class="env-meta"><span data-full-text="${attr(envMetaText)}">${esc(envMetaText)}</span><code>${esc(shortHash)}</code></div>
      ${primary ? imageMetaHtml(primary) : runtime?.error ? `<div class="meta">运行态加载失败：${esc(runtime.error)}</div>` : ''}
      <div class="primary-actions">
        <button class="${consoleClass}" data-open="${attr(item.appUrl || '')}"${item.appUrl ? '' : ' disabled'}>控制台</button>
        <button class="hero-button deploy-button" data-drawer="deploy" data-key="${attr(key)}"${pro ? ' disabled title="PRO 环境禁止从 Hub 发布"' : ''}>${pro ? 'PRO 禁止发布' : '部署'}</button>
        <span class="more-wrap"><button class="menu-button icon-more" data-menu="${attr(key)}" aria-label="更多操作" aria-haspopup="menu" aria-expanded="${openMenu}" data-focus-key="menu-${attr(key)}">${icon('more')}</button>${openMenu ? moreMenuHtml(item, detail) : ''}</span>
      </div>
      ${db ? `<div class="db-summary"><div class="db-copy"><span><b class="db-kind">${esc(db.engine === 'Redis' ? 'CACHE' : 'SQL')}</b><strong data-full-text="${attr(db.identity)}">${esc(db.identity)}</strong></span><code data-full-text="${attr(target)}">${esc(target || '未提供地址')}</code></div>${target ? `<button class="copy-icon" data-copy="${attr(target)}" aria-label="复制完整数据库地址">${icon('copy')}</button>` : ''}<span class="actions" style="margin-top:0">${db.resourceId && db.engine !== 'Redis' ? `<button class="db-button" data-db-studio="${databases.indexOf(db)}" data-key="${attr(key)}">DB</button>` : ''}${databases.length > 1 ? `<button class="db-button" data-drawer="databases" data-key="${attr(key)}" title="查看全部 ${databases.length} 个数据库/缓存">全部 ${databases.length}</button>` : ''}</span></div>` : ''}
    </div>
  </section>`
}
function normalizeImageTag(tag) { return String(tag || '').trim().replace(/^:+/, '') }
function normalizeFullImageRef(ref) {
  const value = String(ref || '').trim().replace(/^:+/, '')
  return value.replace(/:{2,}([^/:]+)$/, ':$1')
}
function fullImageRefOf(image, fallbackName = '') {
  const raw = String(image?.fullImageRef || '').trim()
  if (raw) return normalizeFullImageRef(raw)
  const name = String(image?.imageName || fallbackName || '').trim()
  const tag = normalizeImageTag(image?.imageTag)
  return [name, tag].filter(Boolean).join(':')
}
function imageMetaHtml(version) {
  const full = fullImageRefOf(version)
  if (!full) return ''
  return `<div class="meta mono" data-full-text="${attr(full)}">镜像 ${esc(normalizeImageTag(version.imageTag) || full)}</div>`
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
function sessionBuiltTagForApp(item, runtime) {
  const candidates = []
  for (const task of state.tasks.values()) if (task?.image?.imageTag) candidates.push(task)
  for (const task of Object.values(state.snapshot?.localLatestBuilds || {})) if (task?.image?.imageTag) candidates.push(task)
  candidates.sort((a, b) => Number(b.triggerTime || 0) - Number(a.triggerTime || 0))
  const primaryImage = String(runtime?.primaryVersion?.imageName || '').toLowerCase()
  const direct = candidates.find(task => task.appId && task.appId === item.appId)
  if (direct) return direct
  if (primaryImage) {
    const byImage = candidates.find(task => String(task.image?.imageName || '').toLowerCase() === primaryImage)
    if (byImage) return byImage
  }
  const templates = state.snapshot?.buildTemplates || []
  for (const task of candidates) {
    const template = templates.find(row => row.templateId === task.templateId)
    const detail = task.templateId ? state.snapshot?.templateDetails?.[String(task.templateId)] : null
    if ((detail?.matchedAppId || template?.matchedAppId) === item.appId) return task
  }
  return candidates[0] || null
}
function deployImageChoices(runtime, primary, item) {
  const rows = [], seen = new Set()
  const add = (tag, extra = {}) => {
    const clean = normalizeImageTag(tag)
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    rows.push({ tag: clean, buildTime: null, ...extra })
  }
  const built = item ? sessionBuiltTagForApp(item, runtime) : null
  if (built?.image?.imageTag) add(built.image.imageTag, { current: false, built: true })
  for (const image of runtime?.images || []) {
    const clean = normalizeImageTag(image?.tag)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    rows.push({ tag: clean, buildTime: image.buildTime || null, current: clean === normalizeImageTag(primary?.imageTag) })
  }
  if (primary?.imageTag) add(primary.imageTag, { current: true })
  return rows
}
function deployTagOptionsHtml(tags, selectedTag) {
  return tags.map(row => `<option value="${attr(row.tag)}"${row.tag === selectedTag ? ' selected' : ''}>${row.built ? '★ 本次构建 · ' : ''}${esc(row.tag)}${row.current ? ' (当前运行)' : ''}${row.buildTime ? ` · ${new Date(row.buildTime).toLocaleString()}` : ''}</option>`).join('')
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
  const pro = isPro(item)
  const internal = isInternalCloudApp(item)
  const entry = []
  if (detail?.apolloUrl) entry.push(`<button role="menuitem" data-open="${attr(detail.apolloUrl)}">Apollo 配置</button>`)
  if (detail?.logSystemUrl) entry.push(`<button role="menuitem" data-open="${attr(detail.logSystemUrl)}">应用日志</button>`)
  entry.push(`<button role="menuitem" data-drawer="routes" data-key="${attr(key)}">域名与路由</button>`)
  const ops = []
  if (detail?.apmUrl) ops.push(`<button role="menuitem" data-open="${attr(detail.apmUrl)}">APM</button>`)
  if (detail?.nginxAccessLogUrl) ops.push(`<button role="menuitem" data-open="${attr(detail.nginxAccessLogUrl)}">Nginx 日志</button>`)
  ops.push(`<button role="menuitem" data-drawer="runtime" data-key="${attr(key)}">容器状态监控</button>`)
  const change = [
    `<button role="menuitem" data-drawer="versions" data-key="${attr(key)}">版本管理</button>`,
    `<button role="menuitem" data-drawer="canary" data-key="${attr(key)}">灰发${pro ? '（PRO 只读）' : ''}</button>`,
    `<button role="menuitem" data-drawer="debug" data-key="${attr(key)}"${pro || !internal ? ` disabled title="${pro ? 'PRO 环境禁止本地调试' : '仅内网 CCloud 非 PRO 环境支持本地调试'}"` : ''}>本地调试${pro ? '（PRO 禁止）' : !internal ? '（当前环境不支持）' : ''}</button>`,
    `<button role="menuitem" data-drawer="push" data-key="${attr(key)}"${pro ? ' disabled title="PRO 环境禁止从 Hub 推送镜像"' : ''}>推送镜像${pro ? '（PRO 禁止）' : ''}</button>`,
    `<button role="menuitem" data-drawer="databases" data-key="${attr(key)}">数据库与缓存</button>`
  ]
  const groups = [['入口', entry], ['运维', ops], ['变更', change]].filter(([, rows]) => rows.length)
  return `<div class="popover" role="menu" aria-label="更多操作">${groups.map(([title, rows], index) => `${index ? '<hr>' : ''}<div class="popover-group-title">${title}</div>${rows.join('')}`).join('')}</div>`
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
function shortTaskTag(tag) {
  const clean = normalizeImageTag(tag)
  if (!clean) return ''
  return clean.length <= 18 ? clean : `${clean.slice(0, 10)}…${clean.slice(-6)}`
}
function taskStatusMeta(task) {
  if (!task) return { tone: 'idle', glyph: '·', state: '暂无构建记录', tag: '', shortTag: '' }
  const phase = String(task.phase || '').toLowerCase()
  const desc = String(task.stateDesc || '')
  const failed = phase === 'failed' || /失败|异常|error|fail/i.test(desc)
  const running = !task.terminal
  const tone = failed ? 'failed' : running ? 'running' : phase === 'succeeded' || /成功|完成|success/i.test(desc) ? 'success' : 'done'
  const glyph = failed ? '✕' : running ? '●' : '✓'
  const state = desc || (running ? '构建中' : failed ? '失败' : '成功')
  const tag = normalizeImageTag(task.image?.imageTag || '')
  return { tone, glyph, state, tag, shortTag: tone === 'success' || tone === 'failed' ? shortTaskTag(tag) : '' }
}
function taskStatusLabel(task) {
  const meta = taskStatusMeta(task)
  if (!task) return meta.state
  return `${meta.glyph} #${task.taskId} ${meta.state}${meta.tag ? ` · ${meta.shortTag || meta.tag}` : ''}`
}
function isTaskFocused(task) {
  if (!task) return false
  if (!task.terminal) return true
  const focused = state.focusTask
  return Boolean(focused && String(focused.taskId) === String(task.taskId) && Date.now() - Number(focused.at || 0) < FOCUS_TASK_TTL)
}
function templateMeta(template, detail) {
  const artifactKind = detail?.artifactKind || template?.artifactKind
  const artifactLabel = detail?.artifactLabel || template?.artifactLabel || '产物'
  const artifactUrl = detail?.artifactUrl || template?.artifactUrl
  const artifactText = artifactKind === 'image' || /harbor/i.test(artifactLabel) ? 'Harbor' : artifactLabel
  const matchedAppId = detail?.matchedAppId || template?.matchedAppId
  const matchedApp = matchedAppId ? (state.snapshot?.apps || []).find(item => item.appId === matchedAppId) : null
  return {
    buildType: shortBuildType(detail?.buildName || template?.buildName, detail?.taskCode || template?.taskCode),
    targetName: detail?.matchedAppName || template?.matchedAppName || '独立模板',
    targetEnv: detail?.matchedAppEnvName || '',
    artifactKind,
    artifactLabel,
    artifactUrl,
    artifactText,
    buildHistoryUrl: template?.buildHistoryUrl || detail?.buildHistoryUrl,
    templateUrl: template?.templateUrl || detail?.templateUrl,
    matchedAppId,
    matchedApp,
    canPushTemplate: artifactKind === 'image' && matchedApp && !isPro(matchedApp)
  }
}
function previewLogText(task, templateId) {
  if (!task) return '暂无构建记录'
  const key = String(task.taskId)
  const cached = state.buildLogs.get(key)
  if (!cached) return state.buildLogPending.has(key) ? '正在加载最近构建日志…' : `任务 #${task.taskId} · ${task.stateDesc || '状态未知'}`
  if (cached.error) return `任务 #${task.taskId} · ${cached.error}`
  const lines = stripAnsi(cached.content || '').split(/\r?\n/).map(line => line
    .replace(/^\[(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z\]\s*/, '[$4] ')
  ).filter(line => line.trim())
  return lines.slice(-5).join('\n') || `任务 #${task.taskId} · 日志为空`
}
function buildTaskMeta(template, detail) {
  return {
    kind: 'build',
    templateId: template?.templateId ?? null,
    appId: detail?.matchedAppId || template?.matchedAppId || null,
    taskCode: detail?.taskCode || template?.taskCode || null,
    imageRepo: detail?.imageRepo || template?.imageRepo || null,
    imageName: detail?.imageName || template?.imageName || null,
    ccloudOrigin: safeOrigin(detail?.templateUrl || template?.templateUrl || template?.buildHistoryUrl)
  }
}
function safeOrigin(url) {
  if (!url) return null
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null
    return parsed.origin
  } catch { return null }
}
async function loadBuildLog(taskId, { initial = false } = {}) {
  const key = String(taskId)
  if (!state.buildLogPending) state.buildLogPending = new Set()
  if (!state.buildLogOpen) state.buildLogOpen = new Set()
  if (state.buildLogPending.has(key)) return
  const prev = state.buildLogs.get(key)
  if (!initial && prev && (prev.terminal || prev.error)) return
  const position = initial || !prev ? 0 : Number(prev.position || 0)
  if (!prev) state.buildLogs.set(key, { content: '', position: 0, loading: true, error: null, terminal: false })
  state.buildLogPending.add(key)
  try {
    const result = await request('hub.getBuildLog', { taskId, position })
    if (!result?.ok) throw new Error(buildErrorText(result))
    const existing = state.buildLogs.get(key) || { content: '', position: 0 }
    const content = initial || position === 0 ? String(result.content || '') : String(existing.content || '') + String(result.content || '')
    state.buildLogs.set(key, { content, position: Number(result.position || content.length), loading: false, error: null, terminal: Boolean(result.terminal), phase: result.phase, stateDesc: result.stateDesc })
    const task = [...state.tasks.values()].find(row => row.taskId === taskId) || state.drawer?.data?.task
    if (task && (task.stateDesc !== result.stateDesc || Boolean(task.terminal) !== Boolean(result.terminal))) {
      task.stateDesc = result.stateDesc
      task.terminal = Boolean(result.terminal)
      task.phase = result.phase || task.phase
    }
  } catch (error) {
    const existing = state.buildLogs.get(key) || { content: '', position: 0 }
    state.buildLogs.set(key, { ...existing, loading: false, error: error?.message || String(error) })
  } finally {
    state.buildLogPending.delete(key)
    render()
  }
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
    if (!taskId || !state.buildLogOpen.has(String(taskId))) continue
    const cached = state.buildLogs.get(String(taskId))
    if (cached && !cached.error && (cached.terminal || latest.terminal)) continue
    // For running builds poll incremental log; for terminal builds load once.
    void loadBuildLog(taskId, { initial: !cached || !cached.content })
  }
}
function ensureBuildPolling() {
  if (state.tab !== 'builds' || !state.snapshot) return
  const templates = state.snapshot.buildTemplates || []
  for (const template of templates) {
    const detail = state.snapshot.templateDetails?.[String(template.templateId)]
    const latest = state.tasks.get(template.templateId) || detail?.latestBuild || state.snapshot.localLatestBuilds?.[String(template.templateId)]
    if (!latest?.taskId || latest.terminal) continue
    if (timers.build.has(latest.taskId)) continue
    scheduleBuildStatusPoll(latest.taskId, buildTaskMeta(template, detail))
  }
}
function clearBuildPoll(taskId) {
  const timer = timers.build.get(taskId)
  if (timer) clearTimeout(timer)
  timers.build.delete(taskId)
  state.buildPolling.delete(taskId)
}
function scheduleBuildStatusPoll(taskId, meta, delay = 3000) {
  if (!taskId || timers.build.has(taskId)) return
  state.buildPolling.add(taskId)
  const timer = window.setTimeout(() => {
    timers.build.delete(taskId)
    void pollBuildStatusOnce(taskId, meta || {})
  }, delay)
  timers.build.set(taskId, timer)
}
async function pollBuildStatusOnce(taskId, meta) {
  try {
    const result = await request('hub.getBuildStatus', { taskId, ...meta })
    if (!result?.ok || !result.task) throw new Error(buildErrorText(result))
    const task = result.task
    const detailForMeta = meta.templateId ? state.snapshot?.templateDetails?.[String(meta.templateId)] : null
    const previous = (meta.templateId ? state.tasks.get(meta.templateId) : null) || detailForMeta?.latestBuild || state.drawer?.data?.task || null
    const wasTerminal = previous ? Boolean(previous.terminal) : true
    if (!task.terminal || String(previous?.taskId) === String(task.taskId) && !wasTerminal) state.focusTask = { taskId: task.taskId, at: Date.now() }
    if (meta.templateId) {
      state.tasks.set(meta.templateId, task)
      if (state.snapshot) {
        if (!state.snapshot.localLatestBuilds) state.snapshot.localLatestBuilds = {}
        state.snapshot.localLatestBuilds[String(meta.templateId)] = task
        const detail = state.snapshot.templateDetails?.[String(meta.templateId)]
        if (detail) detail.latestBuild = task
      }
    }
    if (state.drawer?.type === 'task' && state.drawer.data?.task?.taskId === taskId) {
      state.drawer.data = { ...(state.drawer.data || {}), task }
    }
    if (!task.terminal) scheduleBuildStatusPoll(taskId, meta, 3000)
    else {
      clearBuildPoll(taskId)
      if (state.buildLogOpen.has(String(taskId))) await loadBuildLog(taskId, { initial: true })
      else if (state.drawer?.type === 'task' && state.drawer.data?.task?.taskId === taskId) await loadTaskLog(taskId)
    }
    render()
  } catch (error) {
    clearBuildPoll(taskId)
    const message = error?.message || String(error)
    if (state.buildLogs.get(String(taskId))) state.buildLogs.set(String(taskId), { ...state.buildLogs.get(String(taskId)), error: message })
    if (state.drawer?.type === 'task' && state.drawer.data?.task?.taskId === taskId) {
      state.drawer.error = message; state.drawer.loading = false
    }
    toast(message)
    render()
  }
}
function toggleBuildLog(taskId) {
  const key = String(taskId)
  if (!state.buildLogOpen) state.buildLogOpen = new Set()
  if (state.buildLogOpen.has(key)) state.buildLogOpen.delete(key)
  else state.buildLogOpen.add(key)
  render()
}
function logArtifactsHtml(task) {
  const artifacts = task?.logArtifacts
  const noImage = task && task.kind !== 'push-image' && task.phase === 'succeeded' && !task.image?.imageTag
  const notice = artifacts?.noImageNotice || (noImage && ['image', 'npm', 'build-log'].includes(task.logArtifacts?.kind) ? '' : '')
  const rows = []
  if (artifacts?.downloadUrl) rows.push(`<button class="button build-link" data-open="${attr(artifacts.downloadUrl)}">下载构建产物 ↗</button>`)
  for (const url of artifacts?.publishUrls || []) rows.push(`<button class="button build-link" data-open="${attr(url)}">发布地址 ↗</button>`)
  for (const apk of artifacts?.apkList || []) rows.push(`<code title="${attr(apk)}">APK: ${esc(apk)}</code>`)
  if (artifacts?.noImageNotice) rows.push(`<span>${esc(artifacts.noImageNotice)}</span>`)
  else if (noImage && task.phase === 'succeeded') rows.push(`<span>${esc('无镜像构建已完成，产物由构建脚本发布，可查看构建日志')}</span>`)
  return rows.length ? `<div class="artifact-list">${rows.join('')}</div>` : ''
}
function buildsHtml() {
  const q = state.search.trim().toLowerCase()
  const allTemplates = state.snapshot?.buildTemplates || []
  const templates = allTemplates.filter(t => !q || [t.name, t.branch, t.buildName, t.taskCode].some(x => String(x || '').toLowerCase().includes(q)))
  const remoteOpen = allTemplates.length === 0 || Boolean(state.remoteSearchOpen)
  const remoteToggle = allTemplates.length > 0
    ? `<button class="button remote-toggle" data-action="toggle-remote-search" aria-expanded="${remoteOpen}">${remoteOpen ? '收起远端' : '+ 搜远端'}</button>`
    : ''
  const toolbar = `<div class="toolbar"><label class="sr-only" for="search">搜索构建模板</label><input id="search" class="search" type="search" placeholder="搜索构建模板、分支…" value="${attr(state.search)}" autocomplete="off">${remoteToggle}</div>`
  const remoteCard = remoteOpen ? `<div class="remote-search-card">
    <div class="remote-search-row"><input id="template-keyword" class="search" placeholder="按仓库/模板名搜索 CCloud 构建模板…" value="${attr(state.templateSearchKeyword)}" autocomplete="off" title="${attr(state.templateSearchKeyword || '按仓库/模板名搜索 CCloud 构建模板…')}"><button class="button" data-action="search-templates"${state.templateSearching ? ' disabled' : ''}>${state.templateSearching ? '搜索中…' : '搜索模板'}</button></div>
    ${state.templateSearchError ? `<div class="meta remote-error">${esc(state.templateSearchError)}</div>` : ''}
    <div class="helper-text">按需调用 ccloud-cli 搜索更多构建模板并合并到列表。</div>
  </div>` : ''
  if (!templates.length) return toolbar + remoteCard + `<div class="empty">没有匹配的构建模板。${allTemplates.length ? '' : '<br>可点击上方“搜索模板”从 CCloud 拉取模板。'}</div>`
  return toolbar + remoteCard + templates.map(template => {
    const detail = state.snapshot?.templateDetails?.[String(template.templateId)]
    const latest = state.tasks.get(template.templateId) || detail?.latestBuild || state.snapshot?.localLatestBuilds?.[String(template.templateId)]
    const meta = templateMeta(template, detail)
    const image = latest?.image || null
    const tag = normalizeImageTag(image?.imageTag || '')
    const status = taskStatusMeta(latest)
    const running = Boolean(latest && !latest.terminal)
    const focused = isTaskFocused(latest)
    const statusTitle = latest ? `${status.glyph} #${latest.taskId} ${status.state}${tag ? ` · ${tag}` : ''}` : '暂无构建记录'
    const actions = running
      ? `<button class="button build-start-button is-running" data-task="${latest.taskId}" data-template="${template.templateId}" title="查看构建状态">构建中</button><button class="button build-cancel-button" data-cancel-task="${latest.taskId}" title="取消当前构建">取消</button>`
      : `<button class="button primary build-start-button" data-build="${template.templateId}">一键构建</button>`
    const taskLine = latest
      ? `<div class="build-taskline">
          <button class="build-task-button tone-${status.tone}" data-task="${latest.taskId}" data-template="${template.templateId}" data-focus-key="task-${template.templateId}" aria-label="查看任务 #${latest.taskId} 详情与日志"><span class="build-task-glyph" aria-hidden="true">${status.glyph}</span><span class="build-task-text" data-full-text="${attr(statusTitle)}">#${latest.taskId} ${esc(status.state)}${status.tag ? ` · ${esc(status.shortTag || status.tag)}` : ''}</span></button>
          ${tag ? `<button class="copy-full" data-copy="${attr(tag)}" aria-label="复制镜像 Tag" data-full-text="复制 Tag ${attr(tag)}">复制 Tag</button>` : ''}
          <button class="build-detail-link" data-task="${latest.taskId}" data-template="${template.templateId}" aria-label="打开任务 #${latest.taskId} 详情与日志">详情与日志 ›</button>
        </div>`
      : `<div class="build-taskline"><span class="build-task-empty">暂无构建记录</span></div>`
    const safeTemplateUrl = isSafeExternalUrl(meta.templateUrl) ? meta.templateUrl : ''
    const templateOpenBtn = safeTemplateUrl
      ? `<button type="button" class="build-tpl-open" data-open="${attr(safeTemplateUrl)}" data-full-text="打开模板页" aria-label="打开模板页">${icon('external')}</button>`
      : ''
    return `<article class="build-card${focused ? ' is-focused' : ''}" data-template-id="${template.templateId}">
      <div class="build-head">
        <h3 data-full-text="${attr(template.name)}">${esc(template.name)}</h3>
        <span class="build-badge">${esc(meta.buildType)}</span>${templateOpenBtn}
        <div class="build-actions">${actions}</div>
      </div>
      ${taskLine}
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
    <header class="drawer-head"><div class="drawer-title"><strong>${esc(d.title)}</strong><small data-full-text="${attr(subtitle)}">${esc(subtitle)}</small></div><button class="icon-button" data-close="drawer" aria-label="关闭">×</button></header>
    ${d.loading ? `<div class="skeleton"><i></i><i></i></div>` : d.error ? `<div class="notice error"><b>⛔</b><div><strong>操作失败</strong><span>${esc(d.error)}</span></div>${['runtime', 'versions', 'canary', 'routes', 'debug', 'push', 'deploy'].includes(d.type) ? `<div class="notice-actions"><button class="button" data-reload-drawer="${attr(d.type)}" data-key="${attr(d.key || '')}">重试</button><button class="button" data-close="drawer">关闭</button></div>` : ''}</div>` : drawerBodyHtml(d, item)}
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
  if (d.type === 'db-change') return dbChangeDrawerHtml(d, item)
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
  const image = primary ? fullImageRefOf(primary) : ''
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
      ${primary ? `<div class="kv"><span>版本</span><b class="value">${esc(versionLabel(primary))}</b><span>镜像</span><b class="value mono" data-full-text="${attr(image)}">${esc(primary.imageTag || image || '—')}</b><span>副本</span><b>${primary.readyReplicaNum}/${primary.replicaNum}</b><span>流量</span><b>${esc(primary.trafficState || '—')} ${primary.trafficWeight !== null && primary.trafficWeight !== undefined ? `${primary.trafficWeight}%` : ''}</b></div>` : '<div class="empty">暂无主版本</div>'}
      ${image ? `<div class="image-ref"><span class="section-title">镜像标签优先</span><div class="copy-row"><strong data-full-text="${attr(image)}">${esc(normalizeImageTag(primary.imageTag) || image)}</strong><button class="button" data-copy="${attr(image)}">复制镜像</button></div></div>` : ''}
    </div>
    ${versions.length > 1 ? `<div class="section"><div class="section-title">全部版本（${versions.length}）</div>${versions.map(version => `<div class="version-line"><span data-full-text="${attr(versionOptionLabel(version))}">${esc(versionLabel(version))} · ${esc(version.scenario || '—')}</span><b>${version.readyReplicaNum}/${version.replicaNum} · 流量 ${version.trafficWeight ?? 0}%</b></div>`).join('')}</div>` : ''}
    <div class="section"><div class="section-title">Pod（${pods.length}）</div>
      ${pods.map(pod => {
        const version = pod.appVersionId ? versionMap.get(pod.appVersionId) : null
        const versionText = version ? versionLabel(version) : pod.appVersionId ? shortVersionId(pod.appVersionId) : '—'
        const startText = formatTimestamp(pod.startTime)
        return `<div class="pod-card">
          <div class="pod-head"><strong data-full-text="${attr(pod.podName)}">${esc(pod.podName)}</strong><span class="state-badge ${pod.ready ? 'is-ok' : 'is-bad'}">${pod.ready ? '就绪' : '未就绪'}</span></div>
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
  return `<div class="section"><div class="section-title">HTTP / HTTPS</div>${routes.l5.map(row => {
    const url = row.url || `${row.hostName}${row.requestPath}`
    return `<div class="kv"><span>${row.ssl ? 'HTTPS' : 'HTTP'}</span><div class="value"><div class="copy-row"><code data-full-text="${attr(url)}">${esc(url)}</code><button class="button" data-copy="${attr(url)}">复制</button>${row.url ? `<button class="button" data-open="${attr(row.url)}">打开</button>` : ''}</div></div></div>`
  }).join('') || '<div class="empty">无 L5 路由</div>'}</div>
  <div class="section"><div class="section-title">TCP / UDP</div>${routes.l4.map(row => `<div class="kv"><span>${esc(row.protocol)}</span><div class="copy-row value"><code data-full-text="${attr(row.endpoint)}">${esc(row.endpoint)}</code><button class="button" data-copy="${attr(row.endpoint)}">复制</button></div></div>`).join('') || '<div class="empty">无 L4 路由</div>'}</div>`
}
function isValidLocalAddr(value) {
  const match = /^([a-zA-Z0-9.-]+):(\d{1,5})$/.exec(String(value || '').trim())
  if (!match) return false
  const port = Number(match[2])
  return port >= 1 && port <= 65535
}
function debugDrawerHtml(d, item) {
  const data = d.data || {}
  if (data.unsupported) {
    return `<div class="notice"><b>🔒</b><div><strong>当前环境不支持本地调试</strong><span>${esc(data.reason || '本地调试仅支持内网 CCloud 非 PRO 环境。')}</span></div></div>`
  }
  const suggested = String(data.suggestedLocalIp || '')
  const localValue = suggested && !isValidLocalAddr(suggested) ? `${suggested}:8080` : suggested
  return `<div class="notice"><b>⚠</b><div><strong>仅支持内网 CCloud 非 PRO 环境</strong><span>规则通过现有 Worker RPC 写入，停用前请确认影响范围。</span></div></div>
    <div class="section"><div class="section-title">现有规则</div>${(data.rules || []).map(rule => `<div class="kv"><span data-full-text="${attr(rule.matchExpression)}">${esc(rule.matchExpression)}</span><div class="value"><div class="copy-row"><code data-full-text="${attr(rule.localIp)}">${esc(rule.localIp)}</code><span class="state-badge ${rule.enabled ? 'is-ok' : ''}">${rule.enabled ? '启用' : '停用'}</span>${rule.enabled ? `<button class="button danger" data-debug-disable="${attr(rule.matchExpression)}" data-key="${attr(appKey(item))}">停用</button>` : `<button class="button" data-debug-enable="${attr(rule.matchExpression)}" data-debug-ip="${attr(rule.localIp)}" data-key="${attr(appKey(item))}">启用</button>`}</div></div></div>`).join('') || '<div class="empty">暂无规则</div>'}</div>
    <form class="form" data-form="debug" data-key="${attr(appKey(item))}">
      <label class="field">匹配表达式<input name="matchExpression" required placeholder="例如 x-debug-user=zhangsan"></label>
      <label class="field">本地地址<input name="localAddr" required value="${attr(localValue)}" placeholder="例如 127.0.0.1:8080"><span class="helper-text">必须包含端口（1-65535），例如 127.0.0.1:8080。</span></label>
      <div class="form-actions"><button class="button primary" type="submit">添加规则</button></div>
    </form>`
}
function pushTagChoices(d) {
  const runtime = d.data?.runtime
  const rows = [], seen = new Set()
  const add = (tag, label) => {
    const clean = normalizeImageTag(tag)
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    rows.push({ value: clean, label: label || clean })
  }
  const prefill = normalizeImageTag(d.prefillTag)
  if (prefill) add(prefill, `★ ${prefill} (最近构建)`)
  for (const image of runtime?.images || []) add(image.tag, image.tag + (image.buildTime ? ` · ${new Date(image.buildTime).toLocaleString()}` : ''))
  const current = runtime?.primaryVersion?.imageTag
  if (current) add(current, `${current} (当前运行)`)
  return rows
}
function pushGated(parameter) {
  return parameter?.lastParamFound !== true || !parameter?.remoteRepo || !parameter?.imageName
}
function pushDrawerHtml(d, item) {
  const data = d.data || {}
  const parameter = data.parameter
  const gated = data.gated || pushGated(parameter) || isPro(item)
  const configUrl = data.sourceAppUrl || item?.appUrl || ''
  if (gated) {
    return `<div class="notice error"><b>⛔</b><div><strong>${isPro(item) ? 'PRO 环境禁止推送镜像' : '镜像推送参数未配置，已拦截'}</strong><span>${isPro(item) ? 'PRO 环境禁止从 Hub 推送镜像。' : `该应用尚未配置镜像推送参数（lastParamFound=${parameter ? String(Boolean(parameter.lastParamFound)) : 'false'}），请先前往鲸云完成推送仓库/镜像名配置。`}</span>
      ${parameter ? `<div class="meta">镜像仓库：${esc(parameter.remoteRepo || '未配置')} · 镜像名：${esc(parameter.imageName || '未配置')}</div>` : ''}
      <div class="notice-actions">${configUrl ? `<button class="button primary" data-open="${attr(configUrl)}">前往鲸云配置</button>` : ''}<button class="button" data-reload-drawer="push" data-key="${attr(item ? appKey(item) : '')}">重新检测</button></div></div></div>`
  }
  const tags = pushTagChoices(d)
  const selectedTag = normalizeImageTag(d.prefillTag) || tags[0]?.value || ''
  const choices = (data.targetClusters || []).map(row => `<option value="${row.clusterId}">${row.isPro ? '[正式] ' : ''}${esc(row.clusterName)}${row.isPro ? ' · PRO' : ''}${row.sameService ? ' · 同服务' : ''}${row.envLabels?.length ? ` · ${esc(row.envLabels.join('/'))}` : ''}</option>`).join('')
  const tagField = tags.length
    ? `<label class="field">镜像 Tag${selectHtml(tags.map(row => `<option value="${attr(row.value)}"${row.value === selectedTag ? ' selected' : ''}>${esc(row.label)}</option>`).join(''), { name: 'imageTag', required: true })}</label>`
    : `<label class="field">镜像 Tag<input name="imageTag" value="${attr(selectedTag)}" required placeholder="输入要推送的镜像 Tag…"></label>`
  return `<div class="notice"><b>⚠</b><div><strong>高风险操作</strong><span>推送镜像会创建远程任务，提交前必须二次确认。</span></div></div>
    <div class="kv"><span>镜像仓库</span><b class="value">${esc(parameter.remoteRepo)}</b><span>镜像名</span><b class="value">${esc(parameter.imageName)}</b><span>推送参数</span><b class="value"><span class="state-badge is-ok">lastParamFound=true</span></b></div>
    <form class="form" data-form="push" data-key="${attr(appKey(item))}">
      ${tagField}
      <label class="field">目标集群${selectHtml(`<option value="">请选择目标集群</option>${choices}`, { name: 'dstClusterId', required: true })}</label>
      <div class="form-actions"><button class="button danger solid" type="submit"${choices ? '' : ' disabled'}>确认推送…</button></div>
    </form>`
}
function databasesDrawerHtml(d, item) {
  const rows = databasesFor(item)
  if (!rows.length) return `<div class="empty">未发现数据库或缓存依赖。</div>`
  const rowHtml = (db, index) => {
    const target = databaseTarget(db)
    const eligible = isDbChangeEligible(db)
    return `<div class="section" data-db-index="${index}"><div class="section-title">${esc(db.engine)} · ${esc(db.name)}</div>
      <div class="kv"><span>连接目标</span><div class="copy-row value"><code data-full-text="${attr(target)}">${esc(target || '未提供')}</code>${target ? `<button class="button" data-copy="${attr(target)}">复制</button>` : ''}</div><span>标识</span><div class="copy-row value"><code data-full-text="${attr(db.identity)}">${esc(db.identity)}</code><button class="button" data-copy="${attr(db.identity)}">复制</button></div><span>来源</span><b class="value">${esc(db.source || 'config')}</b></div>
      <div class="actions">${db.resourceId && db.engine !== 'Redis' ? `<button class="button" data-db-studio="${index}" data-key="${attr(appKey(item))}">在 DB Studio 打开</button>` : ''}${eligible ? `<button class="button danger" data-db-change="${index}" data-key="${attr(appKey(item))}">数据库变更…</button>` : ''}</div>
    </div>`
  }
  const firstSql = rows.findIndex(db => db.engine !== 'Redis')
  const primaryIndex = firstSql >= 0 ? firstSql : 0
  const rest = rows.map((db, index) => ({ db, index })).filter(row => row.index !== primaryIndex)
  return rowHtml(rows[primaryIndex], primaryIndex) +
    (rest.length ? `<details class="db-more"><summary>其余数据库/缓存（${rest.length}）</summary>${rest.map(row => rowHtml(row.db, row.index)).join('')}</details>` : '')
}
function deployDrawerHtml(d, item) {
  const runtime = d.data?.runtime
  const primary = runtime?.primaryVersion
  const versions = runtime?.versions?.length ? runtime.versions : primary ? [primary] : []
  const tags = deployImageChoices(runtime, primary, item)
  const pollNotice = d.polling || d.statusText ? `<div class="notice ${d.statusTone === 'danger' ? 'error' : d.statusTone === 'success' ? 'success' : ''}"><b>${d.statusTone === 'success' ? '✓' : d.statusTone === 'danger' ? '⛔' : '◌'}</b><div><strong>${d.polling ? '滚动更新轮询中' : '发布结果'}</strong><span>${esc(d.statusText || '正在轮询运行态…')}${d.polling ? `（第 ${d.pollAttempts || 0} 次，每 5 秒刷新）` : ''}</span>${d.polling ? `<div class="notice-actions"><button class="button" data-stop-deploy-poll>停止轮询</button></div>` : ''}</div></div>` : ''
  if (!primary && !versions.length) return `${pollNotice}<div class="empty">未找到可发布的主版本。</div>`
  const selectedVersionId = versions.some(version => version.appVersionId === d.selectedVersionId) ? d.selectedVersionId : versions.some(version => version.appVersionId === d.versionId) ? d.versionId : primary?.appVersionId || versions[0]?.appVersionId || ''
  const selectedTag = d.selectedTag || tags[0]?.tag || ''
  return `${pollNotice}
    <div class="notice"><b>⚠</b><div><strong>仅支持非 PRO 环境</strong><span>发布会更新远端应用镜像，提交前必须二次确认。</span></div></div>
    <form class="form" data-form="deploy" data-key="${attr(appKey(item))}">
      <label class="field">应用版本${selectHtml(versions.map(version => `<option value="${attr(version.appVersionId)}"${version.appVersionId === selectedVersionId ? ' selected' : ''}>${esc(versionOptionLabel(version))}</option>`).join(''), { name: 'appVersionId', required: true })}</label>
      <label class="field">镜像 Tag${selectHtml(deployTagOptionsHtml(tags, selectedTag), { name: 'imageTag', required: true })}</label>
      <div class="form-actions"><button class="button danger solid" type="submit"${tags.length ? '' : ' disabled'}>确认发布…</button></div>
    </form>
    <div class="section"><div class="section-title">相关操作</div><div class="actions">
      <button class="button" data-reload-drawer="deploy" data-key="${attr(appKey(item))}">刷新运行态</button>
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
        <div class="version-head"><strong data-full-text="${attr(versionOptionLabel(version))}">${esc(versionLabel(version))}</strong><span class="state-badge">${esc(version.scenario || 'VERSION')}</span></div>
        <div class="version-meta">镜像 ${esc(version.imageTag || '—')} · 副本 ${version.readyReplicaNum}/${version.replicaNum} · 流量 ${version.trafficWeight ?? 0}%</div>
        <div class="version-meta mono" data-full-text="${attr(version.appVersionId)}">ID ${esc(shortVersionId(version.appVersionId))}</div>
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
  return `<div class="kv"><span>${esc(label)}</span><b class="value">${esc(versionLabel(version))}</b><span>镜像</span><b class="value mono">${esc(version.imageTag || '—')}</b><span>流量/副本</span><b>${version.trafficWeight !== null && version.trafficWeight !== undefined ? `流量 ${version.trafficWeight}%` : '流量 —'} · ${version.readyReplicaNum ?? '—'}/${version.replicaNum ?? '—'}</b>${id ? `<span>版本 ID</span><code class="value mono" data-full-text="${attr(id)}">${esc(shortVersionId(id))}</code>` : ''}</div>`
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
      ${status.log ? `<div class="section-title">任务日志</div><pre class="log compact">${esc(stripAnsi(status.log).slice(-4000))}</pre>` : ''}
      <div class="section-title">执行阶梯（${status.executions?.length || 0}）</div>
      ${(status.executions || []).map(execution => `<div class="execution-card">
        <div class="execution-head"><strong>阶梯 ${execution.step ?? '—'}${execution.trafficWeight !== null && execution.trafficWeight !== undefined ? ` · 流量 ${execution.trafficWeight}%` : ''}</strong><span class="state-badge">${esc(execution.status ? canaryStatusLabel(execution.status) : '—')}</span></div>
        <div class="version-meta">${[execution.startTime ? `开始 ${formatTimestamp(execution.startTime)}` : '', execution.endTime ? `结束 ${formatTimestamp(execution.endTime)}` : '', execution.estimatedRemainSeconds !== null && execution.estimatedRemainSeconds !== undefined ? `预计剩余 ${execution.estimatedRemainSeconds}s` : ''].filter(Boolean).join(' · ') || '—'}</div>
        ${execution.log ? `<pre class="log compact">${esc(stripAnsi(execution.log).slice(-2000))}</pre>` : ''}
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
  const full = task.image ? fullImageRefOf(task.image) : ''
  const digestRaw = String(task.image?.imageDigest || '')
  const digest = shortDigest(digestRaw)
  const tag = normalizeImageTag(task.image?.imageTag || '')
  const templateId = d.templateId ?? task.templateId ?? null
  const template = templateId !== null && templateId !== undefined ? (state.snapshot?.buildTemplates || []).find(row => String(row.templateId) === String(templateId)) : null
  const detail = templateId !== null && templateId !== undefined ? state.snapshot?.templateDetails?.[String(templateId)] : null
  const meta = template ? templateMeta(template, detail) : null
  const push = task.pushMeta || d.pushMeta
  const pushTag = normalizeImageTag(push?.imageTag)
  const pushRepoImage = [push?.remoteRepo, push?.imageName].filter(Boolean).join('/')
  const pushImageText = push ? `${pushRepoImage || push.imageName || ''}${pushTag ? `:${pushTag}` : ''}` : ''
  const pushSucceeded = Boolean(push && task.phase === 'succeeded')
  const noImage = task.kind !== 'push-image' && !push && !full && task.terminal && task.phase === 'succeeded'
  const isPushTask = task.kind === 'push-image'
  const templateName = template?.name || ''
  const bindingTarget = meta ? [meta.targetEnv, meta.targetName].filter(Boolean).join(' · ') : ''
  const statusTitle = pushSucceeded && !String(task.stateDesc || '').includes('推送成功')
    ? `推送成功${task.stateDesc ? ` · ${task.stateDesc}` : ''}`
    : task.stateDesc
  const logArtifacts = logArtifactsHtml(task)
  const artifactLinks = []
  if (meta?.artifactUrl) artifactLinks.push(`<button class="button build-link" data-open="${attr(meta.artifactUrl)}" title="打开 ${attr(meta.artifactText)}">${esc(meta.artifactText)} ↗</button>`)
  if (meta?.buildHistoryUrl) artifactLinks.push(`<button class="button build-link" data-open="${attr(meta.buildHistoryUrl)}">构建记录</button>`)
  if (meta?.templateUrl) artifactLinks.push(`<button class="button build-link" data-open="${attr(meta.templateUrl)}">模板页 ↗</button>`)
  const pushAction = meta?.canPushTemplate && templateId !== null && templateId !== undefined && tag
    ? `<div class="build-links"><button class="button push-template-button" data-push-template="${attr(templateId)}" data-push-tag="${attr(tag)}">推镜像</button></div>`
    : ''
  const artifactBody = !isPushTask ? `<div class="section artifact-section"><div class="section-title">完整产物</div>
    <div class="image-ref">
      ${full ? `<span class="section-title">完整镜像 Ref</span><div class="copy-row"><code class="image-full" data-full-text="${attr(full)}">${esc(full)}</code><button class="button" data-copy="${attr(full)}">复制完整镜像</button></div>` : ''}
      ${digest ? `<div class="artifact-digest"><span class="section-title">Digest</span><code class="image-digest" data-full-text="${attr(digestRaw)}">${esc(digest)}</code></div>` : ''}
      ${pushAction}
      ${logArtifacts}
      ${artifactLinks.length ? `<div class="build-links artifact-links">${artifactLinks.join('')}</div>` : ''}
      ${!full && !digest && !pushAction && !logArtifacts && !artifactLinks.length ? '<div class="meta">该任务暂无可展示产物。</div>' : ''}
    </div>
  </div>` : ''
  const pushDoneText = pushSucceeded ? ` · 已推送 ${esc(pushImageText)} → ${esc(push.dstClusterName || '')} (#${push.dstClusterId ?? '—'})` : ''
  const taskMeta = templateName || bindingTarget ? `<div class="task-meta">${templateName ? `<span class="build-template-name" data-full-text="${attr(templateName)}">模板 ${esc(templateName)}</span>` : ''}${bindingTarget ? `<span class="build-target" data-full-text="${attr(bindingTarget)}">绑定 ${esc(bindingTarget)}</span>` : ''}</div>` : ''
  return `<div class="notice ${task.phase === 'failed' ? 'error' : task.phase === 'succeeded' ? 'success' : ''}"><b>${task.phase === 'failed' ? '⛔' : task.terminal ? '✓' : '◌'}</b><div><strong>${esc(statusTitle)}${!task.terminal ? ' · 自动轮询中' : ''}</strong><span>任务 #${task.taskId}${task.kind === 'push-image' ? ' · 镜像推送' : ''}${task.error ? ` · ${esc(task.error)}` : ''}${!task.terminal ? '（每 3 秒刷新状态与日志）' : ''}${pushDoneText}</span></div></div>
    ${taskMeta}
    ${push ? `<div class="kv"><span>推送来源</span><b class="value">${esc(push.sourceAppName || push.sourceAppId || '—')}</b><span>目标集群</span><b class="value">${esc(push.dstClusterName || '')} (#${push.dstClusterId ?? '—'})</b><span>镜像</span><b class="value mono">${esc(pushImageText)}</b></div>` : ''}
    ${noImage && !task.logArtifacts?.noImageNotice ? `<div class="notice"><b>ℹ</b><div><span>${esc('无镜像构建已完成，产物由构建脚本发布，可查看构建日志')}</span></div></div>` : ''}
    ${artifactBody}
    <div class="section"><div class="section-title">${task.terminal ? '历史日志' : '实时日志'}（限高，可滚动）</div><pre class="log">${esc(stripAnsi(d.data?.log || '点击“刷新日志”加载。'))}</pre></div>
    <div class="form-actions">${!task.terminal ? `<button class="button danger" data-cancel-task="${task.taskId}">取消任务…</button>` : ''}<button class="button" data-refresh-task="${task.taskId}">刷新状态</button><button class="button" data-log-task="${task.taskId}">刷新日志</button>${task.taskUrl ? `<button class="button link" data-open="${attr(task.taskUrl)}">CCloud 任务</button>` : ''}</div>`
}
function dbChangeDrawerHtml(d, item) {
  const { db } = databaseAt(d.key, d.dbIndex ?? 0)
  if (!db) return `<div class="empty">未找到数据库信息。</div>`
  const pro = isPro(item)
  const audit = d.auditResult
  const submit = d.submitResult
  const sql = String(d.sql || '')
  const verifyStep = String(d.verifyStep || '')
  const auditHtml = d.auditError ? `<div class="notice error"><b>⛔</b><div><strong>SQL 预审失败</strong><span>${esc(d.auditError)}</span></div></div>` : audit ? `<div class="notice ${audit.passed === true ? 'success' : 'error'}"><b>${audit.passed === true ? '✓' : '⛔'}</b><div><strong>${audit.passed === true ? 'SQL 预审通过' : 'SQL 预审未通过'}${d.auditing ? '（更新中…）' : ''}</strong><span>${esc(audit.summary || '')}</span>${(audit.warnings || []).map(w => `<div class="meta">⚠ ${esc(w)}</div>`).join('')}${(audit.details || []).map(w => `<div class="meta">${esc(w)}</div>`).join('')}</div></div>` : ''
  const submitHtml = submit ? `<div class="notice ${submit.outcome === 'started_confirmed' ? 'success' : submit.outcome === 'failed' ? 'error' : ''}"><b>${submit.outcome === 'started_confirmed' ? '✓' : submit.outcome === 'failed' ? '⛔' : '⚠'}</b><div><strong>${submit.outcome === 'started_confirmed' ? '数据库变更流水线已创建' : submit.outcome === 'failed' ? '数据库变更创建失败' : submit.outcome === 'started_unconfirmed' ? '提交结果未确认（started_unconfirmed）' : '提交结果未知（outcome_unknown）'}</strong><span>${esc(submit.message || '')}${submit.warning ? ` · ${esc(submit.warning)}` : ''}</span>${submit.pipelineId ? `<div class="meta">流水线 #${submit.pipelineId}${submit.currentSeq !== null && submit.currentSeq !== undefined ? ` · 第 ${submit.currentSeq} 次` : ''}${submit.pipelineState ? ` · ${esc(submit.pipelineState)}` : ''}</div>` : ''}${['started_unconfirmed', 'outcome_unknown'].includes(submit.outcome) ? '<div class="meta">结果不确定，已禁止重复提交；请用只读状态检查核对后再处理。</div>' : ''}<div class="notice-actions">${submit.pipelineUrl ? `<button class="button" data-open="${attr(submit.pipelineUrl)}">打开流水线 ↗</button>` : ''}</div></div></div>` : ''
  const statusItems = d.statusResults || []
  const statusHtml = d.statusError ? `<div class="notice error"><b>⛔</b><div><strong>只读状态查询失败</strong><span>${esc(d.statusError)}</span></div></div>` : statusItems.length ? `<div class="section"><div class="section-title">数据库变更流水线（只读）</div>${statusItems.map(row => `<div class="version-card"><div class="version-head"><strong data-full-text="${attr(row.name)}">${esc(row.name)}</strong><span class="state-badge">${esc(row.state || '—')}</span></div><div class="version-meta"><span>#${row.pipelineId}${row.psdcloudId && row.psdcloudId !== row.pipelineId ? ` · psdcloud ${row.psdcloudId}` : ''}</span>${row.currentNode ? `<span>节点：${esc(row.currentNode.title || '—')}${row.currentNode.state ? `（${esc(row.currentNode.state)}）` : ''}</span>` : ''}${row.updateTime ? `<span>更新 ${esc(row.updateTime)}</span>` : ''}</div>${row.pipelineUrl ? `<div class="actions"><button class="button" data-open="${attr(row.pipelineUrl)}">打开流水线 ↗</button></div>` : ''}</div>`).join('')}</div>` : ''
  return `<div class="kv"><span>目标数据库</span><b class="value">${esc(db.engine)} · ${esc(db.identity)}</b><span>连接目标</span><b class="value mono" data-full-text="${attr(databaseTarget(db))}">${esc(databaseTarget(db))}</b><span>资源</span><b class="value">${esc(item ? `${envLabel(item)} · ${item.appName} · 集群 ${item.clusterId}` : '—')}</b></div>
    ${pro ? `<div class="notice error"><b>⛔</b><div><strong>PRO 环境数据库变更（高危）</strong><span>提交前请仔细核对 SQL 与影响范围，按需勾选 DBA 审批或执行后验证；请先完成 SQL 预审，通过后仍需二次确认才会提交。</span></div></div>` : `<div class="notice"><b>⚠</b><div><strong>数据库变更会创建真实流水线</strong><span>请先完成 SQL 预审，通过后仍需二次确认才会提交。</span></div></div>`}
    ${submitHtml}
    ${d.finalized ? `<div class="notice"><b>🔒</b><div><strong>已提交，禁止重复提交</strong><span>${['started_unconfirmed', 'outcome_unknown'].includes(submit?.outcome) ? '上次发起状态不确定，请使用下方“只读查询流水线状态”核对，确认安全后再由人工处理。' : '本次变更流水线已创建，如需继续操作请前往 CCloud 流水线。'}</span><div class="notice-actions"><button class="button" data-db-status="1"${d.statusChecking ? ' disabled' : ''}>${d.statusChecking ? '查询中…' : '只读查询流水线状态'}</button><button class="button" data-db-status-search="1"${d.statusChecking ? ' disabled' : ''}>查询历史变更流水线</button></div></div></div>` : ''}
    <form class="form" data-form="db-change" data-key="${attr(d.key)}" data-index="${d.dbIndex ?? 0}">
      <label class="field">SQL 语句<textarea name="sql" required placeholder="输入待预审 SQL，例如 ALTER TABLE ..."${d.finalized ? ' disabled' : ''}>${esc(sql)}</textarea></label>
      ${containsCreateIndex(sql) ? `<div class="notice"><b>⚠</b><div><strong>检测到 CREATE INDEX 语句</strong><span>CREATE INDEX 可能锁表或耗时较长，请确认 DBA 审批、执行窗口与表规模。</span></div></div>` : ''}
      <label class="check-row"><input type="checkbox" name="needDbaApproval"${d.needDbaApproval ? ' checked' : ''}${d.finalized ? ' disabled' : ''}> 需要 DBA 审批（可选）</label>
      <label class="check-row"><input type="checkbox" name="needVerify"${d.needVerify ? ' checked' : ''}${d.finalized ? ' disabled' : ''}> 执行后验证（可选）</label>
      ${d.needVerify ? `<label class="field">验收步骤（verifyStep，必填）<input name="verifyStep" value="${attr(verifyStep)}" placeholder="例如：验证新表结构与数据行数"${d.finalized ? ' disabled' : ''}></label>` : ''}
      ${auditHtml}
      ${d.needDbaApproval && containsCreateIndex(sql) ? `<div class="helper-text">已勾选 DBA 审批；变更将进入 DBA 审批流程，同时请留意 CREATE INDEX 的锁表与语法限制。</div>` : ''}
      <div class="form-actions">
        <button class="button" type="button" data-db-audit="1"${d.auditing || d.finalized || !sql.trim() ? ' disabled' : ''}>${d.auditing ? '预审中…' : 'SQL 预审'}</button>
        <button class="button danger solid" type="submit"${d.submitting || d.finalized || !sql.trim() || audit?.passed !== true ? ' disabled' : ''} title="${audit?.passed === true ? '' : '请先完成 SQL 预审并通过'}">${d.submitting ? '提交中…' : '提交数据库变更…'}</button>
      </div>
      ${audit?.passed === true ? '' : '<div class="helper-text">提交前必须先执行 SQL 预审且结果为通过。</div>'}
    </form>
    <div class="section"><div class="section-title">只读状态检查</div><div class="actions"><button class="button" data-db-status-search="1"${d.statusChecking ? ' disabled' : ''}>${d.statusChecking ? '查询中…' : '查询历史变更流水线（只读）'}</button></div></div>
    ${statusHtml}`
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
  return `<div class="modal-backdrop" data-close="modal"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" data-stop>
    <h2 id="modal-title">确认开始构建</h2>
    <p>此操作会在 CCloud 创建真实构建任务。</p>
    ${m.error ? `<div class="notice error"><b>⛔</b><div><strong>触发失败</strong><span>${esc(m.error)}</span></div></div>` : ''}
    <form class="form" data-form="build">
      <label class="field">构建模板<input readonly value="${attr(m.templateName)}"></label>
      <label class="field">绑定应用${selectHtml(appOptions, { name: 'buildAppId' })}</label>
      <label class="field">构建分支<span class="combo-wrap"><input name="buildBranch" required role="combobox" autocomplete="off" aria-expanded="false" aria-controls="build-branch-list" aria-autocomplete="list" value="${attr(m.branch ?? m.defaultBranch)}" placeholder="输入 Git 分支名…" title="${attr(m.branch ?? m.defaultBranch)}">${icon('chevron')}<div class="combo-menu" id="build-branch-list" role="listbox" hidden>${branchMenuInnerHtml(m.branches)}</div></span></label>
      <div class="branch-default-row"><span>默认分支：${m.defaultBranch ? `<code>${esc(m.defaultBranch)}</code>` : '<span>模板未提供，请手动输入</span>'}</span>${m.defaultBranch ? `<button type="button" class="button build-link" data-build-default-branch="${attr(m.defaultBranch)}">用默认分支</button>` : ''}</div>
      <label class="check-row"><input type="checkbox" name="incremental"${m.incremental ? ' checked' : ''}> 增量构建（--incremental）</label>
      ${m.gitHint?.warning ? `<div class="notice"><b>⚠</b><div><span>${esc(m.gitHint.warning)}</span></div></div>` : ''}
      <div class="form-actions"><button type="button" class="button" data-close="modal"${m.submitting ? ' disabled' : ''}>取消</button><button class="button primary" type="submit"${m.submitting ? ' disabled' : ''}>${m.submitting ? '触发中…' : '确认构建'}</button></div>
    </form>
  </section></div>`
}
function modalHtml() {
  const m = state.modal
  if (!m) return ''
  if (m.kind === 'build') return buildModalHtml(m)
  return `<div class="modal-backdrop" data-close="modal"><section class="modal" role="alertdialog" aria-modal="true" aria-labelledby="modal-title" data-stop>
    <h2 id="modal-title">${esc(m.title)}</h2><p>${esc(m.message)}</p>${m.detail ? `<p class="danger-copy">${esc(m.detail)}</p>` : ''}
    <div class="form-actions"><button class="button" data-close="modal"${m.busy ? ' disabled' : ''}>取消</button><button class="button danger solid" data-confirm${m.busy ? ' disabled' : ''}>${m.busy ? '处理中…' : esc(m.confirmLabel || '确认执行')}</button></div>
  </section></div>`
}

function stopAllPolling() {
  for (const timer of timers.build.values()) clearTimeout(timer)
  timers.build.clear()
  for (const key of ['task', 'deploy', 'push']) { if (timers[key]) clearTimeout(timers[key]); timers[key] = null }
  state.buildPolling = new Set()
}
function mergeSearchedTemplates(snapshot) {
  if (!snapshot?.project?.path) return snapshot
  const searched = state.searchedTemplates[snapshot.project.path] || []
  if (!searched.length) return snapshot
  const existing = new Set((snapshot.buildTemplates || []).map(row => String(row.templateId)))
  const extra = searched.filter(row => !existing.has(String(row.templateId)))
  if (extra.length) snapshot.buildTemplates = [...(snapshot.buildTemplates || []), ...extra]
  return snapshot
}
async function ensureRuntime(item, force = false) {
  const key = appKey(item)
  if (!state.snapshot?.project?.path) return
  if (state.runtimeLoading.has(key)) return
  if (!force && state.runtime.get(key)?.ok === true) return
  state.runtimeLoading.add(key)
  try {
    const result = await request('hub.getAppRuntime', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, forceRefresh: Boolean(force) })
    if (!result?.ok || !result.runtime) throw new Error(result?.error || '运行态加载失败')
    state.runtime.set(key, { ok: true, runtime: result.runtime })
  } catch (error) {
    state.runtime.set(key, { ok: false, runtime: null, error: error?.message || String(error) })
  } finally {
    state.runtimeLoading.delete(key)
    render()
  }
}
function loadRuntimes(force = false) {
  const groups = groupServices(state.snapshot?.apps || [])
  for (const [name, items] of groups) {
    const item = selectedEnvironment(name, items)
    if (item) void ensureRuntime(item, force)
  }
}
async function loadProjects() {
  state.loading = true; state.error = ''; render()
  try {
    const result = await request('hub.listProjects')
    state.projects = result.projects || []
    const persisted = state.settings.__selected
    state.selected = persisted && (persisted === AUTO || state.projects.some(p => p.path === persisted)) ? persisted : AUTO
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
  hideToast()
  stopAllPolling()
  state.loading = !state.snapshot; state.refreshing = Boolean(force); state.error = ''; state.drawer = null; state.menu = ''; state.modal = null; render()
  try {
    const input = state.selected === AUTO
      ? { mode: 'auto', workspaceId: state.workspace.workspaceId, branch: state.workspace.branch, displayName: state.workspace.displayName }
      : { mode: 'manual', path: state.selected }
    const snapshot = await request('hub.loadProject', input)
    state.snapshot = mergeSearchedTemplates(snapshot)
    state.cli = state.cli || null
    if (previous !== scopeKey()) {
      state.buildLogs = new Map(); state.buildLogPending = new Set(); state.buildLogOpen = new Set(); state.tasks = new Map()
      state.runtime = new Map(); state.runtimeLoading = new Set(); state.routes = new Map(); state.debug = new Map()
      state.env = 'all'; state.expanded = null; state.search = ''
      state.templateSearchKeyword = ''; state.templateSearchError = ''; state.remoteSearchOpen = false; state.focusTask = null
      restoreUi()
      state.runtime = new Map(); state.runtimeLoading = new Set()
    }
    state.requestToken = `web-${Date.now()}-${Math.random().toString(36).slice(2)}`
    state.loading = false; state.refreshing = false; render()
    if (snapshot?.project?.path) {
      void loadSecondary(snapshot.project.path, force)
      loadRuntimes(Boolean(force))
    }
  } catch (error) {
    state.error = error?.message || String(error); state.loading = false; state.refreshing = false; render()
  }
}
async function loadSecondary(projectPath, force) {
  const token = state.requestToken
  const searched = state.searchedTemplates[projectPath] || []
  const extraTemplateIds = searched.map(row => row.templateId).filter(id => Number.isInteger(id))
  const [details, templates] = await Promise.allSettled([
    request('hub.loadAppDetails', { projectPath, requestToken: token, forceRefresh: Boolean(force) }),
    request('hub.loadBuildTemplates', { projectPath, requestToken: token, forceRefresh: Boolean(force), ...(extraTemplateIds.length ? { extraTemplateIds } : {}) })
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
  state.snapshot = mergeSearchedTemplates(state.snapshot)
  render()
}
async function checkCliEnvironment() {
  state.envChecking = true; render()
  try {
    const status = await request('hub.checkEnvironment', { force: true })
    state.cli = status
    if (status?.state === 'ready') toast(`ccloud-cli 就绪${status.version ? ` (v${status.version})` : ''}`)
    else if (status?.state === 'missing') toast('仍未检测到 ccloud-cli，请确认安装目录已在 PATH 中')
    else if (status?.state === 'unauthenticated') toast(`ccloud-cli 未登录，请执行：${CCLOUD_CLI_LOGIN_CMD}`)
    else toast(status?.message || 'ccloud-cli 检测异常')
  } catch (error) { toast(error?.message || '环境检测失败') }
  state.envChecking = false; render()
}
async function initCcloudConfig() {
  if (state.initializingConfig || !state.snapshot?.project?.path) return
  state.initializingConfig = true; render()
  try {
    const result = await request('hub.initCcloudConfig', { projectPath: state.snapshot.project.path })
    if (!result?.ok) throw new Error(result?.message || '初始化失败')
    toast(result.message || '.ccloud.yml 初始化完成')
    state.initializingConfig = false
    await loadProject(true)
  } catch (error) {
    state.initializingConfig = false
    toast(error?.message || '初始化失败'); render()
  }
}
async function searchBuildTemplates() {
  const projectPath = state.snapshot?.project?.path
  if (!projectPath || state.templateSearching) return
  state.templateSearching = true; state.templateSearchError = ''
  render()
  try {
    const result = await request('hub.searchBuildTemplates', { projectPath, ...(state.templateSearchKeyword.trim() ? { keyword: state.templateSearchKeyword.trim() } : {}) })
    if (!result?.ok) throw new Error(result?.authRequired ? `${result.error || '搜索构建模板失败'}（请执行 ${CCLOUD_CLI_LOGIN_CMD}）` : (result?.error || '搜索构建模板失败'))
    const found = result.templates || []
    state.searchedTemplates[projectPath] = found
    if (state.snapshot) {
      state.snapshot = mergeSearchedTemplates(state.snapshot)
      const token = state.requestToken
      const extraTemplateIds = found.map(row => row.templateId).filter(id => Number.isInteger(id))
      const templates = await request('hub.loadBuildTemplates', { projectPath, requestToken: token, forceRefresh: true, ...(extraTemplateIds.length ? { extraTemplateIds } : {}) })
      if (token === state.requestToken && state.snapshot && !templates?.cancelled) {
        state.snapshot.templateDetails = templates.templateDetails || state.snapshot.templateDetails
        state.cli = templates.cliStatus || state.cli
      }
    }
    toast(found.length ? `已搜索到 ${found.length} 个构建模板` : (result.keyword ? `未搜索到匹配“${result.keyword}”的构建模板` : '未搜索到构建模板'))
  } catch (error) {
    state.templateSearchError = error?.message || String(error)
    toast(state.templateSearchError)
  }
  state.templateSearching = false
  render()
}

function findTaskSeed(templateId, taskId) {
  const id = templateId !== null && templateId !== undefined ? String(templateId) : null
  const candidates = []
  if (id) {
    candidates.push(state.tasks.get(templateId))
    const detail = state.snapshot?.templateDetails?.[id]
    candidates.push(detail?.latestBuild, state.snapshot?.localLatestBuilds?.[id])
  }
  if (taskId !== null && taskId !== undefined) {
    for (const task of state.tasks.values()) if (String(task?.taskId) === String(taskId)) candidates.push(task)
  }
  return candidates.find(task => task && (taskId === null || taskId === undefined || String(task.taskId) === String(taskId))) || null
}
async function openDrawer(type, key, extra = {}) {
  state.menu = ''
  const titles = { runtime: '容器状态监控', versions: '版本管理', canary: '灰发', routes: '域名与路由', debug: '本地调试', push: '推送镜像', databases: '数据库与缓存', deploy: '发布', task: '任务状态与日志', 'db-change': '数据库变更' }
  if (timers.task) { clearTimeout(timers.task); timers.task = null }
  if (timers.deploy) { clearTimeout(timers.deploy); timers.deploy = null }
  if (timers.push) { clearTimeout(timers.push); timers.push = null }
  const item = key ? itemByKey(key) : null
  const subtitle = item ? `${envLabel(item)} · ${item.appName}` : (extra.subtitle || '')
  if (type === 'db-change') {
    const index = Number(extra.dbIndex ?? 0)
    const { db } = databaseAt(key, index)
    state.drawer = {
      type, key, dbIndex: index, title: titles[type], subtitle: item && db ? `${envLabel(item)} · ${db.engine} · ${db.identity}` : subtitle,
      loading: false, error: '', data: {}, sql: '', needDbaApproval: false, needVerify: false, verifyStep: '',
      auditing: false, auditResult: null, auditError: '', submitting: false, submitResult: null, finalized: false,
      statusChecking: false, statusResults: null, statusError: ''
    }
    render(); return
  }
  if (type === 'debug' && item && !isInternalCloudApp(item)) {
    state.drawer = {
      type, key, title: titles[type], subtitle, loading: false, error: '',
      data: { unsupported: true, reason: isPro(item) ? 'PRO 环境禁止本地调试。' : '本地调试仅支持内网 CCloud（cluster 50 / ccloud.gz.cvte.cn）非 PRO 环境，当前环境不支持。' }
    }
    render(); return
  }
  if (type === 'push' && item && isPro(item)) {
    state.drawer = { type, key, title: titles[type], subtitle, loading: false, error: '', data: { parameter: null, sourceAppUrl: item.appUrl, targetClusters: [], gated: true, runtime: null }, ...extra }
    render(); return
  }
  state.drawer = { type, key, title: titles[type] || type, subtitle, loading: !['databases'].includes(type), error: '', data: null, ...extra }
  render()
  if (type === 'databases') { state.drawer.loading = false; render(); return }
  if (type === 'task') {
    state.drawer.taskId = extra.taskId
    state.drawer.taskKind = extra.kind || 'build'
    state.drawer.templateId = extra.templateId ?? null
    const seed = extra.task || findTaskSeed(extra.templateId, extra.taskId)
    if (seed && String(seed.taskId) === String(extra.taskId)) {
      state.drawer.data = { ...(state.drawer.data || {}), task: seed }
      state.drawer.loading = false
      render()
    }
    await refreshTask(extra.taskId, { initial: true, silent: Boolean(seed) })
    if (state.drawer?.type === 'task' && !state.drawer.error) await loadTaskLog(extra.taskId, { initial: true })
    if (state.drawer?.type === 'task' && state.drawer.data?.task && !state.drawer.data.task.terminal) scheduleTaskPoll(extra.taskId, 3000)
    return
  }
  if (!item || !state.snapshot?.project?.path) return
  const projectPath = state.snapshot.project.path
  const force = Boolean(extra.forceRefresh || (type === 'runtime' && state.runtime.get(key)?.ok !== true))
  try {
    let result
    if (type === 'runtime' || type === 'deploy') {
      result = await request('hub.getAppRuntime', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: force })
      if (!result.ok) throw new Error(result.error || '运行态加载失败')
      state.runtime.set(key, { ok: true, runtime: result.runtime })
      if (type === 'deploy') {
        const tags = deployImageChoices(result.runtime, result.runtime?.primaryVersion, item)
        result = { ...result, initialTag: tags[0]?.tag || '' }
      }
    } else if (type === 'versions') {
      const [runtimeRes, canaryRes] = await Promise.all([
        request('hub.getAppRuntime', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: force }),
        request('hub.getCanaryStatus', { projectPath, appId: item.appId, clusterId: item.clusterId }).catch(error => ({ ok: false, status: null, active: false, error: error?.message || String(error) }))
      ])
      if (!runtimeRes.ok) throw new Error(runtimeRes.error || '运行态加载失败')
      state.runtime.set(key, { ok: true, runtime: runtimeRes.runtime })
      result = { ...runtimeRes, canary: canaryRes?.ok ? canaryRes : { ok: false, status: null, active: false, error: canaryRes?.error || null } }
    } else if (type === 'canary') {
      const jobId = extra.jobId ?? null
      const [runtimeRes, canaryRes] = await Promise.all([
        request('hub.getAppRuntime', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: force }).catch(error => ({ ok: false, runtime: null, error: error?.message || String(error) })),
        request('hub.getCanaryStatus', { projectPath, appId: item.appId, clusterId: item.clusterId, ...(jobId ? { jobId } : {}) })
      ])
      if (!canaryRes.ok) throw new Error(canaryRes.error || '灰发状态加载失败')
      if (runtimeRes?.ok && runtimeRes.runtime) state.runtime.set(key, { ok: true, runtime: runtimeRes.runtime })
      result = {
        canary: canaryRes,
        runtime: runtimeRes?.runtime || state.runtime.get(key)?.runtime || null,
        runtimeError: runtimeRes?.ok ? null : (runtimeRes?.error || '运行态加载失败')
      }
    } else if (type === 'routes') {
      result = await request('hub.getAppRoutes', { projectPath, appId: item.appId, clusterId: item.clusterId, forceRefresh: force })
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
      if (runtimeRes?.ok && runtimeRes.runtime) state.runtime.set(key, { ok: true, runtime: runtimeRes.runtime })
      if (!paramRes.ok && !paramRes.parameter) throw new Error(buildErrorText(paramRes))
      result = {
        ...paramRes,
        runtime: runtimeRes?.runtime || cachedRuntime?.runtime || null,
        gated: pushGated(paramRes.parameter) || Boolean(paramRes.blocked)
      }
    }
    if (!state.drawer || state.drawer.type !== type || state.drawer.key !== key) return
    state.drawer.data = result; state.drawer.loading = false; render()
  } catch (error) {
    if (!state.drawer || state.drawer.type !== type || state.drawer.key !== key) return
    state.drawer.error = error?.message || String(error); state.drawer.loading = false; render()
  }
}
function askConfirm(title, message, detail, action, confirmLabel = '确认执行') {
  state.modal = { title, message, detail, action, confirmLabel, busy: false }
  render()
}
async function runConfirmed() {
  const modal = state.modal
  if (!modal || modal.busy) return
  const busyModal = { ...modal, busy: true }
  state.modal = busyModal
  render()
  try { await modal.action() }
  catch (error) { toast(error?.message || String(error)) }
  finally {
    if (state.modal && state.modal.busy) { state.modal = null; render() }
  }
}
function clearTaskTimer() { if (timers.task) { clearTimeout(timers.task); timers.task = null } }
function scheduleTaskPoll(taskId, delay = 3000) {
  if (!taskId || timers.task) return
  const drawer = state.drawer
  if (!drawer || drawer.type !== 'task' || drawer.data?.task?.taskId !== taskId || drawer.data?.task?.terminal) return
  timers.task = window.setTimeout(() => {
    timers.task = null
    void pollTaskOnce(taskId)
  }, delay)
}
async function pollTaskOnce(taskId) {
  const drawer = state.drawer
  if (!drawer || drawer.type !== 'task' || drawer.data?.task?.taskId !== taskId) return
  if (drawer.data?.task?.terminal) return
  await refreshTask(taskId, { silent: true })
  if (state.drawer?.type !== 'task' || state.drawer.data?.task?.taskId !== taskId) return
  await loadTaskLog(taskId)
  if (state.drawer?.type === 'task' && state.drawer.data?.task && !state.drawer.data.task.terminal) scheduleTaskPoll(taskId, 3000)
}
async function refreshTask(taskId, { initial = false, silent = false } = {}) {
  if (!state.drawer || state.drawer.type !== 'task') return
  if (!initial && !silent) { state.drawer.loading = true; render() }
  try {
    const known = state.drawer.data?.task
    const pushMeta = known?.pushMeta || state.drawer.pushMeta || null
    const result = await request('hub.getBuildStatus', {
      taskId,
      kind: known?.kind || state.drawer.taskKind || (pushMeta ? 'push-image' : 'build'),
      templateId: state.drawer.templateId ?? known?.templateId ?? null,
      appId: state.drawer.appId ?? known?.appId ?? null,
      branch: state.drawer.branch ?? known?.branch ?? null,
      taskCode: state.drawer.taskCode ?? null,
      imageRepo: state.drawer.imageRepo ?? null,
      imageName: state.drawer.imageName ?? null,
      ccloudOrigin: state.drawer.ccloudOrigin ?? null,
      ...(pushMeta ? { pushMeta } : {})
    })
    if (!result.ok || !result.task) throw new Error(buildErrorText(result))
    if (state.drawer?.type !== 'task') return
    if (!result.task.terminal) state.focusTask = { taskId: result.task.taskId, at: Date.now() }
    else if (known && !known.terminal) state.focusTask = { taskId: result.task.taskId, at: Date.now() }
    state.drawer.data = { ...(state.drawer.data || {}), task: result.task }
    state.drawer.loading = false
    if (state.drawer.templateId) state.tasks.set(state.drawer.templateId, result.task)
    render()
  } catch (error) {
    if (state.drawer?.type === 'task') {
      if (silent) { clearTaskTimer(); toast(error?.message || String(error)); state.drawer.loading = false }
      else { state.drawer.error = error?.message || String(error); state.drawer.loading = false }
      render()
    }
  }
}
async function loadTaskLog(taskId, { initial = false } = {}) {
  if (!state.drawer || state.drawer.type !== 'task') return
  try {
    const position = !initial && state.drawer.logPosition ? Number(state.drawer.logPosition) : 0
    const result = await request('hub.getBuildLog', { taskId, position })
    if (!result.ok) throw new Error(buildErrorText(result))
    if (state.drawer?.type !== 'task' || state.drawer.data?.task?.taskId !== taskId) return
    const prev = String(state.drawer.data?.log || '')
    const nextLog = position === 0 ? String(result.content || '') : `${prev}${String(result.content || '')}`
    state.drawer.logPosition = Number(result.position || nextLog.length)
    state.drawer.data = { ...(state.drawer.data || {}), log: nextLog.slice(-20000) }
    const task = state.drawer.data.task
    if (task && (task.stateDesc !== result.stateDesc || Boolean(task.terminal) !== Boolean(result.terminal))) {
      state.drawer.data = { ...state.drawer.data, task: { ...task, stateDesc: result.stateDesc, terminal: Boolean(result.terminal), phase: result.phase || task.phase } }
    }
    render()
  } catch (error) {
    if (initial) { toast(error?.message || '日志加载失败') } else { if (state.drawer?.type === 'task') { state.drawer.data = { ...(state.drawer.data || {}), log: `${String(state.drawer.data?.log || '')}\n⚠ ${error?.message || '日志加载失败'}` }; render() } }
  }
}
function clearDeployTimer() { if (timers.deploy) { clearTimeout(timers.deploy); timers.deploy = null } }
function scheduleDeployPoll(key, delay = 5000) {
  clearDeployTimer()
  timers.deploy = window.setTimeout(() => { timers.deploy = null; void pollDeployOnce(key) }, delay)
}
async function pollDeployOnce(key) {
  const drawer = state.drawer
  if (!drawer || drawer.type !== 'deploy' || drawer.key !== key || !drawer.polling) return
  const item = itemByKey(key)
  if (!item || !state.snapshot?.project?.path) return
  drawer.pollAttempts = (drawer.pollAttempts || 0) + 1
  try {
    const result = await request('hub.getAppRuntime', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, forceRefresh: true })
    if (!result?.ok || !result.runtime) throw new Error(result?.error || '运行态刷新失败')
    state.runtime.set(key, { ok: true, runtime: result.runtime })
    const current = state.drawer
    if (!current || current.type !== 'deploy' || current.key !== key || !current.polling) return
    current.data = { ...(current.data || {}), runtime: result.runtime }
    const runtime = result.runtime
    const targetVer = (runtime.versions || []).find(v => v.appVersionId === current.selectedVersionId) || runtime.primaryVersion
    const targetPods = (runtime.pods || []).filter(pod => !current.selectedVersionId || pod.appVersionId === current.selectedVersionId)
    const failedPod = targetPods.find(pod => { const phase = String(pod.phase || '').toLowerCase(); return phase === 'failed' || phase.includes('error') || phase.includes('crash') })
    const readyHint = targetVer ? `${targetVer.availableReplicas}/${targetVer.replicaNum} Ready · ${targetVer.imageTag || '—'}` : '等待新版本 Pod'
    if (failedPod) {
      current.polling = false; current.statusTone = 'danger'; current.statusText = `部署异常：Pod ${failedPod.podName} 状态为 ${failedPod.phase}`
      clearDeployTimer()
    } else if (targetVer && targetVer.imageTag === current.selectedTag && targetVer.replicaNum > 0 && targetVer.availableReplicas >= targetVer.replicaNum && targetVer.unavailableReplicas === 0) {
      current.polling = false; current.statusTone = 'success'; current.statusText = `部署就绪（${readyHint}）`
      clearDeployTimer()
      toast(`部署就绪：${targetVer.imageTag}`)
    } else if (current.pollAttempts >= 12) {
      current.polling = false; current.statusTone = 'neutral'; current.statusText = `仍在滚动更新（${readyHint}），已停止自动轮询，可手动刷新或重新打开`
      clearDeployTimer()
    } else {
      current.statusText = `滚动更新中…（${readyHint}）`
      scheduleDeployPoll(key, 5000)
    }
    render()
  } catch (error) {
    const current = state.drawer
    if (!current || current.type !== 'deploy' || current.key !== key || !current.polling) return
    if (current.pollAttempts >= 12) {
      current.polling = false; current.statusTone = 'neutral'; current.statusText = `状态轮询超时：${error?.message || String(error)}，可手动刷新运行态`
      clearDeployTimer()
    } else {
      current.statusText = `滚动更新轮询重试中…（${error?.message || String(error)}）`
      scheduleDeployPoll(key, 5000)
    }
    render()
  }
}
function openBuildConfirm(templateId) {
  const template = state.snapshot?.buildTemplates?.find(row => row.templateId === templateId)
  if (!template || !state.snapshot?.project?.path) return
  const projectPath = state.snapshot.project.path
  const detail = state.snapshot?.templateDetails?.[String(templateId)]
  const latest = state.tasks.get(templateId) || detail?.latestBuild || state.snapshot?.localLatestBuilds?.[String(templateId)]
  const defaultBranch = detail?.branch?.trim() || template.branch?.trim() || ''
  const defaultBranches = [defaultBranch, detail?.branch, template.branch]
  const headBranches = [state.snapshot?.focusedBranch, state.snapshot?.git?.branch]
  const latestBranches = [latest?.branch]
  const branches = mergeBuildBranches({ defaultBranches, headBranches, latestBranches })
  const candidates = buildCandidateApps(template, detail)
  const modalId = ++buildModalSeq
  state.modal = {
    kind: 'build', modalId, templateId, templateName: template.name, defaultBranch, branches,
    branch: defaultBranch, appId: candidates[0]?.appId || '__standalone__', candidates,
    incremental: Boolean(detail?.enableIncrementalBuild), gitHint: null, error: '', submitting: false
  }
  render()
  request('hub.checkGitBuildHint', { projectPath }).then(hint => {
    if (!state.modal || state.modal.kind !== 'build' || state.modal.modalId !== modalId) return
    if (!hint?.warning) return
    state.modal.gitHint = hint
    render()
  }).catch(() => {})
  request('hub.listGitBranches', { projectPath }).then(result => {
    if (!state.modal || state.modal.kind !== 'build' || state.modal.modalId !== modalId) return
    const extraBranches = Array.isArray(result?.branches) ? result.branches : []
    if (!extraBranches.length) return
    state.modal.branches = mergeBuildBranches({ defaultBranches, headBranches, latestBranches, extraBranches })
    const menu = document.getElementById('build-branch-list')
    const input = menu?.closest('.combo-wrap')?.querySelector('[name="buildBranch"]')
    if (menu) {
      const wasOpen = !menu.hidden
      menu.innerHTML = branchMenuInnerHtml(state.modal.branches)
      if (input) syncBranchMenu(input, wasOpen)
    }
  }).catch(() => {})
}
async function submitBuild(form) {
  const modal = state.modal
  if (!modal || modal.kind !== 'build' || modal.submitting) return
  const template = state.snapshot?.buildTemplates?.find(row => row.templateId === modal.templateId)
  if (!template || !state.snapshot?.project?.path) return
  const detail = state.snapshot?.templateDetails?.[String(modal.templateId)]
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
      incremental,
      ccloudOrigin: safeOrigin(detail?.templateUrl || template.templateUrl || template.buildHistoryUrl)
    })
    if (!result.ok || !result.task) throw new Error(buildErrorText(result))
    state.tasks.set(template.templateId, result.task)
    if (state.snapshot) {
      if (!state.snapshot.localLatestBuilds) state.snapshot.localLatestBuilds = {}
      state.snapshot.localLatestBuilds[String(template.templateId)] = result.task
      const td = state.snapshot.templateDetails?.[String(template.templateId)]
      if (td) td.latestBuild = result.task
      state.buildLogs.delete(String(result.task.taskId))
      state.buildLogPending.delete(String(result.task.taskId))
    }
    state.modal = null
    state.focusTask = { taskId: result.task.taskId, at: Date.now() }
    toast(result.message || `已触发构建 #${result.task.taskId}（${branch}）`)
    render()
    if (!result.task.terminal) scheduleBuildStatusPoll(result.task.taskId, buildTaskMeta(template, detail), 2500)
    else if (state.buildLogOpen.has(String(result.task.taskId))) void loadBuildLog(result.task.taskId, { initial: true })
    await openDrawer('task', '', { taskId: result.task.taskId, templateId: template.templateId, kind: 'build', subtitle: `任务 #${result.task.taskId} · ${template.name}`, task: result.task })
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
  if (!appVersionId || !imageTag) throw new Error('请选择应用版本与镜像 Tag')
  askConfirm('确认发布到非 PRO 环境', '发布会更新远端应用镜像并触发滚动更新。', `${envLabel(item)} · ${item.appName} · 版本 ${versionText} · ${imageTag}`, async () => {
    const result = await request('hub.deployApp', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, appVersionId, imageTag, envCategory: item.envCategory, envType: item.envType, envName: item.envName })
    if (!result.ok) throw new Error(result.message || '发布失败')
    if (result.runtime) state.runtime.set(key, { ok: true, runtime: result.runtime })
    toast(result.message || '发布已提交')
    if (state.drawer && state.drawer.type === 'deploy' && state.drawer.key === key) {
      state.drawer.data = { ...(state.drawer.data || {}), runtime: result.runtime || state.drawer.data?.runtime }
      state.drawer.selectedTag = imageTag
      state.drawer.selectedVersionId = appVersionId
      state.drawer.polling = true
      state.drawer.pollAttempts = 0
      state.drawer.statusTone = 'neutral'
      state.drawer.statusText = '部署已提交，正在轮询滚动更新状态…'
      scheduleDeployPoll(key, 4000)
      render()
    }
  }, '确认发布')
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
  }, '确认创建版本')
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
  }, '确认删除版本')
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
  }, '确认调整流量')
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
  }, '确认开始灰发')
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
  }, ({ pause: '确认暂停', resume: '确认恢复', 'step-up': '确认推进', cancel: '确认取消' })[action] || '确认执行')
}
function showPushTask(task, pushMeta) {
  clearTaskTimer()
  clearDeployTimer()
  state.drawer = {
    type: 'task', key: '', title: '任务状态与日志', subtitle: `镜像推送 #${task.taskId}`, loading: false, error: '',
    data: { task, log: '' }, taskId: task.taskId, taskKind: 'push-image', pushMeta: pushMeta || task.pushMeta || null, logPosition: 0
  }
  render()
  void loadTaskLog(task.taskId, { initial: true }).then(() => {
    if (state.drawer?.type === 'task' && state.drawer.data?.task && !state.drawer.data.task.terminal) scheduleTaskPoll(task.taskId, 3000)
  })
}
async function submitPush(form) {
  const key = form.dataset.key, item = itemByKey(key)
  if (!item || !state.snapshot?.project?.path) return
  const drawer = state.drawer
  if (!drawer || drawer.type !== 'push') return
  const data = drawer.data || {}
  const parameter = data.parameter
  if (isPro(item)) throw new Error('PRO 环境禁止从 Hub 推送镜像')
  if (data.gated || pushGated(parameter)) {
    toast('该应用尚未配置镜像推送参数（lastParamFound=false），已拦截提交')
    render(); return
  }
  const values = new FormData(form), imageTag = normalizeImageTag(values.get('imageTag')), dstClusterId = Number(values.get('dstClusterId'))
  if (!imageTag || !Number.isInteger(dstClusterId) || dstClusterId <= 0) throw new Error('请选择有效的镜像 Tag 与目标集群')
  const target = data.targetClusters?.find(row => row.clusterId === dstClusterId)
  askConfirm('确认推送镜像', '推送会在目标集群创建真实任务。', `${imageTag} → ${target?.isPro ? '[正式] ' : ''}${target?.clusterName || dstClusterId}${target?.isPro ? ' · PRO' : ''}`, async () => {
    const result = await request('hub.pushAppImage', { confirmed: true, projectPath: state.snapshot.project.path, sourceAppId: item.appId, imageTag, dstClusterId, ccloudOrigin: safeOrigin(data.sourceAppUrl || item.appUrl) })
    if (!result.ok || !result.task) {
      if (state.drawer?.type === 'push' && state.drawer.key === key) {
        if (result.lastParamMissing || result.blocked) {
          state.drawer.data = { ...(state.drawer.data || {}), gated: true, parameter: { ...(state.drawer.data?.parameter || {}), lastParamFound: false }, sourceAppUrl: result.sourceAppUrl || state.drawer.data?.sourceAppUrl }
        }
        render()
      }
      if (result.outcomeUnknown) throw new Error(`${result.message || '推送结果未知'}（结果不确定，请先核对任务记录，勿重复提交）`)
      if (result.lastParamMissing) throw new Error(`${result.message || '推送被拦截'}（lastParamFound=false）`)
      throw new Error(buildErrorText(result))
    }
    const pushMeta = result.task.pushMeta || {
      sourceAppId: item.appId, sourceAppName: item.appName, remoteRepo: parameter.remoteRepo, imageName: parameter.imageName, imageTag,
      dstClusterId, dstClusterName: target?.clusterName || `Cluster ${dstClusterId}`
    }
    toast(result.message || '推送任务已创建')
    showPushTask(result.task, pushMeta)
  }, '确认推送')
}
async function submitDebug(form) {
  const key = form.dataset.key, item = itemByKey(key)
  if (!item || !state.snapshot?.project?.path) return
  if (isPro(item)) throw new Error('PRO 环境禁止本地调试')
  if (!isInternalCloudApp(item)) throw new Error('仅内网 CCloud 非 PRO 环境支持本地调试')
  const values = new FormData(form), matchExpression = String(values.get('matchExpression') || '').trim(), localAddr = String(values.get('localAddr') || '').trim()
  if (!matchExpression || !localAddr) throw new Error('请填写匹配表达式与本地地址')
  if (!isValidLocalAddr(localAddr)) throw new Error('本地地址必须包含端口（1-65535），例如 127.0.0.1:8080')
  const result = await request('hub.addLocalDebugConfig', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, envCategory: item.envCategory, envType: item.envType, envName: item.envName, matchExpression, localAddr })
  if (!result.ok) throw new Error(buildErrorText(result))
  if (state.drawer?.type === 'debug') state.drawer.data = { ...(state.drawer.data || {}), rules: result.rules }
  toast(result.message || '规则已添加'); render()
}
async function disableDebug(key, matchExpression) {
  const item = itemByKey(key)
  if (!item || isPro(item) || !state.snapshot?.project?.path) return
  askConfirm('确认停用本地调试', '停用后该流量规则将不再转发到本机。', matchExpression, async () => {
    const result = await request('hub.disableLocalDebugConfig', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, envCategory: item.envCategory, envType: item.envType, envName: item.envName, matchExpression })
    if (!result.ok) throw new Error(buildErrorText(result))
    if (state.drawer?.type === 'debug') state.drawer.data = { ...(state.drawer.data || {}), rules: result.rules }
    toast(result.message || '规则已停用'); render()
  }, '确认停用')
}
async function enableDebug(key, matchExpression, localIp) {
  const item = itemByKey(key)
  if (!item || isPro(item) || !isInternalCloudApp(item) || !state.snapshot?.project?.path) return
  askConfirm('确认启用本地调试', '启用后该流量规则会重新转发到本机地址。', `${matchExpression} → ${localIp}`, async () => {
    const result = await request('hub.addLocalDebugConfig', { projectPath: state.snapshot.project.path, appId: item.appId, clusterId: item.clusterId, envCategory: item.envCategory, envType: item.envType, envName: item.envName, matchExpression, localAddr: localIp })
    if (!result.ok) throw new Error(buildErrorText(result))
    if (state.drawer?.type === 'debug') state.drawer.data = { ...(state.drawer.data || {}), rules: result.rules }
    toast(result.message || '规则已启用'); render()
  }, '确认启用')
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
function openDbChangeDrawer(key, index) { return openDrawer('db-change', key, { dbIndex: index }) }
function dbAuditPayload(d, item, db) {
  const needDbaApproval = Boolean(d.needDbaApproval)
  const needVerify = Boolean(d.needVerify)
  const verifyStep = String(d.verifyStep || '').trim()
  return {
    projectPath: state.snapshot.project.path, clusterId: item.clusterId, resourceId: db.resourceId, engine: db.engine, sql: String(d.sql || ''),
    ...(needDbaApproval ? { needDbaApproval: true } : {}),
    ...(needVerify ? { needVerify: true, ...(verifyStep ? { verifyStep } : {}) } : {})
  }
}
async function auditDatabaseSqlDrawer() {
  const d = state.drawer
  if (!d || d.type !== 'db-change' || d.auditing || d.finalized || !state.snapshot?.project?.path) return
  const { item, db } = databaseAt(d.key, d.dbIndex ?? 0)
  if (!item || !db || !db.resourceId) return
  const form = app.querySelector('.drawer [data-form="db-change"]')
  if (form) {
    const sqlField = form.querySelector('[name="sql"]')
    const dbaField = form.querySelector('[name="needDbaApproval"]')
    const verifyCheck = form.querySelector('[name="needVerify"]')
    const verifyField = form.querySelector('[name="verifyStep"]')
    if (sqlField) d.sql = sqlField.value
    if (dbaField) d.needDbaApproval = Boolean(dbaField.checked)
    if (verifyCheck) d.needVerify = Boolean(verifyCheck.checked)
    if (verifyField) d.verifyStep = verifyField.value
  }
  if (!String(d.sql || '').trim()) { toast('请先输入待预审的 SQL 语句'); return }
  if (d.needVerify && !String(d.verifyStep || '').trim()) { toast('已勾选执行后验证，请填写验收步骤（verifyStep）'); return }
  d.auditing = true; d.auditError = ''; d.auditResult = null
  render()
  try {
    const result = await request('hub.auditDatabaseSql', dbAuditPayload(d, item, db))
    if (state.drawer && state.drawer === d) {
      d.auditResult = result
      if (!result?.ok) d.auditError = buildErrorText(result)
    }
  } catch (error) {
    if (state.drawer === d) d.auditError = error?.message || String(error)
  } finally {
    if (state.drawer === d) { d.auditing = false; render() }
  }
}
async function submitDatabaseChange(form) {
  const d = state.drawer
  if (!d || d.type !== 'db-change' || d.submitting || d.finalized) throw new Error('当前数据库变更已提交或正在提交，禁止重复提交')
  const key = form.dataset.key, index = Number(form.dataset.index), { item, db } = databaseAt(key, index)
  if (!item || !db || !state.snapshot?.project?.path || !db.resourceId) return
  if (!isDbChangeEligible(db)) throw new Error('该数据库类型或资源不满足数据库变更条件')
  const values = new FormData(form), sql = String(values.get('sql') || form.querySelector('[name="sql"]')?.value || '').trim(), needVerify = values.has('needVerify')
  if (!sql) throw new Error('请输入 SQL 语句')
  const needDbaApproval = values.has('needDbaApproval')
  d.sql = sql; d.needDbaApproval = needDbaApproval; d.needVerify = needVerify
  d.verifyStep = String(values.get('verifyStep') ?? d.verifyStep ?? '')
  const verifyStep = String(d.verifyStep || '').trim()
  if (needVerify && !verifyStep) throw new Error('已勾选执行后验证，请填写验收步骤（verifyStep）')
  if (d.auditResult?.passed !== true) throw new Error('请先完成 SQL 预审并通过后再提交')
  const payload = {
    projectPath: state.snapshot.project.path, clusterId: item.clusterId, resourceId: db.resourceId, engine: db.engine, sql,
    ...(needDbaApproval ? { needDbaApproval: true } : {}),
    ...(needVerify ? { needVerify: true, verifyStep } : {}),
    confirmed: true
  }
  askConfirm('确认创建数据库变更', d.auditResult.summary || 'SQL 预审已通过。', `${envLabel(item)} · ${db.engine} · ${db.identity} · ${needDbaApproval ? 'DBA 审批' : '默认审批策略'}${needVerify ? ` · 验收：${verifyStep}` : ''} · ${sql.slice(0, 80)}`, async () => {
    d.submitting = true; render()
    let result
    try { result = await request('hub.startDatabaseChange', payload) }
    finally { d.submitting = false }
    d.submitResult = result || null
    if (!result?.ok || result.outcome === 'failed') {
      render()
      throw new Error(buildErrorText(result || { message: '数据库变更创建失败' }))
    }
    if (result.outcome === 'started_confirmed') {
      d.finalized = Boolean(result.pipelineId || result.psdcloudId)
      toast(result.message || '数据库变更流水线已创建')
    } else {
      d.finalized = true
      toast(result.warning || result.message || '提交结果不确定，已禁止重复提交，请用只读状态检查核对')
    }
    render()
  }, '确认创建变更')
}
async function checkDbChangeStatus(useSummary) {
  const d = state.drawer
  if (!d || d.type !== 'db-change' || d.statusChecking || !state.snapshot?.project?.path) return
  const { item, db } = databaseAt(d.key, d.dbIndex ?? 0)
  if (!item || !db || !db.resourceId) return
  d.statusChecking = true; d.statusError = ''
  const submitted = d.submitResult
  d.statusResults = null
  render()
  try {
    let rows = []
    if (useSummary && submitted?.psdcloudId && submitted?.pipelineId) {
      const result = await request('hub.getPipelineSummary', { psdcloudId: submitted.psdcloudId, pipelineId: submitted.pipelineId, ccloudOrigin: safeOrigin(item.appUrl) })
      if (!result?.ok) throw new Error(buildErrorText(result))
      if (result.item) rows = [result.item]
    }
    if (!rows.length) {
      const result = await request('hub.searchDatabaseChangePipelines', { projectPath: state.snapshot.project.path, teamId: item.teamId, resourceId: db.resourceId })
      if (!result?.ok) throw new Error(buildErrorText(result))
      rows = result.pipelines || []
    }
    if (state.drawer === d) d.statusResults = rows
  } catch (error) {
    if (state.drawer === d) d.statusError = error?.message || String(error)
  } finally {
    if (state.drawer === d) { d.statusChecking = false; render() }
  }
}

function scheduleRender(delay = 220) {
  if (timers.render) clearTimeout(timers.render)
  timers.render = window.setTimeout(() => { timers.render = null; render() }, delay)
}
function closeDrawer() {
  clearTaskTimer()
  clearDeployTimer()
  if (timers.push) { clearTimeout(timers.push); timers.push = null }
  hideToast()
  state.drawer = null
  state.menu = ''
  render()
}
function modalLocked() { return Boolean(state.modal && (state.modal.busy || state.modal.submitting)) }
function closeModal() {
  if (modalLocked()) return
  state.modal = null
  render()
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
  if (target.dataset.close === 'drawer') { closeDrawer(); return }
  if (target.dataset.close === 'modal') { closeModal(); return }
  if (target.dataset.confirm !== undefined) { await runConfirmed(); return }
  const action = target.dataset.action
  if (action === 'refresh') { hideToast(); await loadProject(true); return }
  if (action === 'env-recheck') { await checkCliEnvironment(); return }
  if (action === 'init-config') { await initCcloudConfig(); return }
  if (action === 'toggle-remote-search') {
    state.remoteSearchOpen = !state.remoteSearchOpen
    state.templateSearchError = ''
    render()
    if (state.remoteSearchOpen) document.getElementById('template-keyword')?.focus()
    return
  }
  if (action === 'search-templates') { await searchBuildTemplates(); return }
  if (target.dataset.tabJump) { hideToast(); state.tab = target.dataset.tabJump; persistUi(); render(); return }
  if (target.dataset.tab) { hideToast(); state.tab = target.dataset.tab; persistUi(); render(); return }
  if (target.dataset.env) { hideToast(); state.env = target.dataset.env; persistUi(); render(); return }
  if (target.dataset.service) { hideToast(); state.expanded = state.expanded === target.dataset.service ? '' : target.dataset.service; persistUi(); render(); return }
  if (target.dataset.activeEnv) {
    hideToast()
    state.activeEnv[target.dataset.serviceName] = target.dataset.activeEnv
    persistUi()
    const selected = itemByKey(target.dataset.activeEnv)
    if (selected) void ensureRuntime(selected)
    render()
    return
  }
  if (target.dataset.menu) { state.menu = state.menu === target.dataset.menu ? '' : target.dataset.menu; render(); return }
  if (target.dataset.open) { openExternal(target.dataset.open); return }
  if (target.dataset.copy !== undefined) { await copy(target.dataset.copy); return }
  if (target.dataset.drawer) { await openDrawer(target.dataset.drawer, target.dataset.key); return }
  if (target.dataset.reloadDrawer) { await openDrawer(target.dataset.reloadDrawer, target.dataset.key, { forceRefresh: true }); return }
  if (target.dataset.versionDeploy) { await openDrawer('deploy', target.dataset.key, { versionId: target.dataset.versionDeploy }); return }
  if (target.dataset.versionDelete) { await deleteAppVersion(target.dataset.key, target.dataset.versionDelete); return }
  if (target.dataset.canaryControl) { await controlCanary(target.dataset.key, target.dataset.canaryControl); return }
  if (target.dataset.stopDeployPoll !== undefined) {
    clearDeployTimer()
    if (state.drawer?.type === 'deploy') {
      state.drawer.polling = false
      state.drawer.statusTone = 'neutral'
      state.drawer.statusText = `已停止自动轮询${state.drawer.statusText ? `（${state.drawer.statusText}）` : '，可手动刷新运行态'}`
      render()
    }
    return
  }
  if (target.dataset.pushTemplate) {
    const templateId = String(target.dataset.pushTemplate)
    const template = (state.snapshot?.buildTemplates || []).find(row => String(row.templateId) === templateId)
    const detail = state.snapshot?.templateDetails?.[templateId]
    const matchedAppId = detail?.matchedAppId || template?.matchedAppId
    const item = matchedAppId ? (state.snapshot?.apps || []).find(row => row.appId === matchedAppId) : null
    if (!item) { toast('未找到绑定应用，暂不能推镜像'); return }
    if (isPro(item)) { toast('PRO 环境禁止从 Hub 推送镜像'); return }
    const artifactKind = detail?.artifactKind || template?.artifactKind
    if (artifactKind !== 'image') { toast('该模板产物不是镜像，无法推送'); return }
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
    askConfirm('确认取消任务', '取消可能中断正在运行的构建或镜像推送。', `任务 #${taskId}`, async () => { const result = await request('hub.cancelBuild', { taskId }); if (!result.ok) throw new Error(buildErrorText(result)); toast(result.message || '任务已取消'); await refreshTask(taskId) }, '确认取消任务')
    return
  }
  if (target.dataset.debugDisable !== undefined) { await disableDebug(target.dataset.key, target.dataset.debugDisable); return }
  if (target.dataset.debugEnable !== undefined) { await enableDebug(target.dataset.key, target.dataset.debugEnable, target.dataset.debugIp || ''); return }
  if (target.dataset.dbStudio !== undefined) { await openDbStudio(target.dataset.key, Number(target.dataset.dbStudio)); return }
  if (target.dataset.dbChange !== undefined) { openDbChangeDrawer(target.dataset.key, Number(target.dataset.dbChange)); return }
  if (target.dataset.dbAudit !== undefined) { await auditDatabaseSqlDrawer(); return }
  if (target.dataset.dbStatusSearch !== undefined) { await checkDbChangeStatus(false); return }
  if (target.dataset.dbStatus !== undefined) { await checkDbChangeStatus(true); return }
})
app.addEventListener('change', async event => {
  const target = event.target
  if (target.id === 'project-select') { hideToast(); state.selected = target.value; persistSelection(); await loadProject(false); return }
  if (state.modal?.kind === 'build' && target.name === 'buildAppId') { state.modal.appId = target.value; return }
  if (state.modal?.kind === 'build' && target.name === 'incremental') { state.modal.incremental = target.checked; return }
  if (state.drawer?.type === 'db-change' && target.closest('[data-form="db-change"]')) {
    const d = state.drawer
    if (target.name === 'needVerify') d.needVerify = target.checked
    else if (target.name === 'needDbaApproval') d.needDbaApproval = target.checked
    else return
    d.auditResult = null; d.auditError = ''
    render()
  }
})
app.addEventListener('input', event => {
  const target = event.target
  if (state.modal?.kind === 'build' && target.name === 'buildBranch') {
    state.modal.branch = target.value
    if (target.value) target.title = target.value
    else target.removeAttribute('title')
    syncBranchMenu(target, true)
    return
  }
  if (target.id === 'search') {
    const cursor = target.selectionStart
    state.search = target.value; persistUi(); render()
    const next = document.getElementById('search')
    next?.focus(); next?.setSelectionRange(cursor, cursor)
    return
  }
  if (target.id === 'template-keyword') { state.templateSearchKeyword = target.value; return }
  if (state.drawer?.type === 'db-change' && target.closest('[data-form="db-change"]')) {
    const d = state.drawer
    if (target.name === 'sql') {
      d.sql = target.value
      d.auditResult = null
      d.auditError = ''
      scheduleRender()
    } else if (target.name === 'verifyStep') {
      d.verifyStep = target.value
    }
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
app.addEventListener('mouseover', event => {
  const target = tooltipTargetFrom(event.target)
  if (!target) return
  if (!tooltipContentFor(target)) {
    if (tooltipTarget === target) hideTooltip()
    return
  }
  if (tooltipTarget === target) return
  scheduleTooltip(target, 180)
})
app.addEventListener('mouseout', event => {
  const target = tooltipTargetFrom(event.target)
  if (!target) return
  if (event.relatedTarget && target.contains(event.relatedTarget)) return
  hideTooltip()
})
app.addEventListener('focusin', event => {
  const target = tooltipTargetFrom(event.target)
  if (!target) return
  scheduleTooltip(target, 0)
})
app.addEventListener('focusout', event => {
  const target = tooltipTargetFrom(event.target)
  if (!target) return
  if (event.relatedTarget && target.contains(event.relatedTarget)) return
  hideTooltip()
})
document.addEventListener('scroll', () => { if (tooltipTarget) hideTooltip() }, true)
window.addEventListener('resize', hideTooltip)
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') hideTooltip()
  if (event.key === 'Tab') {
    const scope = app.querySelector('.modal') || app.querySelector('.drawer')
    if (!scope) return
    const items = focusableIn(scope)
    if (!items.length) return
    const first = items[0], last = items[items.length - 1]
    const active = document.activeElement
    if (!scope.contains(active)) { event.preventDefault(); first.focus(); return }
    if (event.shiftKey && active === first) { event.preventDefault(); last.focus() }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus() }
    return
  }
  if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && event.target.closest?.('[role="tab"]')) {
    const tabs = [...app.querySelectorAll('.tabs [role="tab"]')]
    if (tabs.length < 2) return
    event.preventDefault()
    const index = Math.max(0, tabs.indexOf(event.target.closest('[role="tab"]')))
    const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]
    hideToast()
    state.tab = next.dataset.tab === 'builds' ? 'builds' : 'services'
    persistUi()
    render()
    document.getElementById(next.id)?.focus()
    return
  }
  if (event.key === 'Escape') {
    const openCombo = document.querySelector('.combo-menu:not([hidden])')
    if (openCombo) {
      const input = openCombo.closest('.combo-wrap')?.querySelector('input')
      if (input) syncBranchMenu(input, false)
      return
    }
    if (state.modal) { closeModal(); return }
    if (state.drawer) { closeDrawer(); return }
    if (state.menu) { state.menu = ''; render() }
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
  hideToast()
  persistUi()
  state.workspace = event
  if (state.selected === AUTO) {
    state.snapshot = null
    restoreUi()
    window.clearTimeout(state.workspaceTimer)
    state.workspaceTimer = window.setTimeout(() => void loadProject(false), 90)
  } else render()
})

async function boot() {
  await loadStore()
  await loadProjects()
  void syncTypography()
}
void boot()
orca.on('theme', () => {
  void syncTypography()
  positionPopover()
})
orca.on('editor.typography.changed', () => { void syncTypography() })

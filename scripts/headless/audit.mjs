import { spawn } from 'node:child_process'
import { writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const quick = process.argv.includes('--quick')
const outDir = process.env.AUDIT_SHOT_DIR || join(tmpdir(), 'ccloud-hub-audit-shots')
const port = Number(process.env.HARNESS_PORT || (quick ? 9600 + (process.pid % 300) : 9450))
const cdpPort = Number(process.env.CDP_PORT || (quick ? 9300 + (process.pid % 300) : 9224))
const profileDir = process.env.AUDIT_PROFILE || join(tmpdir(), quick ? `ccloud-hub-audit-chrome-${process.pid}` : 'ccloud-hub-audit-chrome')
await mkdir(outDir, { recursive: true })
const failures = []
const passes = []
const check = (cond, label, extra) => {
  if (cond) passes.push(label)
  else { failures.push({ label, extra }); console.log('FAIL:', label, extra !== undefined ? JSON.stringify(extra).slice(0, 500) : '') }
}

const server = spawn(process.execPath, [join(here, 'server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HARNESS_PORT: String(port) } })
await new Promise((resolve, reject) => {
  server.stdout.on('data', d => { if (String(d).includes('harness http')) resolve() })
  server.stderr.on('data', d => process.stderr.write(d))
  server.on('exit', code => reject(new Error(`server exited ${code}`)))
})
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`,
  'about:blank'
], { stdio: 'ignore' })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let targets
for (let i = 0; i < 60; i++) {
  try { targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()); if (targets.length) break } catch {}
  await sleep(100)
}
const target = targets.find(t => t.type === 'page')
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let nextId = 1
const pending = new Map()
let consoleErrors = []
ws.onmessage = ev => {
  const msg = JSON.parse(ev.data)
  if (msg.id) {
    const p = pending.get(msg.id); pending.delete(msg.id)
    if (msg.error) p?.reject(new Error(msg.error.message)); else p?.resolve(msg.result)
  } else if (msg.method === 'Runtime.exceptionThrown') {
    consoleErrors.push('exception: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text))
  } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    consoleErrors.push('console.error: ' + msg.params.args.map(a => a.value ?? a.description).join(' '))
  }
}
function send(method, params = {}) {
  const id = nextId++
  ws.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}
async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''))
  return r.result?.value
}
await send('Page.enable'); await send('Runtime.enable')
const baseUrl = `http://127.0.0.1:${port}/harness.html`
async function waitReady(maxLoops = 40) {
  for (let i = 0; i < maxLoops; i++) {
    const ready = await evalJs(`Boolean(document.querySelector('.content') && !document.querySelector('.skeleton'))`)
    if (ready) return true
    await sleep(100)
  }
  return false
}
async function load(width, height, dark, mode = 'ok') {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false })
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] })
  await send('Page.navigate', { url: `${baseUrl}?mode=${mode}` })
  await sleep(200)
  await evalJs(`localStorage.clear(); location.href = ${JSON.stringify(`${baseUrl}?mode=${mode}`)}; true`)
  await sleep(420)
  await waitReady()
  if (dark) await evalJs(`document.documentElement.classList.add('dark'); true`)
  await sleep(160)
}
async function loadKeep(width, height, dark, mode = 'ok') {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false })
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] })
  await send('Page.navigate', { url: `${baseUrl}?mode=${mode}` })
  await sleep(200)
  await waitReady()
  if (dark) await evalJs(`document.documentElement.classList.add('dark'); true`)
  await sleep(160)
}
async function capture(name) {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  await writeFile(`${outDir}/${name}.png`, Buffer.from(shot.data, 'base64'))
}
const measure = `(() => {
  const vw = window.innerWidth
  const offenders = []
  const skip = el => el.closest('.env-tabs') || el.closest('.drawer') || el.classList.contains('toast')
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden') continue
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) continue
    if (r.right > vw + 0.75 || r.left < -0.75) {
      if (!skip(el)) offenders.push({ tag: el.tagName, cls: typeof el.className === 'string' ? el.className.slice(0,60) : '', left: +r.left.toFixed(1), right: +r.right.toFixed(1), sw: el.scrollWidth, cw: el.clientWidth, text: (el.textContent||'').slice(0,30) })
    }
  }
  const content = document.querySelector('.content')
  const drawer = document.querySelector('.drawer')
  const pop = document.querySelector('.popover')
  const tooltipSel = '.project-select, .strip-branch, .strip-copy, .service-name, .service-title-button, .env-meta span, .env-tab, .app-label, .meta, .meta.mono, .db-copy strong, .db-copy code, .drawer-title small, .copy-row code, .copy-row strong, .kv > span, .kv b.value, .value.mono, .build-card h3, .build-task-text, .copy-full, .build-template-name, .build-target, .image-full, .image-digest, .image-ref strong, .version-line span, .pod-head strong, .version-head strong, .execution-head strong, .version-meta.mono, .state-badge, .apollo-chip, .field select, [data-full-text]'
  const tooltipNodes = [...document.querySelectorAll(tooltipSel)].filter(el => {
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || el.getClientRects().length === 0 || el.closest('.toast')) return false
    const explicit = (el.getAttribute('data-full-text') || '').trim()
    const text = (el.tagName === 'SELECT' ? (el.selectedOptions?.[0]?.textContent || '') : el.textContent || '').replace(/\\s+/g, ' ').trim()
    return Boolean(explicit || text)
  })
  const missingFullText = tooltipNodes.filter(el => !(el.getAttribute('data-full-text') || '').trim()).map(el => ({ tag: el.tagName, cls: typeof el.className === 'string' ? el.className.slice(0, 50) : '', text: el.textContent.replace(/\\s+/g, ' ').trim().slice(0, 50) })).slice(0, 8)
  const nativeTitles = tooltipNodes.filter(el => el.hasAttribute('title')).map(el => ({ tag: el.tagName, cls: typeof el.className === 'string' ? el.className.slice(0, 50) : '', title: el.getAttribute('title').slice(0, 60) })).slice(0, 8)
  return {
    missingFullText, nativeTitles, vw,
    docSW: document.documentElement.scrollWidth, docCW: document.documentElement.clientWidth,
    bodySW: document.body.scrollWidth, bodyCW: document.body.clientWidth,
    contentSW: content?.scrollWidth, contentCW: content?.clientWidth,
    offenders: offenders.slice(0, 10),
    drawerSW: drawer?.scrollWidth, drawerCW: drawer?.clientWidth,
    popSW: pop?.scrollWidth, popCW: pop?.clientWidth,
    popRight: pop ? Math.round(pop.getBoundingClientRect().right) : null,
    drawerOverflow: drawer ? [...drawer.querySelectorAll('*')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > vw + 0.75 && !el.closest('.log') && !el.closest('pre') }).slice(0,5).map(el => ({ tag: el.tagName, cls: typeof el.className === 'string' ? el.className.slice(0,40) : '', right: +el.getBoundingClientRect().right.toFixed(1) })) : []
  }
})()`
const overflowOf = m => m.docSW > m.docCW || m.bodySW > m.bodyCW || (m.contentSW || 0) > (m.contentCW || 0) || m.offenders.length > 0 || (m.drawerSW || 0) > (m.drawerCW || 0) || (m.popSW || 0) > (m.popCW || 0) || m.drawerOverflow.length > 0 || (m.popRight !== null && m.popRight > m.vw + 0.75)
async function checkMeasure(label, allowTitles = false) {
  const m = await evalJs(measure)
  check(!overflowOf(m), `overflow: ${label}`, m)
  if (!allowTitles) check((m.missingFullText?.length || 0) === 0 && (m.nativeTitles?.length || 0) === 0, `tooltips data-full-text + no native titles: ${label}`, { missingFullText: m.missingFullText, nativeTitles: m.nativeTitles })
  return m
}
const click = sel => evalJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true })()`)
const wait = ms => sleep(ms)

async function runTooltipChecks(tag, shotName) {
  const found = await evalJs(`(() => {
    const tip = document.getElementById('hub-tooltip')
    if (!tip) return { missing: true }
    const visible = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && !el.closest('.toast') }
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim()
    const sel = '.collapsed-service .service-name, .service-title-button, .strip-branch, .env-meta span, .env-tab, .meta.mono, .db-copy code, .build-card h3, .build-task-text'
    const candidates = [...document.querySelectorAll(sel)].filter(visible)
    const truncated = candidates.find(el => el.scrollWidth > el.clientWidth + 1 && norm(el.getAttribute('data-full-text')))
    const nontruncated = candidates.find(el => el.scrollWidth <= el.clientWidth + 1 && norm(el.getAttribute('data-full-text')) === norm(el.textContent) && norm(el.textContent))
    window.__tt = { truncated, nontruncated }
    return {
      truncated: truncated ? { text: norm(truncated.textContent), full: norm(truncated.getAttribute('data-full-text')), cls: typeof truncated.className === 'string' ? truncated.className : '', sw: truncated.scrollWidth, cw: truncated.clientWidth } : null,
      nontruncated: nontruncated ? { text: norm(nontruncated.textContent), cls: typeof nontruncated.className === 'string' ? nontruncated.className : '', sw: nontruncated.scrollWidth, cw: nontruncated.clientWidth } : null
    }
  })()`)
  check(!found.missing && Boolean(found.truncated), `tooltip truncated target ${tag}`, found)
  check(Boolean(found.nontruncated), `tooltip non-truncated target ${tag}`, found)
  if (!found.truncated || !found.nontruncated) return
  check(Boolean(found.truncated.full) && found.truncated.sw > found.truncated.cw + 1, `tooltip full text for truncated target ${tag}`, found)
  await evalJs(`(() => { const tip = document.getElementById('hub-tooltip'); if (tip) { tip.classList.remove('is-visible'); tip.setAttribute('aria-hidden', 'true') } window.__tt.nontruncated.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return true })()`)
  await wait(240)
  const nonPop = await evalJs(`(() => { const tip = document.getElementById('hub-tooltip'); return { visible: tip.classList.contains('is-visible'), ariaHidden: tip.getAttribute('aria-hidden'), text: tip.textContent, expected: window.__tt.nontruncated.getAttribute('data-full-text') } })()`)
  check(!nonPop.visible && nonPop.ariaHidden === 'true' && nonPop.text !== nonPop.expected, `tooltip suppressed for non-truncated ${tag}`, nonPop)
  await evalJs(`window.__tt.nontruncated.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); true`)
  await wait(30)
  await evalJs(`window.__tt.truncated.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); true`)
  await wait(250)
  const hover = await evalJs(`(() => { const tip = document.getElementById('hub-tooltip'); const r = tip.getBoundingClientRect(); const cs = getComputedStyle(tip); const cls = tip.className; const fontFamily = cs.fontFamily; tip.classList.remove('is-mono'); const baseFont = getComputedStyle(tip).fontFamily; tip.className = cls; const monoCls = tip.classList.contains('is-mono'); return { visible: tip.classList.contains('is-visible'), ariaHidden: tip.getAttribute('aria-hidden'), text: tip.textContent.replace(/\\s+/g, ' ').trim(), expected: (window.__tt.truncated.getAttribute('data-full-text') || '').replace(/\\s+/g, ' ').trim(), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height), vw: innerWidth, vh: innerHeight, position: cs.position, zIndex: cs.zIndex, pointerEvents: cs.pointerEvents, fontFamily, baseFont, monoCls, fontSize: cs.fontSize, overflowWrap: cs.overflowWrap, scrollWidth: tip.scrollWidth, clientWidth: tip.clientWidth, classes: tip.className } })()`)
  if (shotName) { await wait(40); await capture(shotName) }
  check(hover.visible && hover.ariaHidden === 'false' && hover.text === hover.expected, `tooltip shows full text on hover ${tag}`, hover)
  check(hover.position === 'fixed' && hover.zIndex === '200' && hover.pointerEvents === 'none', `tooltip fixed layer + pointer-events ${tag}`, hover)
  check(hover.left >= 0 && hover.right <= hover.vw && hover.top >= 0 && hover.bottom <= hover.vh && hover.width <= 300 && hover.scrollWidth <= hover.clientWidth + 1, `tooltip in bounds unclipped ${tag}`, hover)
  check(/sans|system-ui|Segoe|Helvetica|Arial|-apple-system/i.test(hover.baseFont) && (!hover.monoCls || hover.fontFamily !== hover.baseFont), `tooltip uses sans token + mono variant ${tag}`, hover)
  await evalJs(`window.__tt.truncated.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); true`)
  await wait(40)
  const hideOut = await evalJs(`(() => { const tip = document.getElementById('hub-tooltip'); return { visible: tip.classList.contains('is-visible'), ariaHidden: tip.getAttribute('aria-hidden') } })()`)
  check(!hideOut.visible && hideOut.ariaHidden === 'true', `tooltip hides on mouseout ${tag}`, hideOut)
  const focus = await evalJs(`(() => { const btn = document.querySelector('.strip-copy'); if (!btn) return { missing: true }; window.__focusinSeen = 0; btn.addEventListener('focusin', () => { window.__focusinSeen++ }, { once: true }); btn.focus(); if (!window.__focusinSeen) btn.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); return { missing: false, focused: document.activeElement === btn, nativeFocusEvent: window.__focusinSeen > 0 } })()`)
  await wait(70)
  const focusShown = await evalJs(`(() => { const tip = document.getElementById('hub-tooltip'); const r = tip.getBoundingClientRect(); const btn = document.querySelector('.strip-copy'); return { visible: tip.classList.contains('is-visible'), text: tip.textContent.replace(/\\s+/g, ' ').trim(), expected: (btn?.getAttribute('data-full-text') || '').replace(/\\s+/g, ' ').trim(), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), vw: innerWidth, vh: innerHeight } })()`)
  check(!focus.missing && focus.focused && focusShown.visible && Boolean(focusShown.expected) && focusShown.text === focusShown.expected && focusShown.left >= 0 && focusShown.right <= focusShown.vw && focusShown.top >= 0 && focusShown.bottom <= focusShown.vh, `tooltip shows on keyboard focus ${tag}`, { focus, focusShown })
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.querySelector('.strip-copy')?.blur(); true`)
  await wait(40)
  const hideEsc = await evalJs(`(() => { const tip = document.getElementById('hub-tooltip'); return { visible: tip.classList.contains('is-visible'), ariaHidden: tip.getAttribute('aria-hidden') } })()`)
  check(!hideEsc.visible && hideEsc.ariaHidden === 'true', `tooltip hides on Escape ${tag}`, hideEsc)
  await evalJs(`(() => { const c = document.getElementById('panel-content'); window.__ttScrollTop = c ? c.scrollTop : 0; window.__tt.truncated.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return true })()`)
  await wait(240)
  await evalJs(`(() => { const c = document.getElementById('panel-content'); window.__ttScrollBefore = document.getElementById('hub-tooltip').classList.contains('is-visible'); if (c) { c.scrollTop = (c.scrollTop || 0) + 4; c.dispatchEvent(new Event('scroll')); } return true })()`)
  await wait(60)
  const hideScroll = await evalJs(`(() => { const tip = document.getElementById('hub-tooltip'); const c = document.getElementById('panel-content'); const hidden = !tip.classList.contains('is-visible'); const ariaHidden = tip.getAttribute('aria-hidden'); if (c) c.scrollTop = window.__ttScrollTop || 0; window.__tt.truncated.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); return { wasVisible: Boolean(window.__ttScrollBefore), hidden, ariaHidden } })()`)
  check(hideScroll.wasVisible && hideScroll.hidden && hideScroll.ariaHidden === 'true', `tooltip hides on scroll ${tag}`, hideScroll)
  await wait(40)
}

async function checkSelectorTooltip(selector, tag, label) {
  const has = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return true })()`)
  await wait(250)
  const tt = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const tip = document.getElementById('hub-tooltip'); const r = tip.getBoundingClientRect(); const cs = getComputedStyle(tip); return { visible: tip.classList.contains('is-visible'), text: tip.textContent.replace(/\\s+/g, ' ').trim(), expected: (el?.getAttribute('data-full-text') || '').replace(/\\s+/g, ' ').trim(), breakAll: tip.classList.contains('is-break-all'), overflowWrap: cs.overflowWrap, width: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), vw: innerWidth, vh: innerHeight, sw: tip.scrollWidth, cw: tip.clientWidth } })()`)
  check(has && tt.visible && Boolean(tt.expected) && tt.text === tt.expected && tt.left >= 0 && tt.right <= tt.vw && tt.top >= 0 && tt.bottom <= tt.vh && tt.width <= 300 && tt.sw <= tt.cw + 1, `tooltip ${label} ${tag}`, tt)
  await evalJs(`document.querySelector(${JSON.stringify(selector)})?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); true`)
  await wait(30)
}

async function checkKvCompact(label) {
  const rows = await evalJs(`(() => {
    const drawer = document.querySelector('.drawer')
    if (!drawer) return null
    return [...drawer.querySelectorAll('.kv')].filter(kv => kv.getBoundingClientRect().width > 0).map(kv => {
      const labelEl = kv.querySelector(':scope > span')
      const value = kv.querySelector(':scope > .value, :scope > .copy-row.value, :scope > b.value, :scope > code.value')
      const code = value?.querySelector('code') || (value?.matches('code') ? value : null)
      const copy = value?.querySelector('button[data-copy]') || value?.querySelector('button')
      const kr = kv.getBoundingClientRect(), lr = labelEl?.getBoundingClientRect(), vr = value?.getBoundingClientRect()
      const cols = getComputedStyle(kv).gridTemplateColumns.split(' ').map(Number)
      const vs = value ? getComputedStyle(value) : null
      return {
        labelText: labelEl?.textContent.trim(), labelW: Math.round(lr?.width || 0), kvW: Math.round(kr.width),
        firstTrack: +cols[0]?.toFixed(1), secondTrack: cols[1] ? +cols[1].toFixed(1) : 0,
        valueW: Math.round(vr?.width || 0), valueAlign: vs?.textAlign || '', valueJustify: vs?.justifySelf || '',
        hasCode: Boolean(code), codeW: code ? Math.round(code.getBoundingClientRect().width) : 0, codeOverflow: code ? getComputedStyle(code).textOverflow : '',
        hasCopy: Boolean(copy), copyRightGap: copy ? Math.round(kr.right - copy.getBoundingClientRect().right) : null, copyFlex: copy ? getComputedStyle(copy).flex : ''
      }
    })
  })()`)
  check(Array.isArray(rows) && rows.length >= 1 && rows.every(row => row.labelW <= 72 && row.firstTrack <= 80 && row.secondTrack >= row.firstTrack * 2 && row.valueW > row.kvW * 0.55 && row.valueAlign === 'left' && row.valueJustify === 'stretch' && (!row.hasCode || (row.codeW >= 120 && row.codeOverflow === 'ellipsis')) && (!row.hasCopy || (Math.abs(row.copyRightGap) <= 1 && row.copyFlex === '0 0 auto'))), `kv compact left column ${label}`, rows)
  return rows
}

async function checkEmptyConfigFlow() {
  await load(360, 820, false, 'empty')
  const empty = await evalJs(`(() => { const n = document.querySelector('.notice'); const text = n?.textContent?.replace(/\\s+/g, ' ').trim() || ''; return { text: text.slice(0, 300), initBtn: Boolean(document.querySelector('[data-action="init-config"]')), refreshBtn: Boolean(document.querySelector('.notice [data-action="refresh"]')), emptyContent: document.querySelector('.empty')?.textContent, tellsClickInit: text.includes('点击下方按钮初始化') } })()`)
  check(empty.text?.includes('.ccloud.yml 已存在，但文件中暂无关联应用与构建模板') && empty.text?.includes('重新读取') && empty.text?.includes('ccloud-cli') && !empty.initBtn && empty.refreshBtn && !empty.tellsClickInit, 'empty config distinct explanation without init button', empty)
  await click('[data-tab="builds"]'); await wait(340)
  await checkMeasure('builds empty default')
  const emptyBuilds = await evalJs(`({ remoteCard: Boolean(document.querySelector('.remote-search-card')), keyword: Boolean(document.querySelector('#template-keyword')), searchBtn: Boolean(document.querySelector('[data-action="search-templates"]')), toggle: Boolean(document.querySelector('[data-action="toggle-remote-search"]')), cards: document.querySelectorAll('.build-card').length, empty: document.querySelector('.empty')?.textContent })`)
  check(emptyBuilds.remoteCard && emptyBuilds.keyword && emptyBuilds.searchBtn && !emptyBuilds.toggle && emptyBuilds.cards === 0 && emptyBuilds.empty?.includes('没有匹配的构建模板'), 'empty builds remote search expanded by default', emptyBuilds)
  await capture('builds-empty')
  await click('[data-action="search-templates"]'); await wait(360)
  const emptyFound = await evalJs(`({ cards: document.querySelectorAll('.build-card').length, extra: Boolean(document.querySelector('[data-template-id="9999"]')), remoteCard: Boolean(document.querySelector('.remote-search-card')), toggle: Boolean(document.querySelector('[data-action="toggle-remote-search"]')), toast: document.getElementById('toast')?.textContent })`)
  check(emptyFound.cards === 1 && emptyFound.extra && !emptyFound.remoteCard && emptyFound.toggle, 'empty builds remote search resolves templates', emptyFound)
  await checkMeasure('builds empty result')
}


async function tokensSnapshot() {
  return evalJs(`(() => {
    const root = getComputedStyle(document.documentElement)
    const probe = v => { const d = document.createElement('div'); d.style.color = 'var(' + v + ')'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c }
    return { scale: root.getPropertyValue('--hub-font-scale').trim(), inlineMono: document.documentElement.style.getPropertyValue('--hub-mono'),
      success: probe('--hub-success'), warn: probe('--hub-warn'), dev: probe('--hub-dev'), fat: probe('--hub-fat'), logBg: probe('--hub-log-bg'),
      bodyFont: getComputedStyle(document.body).fontFamily, bodySize: getComputedStyle(document.body).fontSize, bodyColor: getComputedStyle(document.body).color,
      classes: document.documentElement.className }
  })()`)
}
async function runTypographyChecks(tag, width, dark) {
  await click('.env-tabs .env-tab.env-fat'); await wait(200)
  const initial = await evalJs(`(() => { const root = getComputedStyle(document.documentElement); const probe = document.createElement('pre'); probe.className = 'log'; probe.textContent = 'x'; document.body.appendChild(probe); const logFont = getComputedStyle(probe).fontFamily; probe.remove(); return { scale: root.getPropertyValue('--hub-font-scale').trim(), inlineMono: document.documentElement.style.getPropertyValue('--hub-mono'), bodySize: parseFloat(getComputedStyle(document.body).fontSize), bodyFont: getComputedStyle(document.body).fontFamily, logFont } })()`)
  check(initial.scale === '1' && Math.abs(initial.bodySize - 13) < 0.05, `typography default scale ${tag}`, initial)
  check(initial.inlineMono === '' && !/EditorMonoTest/.test(initial.bodyFont), `typography default mono ${tag}`, initial)
  await evalJs(`window.__setTypography({ cssFontFamily: '"EditorMonoTest", monospace' }); true`); await wait(120)
  const monoSet = await evalJs(`(() => { const probe = document.createElement('pre'); probe.className = 'log'; document.body.appendChild(probe); const logFont = getComputedStyle(probe).fontFamily; probe.remove(); const code = document.querySelector('.db-copy code'); return { inlineMono: document.documentElement.style.getPropertyValue('--hub-mono'), logFont, codeFont: code ? getComputedStyle(code).fontFamily : '', bodyFont: getComputedStyle(document.body).fontFamily } })()`)
  check(/EditorMonoTest/.test(monoSet.inlineMono) && /EditorMonoTest/.test(monoSet.logFont) && /EditorMonoTest/.test(monoSet.codeFont), `typography mono follows editor font ${tag}`, monoSet)
  check(!/EditorMonoTest/.test(monoSet.bodyFont), `typography ui font stays sans ${tag}`, monoSet)
  await evalJs(`window.__setTypography({ fontSize: 9 }); true`); await wait(120)
  const small = await evalJs(`(() => { const probe = document.createElement('pre'); probe.className = 'log'; document.body.appendChild(probe); const o = { scale: getComputedStyle(document.documentElement).getPropertyValue('--hub-font-scale').trim(), bodySize: parseFloat(getComputedStyle(document.body).fontSize), logSize: parseFloat(getComputedStyle(probe).fontSize) }; probe.remove(); return o })()`)
  check(small.scale === '0.8' && Math.abs(small.bodySize - 10.4) < 0.05 && Math.abs(small.logSize - 8.8) < 0.05, `typography scale clamps low ${tag}`, small)
  await evalJs(`window.__setTypography({ fontSize: 26 }); true`); await wait(140)
  const big = await evalJs(`(() => { const probe = document.createElement('pre'); probe.className = 'log'; document.body.appendChild(probe); const o = { scale: getComputedStyle(document.documentElement).getPropertyValue('--hub-font-scale').trim(), bodySize: parseFloat(getComputedStyle(document.body).fontSize), logSize: parseFloat(getComputedStyle(probe).fontSize) }; probe.remove(); return o })()`)
  check(big.scale === '1.5' && Math.abs(big.bodySize - 19.5) < 0.05 && Math.abs(big.logSize - 16.5) < 0.05, `typography scale clamps high ${tag}`, big)
  await checkMeasure(`typo1.5 services ${tag}`)
  await capture(`typo-scale15-services-${tag}`)
  await click('.selected-env-body [data-menu]'); await wait(130)
  await checkMeasure(`typo1.5 menu ${tag}`)
  await capture(`typo-scale15-menu-${tag}`)
  await evalJs(`document.querySelector('.popover [data-drawer="runtime"]').click(); true`); await wait(320)
  await checkMeasure(`typo1.5 runtime ${tag}`)
  await capture(`typo-scale15-runtime-${tag}`)
  await click('.drawer [data-close="drawer"]'); await wait(90)
  await click('[data-tab="builds"]'); await wait(460)
  await checkMeasure(`typo1.5 builds ${tag}`)
  const headIdle15 = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('.build-card')].filter(c => c.querySelector('[data-build]'))
    return cards.map(c => {
      const head = c.querySelector('.build-head')
      const hr = head.getBoundingClientRect()
      const h3 = head.querySelector('h3')?.getBoundingClientRect()
      const badge = head.querySelector('.build-badge')?.getBoundingClientRect()
      const tplBtn = head.querySelector('.build-tpl-open')?.getBoundingClientRect()
      const actions = head.querySelector('.build-actions')?.getBoundingClientRect()
      return {
        id: c.dataset.templateId,
        headOverflow: head.scrollWidth > head.clientWidth + 1,
        cardOverflow: c.scrollWidth > c.clientWidth + 1,
        singleLine: hr.height <= 42,
        tplBtnSize: tplBtn ? { w: Math.round(tplBtn.width), h: Math.round(tplBtn.height), inside: tplBtn.right <= hr.right + 1 } : null,
        actionsInside: actions ? actions.right <= hr.right + 1 : false,
        h3Inside: h3 ? h3.width >= 12 : false,
        badgeSingleLine: badge ? badge.height <= 34 : false
      }
    })
  })()`)
  check(headIdle15.length >= 3 && headIdle15.every(r => !r.headOverflow && !r.cardOverflow && r.singleLine && r.actionsInside && r.h3Inside && r.badgeSingleLine && (!r.tplBtnSize || (r.tplBtnSize.w === 20 && r.tplBtnSize.h === 20 && r.tplBtnSize.inside))), `typo1.5 builds idle head layout ${tag}`, headIdle15)
  await capture(`typo-scale15-builds-${tag}`)
  // Also verify 1.5x running build card + super-long template name has zero horizontal overflow
  const hasRunning15 = await evalJs(`Boolean(document.querySelector('.build-card .build-cancel-button'))`)
  if (!hasRunning15) {
    await click('.build-card [data-build]'); await wait(160)
    await evalJs(`document.querySelector('.modal form[data-form="build"]').requestSubmit(); true`); await wait(300)
    await click('.drawer [data-close="drawer"]'); await wait(120)
  }
  await evalJs(`(() => {
    const runningCard = [...document.querySelectorAll('.build-card')].find(c => c.querySelector('.build-cancel-button'))
    const h3 = runningCard?.querySelector('h3')
    if (h3) h3.textContent = 'super-long-enterprise-build-template-name-for-narrow-15x-overflow-check-2026'
    return true
  })()`)
  await checkMeasure(`typo1.5 builds running ${tag}`)
  const headRun15 = await evalJs(`(() => {
    const c = [...document.querySelectorAll('.build-card')].find(card => card.querySelector('.build-cancel-button'))
    const head = c?.querySelector('.build-head')
    if (!c || !head) return null
    const hr = head.getBoundingClientRect()
    const tplBtn = head.querySelector('.build-tpl-open')?.getBoundingClientRect()
    const actions = head.querySelector('.build-actions')?.getBoundingClientRect()
    const startBtn = head.querySelector('.build-start-button')?.getBoundingClientRect()
    const cancelBtn = head.querySelector('.build-cancel-button')?.getBoundingClientRect()
    return {
      headOverflow: head.scrollWidth > head.clientWidth + 1,
      cardOverflow: c.scrollWidth > c.clientWidth + 1,
      singleLine: hr.height <= 42,
      tplBtnOk: Boolean(tplBtn && Math.round(tplBtn.width) === 20 && Math.round(tplBtn.height) === 20 && tplBtn.right <= hr.right + 1),
      actionsInside: Boolean(actions && actions.right <= hr.right + 1),
      buttonsSingleLine: Boolean(startBtn && cancelBtn && startBtn.height <= 36 && cancelBtn.height <= 36)
    }
  })()`)
  check(Boolean(headRun15 && !headRun15.headOverflow && !headRun15.cardOverflow && headRun15.singleLine && headRun15.tplBtnOk && headRun15.actionsInside && headRun15.buttonsSingleLine), `typo1.5 builds running long-name head layout ${tag}`, headRun15)
  await capture(`typo-scale15-builds-running-${tag}`)
  await evalJs(`window.__setTypography({ cssFontFamily: '', fontSize: 13 }); true`); await wait(130)
  const reset = await evalJs(`(() => { const probe = document.createElement('pre'); probe.className = 'log'; document.body.appendChild(probe); const o = { scale: getComputedStyle(document.documentElement).getPropertyValue('--hub-font-scale').trim(), inlineMono: document.documentElement.style.getPropertyValue('--hub-mono'), bodySize: parseFloat(getComputedStyle(document.body).fontSize), logFont: getComputedStyle(probe).fontFamily }; probe.remove(); o.cssMono = getComputedStyle(document.documentElement).getPropertyValue('--hub-mono').trim(); return o })()`)
  check(reset.scale === '1' && reset.inlineMono === '' && Math.abs(reset.bodySize - 13) < 0.05 && !/EditorMonoTest/.test(reset.logFont) && reset.cssMono.includes('ui-monospace'), `typography resets ${tag}`, reset)
  await click('[data-tab="services"]'); await wait(200)
}
async function runThemeCheck(tag, dark) {
  const before = await tokensSnapshot()
  await evalJs(`window.__setTheme(${JSON.stringify(dark ? 'light' : 'dark')}); true`); await wait(80)
  const after = await tokensSnapshot()
  check(after.classes.includes(dark ? 'light' : 'dark') && after.success !== before.success && after.warn !== before.warn && after.dev !== before.dev && after.fat !== before.fat && after.logBg !== before.logBg, `theme event updates tokens ${tag}`, { before, after })
  await evalJs(`window.__setTheme(${JSON.stringify(dark ? 'dark' : 'light')}); true`); await wait(80)
  const restored = await tokensSnapshot()
  check(restored.success === before.success && restored.warn === before.warn && restored.dev === before.dev && restored.fat === before.fat && restored.bodyColor === before.bodyColor, `theme event restores tokens ${tag}`, { before, restored })
}
async function runStorageChecks(tag, width, dark) {
  await click('[data-env="prod"]'); await wait(140)
  await evalJs(`(() => { const el = document.querySelector('#search'); el.value = 'demo-cloud'; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  await wait(230)
  const stored = await evalJs(`(() => { const all = JSON.parse(localStorage.getItem('__orca_storage_mock__') || '{}'); const settings = all['ccloud-hub:webview:v4']; const found = settings ? Object.entries(settings).find(([k, v]) => v && v.env === 'prod' && v.search === 'demo-cloud' && v.tab === 'services') : null; return { hasSettings: Boolean(settings), found: found ? { path: found[0], env: found[1].env, search: found[1].search, tab: found[1].tab } : null, selected: settings?.__selected ?? null } })()`)
  check(stored.hasSettings && stored.found?.env === 'prod' && stored.found?.search === 'demo-cloud' && stored.found?.tab === 'services', `storage persisted via orca.storage ${tag}`, stored)
  await loadKeep(width, 820, dark)
  const restored = await evalJs(`({ search: document.querySelector('#search')?.value, envProd: document.querySelector('[data-env="prod"]')?.getAttribute('aria-pressed'), tab: document.querySelector('.tabs [role="tab"][aria-selected="true"]')?.dataset.tab })`)
  check(restored.search === 'demo-cloud' && restored.envProd === 'true' && restored.tab === 'services', `storage restores ui after reload ${tag}`, restored)
  await evalJs(`(() => { const sel = document.querySelector('#project-select'); sel.value = '/tmp/other-project'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
  for (let i = 0; i < 30; i++) {
    const loaded = await evalJs(`Boolean(window.__requests.some(r => r.name === 'hub.loadProject' && r.input && r.input.mode === 'manual' && r.input.path === '/tmp/other-project')) && !document.querySelector('.skeleton')`)
    if (loaded) break
    await wait(100)
  }
  await wait(240)
  const switched = await evalJs(`(() => { const all = JSON.parse(localStorage.getItem('__orca_storage_mock__') || '{}'); const settings = all['ccloud-hub:webview:v4']; const req = window.__requests.filter(r => r.name === 'hub.loadProject').slice(-1)[0]?.input; return { req, selected: settings?.__selected, project: document.querySelector('#project-select')?.value } })()`)
  check(switched.req?.mode === 'manual' && switched.req?.path === '/tmp/other-project' && switched.selected === '/tmp/other-project' && switched.project === '/tmp/other-project', `storage selected project switch ${tag}`, switched)
  await click('[data-tab="builds"]'); await wait(480)
  const beforeReload = await evalJs(`(() => { const all = JSON.parse(localStorage.getItem('__orca_storage_mock__') || '{}'); const settings = all['ccloud-hub:webview:v4']; return { selected: settings?.__selected, tab: settings?.['/tmp/other-project']?.tab } })()`)
  check(beforeReload.selected === '/tmp/other-project' && beforeReload.tab === 'builds', `storage tab persisted for other project ${tag}`, beforeReload)
  await loadKeep(width, 820, dark)
  const afterReload = await evalJs(`({ project: document.querySelector('#project-select')?.value, tab: document.querySelector('.tabs [role="tab"][aria-selected="true"]')?.dataset.tab })`)
  check(afterReload.project === '/tmp/other-project' && afterReload.tab === 'builds', `storage restores selected project + tab ${tag}`, afterReload)
}
async function runAdditional(tag, width, dark) {
  await runTypographyChecks(tag, width, dark)
  await runThemeCheck(tag, dark)
  await runStorageChecks(tag, width, dark)
}
async function runPushSuccessFlow() {
  await load(360, 820, false)
  await click('.selected-env-body [data-menu]'); await wait(100)
  await click('.popover [data-drawer="push"]'); await wait(280)
  await evalJs(`(() => { const sel = document.querySelector('.drawer form[data-form="push"] [name="dstClusterId"]'); sel.value = '101'; document.querySelector('.drawer form[data-form="push"]').requestSubmit(); return true })()`); await wait(110)
  const confirm = await evalJs(`({ open: Boolean(document.querySelector('.modal')), label: document.querySelector('.modal [data-confirm]')?.textContent, detail: document.querySelector('.modal .danger-copy')?.textContent, focused: document.querySelector('.modal')?.contains(document.activeElement) })`)
  check(confirm.open && confirm.label === '确认推送' && confirm.detail?.includes('[正式]') && confirm.focused, 'push confirm label + modal focus', confirm)
  await click('.modal [data-confirm]'); await wait(270)
  const pushTask = await evalJs(`(() => { const t = document.getElementById('toast'), d = document.querySelector('.drawer'); const tr = t.getBoundingClientRect(), dr = d ? d.getBoundingClientRect() : null; const logText = d?.querySelector('.log')?.textContent || ''; return { toastShow: t.classList.contains('show'), toastAbove: t.classList.contains('above-drawer'), toastBottom: Math.round(tr.bottom), toastTop: Math.round(tr.top), drawerTop: dr ? Math.round(dr.top) : null, title: document.querySelector('.drawer-title strong')?.textContent, hasRefresh: Boolean(d?.querySelector('[data-refresh-task]')), logClean: logText.includes('line1 ok') && !logText.includes(String.fromCharCode(27)) && !logText.includes('[32m') && !logText.includes('[0m'), logSample: logText.slice(0, 60), text: d?.textContent?.replace(/\s+/g, ' ').slice(0, 160) } })()`)
  check(pushTask.title === '任务状态与日志' && pushTask.hasRefresh && pushTask.logClean && pushTask.toastShow && pushTask.toastAbove && pushTask.toastBottom <= pushTask.drawerTop + 1 && pushTask.toastTop >= 0, 'push task toast above drawer + ANSI stripped log', pushTask)
  await click('.drawer [data-refresh-task]'); await wait(270)
  const done = await evalJs(`(() => { const d = document.querySelector('.drawer'); const text = d?.textContent?.replace(/\\s+/g, ' '); const logText = d?.querySelector('.log')?.textContent || ''; const successes = [...(d?.querySelectorAll('.notice.success') || [])].map(n => n.textContent.replace(/\\s+/g, ' ').trim()); return { snippet: text?.slice(-260), success: Boolean(text && text.includes('推送成功') && text.includes('已推送 registry.example.invalid/demo-org/demo-service:20261228.1 → ccloud-pro (#101)')), noticeCount: successes.length, successes, logClean: logText.includes('line1 ok') && !logText.includes(String.fromCharCode(27)) && !logText.includes('[32m'), noNoImage: !text?.includes('无镜像构建已完成') } })()`)
  check(done.success && done.noticeCount === 1 && done.successes[0]?.includes('推送成功') && done.successes[0]?.includes('已推送 registry.example.invalid/demo-org/demo-service:20261228.1 → ccloud-pro (#101)') && done.logClean && done.noNoImage, 'push success merged single callout without noImage hint + ANSI stripped log', done)
  await click('.drawer [data-close="drawer"]'); await wait(80)
}
async function runRuntimeRetryFlow() {
  await load(360, 820, false)
  await evalJs(`window.__runtimeFailures = 2; window.__requests = []; true`)
  await click('.service.expanded .env-tab.env-dev'); await wait(320)
  const pill = await evalJs(`({ text: document.querySelector('.health-pill')?.textContent, cls: document.querySelector('.health-pill')?.className, active: document.querySelector('.env-tab[aria-pressed="true"]')?.textContent, reqs: window.__requests.filter(r => r.name === 'hub.getAppRuntime').map(r => r.input) })`)
  check(pill.text?.includes('异常 · 重试') && pill.cls?.includes('is-unhealthy'), 'runtime failure shows retry pill', pill)
  await click('.health-pill'); await wait(300)
  const firstDrawer = await evalJs(`({ error: document.querySelector('.drawer .notice.error')?.textContent?.replace(/\s+/g, ' '), retry: Boolean(document.querySelector('.drawer [data-reload-drawer="runtime"]')), pods: document.querySelectorAll('.drawer .pod-card').length, reqs: window.__requests.filter(r => r.name === 'hub.getAppRuntime').map(r => r.input) })`)
  check(Boolean(firstDrawer.error) && firstDrawer.retry && firstDrawer.pods === 0, 'runtime drawer error offers retry', firstDrawer)
  check(firstDrawer.reqs.some(r => r.forceRefresh === true), 'runtime drawer request forceRefresh', firstDrawer.reqs)
  await click('.drawer [data-reload-drawer="runtime"]'); await wait(330)
  const retried = await evalJs(`({ error: Boolean(document.querySelector('.drawer .notice.error')), pods: document.querySelectorAll('.drawer .pod-card').length, last: window.__requests.filter(r => r.name === 'hub.getAppRuntime').slice(-1)[0]?.input })`)
  check(!retried.error && retried.pods === 2 && retried.last?.forceRefresh === true, 'runtime retry succeeds with forceRefresh', retried)
  await click('.drawer [data-reload-drawer="runtime"]'); await wait(300)
  const refreshed = await evalJs(`({ pods: document.querySelectorAll('.drawer .pod-card').length, last: window.__requests.filter(r => r.name === 'hub.getAppRuntime').slice(-1)[0]?.input })`)
  check(refreshed.pods === 2 && refreshed.last?.forceRefresh === true, 'runtime drawer refresh uses forceRefresh', refreshed)
  await click('.drawer [data-close="drawer"]'); await wait(80)
}
async function runUnsupportedDebugFlow() {
  await load(360, 820, false)
  const app = { appId: 'ffff000011112222333344445555666677778888', appName: 'sandbox-api-test', clusterId: 77, clusterName: '外部集群', teamId: 't1', teamName: 'Other', projectId: 'p', projectName: 'demo', envName: 'dev', envType: 'dev', displayName: 'dev', envCategory: 'test', appUrl: 'https://external.example.com/app', databases: [] }
  await evalJs(`window.__extraApps = [${JSON.stringify(app)}]; window.__extraDetails = { '77:${app.appId}': { clusterName: '外部集群', databases: [] } }; true`)
  await click('[data-action="refresh"]'); await wait(480)
  await evalJs(`(() => { const el = document.querySelector('#search'); el.value = 'sandbox'; el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`); await wait(200)
  const found = await evalJs(`({ cards: document.querySelectorAll('.service').length, collapsed: document.querySelectorAll('.service.collapsed .collapsed-service[data-service="sandbox-api"]').length, expanded: document.querySelectorAll('.service.expanded').length })`)
  check(found.cards === 1 && found.collapsed === 1 && found.expanded === 0, 'unsupported app grouped collapsed', found)
  await click('.service.collapsed .collapsed-service'); await wait(220)
  await click('.selected-env-body [data-menu]'); await wait(110)
  const menu = await evalJs(`(() => { const btn = document.querySelector('.popover [data-drawer="debug"]'); return { exists: Boolean(btn), disabled: btn?.disabled, title: btn?.title, text: btn?.textContent?.trim() } })()`)
  check(menu.exists && menu.disabled && /仅内网/.test(menu.title || '') && menu.text.includes('当前环境不支持'), 'unsupported local debug menu disabled with reason', menu)
  await evalJs(`(() => { const btn = document.querySelector('.popover [data-drawer="debug"]'); btn.disabled = false; btn.click(); return true })()`); await wait(180)
  const drawer = await evalJs(`({ title: document.querySelector('.drawer-title strong')?.textContent, text: document.querySelector('.drawer')?.textContent?.replace(/\s+/g, ' ') })`)
  check(drawer.title === '本地调试' && drawer.text?.includes('当前环境不支持本地调试'), 'unsupported local debug drawer notice', drawer)
  await click('.drawer [data-close="drawer"]'); await wait(80)
}
async function runMultiProFlow() {
  await load(360, 820, false)
  const base = { appName: 'demo-cloud-schedule-server-pro', clusterId: 102, clusterName: '集群B', teamId: 't', teamName: 'Demo-Team', projectId: 'p', projectName: 'demo', envName: 'pro', envType: 'pro', displayName: 'PRO', envCategory: 'prod', appUrl: 'http://ccloud.cvte.com/project/apps?appid=x', databases: [] }
  const a = { ...base, appId: 'aaa2010000000000000000000000000000000001', clusterId: 102 }
  const b = { ...base, appId: 'bbb2020000000000000000000000000000000002', clusterId: 103 }
  await evalJs(`window.__extraApps = [${JSON.stringify(a)}, ${JSON.stringify(b)}]; window.__extraDetails = { '102:${a.appId}': { clusterName: '集群B', databases: [] }, '103:${b.appId}': { clusterName: '集群B', databases: [] } }; true`)
  await click('[data-action="refresh"]'); await wait(480)
  const labels = await evalJs(`(() => { const card = document.querySelector('.service.expanded'); return { title: card?.querySelector('.service-title-button')?.textContent, tabs: [...(card?.querySelectorAll('.env-tab') || [])].map(el => el.textContent.trim()) } })()`)
  const proLabels = (labels.tabs || []).filter(t => t.startsWith('PRO'))
  check(labels.title?.includes('demo-cloud-schedule-server') && proLabels.length === 3 && proLabels.includes('PRO · 阿里云新集群') && proLabels.includes('PRO · 集群B') && proLabels.includes('PRO · #bbb202'), 'multi PRO labels disambiguated by cluster then appId', labels)
}
async function runPopoverFlipFlow() {
  await load(360, 460, false)
  await evalJs(`(() => { const cards = [...document.querySelectorAll('.service.collapsed .collapsed-service')]; const last = cards[cards.length - 1]; last.click(); return true })()`)
  await wait(260)
  await evalJs(`(() => { const c = document.getElementById('panel-content'); c.scrollTop = c.scrollHeight; return true })()`); await wait(150)
  await evalJs(`document.querySelector('.selected-env-body [data-menu]').click(); true`); await wait(150)
  const pop = await evalJs(`(() => { const el = document.querySelector('.popover'); if (!el) return null; const r = el.getBoundingClientRect(); return { up: el.classList.contains('is-up'), top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), innerH: window.innerHeight, innerW: window.innerWidth } })()`)
  check(Boolean(pop && pop.up && pop.top >= -1 && pop.bottom <= pop.innerH + 1), 'popover flips up near bottom', pop)
  await checkMeasure('popover-up')
}
async function runDraftPreservationFlow() {
  await load(360, 820, false)
  await click('[data-tab="builds"]'); await wait(460)
  const tokens = await evalJs(`(() => { const req = window.__requests.filter(r => r.name === 'hub.loadAppDetails').slice(-1)[0]?.input || {}; return { requestToken: req.requestToken, projectPath: req.projectPath } })()`)
  check(Boolean(tokens.requestToken && tokens.projectPath), 'draft setup token captured', tokens)
  await click('[data-action="toggle-remote-search"]'); await wait(180)
  await evalJs(`(() => { const el = document.querySelector('#template-keyword'); el.value = 'bank-ui-draft'; el.dispatchEvent(new Event('input', { bubbles: true })); el.focus(); const c = document.getElementById('panel-content'); c.scrollTop = 160; return true })()`)
  await wait(140)
  const beforeBuild = await evalJs(`(() => { const c = document.getElementById('panel-content'); return { scrollTop: c.scrollTop, active: document.activeElement?.id, value: document.querySelector('#template-keyword')?.value } })()`)
  check(beforeBuild.active === 'template-keyword' && beforeBuild.value === 'bank-ui-draft', 'draft setup focused input', beforeBuild)
  await evalJs(`(() => { const base = window.__envelope.result.result.templateDetails['9003']; const latestBuild = { ...(base.latestBuild || {}), taskId: 100099, stateDesc: '成功', phase: 'succeeded', terminal: true }; window.__emit('plugin:hub.buildTemplatesUpdated', { projectPath: ${JSON.stringify(tokens.projectPath)}, requestToken: ${JSON.stringify(tokens.requestToken)}, templateDetails: { '9003': { ...base, latestBuild } } }); return true })()`)
  await wait(200)
  const afterBuild = await evalJs(`(() => { const c = document.getElementById('panel-content'); const card = document.querySelector('.build-card[data-template-id="9003"]'); return { scrollTop: c.scrollTop, active: document.activeElement?.id, value: document.querySelector('#template-keyword')?.value, changed: Boolean(card?.textContent?.includes('100099')) } })()`)
  check(afterBuild.changed, 'buildTemplatesUpdated re-renders changed content', afterBuild)
  check(afterBuild.value === 'bank-ui-draft' && afterBuild.active === 'template-keyword' && Math.abs(afterBuild.scrollTop - beforeBuild.scrollTop) <= 2, 'buildTemplatesUpdated preserves draft/focus/scroll', { beforeBuild, afterBuild })
  await click('[data-tab="services"]'); await wait(240)
  await click('.selected-env-body [data-menu]'); await wait(100)
  await click('.popover [data-drawer="databases"]'); await wait(220)
  await click('.drawer [data-db-change]'); await wait(160)
  const tokens2 = await evalJs(`(() => { const req = window.__requests.filter(r => r.name === 'hub.loadAppDetails').slice(-1)[0]?.input || {}; return { requestToken: req.requestToken, projectPath: req.projectPath } })()`)
  await evalJs(`(() => { const ta = document.querySelector('.drawer [name="sql"]'); ta.value = 'ALTER TABLE demo ADD COLUMN draft_col INT'; ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus(); const d = document.querySelector('.drawer'); d.scrollTop = Math.min(90, Math.max(0, d.scrollHeight - d.clientHeight)); return true })()`)
  await wait(340)
  const beforeDb = await evalJs(`(() => { const d = document.querySelector('.drawer'); return { scrollTop: d.scrollTop, max: d.scrollHeight - d.clientHeight, active: document.activeElement?.name, value: document.querySelector('.drawer [name="sql"]')?.value, key: document.querySelector('.drawer form[data-form="db-change"]')?.dataset.key, target: document.querySelector('.drawer .kv')?.textContent } })()`)
  check(beforeDb.active === 'sql' && String(beforeDb.value || '').includes('draft_col'), 'db-change draft setup', beforeDb)
  await evalJs(`(() => { const key = ${JSON.stringify(beforeDb.key)}; const base = window.__envelope.result.result.details[key]; if (!base) return false; const updated = { ...base, databases: (base.databases || []).map(db => ({ ...db, identity: (db.identity || 'db') + '-draftv2' })) }; window.__emit('plugin:hub.detailsUpdated', { projectPath: ${JSON.stringify(tokens2.projectPath)}, requestToken: ${JSON.stringify(tokens2.requestToken)}, details: { [key]: updated } }); return true })()`)
  await wait(200)
  const afterDb = await evalJs(`(() => { const d = document.querySelector('.drawer'); return { scrollTop: d.scrollTop, active: document.activeElement?.name, value: document.querySelector('.drawer [name="sql"]')?.value, text: d?.textContent?.replace(/\s+/g, ' '), target: document.querySelector('.drawer .kv')?.textContent } })()`)
  check(String(afterDb.text || '').includes('draftv2'), 'detailsUpdated re-renders drawer content', afterDb)
  check(afterDb.value === beforeDb.value && afterDb.active === 'sql' && Math.abs(afterDb.scrollTop - beforeDb.scrollTop) <= 2, 'detailsUpdated preserves drawer draft/focus/scroll', { beforeDb, afterDb })
  await click('.drawer [data-close="drawer"]'); await wait(80)
}
async function runLightExtras() {
  await load(360, 820, false)
  // confirm busy/disabled + modal focus trap
  await click('.deploy-button'); await wait(280)
  await evalJs(`window.__hangMutation = 'hub.deployApp'; window.__hangCalls = 0; window.__mutations = []; true`)
  await evalJs(`document.querySelector('.drawer form[data-form="deploy"]').requestSubmit(); true`); await wait(120)
  const confirmOpen = await evalJs(`({ open: Boolean(document.querySelector('.modal')), label: document.querySelector('.modal [data-confirm]')?.textContent, focused: document.querySelector('.modal')?.contains(document.activeElement) })`)
  check(confirmOpen.open && confirmOpen.label === '确认发布' && confirmOpen.focused, 'modal opens with focus inside', confirmOpen)
  const modalTrap = await evalJs(`(() => { const modal = document.querySelector('.modal'); const items = [...modal.querySelectorAll('button:not(:disabled)')]; const last = items[items.length - 1]; last.focus(); last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })); return { count: items.length, wrapped: document.activeElement === items[0], firstText: items[0]?.textContent?.trim() } })()`)
  check(modalTrap.count >= 2 && modalTrap.wrapped, 'modal tab trap wraps', modalTrap)
  await evalJs(`document.querySelector('.modal [data-confirm]').click(); true`); await wait(60)
  await evalJs(`document.querySelector('.modal [data-confirm]')?.click(); true`); await wait(120)
  const busy = await evalJs(`({ calls: window.__hangCalls || 0, modalOpen: Boolean(document.querySelector('.modal')), confirmDisabled: document.querySelector('.modal [data-confirm]')?.disabled, confirmText: document.querySelector('.modal [data-confirm]')?.textContent, cancelDisabled: document.querySelector('.modal [data-close="modal"]')?.disabled, mutations: window.__mutations.filter(m => m.name === 'hub.deployApp').length })`)
  check(busy.calls === 1 && busy.modalOpen && busy.confirmDisabled && busy.confirmText === '处理中…' && busy.cancelDisabled && busy.mutations === 1, 'confirm modal busy disables actions', busy)
  await evalJs(`window.__resolveHang && window.__resolveHang(); true`); await wait(280)
  const afterBusy = await evalJs(`({ modalOpen: Boolean(document.querySelector('.modal')), polling: Boolean(document.querySelector('.drawer [data-stop-deploy-poll]')), notice: document.querySelector('.drawer .notice')?.textContent?.replace(/\s+/g, ' '), mutations: window.__mutations.filter(m => m.name === 'hub.deployApp').length })`)
  check(!afterBusy.modalOpen && afterBusy.polling && afterBusy.notice?.includes('滚动更新轮询中') && afterBusy.mutations === 1, 'confirm completes and starts deploy polling', afterBusy)
  await evalJs(`window.__hangMutation = ''; true`)
  await click('.drawer [data-close="drawer"]'); await wait(90)
  // build tag normalization + task drawer + session build star
  await evalJs(`window.__setTemplateImage(9003, { imageTag: ':20261229.1', fullImageRef: 'registry.example/demo-service::20261229.1' }); true`)
  await click('[data-action="refresh"]'); await wait(520)
  await click('[data-tab="builds"]'); await wait(480)
  const buildFix = await evalJs(`(() => { const card = document.querySelector('.build-card[data-template-id="9003"]'); if (!card) return null; return { status: card.querySelector('.build-task-text')?.textContent, copies: [...card.querySelectorAll('[data-copy]')].map(e => ({ text: e.textContent.trim(), value: e.dataset.copy })) } })()`)
  check(buildFix && buildFix.status?.includes('20261229.1') && !buildFix.status?.includes(':20261229.1'), 'build card tag colon cleanup', buildFix)
  check(buildFix?.copies.some(c => c.text === '复制 Tag' && c.value === '20261229.1'), 'build card copy tag uses normalized value', buildFix)
  await click('.build-card[data-template-id="9003"] .build-detail-link'); await wait(360)
  const buildDrawer = await evalJs(`(() => { const d = document.querySelector('.drawer'); const logText = d?.querySelector('.log')?.textContent || ''; return { title: d?.querySelector('.drawer-title strong')?.textContent, full: d?.querySelector('.image-full')?.textContent, fullData: d?.querySelector('.image-full')?.getAttribute('data-full-text'), copies: [...(d?.querySelectorAll('[data-copy]') || [])].map(e => ({ text: e.textContent.trim(), value: e.dataset.copy })), templateMeta: d?.querySelector('.task-meta .build-template-name')?.getAttribute('data-full-text'), targetMeta: d?.querySelector('.task-meta .build-target')?.getAttribute('data-full-text'), logClean: logText.includes('line1 ok') && !logText.includes(String.fromCharCode(27)) && !logText.includes('[32m') && !logText.includes('[0m') } })()`)
  check(buildDrawer.title === '任务状态与日志' && buildDrawer.full === 'registry.example/demo-service:20261229.1' && buildDrawer.fullData === 'registry.example/demo-service:20261229.1', 'task drawer full ref colon cleanup', buildDrawer)
  check(buildDrawer.copies.some(c => c.text === '复制完整镜像' && c.value === 'registry.example/demo-service:20261229.1'), 'task drawer copy full ref uses normalized value', buildDrawer)
  check(buildDrawer.templateMeta === 'demo-cloud-schedule-server' && buildDrawer.targetMeta === 'fat · demo-cloud-schedule-server-test' && buildDrawer.logClean, 'task drawer template/binding meta + ANSI stripped log', buildDrawer)
  await checkMeasure('drawer-task quick')
  await checkSelectorTooltip('.drawer .image-full', 'quick', 'full image ref')
  await click('.drawer [data-close="drawer"]'); await wait(100)
  await click('.build-card[data-template-id="9003"] [data-build]'); await wait(170)
  const buildModal = await evalJs(`({ branch: document.querySelector('.modal [name="buildBranch"]')?.value, defaultText: document.querySelector('.modal .branch-default-row')?.textContent?.trim(), defaultBtn: document.querySelector('.modal [data-build-default-branch]')?.dataset.buildDefaultBranch, focused: document.querySelector('.modal')?.contains(document.activeElement) })`)
  check(buildModal.branch === 'test' && buildModal.defaultBtn === 'test' && buildModal.defaultText?.includes('test') && buildModal.focused, 'build modal defaults to template branch', buildModal)
  await evalJs(`document.querySelector('.build-card[data-template-id="9003"] .copy-full')?.click(); true`); await wait(120)
  const modalToast = await evalJs(`(() => { const t = document.getElementById('toast'); const tr = t.getBoundingClientRect(); return { open: Boolean(document.querySelector('.modal')), drawer: Boolean(document.querySelector('.drawer')), show: t.classList.contains('show'), above: t.classList.contains('above-drawer'), text: t.textContent, top: Math.round(tr.top), bottom: Math.round(tr.bottom), vh: innerHeight } })()`)
  check(modalToast.open && !modalToast.drawer && modalToast.show && modalToast.above && modalToast.text === '已复制到剪贴板' && modalToast.top >= 0 && modalToast.bottom <= modalToast.vh + 1, 'toast above modal without drawer', modalToast)
  await click('.modal [data-close="modal"]'); await wait(100)
  // toast hides on tab switch
  await click('.build-card[data-template-id="9003"] .copy-full'); await wait(130)
  const toastShown = await evalJs(`({ show: document.getElementById('toast').classList.contains('show'), text: document.getElementById('toast').textContent })`)
  await click('[data-tab="services"]'); await wait(110)
  const toastHidden = await evalJs(`({ show: document.getElementById('toast').classList.contains('show') })`)
  check(toastShown.show && toastShown.text === '已复制到剪贴板' && !toastHidden.show, 'toast hides on tab switch', { toastShown, toastHidden })
  // toast auto-dismiss timer
  await click('[data-tab="builds"]'); await wait(260)
  await click('.build-card[data-template-id="9003"] .copy-full'); await wait(120)
  const autoShown = await evalJs(`document.getElementById('toast').classList.contains('show')`)
  await wait(2900)
  const autoHidden = await evalJs(`({ show: document.getElementById('toast').classList.contains('show'), text: document.getElementById('toast').textContent })`)
  check(autoShown && !autoHidden.show, 'toast auto-dismisses', { autoShown, autoHidden })
  await click('[data-tab="services"]'); await wait(240)
  // deploy drawer session build star
  await wait(240)
  await click('.deploy-button'); await wait(320)
  const deployStar = await evalJs(`({ options: [...document.querySelectorAll('.drawer [name="imageTag"] option')].map(o => ({ value: o.value, text: o.textContent })) })`)
  check(deployStar.options.some(o => o.value === '20261229.1' && o.text.includes('★ 本次构建 · 20261229.1')), 'deploy drawer offers session build star', deployStar)
  await click('.drawer [data-close="drawer"]'); await wait(90)
  // toast above drawer geometry
  await click('.selected-env-body [data-menu]'); await wait(100)
  await click('.popover [data-drawer="runtime"]'); await wait(320)
  await click('.drawer .copy-row [data-copy]'); await wait(140)
  const toastPos = await evalJs(`(() => { const t = document.getElementById('toast'), d = document.querySelector('.drawer'); const tr = t.getBoundingClientRect(), dr = d.getBoundingClientRect(); return { show: t.classList.contains('show'), above: t.classList.contains('above-drawer'), toastBottom: Math.round(tr.bottom), toastTop: Math.round(tr.top), drawerTop: Math.round(dr.top) } })()`)
  check(toastPos.show && toastPos.above && toastPos.toastBottom <= toastPos.drawerTop + 1 && toastPos.toastTop >= 0, 'toast stays above drawer', toastPos)
  await click('.drawer [data-close="drawer"]'); await wait(90)
  const afterClose = await evalJs(`({ show: document.getElementById('toast').classList.contains('show') })`)
  check(!afterClose.show, 'toast hidden on drawer close', afterClose)
}
async function runBuildModalAndTplBtnChecks(tag) {
  await click('[data-tab="builds"]'); await wait(260)
  // 1. Verify .build-tpl-open button rendering, URL opening & #hub-tooltip
  const tplBtns = await evalJs(`(() => {
    const cards = [...document.querySelectorAll('.build-card')]
    return cards.map(c => {
      const head = c.querySelector('.build-head')
      const badge = head?.querySelector('.build-badge')
      const btn = head?.querySelector('.build-tpl-open')
      const br = btn?.getBoundingClientRect()
      const svg = btn?.querySelector('svg.ui-icon')
      const sr = svg?.getBoundingClientRect()
      return {
        id: c.dataset.templateId,
        present: Boolean(btn),
        rightAfterBadge: Boolean(badge && btn && badge.nextElementSibling === btn),
        openUrl: btn?.dataset.open || '',
        fullText: btn?.getAttribute('data-full-text') || '',
        ariaLabel: btn?.getAttribute('aria-label') || '',
        titleAttr: btn?.getAttribute('title'),
        w: br ? Math.round(br.width) : 0,
        h: br ? Math.round(br.height) : 0,
        svgW: sr ? Math.round(sr.width) : 0,
        svgH: sr ? Math.round(sr.height) : 0
      }
    })
  })()`)
  check(
    tplBtns.length >= 4 &&
      tplBtns.slice(0, 4).every(b =>
        b.present && b.rightAfterBadge && b.openUrl.includes('/coop/build-template/detail/edit/') &&
        b.fullText === '打开模板页' && b.ariaLabel === '打开模板页' && b.titleAttr === null &&
        b.w === 20 && b.h === 20 && b.svgW === 12 && b.svgH === 12
      ),
    `build card .build-tpl-open rendered ${tag}`,
    tplBtns
  )
  await evalJs(`window.__openedExternal = []; document.querySelector('.build-card .build-tpl-open').click(); true`)
  await wait(80)
  const opened = await evalJs(`({ opened: window.__openedExternal.slice(), expected: document.querySelector('.build-card .build-tpl-open')?.dataset.open || '' })`)
  check(opened.opened.length === 1 && opened.opened[0] === opened.expected && opened.expected.includes('/coop/build-template/detail/edit/'), `build card .build-tpl-open opens templateUrl ${tag}`, opened)
  await checkSelectorTooltip('.build-card .build-tpl-open', tag, 'build-tpl-open')

  // 2. Verify async branch loading: non-disruptive merge while typing + priority order + fuzzy filter
  await evalJs(`window.__gitBranchesDefer = true; window.__gitBranchesQueue = []; window.__gitBranchesFail = false; true`)
  await click('.build-card [data-build]'); await wait(120)
  const beforeMerge = await evalJs(`(() => {
    const input = document.querySelector('.modal [name="buildBranch"]')
    input.focus()
    input.click()
    input.value = 'search-target'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return {
      value: input.value,
      focused: document.activeElement === input,
      menuOpen: !document.getElementById('build-branch-list')?.hidden,
      visibleBefore: [...document.querySelectorAll('.modal .combo-option')].filter(o => !o.hidden).length,
      queueLen: window.__gitBranchesQueue.length
    }
  })()`)
  check(beforeMerge.value === 'search-target' && beforeMerge.focused && beforeMerge.menuOpen && beforeMerge.visibleBefore === 0 && beforeMerge.queueLen === 1, `build modal async branches pending preserves typing ${tag}`, beforeMerge)
  await evalJs(`(() => {
    const req = window.__gitBranchesQueue.shift()
    req?.resolve({ branches: ['zeta/last', 'release', 'hotfix/999', 'feat/branch-search-target', 'feat/a/b', 'fat', 'dev', 'develop', 'master', 'main'] })
    return true
  })()`)
  await wait(100)
  const afterMerge = await evalJs(`(() => {
    const input = document.querySelector('.modal [name="buildBranch"]')
    const allOpts = [...document.querySelectorAll('.modal .combo-option')].map(o => o.dataset.branchOption)
    const visibleOpts = [...document.querySelectorAll('.modal .combo-option')].filter(o => !o.hidden).map(o => o.dataset.branchOption)
    return {
      value: input.value,
      focused: document.activeElement === input,
      menuOpen: !document.getElementById('build-branch-list')?.hidden,
      allOpts,
      visibleOpts
    }
  })()`)
  check(
    afterMerge.value === 'search-target' &&
      afterMerge.focused &&
      afterMerge.menuOpen &&
      afterMerge.visibleOpts.length === 1 &&
      afterMerge.visibleOpts[0] === 'feat/branch-search-target' &&
      afterMerge.allOpts.indexOf('main') < afterMerge.allOpts.indexOf('master') &&
      afterMerge.allOpts.indexOf('master') < afterMerge.allOpts.indexOf('develop') &&
      afterMerge.allOpts.indexOf('develop') < afterMerge.allOpts.indexOf('dev') &&
      afterMerge.allOpts.indexOf('dev') < afterMerge.allOpts.indexOf('fat') &&
      afterMerge.allOpts.indexOf('fat') < afterMerge.allOpts.indexOf('release') &&
      afterMerge.allOpts.indexOf('release') < afterMerge.allOpts.indexOf('feat/a/b') &&
      afterMerge.allOpts.indexOf('feat/a/b') < afterMerge.allOpts.indexOf('zeta/last'),
    `build modal async branches merge, sort, fuzzy filter without overwriting input ${tag}`,
    afterMerge
  )
  await click('.modal [data-close="modal"]'); await wait(80)

  // 3. Verify focus is not stolen when another control is focused, AND stale response is discarded across modal switch
  await evalJs(`window.__gitBranchesDefer = true; window.__gitBranchesQueue = []; true`)
  await click('.build-card:nth-of-type(1) [data-build]'); await wait(100)
  await click('.modal [data-close="modal"]'); await wait(80)
  await click('.build-card:nth-of-type(2) [data-build]'); await wait(100)
  const staleCheck = await evalJs(`(() => {
    const cb = document.querySelector('.modal [name="incremental"]')
    cb?.focus()
    const staleReq = window.__gitBranchesQueue.shift()
    const freshReq = window.__gitBranchesQueue.shift()
    staleReq?.resolve({ branches: ['stale/must-be-ignored'] })
    freshReq?.resolve({ branches: ['fresh/valid-branch', 'main'] })
    return true
  })()`)
  await wait(100)
  const raceResult = await evalJs(`(() => {
    const opts = [...document.querySelectorAll('.modal .combo-option')].map(o => o.dataset.branchOption)
    return {
      hasStale: opts.includes('stale/must-be-ignored'),
      hasFresh: opts.includes('fresh/valid-branch'),
      focusStillIncremental: document.activeElement?.name === 'incremental',
      opts
    }
  })()`)
  check(staleCheck && !raceResult.hasStale && raceResult.hasFresh && raceResult.focusStillIncremental, `build modal ignores stale branch response and does not steal focus ${tag}`, raceResult)
  await click('.modal [data-close="modal"]'); await wait(80)

  // 4. Verify failure fallback retains seed candidates silently without error banner
  await evalJs(`window.__gitBranchesDefer = false; window.__gitBranchesFail = true; true`)
  await click('.build-card [data-build]'); await wait(140)
  const failFallback = await evalJs(`({ open: Boolean(document.querySelector('.modal')), errorBanner: Boolean(document.querySelector('.modal .notice.error')), opts: document.querySelectorAll('.modal .combo-option').length })`)
  check(failFallback.open && !failFallback.errorBanner && failFallback.opts >= 1, `build modal silent fallback on branch list error ${tag}`, failFallback)
  await click('.modal [data-close="modal"]'); await wait(80)
  await evalJs(`window.__gitBranchesFail = false; window.__gitBranchesDefer = false; true`)
}

async function runQuick() {
  consoleErrors = []
  await load(360, 820, false)
  await checkMeasure('services quick')
  const info = await evalJs(`(() => {
    const probe = v => { const d = document.createElement('div'); d.style.color = 'var(' + v + ')'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c }
    const parse = c => { if (c.startsWith('color(')) { const m = (c.match(/[\\d.]+/g) || []).map(Number); return [m[0] * 255, m[1] * 255, m[2] * 255] } return (c.match(/[\\d.]+/g) || []).map(Number).slice(0, 3) }
    const lum = ([r,g,b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }; return 0.2126*f(r) + 0.7152*f(g) + 0.0722*f(b) }
    const ratio = (a, b) => { const la = lum(parse(a)), lb = lum(parse(b)); return +((Math.max(la,lb)+0.05)/(Math.min(la,lb)+0.05)).toFixed(2) }
    const card = probe('--orca-card'), bg = probe('--orca-background')
    return {
      expanded: document.querySelectorAll('.service.expanded').length, collapsed: document.querySelectorAll('.service.collapsed').length,
      collapsedNames: [...document.querySelectorAll('.service.collapsed .collapsed-service .service-name')].map(el => { const cs = getComputedStyle(el); return { text: el.textContent.trim(), full: el.getAttribute('data-full-text'), children: el.children.length, display: cs.display, whiteSpace: cs.whiteSpace, overflowX: cs.overflowX, textOverflow: cs.textOverflow, title: el.getAttribute('title') } }),
      hasLeadTail: Boolean(document.querySelector('.service .name-lead, .service .name-tail')),
      contrast: { success: ratio(probe('--hub-success'), card), warn: ratio(probe('--hub-warn'), card), dev: ratio(probe('--hub-dev'), card), fat: ratio(probe('--hub-fat'), card), danger: ratio(probe('--orca-destructive'), card), log: ratio(probe('--hub-log-fg'), probe('--hub-log-bg')), fgBg: ratio(probe('--orca-foreground'), bg) },
      ariaLives: [...document.querySelectorAll('[aria-live]')].map(el => el.id || el.tagName),
      tabControls: [...document.querySelectorAll('.tabs [role="tab"]')].map(t => t.getAttribute('aria-controls')),
      db: document.querySelector('.db-summary code')?.textContent
    }
  })()`)
  check(info.expanded === 1 && info.collapsed === 4, 'quick services expanded', info)
  check(info.collapsedNames.length >= 3 && info.collapsedNames.every(n => Boolean(n.full) && n.text === n.full && n.children === 0 && n.display === 'block' && n.whiteSpace === 'nowrap' && n.overflowX === 'hidden' && n.textOverflow === 'ellipsis' && n.title === null) && !info.hasLeadTail, 'quick collapsed service single-span ellipsis', info.collapsedNames)
  for (const [k, v] of Object.entries(info.contrast)) check(v >= 4.5, `quick contrast ${k}`, { ratio: v, all: info.contrast })
  check(info.ariaLives.length === 1 && info.ariaLives[0] === 'toast' && info.tabControls.every(c => c === 'panel-content'), 'quick aria wiring', info)
  check(String(info.db || '').includes(':3472/demo_app_db'), 'quick db target', info)
  await runTooltipChecks('quick')
  await click('.selected-env-body [data-menu]'); await wait(100)
  await click('.popover [data-drawer="databases"]'); await wait(220)
  await checkMeasure('databases quick')
  await checkKvCompact('databases quick')
  await click('.drawer [data-close="drawer"]'); await wait(80)
  await runTypographyChecks('quick', 360, false)
  await runThemeCheck('quick', false)
  await runStorageChecks('quick', 360, false)
  await runPushSuccessFlow()
  await runRuntimeRetryFlow()
  await runLightExtras()
  await load(300, 820, false)
  await runBuildModalAndTplBtnChecks('quick-300')
  await load(300, 820, true)
  await runTypographyChecks('quick-dark-300', 300, true)
  // Unsafe or missing templateUrl must NOT render .build-tpl-open
  await evalJs(`window.__extraBuildTemplates = [{ templateId: 99901, name: 'unsafe-url-tpl', templateUrl: 'javascript:alert(1)', buildName: 'NodeBuild', artifactKind: 'image' }, { templateId: 99902, name: 'no-url-tpl', templateUrl: null, buildName: 'NodeBuild', artifactKind: 'image' }]; true`)
  await click('[data-action="refresh"]'); await wait(260)
  await click('[data-tab="builds"]'); await wait(200)
  const unsafeTplCheck = await evalJs(`({ unsafeBtn: Boolean(document.querySelector('[data-template-id="99901"] .build-tpl-open')), missingBtn: Boolean(document.querySelector('[data-template-id="99902"] .build-tpl-open')), safeBtn: Boolean(document.querySelector('[data-template-id="9004"] .build-tpl-open')) })`)
  check(!unsafeTplCheck.unsafeBtn && !unsafeTplCheck.missingBtn && unsafeTplCheck.safeBtn, 'build card skips .build-tpl-open for unsafe or missing templateUrl', unsafeTplCheck)
  await evalJs(`window.__extraBuildTemplates = []; true`)
}

if (quick) {
  await runQuick()
} else {
for (const dark of [false, true]) {
  for (const width of [360, 300]) {
    const tag = `${dark ? 'dark' : 'light'}-${width}`
    consoleErrors = []
    await load(width, 820, dark)
    // services
    await checkMeasure(`services ${tag}`)
    const serviceInfo = await evalJs(`(() => {
      const bodyStyle = getComputedStyle(document.body)
      const rootStyle = getComputedStyle(document.documentElement)
      const sans = rootStyle.getPropertyValue('--orca-font-sans').trim()
      const mono = rootStyle.getPropertyValue('--orca-font-mono').trim()
      const logEl = document.querySelector('.log')
      const probe = v => { const d = document.createElement('div'); d.style.color = 'var(' + v + ')'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c }
      const rootEl = document.documentElement
      rootEl.style.setProperty('--orca-font-sans', '"InjectedSans"')
      rootEl.style.setProperty('--orca-font-mono', '"InjectedMono"')
      const bodyUsesSans = getComputedStyle(document.body).fontFamily.includes('InjectedSans')
      const probeMono = document.createElement('div'); probeMono.className = 'log'; document.body.appendChild(probeMono)
      const monoUsesMono = getComputedStyle(probeMono).fontFamily.includes('InjectedMono'); probeMono.remove()
      rootEl.style.removeProperty('--orca-font-sans'); rootEl.style.removeProperty('--orca-font-mono')
      const parse = c => { if (c.startsWith('color(')) { const m = (c.match(/[\\d.]+/g) || []).map(Number); return [m[0] * 255, m[1] * 255, m[2] * 255] } return (c.match(/[\\d.]+/g) || []).map(Number).slice(0, 3) }
      const lum = ([r,g,b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }; return 0.2126*f(r) + 0.7152*f(g) + 0.0722*f(b) }
      const ratio = (a, b) => { const la = lum(parse(a)), lb = lum(parse(b)); return +((Math.max(la,lb)+0.05)/(Math.min(la,lb)+0.05)).toFixed(2) }
      const bg = probe('--orca-background'), fg = probe('--orca-foreground'), card = probe('--orca-card'), muted = probe('--orca-muted-foreground'), primary = probe('--orca-primary'), destructive = probe('--orca-destructive'), success = probe('--hub-success'), warn = probe('--hub-warn'), dev = probe('--hub-dev'), fat = probe('--hub-fat'), logFg = probe('--hub-log-fg'), logBg = probe('--hub-log-bg'), pop = probe('--orca-popover')
      const health = document.querySelector('.health-pill')
      const tabs = [...document.querySelectorAll('.tabs [role="tab"]')]
      const panel = document.getElementById('panel-content')
      return {
        fontSynced: bodyUsesSans && monoUsesMono, monoVar: mono.length > 0,
        bodyFont: bodyStyle.fontFamily.slice(0, 40), sans: sans.slice(0, 40),
        expandedCount: document.querySelectorAll('.service.expanded').length,
        collapsedCount: document.querySelectorAll('.service.collapsed').length,
        collapsedNames: [...document.querySelectorAll('.service.collapsed .collapsed-service .service-name')].map(el => { const cs = getComputedStyle(el); return { text: el.textContent.trim(), full: el.getAttribute('data-full-text'), dataText: el.textContent.trim() === (el.getAttribute('data-full-text') || '').trim(), children: el.children.length, display: cs.display, whiteSpace: cs.whiteSpace, overflowX: cs.overflowX, textOverflow: cs.textOverflow, title: el.getAttribute('title') } }),
        hasLeadTail: Boolean(document.querySelector('.service .name-lead, .service .name-tail')),
        envTabs: document.querySelectorAll('.env-tab').length,
        healthText: health?.textContent?.trim(), healthClass: health?.className,
        dbText: document.querySelector('.db-summary')?.textContent?.replace(/\\s+/g, ' ').trim(),
        deployDisabled: Boolean(document.querySelector('.deploy-button')?.disabled),
        repoStrip: Boolean(document.querySelector('.repo-strip')),
        oldRepoCard: Boolean(document.querySelector('.repo-card')),
        stripHeight: Math.round(document.querySelector('.repo-strip')?.getBoundingClientRect().height || 0),
        stripRows: (() => { const el = document.querySelector('.repo-strip'); if (!el) return 0; return new Set([...el.children].filter(c => c.getBoundingClientRect().width > 0).map(c => { const r = c.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2) })).size })(),
        stripLinks: document.querySelectorAll('.repo-strip .strip-links .strip-link').length,
        headerCopyCount: document.querySelectorAll('#hub-header [data-copy]').length,
        repoPathCopies: document.querySelectorAll('#hub-header [aria-label="复制仓库路径"]').length,
        apolloButtons: document.querySelectorAll('#hub-header .apollo-chip').length,
        headerApolloMentions: [...document.querySelectorAll('#hub-header *')].filter(el => el.children.length === 0 && /Apollo/.test(el.textContent || '')).length,
        sharedApolloWording: document.getElementById('hub-header')?.textContent?.includes('共享 Apollo'),
        headerText: document.getElementById('hub-header')?.textContent?.replace(/\\s+/g, ' ').trim(),
        contrast: { fgBg: ratio(fg,bg), cardFg: ratio(fg,card), mutedBg: ratio(muted,bg), primaryBg: ratio(primary,bg), destructiveBg: ratio(destructive,bg), successCard: ratio(success,card), warnCard: ratio(warn,card), devCard: ratio(dev,card), fatCard: ratio(fat,card), dangerCard: ratio(destructive,card), logFgBg: ratio(logFg,logBg), fgPop: ratio(fg,pop) },
        cssSuccess: getComputedStyle(document.documentElement).getPropertyValue('--hub-success').trim().slice(0, 30),
        tabControls: tabs.map(t => (t.id || '') + ':' + t.getAttribute('aria-controls')),
        panelRole: panel?.getAttribute('role'), panelLabelledby: panel?.getAttribute('aria-labelledby'),
        ariaLives: [...document.querySelectorAll('[aria-live]')].map(el => el.id || el.tagName),
        scale: rootStyle.getPropertyValue('--hub-font-scale').trim(), bodySize: bodyStyle.fontSize
      }
    })()`)
    check(serviceInfo.fontSynced, `font synced ${tag}`, serviceInfo)
    check(serviceInfo.repoStrip && !serviceInfo.oldRepoCard && serviceInfo.stripHeight > 0 && serviceInfo.stripHeight <= 37 && serviceInfo.stripRows === 1 && serviceInfo.stripLinks === 3, `compact single-line repo strip ${tag}`, serviceInfo)
    check(serviceInfo.headerCopyCount === 1 && serviceInfo.repoPathCopies === 1, `single repo path copy entry ${tag}`, serviceInfo)
    check(serviceInfo.apolloButtons === 1 && serviceInfo.headerApolloMentions === 1 && !serviceInfo.sharedApolloWording && serviceInfo.headerText?.includes('Apollo · demo-service-server'), `single Apollo chip without duplicate wording ${tag}`, serviceInfo)
    check(serviceInfo.expandedCount === 1 && serviceInfo.collapsedCount >= 3, `one expanded service ${tag}`, serviceInfo)
    check(serviceInfo.collapsedNames.length >= 3 && serviceInfo.collapsedNames.every(n => Boolean(n.full) && n.dataText && n.children === 0 && n.display === 'block' && n.whiteSpace === 'nowrap' && n.overflowX === 'hidden' && n.textOverflow === 'ellipsis' && n.title === null) && !serviceInfo.hasLeadTail, `collapsed service single-span clean ellipsis ${tag}`, serviceInfo.collapsedNames)
    check(serviceInfo.tabControls.length === 2 && serviceInfo.tabControls.every(t => t.endsWith(':panel-content')), `tabs aria-controls ${tag}`, serviceInfo.tabControls)
    check(serviceInfo.panelRole === 'tabpanel' && serviceInfo.panelLabelledby === 'tab-services', `panel tabpanel semantics ${tag}`, { role: serviceInfo.panelRole, labelledby: serviceInfo.panelLabelledby })
    check(serviceInfo.ariaLives.length === 1 && serviceInfo.ariaLives[0] === 'toast', `aria-live only toast ${tag}`, serviceInfo.ariaLives)
    check(serviceInfo.scale === '1' && Math.abs(parseFloat(serviceInfo.bodySize) - 13) < 0.05, `default font scale ${tag}`, { scale: serviceInfo.scale, bodySize: serviceInfo.bodySize })
    check(serviceInfo.healthText?.includes('/2'), `health counts ${tag}`, serviceInfo)
    check(String(serviceInfo.dbText || '').includes('demo-test-mysql-master-3472.db.example.invalid:3472/demo_app_db'), `db target ${tag}`, serviceInfo)
    for (const [k, v] of Object.entries(serviceInfo.contrast)) check(v >= 4.5, `contrast ${k} ${tag}`, { ratio: v, all: serviceInfo.contrast })
    await runTooltipChecks(tag, tag === 'light-360' ? 'tooltip-ellipsis-light-360' : tag === 'dark-300' ? 'tooltip-ellipsis-dark-300' : undefined)
    if (tag === 'light-360' || tag === 'dark-300') await capture(`services-${tag}`)
    await click('.service.expanded .service-title-button'); await wait(140)
    const collapsedState = await evalJs(`({ expanded: document.querySelectorAll('.service.expanded').length, collapsed: document.querySelectorAll('.service.collapsed').length })`)
    check(collapsedState.expanded === 0 && collapsedState.collapsed === 5, `first service collapsible ${tag}`, collapsedState)
    await click('.service.collapsed .collapsed-service'); await wait(200)
    const reExpanded = await evalJs(`({ expanded: document.querySelectorAll('.service.expanded').length, title: document.querySelector('.service.expanded .service-title-button')?.textContent, tabs: document.querySelectorAll('.service.expanded .env-tab').length })`)
    check(reExpanded.expanded === 1 && reExpanded.title?.includes('demo-cloud-schedule-server') && reExpanded.tabs >= 4, `first service re-expands ${tag}`, reExpanded)
    // switch active env to fatone? click second env-fat? check active env triggers runtime
    const envSwitch = await evalJs(`(() => { const tabs = [...document.querySelectorAll('.env-tabs .env-tab')]; const target = tabs.find(t => t.textContent.includes('FATONE')) || tabs[1]; target.click(); return { clicked: target.textContent, before: target.getAttribute('aria-pressed') } })()`)
    await wait(240)
    const afterSwitch = await evalJs(`({ active: document.querySelector('.env-tab[aria-pressed="true"]')?.textContent, key: document.querySelector('.env-card')?.dataset.appKey })`)
    check(afterSwitch.active && afterSwitch.active.includes('FATONE'), `active env switch ${tag}`, { envSwitch, afterSwitch })
    await click('.env-tabs .env-tab.env-fat')
    await wait(180)
    // menu
    await click('.selected-env-body [data-menu]')
    await wait(100)
    const menuInfo = await evalJs(`({ groups: [...document.querySelectorAll('.popover-group-title')].map(e => e.textContent), items: [...document.querySelectorAll('.popover [role="menuitem"]')].map(e => ({ text: e.textContent.trim(), disabled: e.disabled })), hasDeployInMenu: Boolean(document.querySelector('.popover [data-drawer="deploy"]')) })`)
    check(menuInfo.groups.join(',') === '入口,运维,变更', `menu groups ${tag}`, menuInfo)
    check(menuInfo.items.some(i => i.text.includes('应用日志')), `menu app logs ${tag}`, menuInfo)
    check(menuInfo.items.some(i => i.text.includes('推送镜像') && !i.disabled), `menu push enabled ${tag}`, menuInfo)
    check(!menuInfo.hasDeployInMenu && menuInfo.items.filter(i => i.text.includes('发布')).length === 0, `no duplicate deploy in menu ${tag}`, menuInfo)
    await checkMeasure(`menu ${tag}`)
    if (tag === 'light-360') await capture(`menu-${tag}`)
    // drawers via menu
    for (const [type, label] of [['databases', 'databases'], ['routes', 'routes'], ['push', 'push'], ['debug', 'debug'], ['runtime', 'runtime'], ['versions', 'versions'], ['canary', 'canary']]) {
      if (!(await evalJs(`Boolean(document.querySelector('.popover [data-drawer="${type}"]'))`))) {
        await click('.selected-env-body [data-menu]'); await wait(80)
      }
      await click(`.popover [data-drawer="${type}"]`)
      await wait(300)
      const m = await checkMeasure(`drawer-${type} ${tag}`)
      const info = await evalJs(`({
        title: document.querySelector('.drawer-title strong')?.textContent,
        loading: Boolean(document.querySelector('.drawer .skeleton')),
        error: document.querySelector('.drawer .notice.error')?.textContent?.trim().slice(0,80),
        text: document.querySelector('.drawer')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 120)
      })`)
      check(info.title && !info.loading && !info.error, `drawer ${type} loaded ${tag}`, info)
      if (type === 'routes') check(await evalJs(`Boolean(document.querySelector('.drawer [data-open]'))`), `routes open link ${tag}`)
      if (type === 'debug') {
        const dbg = await evalJs(`({ localAddr: document.querySelector('.drawer [name="localAddr"]')?.value, rules: document.querySelectorAll('.drawer .kv').length, enableBtns: document.querySelectorAll('.drawer [data-debug-enable]').length, disableBtns: document.querySelectorAll('.drawer [data-debug-disable]').length })`)
        check(dbg.localAddr === '192.168.1.30:8080', `debug localAddr prefill ${tag}`, dbg)
        check(dbg.rules === 2 && dbg.enableBtns === 1 && dbg.disableBtns === 1, `debug rules state ${tag}`, dbg)
        await click('.drawer [data-debug-enable]'); await wait(100)
        const modal = await evalJs(`({ open: Boolean(document.querySelector('.modal')), title: document.querySelector('.modal h2')?.textContent, detail: document.querySelector('.modal .danger-copy')?.textContent, label: document.querySelector('.modal [data-confirm]')?.textContent, focused: document.querySelector('.modal')?.contains(document.activeElement) })`)
        check(modal.open && modal.title.includes('启用本地调试') && modal.label === '确认启用' && modal.focused, `debug enable confirm ${tag}`, modal)
        await click('.modal [data-confirm]'); await wait(180)
        const enabled = await evalJs(`({ enableBtns: document.querySelectorAll('.drawer [data-debug-enable]').length, disableBtns: document.querySelectorAll('.drawer [data-debug-disable]').length, mutations: window.__mutations.map(m => m.name) })`)
        check(enabled.enableBtns === 0 && enabled.disableBtns === 2, `debug enable applied ${tag}`, enabled)
        if (tag === 'light-360') await capture(`debug-${tag}`)
      }
      if (type === 'push') {
        const push = await evalJs(`({ form: Boolean(document.querySelector('.drawer form[data-form="push"]')), options: [...document.querySelectorAll('.drawer [name="dstClusterId"] option')].map(o => o.textContent), tags: [...document.querySelectorAll('.drawer [name="imageTag"] option')].map(o => o.value), notice: document.querySelector('.drawer .notice')?.textContent })`)
        check(push.form && push.options.some(o => o.includes('[正式] ccloud-pro')), `push targets ${tag}`, push)
        check(push.tags.length >= 2, `push tag choices ${tag}`, push)
        await evalJs(`(() => { const sel = document.querySelector('.drawer form[data-form="push"] [name="dstClusterId"]'); sel.value = '101'; document.querySelector('.drawer form[data-form="push"]').requestSubmit(); return true })()`); await wait(100)
        const confirm = await evalJs(`({ open: Boolean(document.querySelector('.modal')), detail: document.querySelector('.modal .danger-copy')?.textContent, label: document.querySelector('.modal [data-confirm]')?.textContent, focused: document.querySelector('.modal')?.contains(document.activeElement) })`)
        check(confirm.open && confirm.detail.includes('[正式]') && confirm.label === '确认推送' && confirm.focused, `push confirm ${tag}`, confirm)
        await click('.modal [data-confirm]'); await wait(250)
        const pushTask = await evalJs(`(() => { const t = document.getElementById('toast'), d = document.querySelector('.drawer'); const tr = t.getBoundingClientRect(), dr = d ? d.getBoundingClientRect() : null; const logText = d?.querySelector('.log')?.textContent || ''; return { title: document.querySelector('.drawer-title strong')?.textContent, sub: document.querySelector('.drawer-title small')?.textContent, text: d?.textContent?.replace(/\\s+/g, ' ').slice(0, 160), log: logText.slice(0, 30), logClean: logText.includes('line1 ok') && !logText.includes(String.fromCharCode(27)) && !logText.includes('[32m') && !logText.includes('[0m'), mutations: window.__mutations.filter(m => m.name === 'hub.pushAppImage').length, invalid: window.__invalidParams, hasRefresh: Boolean(d?.querySelector('[data-refresh-task]')), toastShow: t.classList.contains('show'), toastAbove: t.classList.contains('above-drawer'), toastBottom: Math.round(tr.bottom), toastTop: Math.round(tr.top), drawerTop: dr ? Math.round(dr.top) : null } })()`)
        check(pushTask.title === '任务状态与日志' && pushTask.text.includes('推送来源') && pushTask.log.includes('line1') && pushTask.logClean && pushTask.hasRefresh, `push task drawer + ANSI stripped log ${tag}`, pushTask)
        check(pushTask.toastShow && pushTask.toastAbove && pushTask.toastBottom <= pushTask.drawerTop + 1 && pushTask.toastTop >= 0, `push toast above drawer ${tag}`, pushTask)
        if (tag === 'light-360') await capture(`push-task-${tag}`)
        await click('.drawer [data-refresh-task]'); await wait(260)
        const pushDone = await evalJs(`(() => { const d = document.querySelector('.drawer'); const text = d?.textContent?.replace(/\\s+/g, ' '); const logText = d?.querySelector('.log')?.textContent || ''; const successes = [...(d?.querySelectorAll('.notice.success') || [])].map(n => n.textContent.replace(/\\s+/g, ' ').trim()); return { text, success: text.includes('推送成功') && text.includes('已推送 registry.example.invalid/demo-org/demo-service:20261228.1 → ccloud-pro (#101)'), noticeCount: successes.length, successes, logClean: logText.includes('line1 ok') && !logText.includes(String.fromCharCode(27)) && !logText.includes('[32m') && !logText.includes('[0m'), noNoImage: !text.includes('无镜像构建已完成'), hasRefresh: Boolean(d?.querySelector('[data-refresh-task]')) } })()`)
        check(pushDone.success && pushDone.noticeCount === 1 && pushDone.successes[0]?.includes('推送成功') && pushDone.successes[0]?.includes('已推送 registry.example.invalid/demo-org/demo-service:20261228.1 → ccloud-pro (#101)') && pushDone.logClean && pushDone.noNoImage && pushDone.hasRefresh, `push success merged callout + ANSI stripped log ${tag}`, pushDone)
        if (tag === 'light-360') await capture(`push-done-${tag}`)
        await click('.drawer [data-close="drawer"]'); await wait(80)
        // gate
        await evalJs(`window.__pushGate = true; true`)
        await click('.selected-env-body [data-menu]'); await wait(80); await click('.popover [data-drawer="push"]'); await wait(250)
        const gated = await evalJs(`({ text: document.querySelector('.drawer')?.textContent?.replace(/\\s+/g, ' ').slice(0, 180), hasForm: Boolean(document.querySelector('.drawer form[data-form="push"]')), configBtn: Boolean(document.querySelector('.drawer [data-open]')) })`)
        check(gated.text.includes('镜像推送参数未配置，已拦截') && !gated.hasForm && gated.configBtn, `push gate ${tag}`, gated)
        if (tag === 'light-360') await capture(`push-gated-${tag}`)
        await evalJs(`window.__pushGate = false; true`)
      }
      if (type === 'runtime') {
        const rt = await evalJs(`({ pods: document.querySelectorAll('.drawer .pod-card').length, links: document.querySelectorAll('.drawer .section .actions [data-open]').length, text: document.querySelector('.drawer').textContent.replace(/\\s+/g, ' ').slice(0, 200) })`)
        check(rt.pods === 2 && rt.links >= 2, `runtime drawer content ${tag}`, rt)
      }
      if (type === 'databases') {
        const dbs = await evalJs(`({ sections: document.querySelectorAll('.drawer .section').length, target: document.querySelector('.drawer .copy-row code')?.textContent, changeBtn: Boolean(document.querySelector('.drawer [data-db-change]')) })`)
        check(dbs.sections >= 1 && dbs.target?.includes(':3472/demo_app_db') && dbs.changeBtn, `databases drawer ${tag}`, dbs)
        await checkKvCompact(`databases ${tag}`)
        if (tag === 'light-360' || tag === 'dark-300') await capture(`databases-${tag}`)
      }
      if (type === 'versions') {
        const vs = await evalJs(`({ cards: document.querySelectorAll('.drawer .version-card').length, create: Boolean(document.querySelector('.drawer form[data-form="create-version"]')), traffic: Boolean(document.querySelector('.drawer form[data-form="traffic"]')), deployBtns: document.querySelectorAll('.drawer [data-version-deploy]').length })`)
        check(vs.cards === 3 && vs.create && vs.traffic && vs.deployBtns === 3, `versions drawer ${tag}`, vs)
      }
      if (type === 'canary') {
        const cy = await evalJs(`({ form: Boolean(document.querySelector('.drawer form[data-form="start-canary"]')), text: document.querySelector('.drawer').textContent.replace(/\\s+/g, ' ').slice(0, 100) })`)
        check(cy.form, `canary drawer ${tag}`, cy)
      }
      if (type === 'debug' && tag === 'light-360') await capture(`debug-done-${tag}`)
      await click('.drawer [data-close="drawer"]'); await wait(80)
    }
    // deploy drawer + polling + stop
    await click('.deploy-button'); await wait(260)
    await checkMeasure(`drawer-deploy ${tag}`)
    const dep = await evalJs(`({ form: Boolean(document.querySelector('.drawer form[data-form="deploy"]')), versionText: document.querySelector('.drawer [name="appVersionId"]')?.selectedOptions?.[0]?.textContent, tagText: document.querySelector('.drawer [name="imageTag"]')?.selectedOptions?.[0]?.textContent, options: [...document.querySelectorAll('.drawer [name="imageTag"] option')].map(o => o.textContent) })`)
    check(dep.form && dep.versionText?.includes('v2') && dep.tagText?.includes('20261228.1'), `deploy drawer ${tag}`, dep)
    if (tag === 'light-360') await capture(`deploy-${tag}`)
    await evalJs(`document.querySelector('.drawer form[data-form="deploy"]').requestSubmit(); true`); await wait(100)
    const depConfirm = await evalJs(`({ open: Boolean(document.querySelector('.modal')), title: document.querySelector('.modal h2')?.textContent, detail: document.querySelector('.modal .danger-copy')?.textContent, label: document.querySelector('.modal [data-confirm]')?.textContent, focused: document.querySelector('.modal')?.contains(document.activeElement) })`)
    check(depConfirm.open && depConfirm.title.includes('确认发布到非 PRO 环境') && depConfirm.label === '确认发布' && depConfirm.focused, `deploy confirm ${tag}`, depConfirm)
    await click('.modal [data-confirm]'); await wait(180)
    const depPoll = await evalJs(`({ open: Boolean(document.querySelector('.drawer form[data-form="deploy"]')), notice: document.querySelector('.drawer .notice')?.textContent?.replace(/\\s+/g, ' '), stop: Boolean(document.querySelector('.drawer [data-stop-deploy-poll]')), invalid: window.__invalidParams })`)
    check(depPoll.open && depPoll.notice.includes('滚动更新轮询中') && depPoll.stop, `deploy polling notice ${tag}`, depPoll)
    await click('.drawer [data-stop-deploy-poll]'); await wait(100)
    const depStop = await evalJs(`({ stop: Boolean(document.querySelector('.drawer [data-stop-deploy-poll]')), text: document.querySelector('.drawer .notice')?.textContent?.replace(/\\s+/g, ' ') })`)
    check(!depStop.stop && depStop.text.includes('已停止自动轮询'), `deploy stop polling ${tag}`, depStop)
    await click('.drawer [data-close="drawer"]'); await wait(80)
    // db-change drawer (fat)
    await evalJs(`window.__mutations = []; window.__auditCalls = []; true`)
    await click('.selected-env-body [data-menu]'); await wait(80); await click('.popover [data-drawer="databases"]'); await wait(200)
    await click('.drawer [data-db-change]'); await wait(120)
    await checkMeasure(`drawer-db-change ${tag}`)
    const dbc0 = await evalJs(`({ title: document.querySelector('.drawer-title strong')?.textContent, auditDisabled: document.querySelector('.drawer [data-db-audit]')?.disabled, submitDisabled: document.querySelector('.drawer form[data-form="db-change"] button[type="submit"]')?.disabled, needDba: document.querySelector('.drawer [name="needDbaApproval"]')?.checked, needVerify: document.querySelector('.drawer [name="needVerify"]')?.checked, verifyStep: Boolean(document.querySelector('.drawer [name="verifyStep"]')) })`)
    check(dbc0.title === '数据库变更' && dbc0.auditDisabled && dbc0.submitDisabled && !dbc0.needDba && !dbc0.needVerify && !dbc0.verifyStep, `db-change initial ${tag}`, dbc0)
    await evalJs(`(() => { const ta = document.querySelector('.drawer [name="sql"]'); ta.focus(); ta.value = 'CREATE INDEX idx_demo ON demo_table (name)'; ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await wait(320)
    const dbc1 = await evalJs(`({ warning: document.querySelector('.drawer')?.textContent?.includes('检测到 CREATE INDEX 语句'), auditDisabled: document.querySelector('.drawer [data-db-audit]')?.disabled, focused: document.activeElement?.name, sql: document.querySelector('.drawer [name="sql"]')?.value })`)
    check(dbc1.warning && !dbc1.auditDisabled && dbc1.focused === 'sql' && dbc1.sql.includes('CREATE INDEX'), `db-change create index warning + focus ${tag}`, dbc1)
    if (tag === 'light-360' || tag === 'dark-300') await capture(`db-change-${tag}`)
    await click('.drawer [data-db-audit]'); await wait(220)
    const dbc2 = await evalJs(`({ auditCalls: window.__auditCalls.length, payload: window.__auditCalls[0], hasDbaKey: 'needDbaApproval' in (window.__auditCalls[0] || {}), hasVerifyKey: 'needVerify' in (window.__auditCalls[0] || {}), hasStepKey: 'verifyStep' in (window.__auditCalls[0] || {}), pass: document.querySelector('.drawer .notice.success')?.textContent?.replace(/\\s+/g,' ').trim().slice(0,80), submitDisabled: document.querySelector('.drawer form[data-form="db-change"] button[type="submit"]')?.disabled })`)
    check(dbc2.auditCalls === 1 && !dbc2.hasDbaKey && !dbc2.hasVerifyKey && !dbc2.hasStepKey && dbc2.pass?.includes('SQL 预审通过') && dbc2.submitDisabled === false, `db-change audit pass ${tag}`, dbc2)
    if (tag === 'light-360') await capture(`db-change-audited-${tag}`)
    await evalJs(`document.querySelector('.drawer form[data-form="db-change"]').requestSubmit(); true`); await wait(100)
    const dbc3 = await evalJs(`({ open: Boolean(document.querySelector('.modal')), title: document.querySelector('.modal h2')?.textContent, detail: document.querySelector('.modal .danger-copy')?.textContent, confirmDisabled: document.querySelector('.modal [data-confirm]')?.disabled, label: document.querySelector('.modal [data-confirm]')?.textContent, focused: document.querySelector('.modal')?.contains(document.activeElement) })`)
    check(dbc3.open && dbc3.title.includes('确认创建数据库变更') && !dbc3.confirmDisabled && dbc3.label === '确认创建变更' && dbc3.focused, `db-change confirm ${tag}`, dbc3)
    await click('.modal [data-confirm]'); await wait(260)
    const dbc4 = await evalJs(`(() => { const p = window.__mutations.find(m => m.name === 'hub.startDatabaseChange')?.input; return { finalized: document.querySelector('.drawer')?.textContent?.includes('已提交，禁止重复提交'), submitDisabled: document.querySelector('.drawer form[data-form="db-change"] button[type="submit"]')?.disabled, taDisabled: document.querySelector('.drawer [name="sql"]')?.disabled, mutations: window.__mutations.filter(m => m.name === 'hub.startDatabaseChange').length, payload: p, hasDbaKey: Boolean(p && 'needDbaApproval' in p), hasVerifyKey: Boolean(p && 'needVerify' in p), hasStepKey: Boolean(p && 'verifyStep' in p), pipeline: document.querySelector('.drawer')?.textContent?.includes('#777') || document.querySelector('.drawer')?.textContent?.includes('流水线 #777') } })()`)
    check(dbc4.finalized && dbc4.submitDisabled && dbc4.taDisabled && dbc4.mutations === 1 && !dbc4.hasDbaKey && !dbc4.hasVerifyKey && !dbc4.hasStepKey && dbc4.payload?.confirmed === true, `db-change submitted + locked ${tag}`, dbc4)
    await click('.drawer [data-db-status]'); await wait(220)
    const dbc5 = await evalJs(`({ text: document.querySelector('.drawer')?.textContent?.replace(/\\s+/g,' ').slice(-240), hasPipeline: Boolean(document.querySelector('.drawer .version-card')) })`)
    check(dbc5.hasPipeline && dbc5.text.includes('执行 SQL'), `db-change status check ${tag}`, dbc5)
    if (tag === 'light-360') await capture(`db-change-done-${tag}`)
    await click('.drawer [data-close="drawer"]'); await wait(80)
    // builds tab
    await evalJs(`window.__logCalls = 0; true`)
    await click('[data-tab="builds"]'); await wait(420)
    const builds = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('.build-card')]
      const content = document.getElementById('panel-content')
      const cr = content.getBoundingClientRect()
      const rects = cards.map(c => c.getBoundingClientRect())
      const toggle = document.querySelector('[data-action="toggle-remote-search"]')
      return {
        cards: cards.length,
        rows: cards.map(c => ({ head: Boolean(c.querySelector('.build-head')), taskline: Boolean(c.querySelector('.build-taskline')), children: c.children.length, height: Math.round(c.getBoundingClientRect().height) })),
        imageBoxes: document.querySelectorAll('.build-card .image-box, .build-card .image-full, .build-card .image-digest, .build-card .image-tag, .build-card pre, .build-card .build-log-box').length,
        logCalls: window.__logCalls,
        pushBtns: document.querySelectorAll('.build-card [data-push-template]').length,
        taskMeta: Boolean(document.querySelector('.build-card .task-meta')),
        remoteKeyword: Boolean(document.querySelector('#template-keyword')),
        remoteCard: Boolean(document.querySelector('.remote-search-card')),
        toggle: toggle ? { text: toggle.textContent.trim(), expanded: toggle.getAttribute('aria-expanded') } : null,
        searchPresent: Boolean(document.querySelector('.toolbar #search')),
        copyTagLabels: [...document.querySelectorAll('.build-card .copy-full')].map(e => ({ text: e.textContent.trim(), value: e.dataset.copy })),
        detailLinks: [...document.querySelectorAll('.build-card .build-detail-link')].map(e => e.textContent.trim()),
        statusButtons: document.querySelectorAll('.build-card .build-task-button').length,
        glyphs: [...document.querySelectorAll('.build-card .build-task-glyph')].map(e => e.textContent.trim()),
        statusTexts: [...document.querySelectorAll('.build-card .build-task-text')].map(e => e.textContent.trim()),
        startLabels: [...document.querySelectorAll('.build-card .build-start-button')].map(e => e.textContent.trim()),
        focused: document.querySelectorAll('.build-card.is-focused').length,
        dots: document.querySelectorAll('.tabs .tab-dot').length,
        allVisible: rects.length === 4 && rects.every(r => r.top >= cr.top - 1 && r.bottom <= Math.min(cr.bottom, window.innerHeight) + 1),
        rects: rects.map(r => ({ top: Math.round(r.top), bottom: Math.round(r.bottom) })),
        contentRect: { top: Math.round(cr.top), bottom: Math.round(cr.bottom) }
      }
    })()`)
    check(builds.cards === 4 && builds.rows.every(r => r.children === 2 && r.head && r.taskline) && builds.imageBoxes === 0 && builds.pushBtns === 0 && builds.logCalls === 0 && !builds.taskMeta, `builds compact 2-line lazy ${tag}`, builds)
    check(builds.dots === 0, `build tab dot only for running ${tag}`, builds)
    check(builds.searchPresent && !builds.remoteKeyword && !builds.remoteCard && builds.toggle?.text === '+ 搜远端' && builds.toggle?.expanded === 'false', `builds remote search collapsed by default ${tag}`, builds)
    check(builds.copyTagLabels.length === 4 && builds.copyTagLabels.every(c => c.text === '复制 Tag' && c.value && !c.value.startsWith(':')) && builds.detailLinks.length === 4 && builds.detailLinks.every(t => t === '详情与日志 ›'), `builds task row quick actions ${tag}`, builds)
    check(builds.statusButtons === 4 && builds.glyphs.every(g => g === '✓') && builds.statusTexts.every(t => t.includes('成功') && t.startsWith('#')) && builds.startLabels.length === 4 && builds.startLabels.every(t => t === '一键构建') && builds.focused === 0, `builds status row + default primary action ${tag}`, builds)
    check(builds.allVisible, `builds 4 cards visible on one screen ${tag}`, { rects: builds.rects, contentRect: builds.contentRect })
    if (tag === 'light-360' || tag === 'dark-300') await capture(`builds-${tag}`)
    // task drawer detail
    const expectedTask = await evalJs(`(() => { const id = document.querySelector('.build-card')?.dataset.templateId; const res = window.__envelope.result.result; const td = res.templateDetails[id]; const t = td?.latestBuild; const body = String(t?.image?.imageDigest || '').replace(/^sha256:/, ''); const template = (res.buildTemplates || []).find(row => String(row.templateId) === String(id)); return { id, taskId: t?.taskId, full: t?.image?.fullImageRef, digest: t?.image?.imageDigest, shortDigest: body.length <= 10 ? String(t?.image?.imageDigest || '') : 'sha256:' + body.slice(0, 4) + '…' + body.slice(-4), tag: t?.image?.imageTag, templateName: template?.name || '', targetEnv: td?.matchedAppEnvName || '', targetName: td?.matchedAppName || '' } })()`)
    await click('.build-card .build-task-button'); await wait(340)
    const detail = await evalJs(`(() => {
      const d = document.querySelector('.drawer'); const log = d?.querySelector('.log'); const logText = log?.textContent || ''
      return {
        open: Boolean(d),
        title: d?.querySelector('.drawer-title strong')?.textContent,
        full: d?.querySelector('.image-full')?.textContent,
        fullData: d?.querySelector('.image-full')?.getAttribute('data-full-text'),
        fullTitle: d?.querySelector('.image-full')?.getAttribute('title'),
        digest: d?.querySelector('.image-digest')?.textContent,
        digestData: d?.querySelector('.image-digest')?.getAttribute('data-full-text'),
        digestTitle: d?.querySelector('.image-digest')?.getAttribute('title'),
        templateMeta: d?.querySelector('.task-meta .build-template-name')?.getAttribute('data-full-text'),
        templateMetaText: d?.querySelector('.task-meta .build-template-name')?.textContent?.trim(),
        targetMeta: d?.querySelector('.task-meta .build-target')?.getAttribute('data-full-text'),
        targetMetaText: d?.querySelector('.task-meta .build-target')?.textContent?.trim(),
        copies: [...(d?.querySelectorAll('[data-copy]') || [])].map(e => ({ text: e.textContent.trim(), value: e.dataset.copy })),
        push: Boolean(d?.querySelector('.push-template-button')),
        artifactLinks: [...(d?.querySelectorAll('.artifact-links .build-link') || [])].map(e => e.textContent.trim()),
        logHasLine1: logText.includes('line1'),
        logClean: logText.includes('line1 ok') && !logText.includes(String.fromCharCode(27)) && !logText.includes('[32m') && !logText.includes('[0m'),
        logMax: log ? getComputedStyle(log).maxHeight : '',
        text: d?.textContent?.replace(/\\s+/g, ' ').slice(0, 260)
      }
    })()`)
    check(detail.open && detail.title === '任务状态与日志' && detail.logHasLine1 && detail.logClean && detail.logMax === '220px', `task drawer logs limited + ANSI stripped ${tag}`, detail)
    check(detail.full === expectedTask.full && detail.fullData === expectedTask.full && detail.fullTitle === null && detail.digest === expectedTask.shortDigest && detail.digestData === expectedTask.digest && detail.digestTitle === null, `task drawer full ref + short digest ${tag}`, { detail, expectedTask })
    check(detail.copies.some(c => c.text === '复制完整镜像' && c.value === expectedTask.full) && detail.push && ['Harbor ↗', '构建记录', '模板页 ↗'].every(t => detail.artifactLinks.includes(t)), `task drawer artifact actions ${tag}`, detail)
    const expectedBinding = [expectedTask.targetEnv, expectedTask.targetName].filter(Boolean).join(' · ')
    check(Boolean(expectedTask.templateName) && detail.templateMeta === expectedTask.templateName && detail.templateMetaText?.includes(expectedTask.templateName) && detail.targetMeta === expectedBinding && detail.targetMetaText?.includes(expectedBinding), `task drawer template + binding target ${tag}`, { detail, expectedTask, expectedBinding })
    await checkMeasure(`drawer-task ${tag}`)
    await checkSelectorTooltip('.drawer .image-full', tag, 'full image ref')
    await checkSelectorTooltip('.drawer .image-digest', tag, 'digest')
    if (tag === 'light-360' || tag === 'dark-300') await capture(`task-drawer-${tag}`)
    await click('.drawer [data-close="drawer"]'); await wait(100)
    // remote search on demand
    await click('[data-action="toggle-remote-search"]'); await wait(160)
    const remoteOpen = await evalJs(`(() => { const toggle = document.querySelector('[data-action="toggle-remote-search"]'); return { card: Boolean(document.querySelector('.remote-search-card')), keyword: Boolean(document.querySelector('#template-keyword')), focused: document.activeElement?.id, toggleText: toggle?.textContent.trim(), expanded: toggle?.getAttribute('aria-expanded') } })()`)
    check(remoteOpen.card && remoteOpen.keyword && remoteOpen.focused === 'template-keyword' && remoteOpen.toggleText === '收起远端' && remoteOpen.expanded === 'true', `remote search expands on demand ${tag}`, remoteOpen)
    await evalJs(`(() => { const el = document.querySelector('#template-keyword'); el.value = 'core'; el.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('[data-action="search-templates"]').click(); return true })()`)
    await wait(320)
    const search = await evalJs(`({ cards: document.querySelectorAll('.build-card').length, extra: Boolean(document.querySelector('[data-template-id="9999"]')), lastSearch: window.__lastTemplateSearch, loadReq: window.__requests.filter(r => r.name === 'hub.loadBuildTemplates').slice(-1)[0]?.input, toast: document.getElementById('toast')?.textContent, err: document.querySelector('.remote-error')?.textContent })`)
    check(search.cards === 5 && search.extra && search.lastSearch?.keyword === 'core' && (search.loadReq?.extraTemplateIds || []).includes(9999) && !search.err, `template search merge ${tag}`, search)
    if (tag === 'light-360') await capture(`builds-search-${tag}`)
    await runBuildModalAndTplBtnChecks(tag)
    await click('.build-card [data-build]'); await wait(160)
    const modal = await evalJs(`({ open: Boolean(document.querySelector('.modal')), branch: document.querySelector('.modal [name="buildBranch"]')?.value, defaultText: document.querySelector('.modal .branch-default-row')?.textContent?.trim(), defaultBtn: document.querySelector('.modal [data-build-default-branch]')?.dataset.buildDefaultBranch, title: document.querySelector('.modal h2')?.textContent, options: document.querySelector('.modal [name="buildAppId"]')?.options?.length, listOptions: document.querySelectorAll('.modal .combo-option').length, incremental: document.querySelector('.modal [name="incremental"]')?.checked, focused: document.querySelector('.modal')?.contains(document.activeElement) })`)
    check(modal.open && modal.branch === 'test' && modal.defaultBtn === 'test' && modal.defaultText?.includes('test') && modal.options >= 1 && modal.listOptions >= 1 && modal.focused, `build modal default branch ${tag}`, modal)
    if (tag === 'light-360' || tag === 'dark-300') await capture(`build-modal-${tag}`)
    await evalJs(`document.querySelector('.build-card .copy-full').click(); true`); await wait(120)
    const modalToast = await evalJs(`(() => { const t = document.getElementById('toast'); const tr = t.getBoundingClientRect(); return { open: Boolean(document.querySelector('.modal')), drawer: Boolean(document.querySelector('.drawer')), show: t.classList.contains('show'), above: t.classList.contains('above-drawer'), text: t.textContent, top: Math.round(tr.top), bottom: Math.round(tr.bottom), vh: innerHeight } })()`)
    check(modalToast.open && !modalToast.drawer && modalToast.show && modalToast.above && modalToast.text === '已复制到剪贴板' && modalToast.top >= 0 && modalToast.bottom <= modalToast.vh + 1, `toast above modal without drawer ${tag}`, modalToast)
    await click('.modal [data-close="modal"]'); await wait(100)
    await click('.build-card [data-build]'); await wait(160)
    await evalJs(`document.querySelector('.modal form[data-form="build"]').requestSubmit(); true`); await wait(340)
    const buildSubmit = await evalJs(`(() => { const t = document.getElementById('toast'), d = document.querySelector('.drawer'); const tr = t.getBoundingClientRect(), dr = d ? d.getBoundingClientRect() : null; const focused = [...document.querySelectorAll('.build-card.is-focused')].map(c => c.dataset.templateId); const running = [...document.querySelectorAll('.build-card')].filter(c => c.querySelector('.build-cancel-button')).map(c => ({ id: c.dataset.templateId, text: c.textContent.replace(/\\s+/g, ' ').trim() })); const tab = document.getElementById('tab-builds'); const tcs = tab ? getComputedStyle(tab) : null; return { closed: !document.querySelector('.modal'), lastTrigger: window.__lastTrigger, toast: t.textContent, invalid: window.__invalidParams, dot: document.querySelectorAll('.tabs .tab-dot').length, drawerTitle: d?.querySelector('.drawer-title strong')?.textContent, drawerText: d?.textContent?.replace(/\\s+/g, ' ').slice(0, 220), drawerLog: Boolean(d?.querySelector('.log')), focused, running, tabText: tab?.textContent?.replace(/\\s+/g, ' ').trim(), tabNowrap: tcs?.whiteSpace, tabHeight: tab ? Math.round(tab.getBoundingClientRect().height) : 0, tabOverflow: tab ? tab.scrollWidth > tab.clientWidth + 1 : true, tabLines: tab ? Math.round(tab.getBoundingClientRect().height / parseFloat(tcs.lineHeight || '16')) : 0, toastShow: t.classList.contains('show'), toastAbove: t.classList.contains('above-drawer'), toastBottom: Math.round(tr.bottom), toastTop: Math.round(tr.top), drawerTop: dr ? Math.round(dr.top) : null } })()`)
    check(buildSubmit.closed && buildSubmit.lastTrigger?.branch === modal.branch && buildSubmit.invalid === 0 && buildSubmit.dot === 1, `build submit ${tag}`, { buildSubmit, expectedBranch: modal.branch })
    check(buildSubmit.drawerTitle === '任务状态与日志' && buildSubmit.drawerText?.includes('3036925') && buildSubmit.drawerLog && buildSubmit.focused.length === 1 && buildSubmit.focused[0] === String(buildSubmit.lastTrigger?.templateId) && buildSubmit.running.length === 1 && buildSubmit.running[0].id === String(buildSubmit.lastTrigger?.templateId) && buildSubmit.running[0].text.includes('构建中') && buildSubmit.running[0].text.includes('取消'), `build submit auto-opens task + focuses running card ${tag}`, buildSubmit)
    check(buildSubmit.toastShow && buildSubmit.toastAbove && buildSubmit.toastBottom <= buildSubmit.drawerTop + 1 && buildSubmit.toastTop >= 0 && buildSubmit.toast.includes('3036925'), `build submit toast above drawer ${tag}`, buildSubmit)
    check(buildSubmit.tabText?.includes('进行中') && buildSubmit.tabNowrap === 'nowrap' && buildSubmit.tabHeight <= 40 && !buildSubmit.tabOverflow && buildSubmit.tabLines <= 2, `running build tab stays single line ${tag}`, buildSubmit)
    await checkMeasure(`build-running ${tag}`)
    if (tag === 'light-360' || tag === 'dark-300') await capture(`build-running-${tag}`)
    await click('.drawer [data-close="drawer"]'); await wait(100)
    await click('[data-tab="services"]'); await wait(200)
    // focus trap + escape restore
    await click('[data-tab="services"]'); await wait(200)
    const focusTest = await evalJs(`(() => {
      const trigger = document.querySelector('.selected-env-body [data-menu]') || document.querySelector('.health-pill')
      trigger.focus(); trigger.click(); return true
    })()`)
    await wait(80)
    await click('.popover [data-drawer="routes"]'); await wait(200)
    const trap = await evalJs(`(() => {
      const drawer = document.querySelector('.drawer')
      const items = [...drawer.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)')]
      const last = items[items.length - 1]; last.focus()
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
      return { count: items.length, wrappedToFirst: document.activeElement === items[0], firstTag: document.activeElement?.tagName }
    })()`)
    check(trap.wrappedToFirst, `focus trap wrap ${tag}`, trap)
    await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`); await wait(120)
    const esc = await evalJs(`({ drawerClosed: !document.querySelector('.drawer'), active: document.activeElement?.getAttribute('data-menu') !== null || document.activeElement?.className })`)
    check(esc.drawerClosed, `escape closes drawer ${tag}`, esc)
    if (tag === 'light-360') {
      // focus return to trigger after open/close via real focus
      const restored = await evalJs(`(() => {
        const trigger = document.querySelector('.selected-env-body [data-menu]')
        trigger.focus(); trigger.click(); return Boolean(document.querySelector('.popover'))
      })()`)
      await wait(80)
      await click('.popover [data-drawer="routes"]'); await wait(180)
      await evalJs(`document.querySelector('.drawer [data-close="drawer"]').focus(); document.querySelector('.drawer [data-close="drawer"]').click(); true`); await wait(120)
      const activeAfter = await evalJs(`({ menuBtnFocused: document.activeElement?.hasAttribute('data-menu'), cls: document.activeElement?.className })`)
      check(restored && activeAfter.menuBtnFocused, `focus restored to trigger`, activeAfter)
    }
    // PRO env state
    await click('.env-tabs .env-tab.env-pro'); await wait(260)
    const pro = await evalJs(`({
      active: document.querySelector('.env-tab[aria-pressed="true"]')?.textContent,
      deployDisabled: Boolean(document.querySelector('.deploy-button')?.disabled),
      deployText: document.querySelector('.deploy-button')?.textContent,
      dbText: document.querySelector('.db-summary')?.textContent?.replace(/\\s+/g, ' ').trim(),
      consoleDisabled: Boolean(document.querySelector('.hero-button.primary')?.disabled)
    })`)
    check(pro.deployDisabled && pro.deployText.includes('PRO 禁止发布'), `pro deploy disabled ${tag}`, pro)
    check(String(pro.dbText || '').includes('demo-pro-polardb-rwsplit.rds.example.invalid:3306/demo_app_db'), `pro db summary ${tag}`, pro)
    await click('.selected-env-body [data-menu]'); await wait(90)
    const proMenu = await evalJs(`({ items: [...document.querySelectorAll('.popover [role="menuitem"]')].map(e => ({ t: e.textContent.trim(), d: e.disabled })), debug: document.querySelector('.popover [data-drawer="debug"]')?.disabled, push: document.querySelector('.popover [data-drawer="push"]')?.disabled, canary: document.querySelector('.popover [data-drawer="canary"]')?.textContent.trim(), versions: Boolean(document.querySelector('.popover [data-drawer="versions"]')) })`)
    check(proMenu.debug && proMenu.push && proMenu.canary.includes('只读') && proMenu.versions, `pro menu blocks ${tag}`, proMenu)
    await checkMeasure(`pro-menu ${tag}`)
    if (tag === 'light-360' || tag === 'dark-300') await capture(`pro-menu-${tag}`)
    await click('.popover [data-drawer="versions"]'); await wait(220)
    const proVersions = await evalJs(`({ notice: document.querySelector('.drawer .notice strong')?.textContent, allDisabled: [...document.querySelectorAll('.drawer [data-version-delete], .drawer [data-version-deploy], .drawer form[data-form="create-version"] button[type="submit"], .drawer form[data-form="traffic"] button[type="submit"]')].every(b => b.disabled), count: document.querySelectorAll('.drawer .version-card').length })`)
    check(proVersions.notice?.includes('PRO 环境只读') && proVersions.allDisabled, `pro versions readonly ${tag}`, proVersions)
    await checkMeasure(`pro-versions ${tag}`)
    if (tag === 'light-360' || tag === 'dark-300') await capture(`pro-versions-${tag}`)
    await click('.drawer [data-close="drawer"]'); await wait(80)
    // PRO db-change
    await click('.selected-env-body [data-menu]'); await wait(80); await click('.popover [data-drawer="databases"]'); await wait(180)
    const proDbList = await evalJs(`({ sections: document.querySelectorAll('.drawer .section').length, changeBtns: document.querySelectorAll('.drawer [data-db-change]').length, studioBtns: document.querySelectorAll('.drawer [data-db-studio]').length, more: document.querySelectorAll('.drawer details.db-more').length, moreOpen: document.querySelector('.drawer details.db-more')?.open, moreSummary: document.querySelector('.drawer details.db-more > summary')?.textContent?.trim(), firstTitle: document.querySelector('.drawer .section .section-title')?.textContent, firstTarget: document.querySelector('.drawer .section .copy-row code')?.textContent, restTitle: document.querySelector('.drawer details.db-more .section-title')?.textContent, restTarget: document.querySelector('.drawer details.db-more .copy-row code')?.textContent })`)
    check(proDbList.sections === 2 && proDbList.changeBtns === 1 && proDbList.studioBtns === 1, `pro databases list ${tag}`, proDbList)
    check(proDbList.more === 1 && proDbList.moreOpen === false && proDbList.moreSummary === '其余数据库/缓存（1）', `pro databases rest collapsed ${tag}`, proDbList)
    check(String(proDbList.firstTitle || '').includes('PolarDB') && String(proDbList.firstTarget || '').includes(':3306/demo_app_db'), `pro databases sql first ${tag}`, proDbList)
    check(String(proDbList.restTitle || '').includes('Redis') && proDbList.restTarget === 'demo-redis-cluster-1.cache.example.invalid' && !String(proDbList.restTarget).includes('/'), `redis target host without slash ${tag}`, proDbList)
    await evalJs(`document.querySelector('.drawer details.db-more > summary')?.click(); true`); await wait(120)
    await checkMeasure(`pro databases expanded ${tag}`)
    await checkKvCompact(`pro databases cache ${tag}`)
    if (tag === 'light-360' || tag === 'dark-300') await capture(`databases-pro-expanded-${tag}`)
    await evalJs(`window.__mutations = []; window.__auditCalls = []; true`)
    await click('.drawer [data-db-change]'); await wait(120)
    const proDbc = await evalJs(`({ proNotice: Boolean(document.querySelector('.drawer .notice.error')?.textContent?.includes('PRO 环境数据库变更（高危）')), dbaChecked: document.querySelector('.drawer [name="needDbaApproval"]')?.checked, dbaDisabled: document.querySelector('.drawer [name="needDbaApproval"]')?.disabled, verifyChecked: document.querySelector('.drawer [name="needVerify"]')?.checked, verifyDisabled: document.querySelector('.drawer [name="needVerify"]')?.disabled, verifyStep: Boolean(document.querySelector('.drawer [name="verifyStep"]')), target: document.querySelector('.drawer .kv')?.textContent?.replace(/\\s+/g,' ').slice(0,120) })`)
    check(proDbc.proNotice && !proDbc.dbaChecked && !proDbc.dbaDisabled && !proDbc.verifyChecked && !proDbc.verifyDisabled && !proDbc.verifyStep, `pro db-change optional DBA & verify ${tag}`, proDbc)
    await checkMeasure(`pro-db-change ${tag}`)
    if (tag === 'light-360' || tag === 'dark-300') await capture(`pro-db-change-${tag}`)
    await evalJs(`(() => { const ta = document.querySelector('.drawer [name="sql"]'); ta.value = 'ALTER TABLE t ADD COLUMN c INT'; ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await wait(260)
    // Verify needVerify without verifyStep is blocked on audit AND submit
    await evalJs(`(() => { const cb = document.querySelector('.drawer [name="needVerify"]'); cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    await wait(100)
    await click('.drawer [data-db-audit]'); await wait(120)
    const verifyAuditBlocked = await evalJs(`({ auditCalls: window.__auditCalls.length, verifyStepPresent: Boolean(document.querySelector('.drawer [name="verifyStep"]')), toast: document.getElementById('toast')?.textContent })`)
    check(verifyAuditBlocked.auditCalls === 0 && verifyAuditBlocked.verifyStepPresent && verifyAuditBlocked.toast?.includes('verifyStep'), `pro db-change verifyStep required on audit ${tag}`, verifyAuditBlocked)
    await evalJs(`(() => { const inp = document.querySelector('.drawer [name="verifyStep"]'); inp.value = '检查新增字段'; inp.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await wait(80)
    await click('.drawer [data-db-audit]'); await wait(200)
    const verifyAuditPassed = await evalJs(`({ auditCalls: window.__auditCalls.length, payload: window.__auditCalls.slice(-1)[0], pass: document.querySelector('.drawer .notice.success')?.textContent?.includes('SQL 预审通过') })`)
    check(verifyAuditPassed.auditCalls === 1 && verifyAuditPassed.payload?.needVerify === true && verifyAuditPassed.payload?.verifyStep === '检查新增字段' && verifyAuditPassed.pass, `pro db-change audit with verifyStep ${tag}`, verifyAuditPassed)
    await evalJs(`(() => { const inp = document.querySelector('.drawer [name="verifyStep"]'); inp.value = '   '; inp.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.drawer form[data-form="db-change"]').requestSubmit(); return true })()`)
    await wait(120)
    const verifySubmitBlocked = await evalJs(`({ modalOpen: Boolean(document.querySelector('.modal')), mutations: window.__mutations.filter(m => m.name === 'hub.startDatabaseChange').length, toast: document.getElementById('toast')?.textContent })`)
    check(!verifySubmitBlocked.modalOpen && verifySubmitBlocked.mutations === 0 && verifySubmitBlocked.toast?.includes('verifyStep'), `pro db-change verifyStep required on submit ${tag}`, verifySubmitBlocked)
    // Uncheck needVerify and submit in PRO with neither DBA nor verify checked (no defaults injected)
    await evalJs(`(() => { const cb = document.querySelector('.drawer [name="needVerify"]'); cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    await wait(100)
    await click('.drawer [data-db-audit]'); await wait(200)
    const proAudit = await evalJs(`(() => { const p = window.__auditCalls.slice(-1)[0]; return { payload: p, hasDbaKey: Boolean(p && 'needDbaApproval' in p), hasVerifyKey: Boolean(p && 'needVerify' in p), hasStepKey: Boolean(p && 'verifyStep' in p), pass: document.querySelector('.drawer .notice.success')?.textContent?.includes('SQL 预审通过') } })()`)
    check(!proAudit.hasDbaKey && !proAudit.hasVerifyKey && !proAudit.hasStepKey && proAudit.pass, `pro db-change audit omits unchecked optional fields ${tag}`, proAudit)
    await evalJs(`document.querySelector('.drawer form[data-form="db-change"]').requestSubmit(); true`); await wait(100)
    const proConfirm = await evalJs(`({ open: Boolean(document.querySelector('.modal')), title: document.querySelector('.modal h2')?.textContent, label: document.querySelector('.modal [data-confirm]')?.textContent })`)
    check(proConfirm.open && proConfirm.title?.includes('确认创建数据库变更') && proConfirm.label === '确认创建变更', `pro db-change confirm modal ${tag}`, proConfirm)
    await click('.modal [data-confirm]'); await wait(260)
    const proSubmit = await evalJs(`(() => { const p = window.__mutations.find(m => m.name === 'hub.startDatabaseChange')?.input; return { finalized: document.querySelector('.drawer')?.textContent?.includes('已提交，禁止重复提交'), mutations: window.__mutations.filter(m => m.name === 'hub.startDatabaseChange').length, payload: p, hasDbaKey: Boolean(p && 'needDbaApproval' in p), hasVerifyKey: Boolean(p && 'needVerify' in p), hasStepKey: Boolean(p && 'verifyStep' in p) } })()`)
    check(proSubmit.finalized && proSubmit.mutations === 1 && !proSubmit.hasDbaKey && !proSubmit.hasVerifyKey && !proSubmit.hasStepKey && proSubmit.payload?.confirmed === true, `pro db-change submit omits optional fields + locks ${tag}`, proSubmit)
    await click('.drawer [data-close="drawer"]'); await wait(80)
    // PRO canary readonly
    await click('.selected-env-body [data-menu]'); await wait(80)
    await evalJs(`window.__canaryMode = 'active'; true`)
    await click('.popover [data-drawer="canary"]'); await wait(260)
    const proCanary = await evalJs(`(() => { const cat = document.querySelector('.drawer'); const logs = [...(cat?.querySelectorAll('.log') || [])].map(el => el.textContent || ''); const joined = logs.join('\\n'); return { notice: cat?.querySelector('.notice strong')?.textContent, controls: cat?.querySelectorAll('[data-canary-control]').length, allDisabled: [...(cat?.querySelectorAll('[data-canary-control]') || [])].every(b => b.disabled), hasCreate: Boolean(cat?.querySelector('form[data-form="start-canary"]')), executions: cat?.querySelectorAll('.execution-card').length, logClean: logs.length >= 3 && joined.includes('canary job running') && joined.includes('step 1 complete') && joined.includes('waiting interval') && !joined.includes(String.fromCharCode(27)) && !joined.includes('[32m') && !joined.includes('[0m') } })()`)
    check(proCanary.notice?.includes('PRO 环境只读') && proCanary.controls === 4 && proCanary.allDisabled && !proCanary.hasCreate && proCanary.executions === 2 && proCanary.logClean, `pro canary readonly + ANSI stripped logs ${tag}`, proCanary)
    await checkMeasure(`pro-canary ${tag}`)
    await click('.drawer [data-close="drawer"]'); await wait(70)
    await runAdditional(tag, width, dark)
    check(consoleErrors.length === 0, `no console errors ${tag}`, consoleErrors)
    console.log(`DONE ${tag} :: passes=${passes.length} failures=${failures.length}`)
  }
}

// Additional light-360 flows
await runLightExtras()
await load(360, 820, false)
await evalJs(`window.__extraBuildTemplates = [{ templateId: 99901, name: 'unsafe-url-tpl', templateUrl: 'javascript:alert(1)', buildName: 'NodeBuild', artifactKind: 'image' }, { templateId: 99902, name: 'no-url-tpl', templateUrl: null, buildName: 'NodeBuild', artifactKind: 'image' }]; true`)
await click('[data-action="refresh"]'); await wait(260)
await click('[data-tab="builds"]'); await wait(200)
const unsafeTplFull = await evalJs(`({ unsafeBtn: Boolean(document.querySelector('[data-template-id="99901"] .build-tpl-open')), missingBtn: Boolean(document.querySelector('[data-template-id="99902"] .build-tpl-open')), safeBtn: Boolean(document.querySelector('[data-template-id="9004"] .build-tpl-open')) })`)
check(!unsafeTplFull.unsafeBtn && !unsafeTplFull.missingBtn && unsafeTplFull.safeBtn, 'build card skips .build-tpl-open for unsafe or missing templateUrl', unsafeTplFull)
await evalJs(`window.__extraBuildTemplates = []; true`)
await runRuntimeRetryFlow()
await runUnsupportedDebugFlow()
await runMultiProFlow()
await runPopoverFlipFlow()
await runDraftPreservationFlow()

// Onboarding & flow extras at light 360
consoleErrors = []
await load(360, 820, false, 'missing')
await checkMeasure('onboarding missing')
const missing = await evalJs(`({ notice: document.querySelector('.notice')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 240), initBtn: Boolean(document.querySelector('[data-action="init-config"]')), initDisabled: document.querySelector('[data-action="init-config"]')?.disabled, copyRemote: Boolean(document.getElementById('app').innerHTML.includes('git@gitlab.gz.cvte.cn')), recheck: Boolean(document.querySelector('[data-action="env-recheck"]')) })`)
check(missing.notice?.includes('当前项目缺少 .ccloud.yml') && missing.initBtn && !missing.initDisabled && missing.copyRemote, 'missing config notice', missing)
if (!consoleErrors.length) check(true, 'missing no console errors')
await capture('onboarding-missing')
await click('[data-action="init-config"]'); await wait(200)
check(await evalJs(`window.__requests.some(r => r.name === 'hub.initCcloudConfig') && document.getElementById('toast').textContent.includes('.ccloud.yml')`), 'init config triggers rpc', await evalJs(`({ req: window.__requests.filter(r=>r.name==='hub.initCcloudConfig'), toast: document.getElementById('toast').textContent })`))
await load(360, 820, false, 'cli-missing')
const cliMissing = await evalJs(`({ text: document.querySelector('.notice')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 300), npm: document.body.textContent.includes('npm install -g @cvte/ccloud-cli'), pnpm: document.body.textContent.includes('pnpm add -g @cvte/ccloud-cli') })`)
check(cliMissing.text?.includes('未检测到 ccloud-cli') && cliMissing.npm && cliMissing.pnpm, 'cli missing notice', cliMissing)
await capture('onboarding-cli-missing')
await click('[data-action="env-recheck"]'); await wait(220)
check(await evalJs(`window.__requests.some(r => r.name === 'hub.checkEnvironment')`), 'env recheck rpc')
await load(360, 820, false, 'auth')
const auth = await evalJs(`({ text: document.querySelector('.notice')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 240), login: document.body.textContent.includes('ccloud-cli auth login'), initDisabled: document.querySelector('[data-action="init-config"]')?.disabled })`)
check(auth.text?.includes('ccloud-cli 未登录') && auth.login, 'cli auth notice', auth)
await checkEmptyConfigFlow()

// started_unconfirmed flow + no retry
await load(360, 820, false)
await evalJs(`window.__dbChangeOutcome = 'started_unconfirmed'; true`)
await click('.selected-env-body [data-menu]'); await wait(80); await click('.popover [data-drawer="databases"]'); await wait(200); await click('.drawer [data-db-change]'); await wait(120)
await evalJs(`(() => { const ta = document.querySelector('.drawer [name="sql"]'); ta.value = 'ALTER TABLE t ADD COLUMN c INT'; ta.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
await wait(260); await click('.drawer [data-db-audit]'); await wait(200)
await evalJs(`document.querySelector('.drawer form[data-form="db-change"]').requestSubmit(); true`); await wait(100)
await click('.modal [data-confirm]'); await wait(240)
const unconf = await evalJs(`({ finalized: document.querySelector('.drawer')?.textContent?.includes('已提交，禁止重复提交'), outText: document.querySelector('.drawer')?.textContent?.includes('started_unconfirmed'), submitDisabled: document.querySelector('.drawer form[data-form="db-change"] button[type="submit"]')?.disabled, mutations: window.__mutations.filter(m => m.name === 'hub.startDatabaseChange').length, statusBtn: Boolean(document.querySelector('.drawer [data-db-status]')) })`)
check(unconf.finalized && unconf.outText && unconf.submitDisabled && unconf.mutations === 1 && unconf.statusBtn, 'db-change started_unconfirmed locked', unconf)
await capture('db-change-unconfirmed')
await evalJs(`document.querySelector('.drawer [data-db-status]').click(); true`); await wait(220)
const unconfStatus = await evalJs(`({ rows: document.querySelectorAll('.drawer .version-card').length, text: document.querySelector('.drawer .version-card')?.textContent?.replace(/\\s+/g,' ').slice(0,120) })`)
check(unconfStatus.rows >= 1, 'db-change status history', unconfStatus)

// push lastParamMissing server-side response
await load(360, 820, false)
await click('.selected-env-body [data-menu]'); await wait(80); await click('.popover [data-drawer="push"]'); await wait(220)
await evalJs(`window.__pushOutcome = 'lastParamMissing'; (() => { const sel = document.querySelector('.drawer form[data-form="push"] [name="dstClusterId"]'); sel.value = '50'; document.querySelector('.drawer form[data-form="push"]').requestSubmit(); return true })()`); await wait(100)
await click('.modal [data-confirm]'); await wait(220)
const missingPush = await evalJs(`({ gated: document.querySelector('.drawer')?.textContent?.includes('镜像推送参数未配置，已拦截'), hasForm: Boolean(document.querySelector('.drawer form[data-form="push"]')), toast: document.getElementById('toast').textContent, modalOpen: Boolean(document.querySelector('.modal')) })`)
check(missingPush.gated && !missingPush.hasForm, 'push server lastParamMissing re-gates', missingPush)

}

console.log(`\nTOTAL passes=${passes.length} failures=${failures.length}`)
if (failures.length) console.log(JSON.stringify(failures, null, 2).slice(0, 4000))
ws.close(); chrome.kill(); server.kill()
await sleep(180)
await rm(profileDir, { recursive: true, force: true }).catch(() => {})
process.exit(failures.length ? 1 : 0)

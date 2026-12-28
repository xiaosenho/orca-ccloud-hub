import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..')
const harnessDir = here
const port = Number(process.env.HARNESS_PORT || 9450)
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' }

const harnessHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Harness</title>
<style>
:root { color-scheme: light dark;
  --orca-font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --orca-font-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
  --orca-background: light-dark(#ffffff, #111317);
  --orca-background-open: light-dark(#f7f8fa, #0d0f12);
  --orca-foreground: light-dark(#1b1d2a, #e8eaf2);
  --orca-card: light-dark(#ffffff, #1a1d23);
  --orca-card-foreground: light-dark(#1b1d2a, #e8eaf2);
  --orca-popover: light-dark(#ffffff, #22262e);
  --orca-popover-foreground: light-dark(#1b1d2a, #e8eaf2);
  --orca-muted: light-dark(#f1f3f6, #22262e);
  --orca-muted-foreground: light-dark(#657184, #98a2b3);
  --orca-secondary: light-dark(#f1f3f6, #262b34);
  --orca-secondary-foreground: light-dark(#1b1d2a, #e8eaf2);
  --orca-accent: light-dark(#eef1f4, #2b313b);
  --orca-accent-foreground: light-dark(#1b1d2a, #e8eaf2);
  --orca-border: light-dark(#e2e6ec, #353b46);
  --orca-input: light-dark(#cbd2dc, #434b58);
  --orca-primary: light-dark(#1668e3, #5a9bff);
  --orca-primary-foreground: light-dark(#ffffff, #0d1117);
  --orca-destructive: light-dark(#e02020, #ff7b72);
  --orca-destructive-foreground: light-dark(#ffffff, #1a0b0a);
  --orca-ring: light-dark(#1668e3, #5a9bff);
  --orca-radius: 8px;
}
</style>
<link rel="stylesheet" href="/src/panel.css">
</head><body>
<main id="app"></main><div id="toast" class="toast" role="status" aria-live="polite"></div><div id="hub-tooltip" class="hub-tooltip" role="tooltip" aria-hidden="true"></div>
<script type="module">
window.__envelope = await fetch('/snapshot.json').then(r => r.json());
const mode = new URLSearchParams(location.search).get('mode') || 'ok';
const base = window.__envelope.result.result;
let snapshot = base;
let cliStatus = { state: 'ready', version: '1.2.3' };
if (mode === 'missing') {
  const git = { ...base.git, hasStandardScpSshRemote: false, suggestedSshRemoteCommand: "git@gitlab.gz.cvte.cn:demo-org/demo-group/demo-service.git" };
  snapshot = { ...base, project: { ...base.project, path: '/tmp/missing' }, git, ccloudStatus: 'missing', ccloudError: null, apps: [], buildTemplates: [], details: {}, templateDetails: {}, localLatestBuilds: {} };
} else if (mode === 'empty') {
  snapshot = { ...base, ccloudStatus: 'empty', ccloudError: null, apps: [], buildTemplates: [], details: {}, templateDetails: {}, localLatestBuilds: {} };
} else if (mode === 'cli-missing') {
  cliStatus = { state: 'missing', message: '' };
} else if (mode === 'auth') {
  cliStatus = { state: 'unauthenticated', message: '' };
}
const taskById = new Map();
for (const td of Object.values(snapshot.templateDetails || {})) {
  if (td?.latestBuild?.taskId) taskById.set(String(td.latestBuild.taskId), td.latestBuild);
}
for (const [id, task] of Object.entries(snapshot.localLatestBuilds || {})) {
  if (task?.taskId && !taskById.has(String(task.taskId))) taskById.set(String(task.taskId), task);
}
window.__taskById = taskById;
const versionV2 = { appVersionId:'ver0000000000000000000000000000000000002', versionNum:2, versionName:'v2', scenario:'RELEASE', trafficState:'ENABLE', trafficWeight:70, replicaNum:2, readyReplicaNum:2, availableReplicas:2, unAvailableReplicas:0, unavailableReplicas:0, imageName:'registry.example/demo-service', imageTag:'20261228.1' };
const versionV1 = { appVersionId:'app0000000000000000000000000000000000201', versionNum:1, versionName:'v1', scenario:'RELEASE', trafficState:'ENABLE', trafficWeight:30, replicaNum:2, readyReplicaNum:2, availableReplicas:2, unavailableReplicas:0, imageName:'registry.example/demo-service', imageTag:'20261227.4' };
const versionPre = { appVersionId:'pre1234567890abcdef1234567890abcdef1234', versionNum:3, versionName:'v3-pre', scenario:'PRE_RELEASE', trafficState:'DISABLE', trafficWeight:0, replicaNum:1, readyReplicaNum:1, availableReplicas:1, unavailableReplicas:0, imageName:'registry.example/demo-service', imageTag:'pre-20261228.2' };
const runtimeOk = {
  ok: true,
  runtime: {
    appId:'app0000000000000000000000000000000000201', clusterId:50,
    versions:[versionV2, versionV1, versionPre],
    primaryVersion: versionV2,
    unreadyPods:0, totalRestarts:0,
    pods:[
      {podName:'demo-service-6c9d8f7b5d-xk2lm', appVersionId:versionV2.appVersionId, ready:true, phase:'Running', restartCount:0, podIP:'172.30.14.57', startTime:'2026-12-28T06:28:09Z'},
      {podName:'demo-service-6c9d8f7b5d-very-long-pod-name-for-overflow-check-abc123', appVersionId:versionV1.appVersionId, ready:false, phase:'CrashLoopBackOff', restartCount:3, podIP:'172.30.14.58', startTime:'2026-12-27T09:10:00Z'}
    ],
    images:[{tag:'20261228.1', buildTime:Date.now()}, {tag:'20261227.4', buildTime:Date.now()-86400000}, {tag:'release-77778888-08281832', buildTime:Date.now()-172800000}]
  }
};
const runtimeBad = { ok:true, runtime:{ unreadyPods:1, totalRestarts:3, error:'', primaryVersion:{ appVersionId:'v-122', versionName:'v122', imageName:'registry.example/demo-service', imageTag:'20261227.4', readyReplicaNum:1, replicaNum:2, trafficState:'正常', trafficWeight:100 }, pods:[{podName:'demo-service-6c9d8f7b5d-very-long-pod-name-for-overflow-check-abc123', ready:false, phase:'CrashLoopBackOff', restartCount:3}], images:[] } };
const canaryStatus = { ok:true, active:false, status:null };
const canaryActive = {
  ok:true, active:true,
  status:{
    jobId:98765, status:'EXECUTING',
    retainAppVersion:{ appVersionId:versionV1.appVersionId, versionName:'v1', imageTag:'20261227.4', trafficWeight:30, replicaNum:2, readyReplicaNum:2 },
    canaryAppVersion:{ appVersionId:versionPre.appVersionId, versionName:'v3-pre', imageTag:'pre-20261228.2', trafficWeight:70, replicaNum:1, readyReplicaNum:1 },
    executions:[
      { step:1, trafficWeight:10, status:'COMPLETE', startTime:'2026-12-28T08:00:00Z', endTime:'2026-12-28T08:05:00Z', estimatedRemainSeconds:0, log:'\u001b[32mstep 1 complete\u001b[0m - long line for overflow check '.repeat(3) },
      { step:2, trafficWeight:50, status:'EXECUTING', startTime:'2026-12-28T08:05:00Z', estimatedRemainSeconds:120, log:'\u001b[32mwaiting interval\u001b[0m' }
    ],
    log:'\u001b[32mcanary job running\u001b[0m; very long log line '.repeat(20)
  }
};
window.__canaryMode = 'none';
window.__pushGate = false;
window.__pushOutcome = 'ok';
window.__dbChangeOutcome = 'started_confirmed';
window.__deployMode = 'ready';
window.__auditCalls = [];
window.__requests = [];
window.__logCalls = 0;
window.__invalidParams = 0;
window.__lastRequest = null;
window.__lastTrigger = null;
window.__mutations = [];
const baseLog = 'line1 \\u001b[32mok\\u001b[0m\\n'.repeat(30) + 'very-long-log-line-' + 'x'.repeat(400) + '\\n';
function hasUndefined(value) {
  if (Array.isArray(value)) return value.some(hasUndefined);
  if (value && typeof value === 'object') return Object.values(value).some(hasUndefined);
  return value === undefined;
}
let debugRules = [
  { matchExpression:'x-debug-user=zhangsan', localIp:'127.0.0.1:8080', enabled:true },
  { matchExpression:'x-debug-user=lisi', localIp:'192.168.1.20:9090', enabled:false }
];
window.__typography = { cssFontFamily: '', fontSize: 13 };
window.__listeners = {};
window.__storageRead = () => { try { return JSON.parse(localStorage.getItem('__orca_storage_mock__') || '{}') } catch { return {} } };
window.orca = {
  plugin: {
    on(event, handler) { (window.__listeners['plugin:' + event] ||= []).push(handler) },
    request(name, input) {
      if (input !== undefined && (hasUndefined(input) || typeof input === 'function' || typeof input === 'symbol')) {
        window.__invalidParams += 1;
        return Promise.reject({ code: 'invalid_params', message: 'Invalid input', method: 'plugin.request' });
      }
      window.__requests.push({ name, input: JSON.parse(JSON.stringify(input ?? null)) });
      if (window.__hangMutation && name === window.__hangMutation) {
        window.__hangCalls = (window.__hangCalls || 0) + 1;
        window.__mutations.push({ name, input });
        return new Promise(resolve => { window.__resolveHang = () => resolve({ ok: true, message: '延迟操作已完成', runtime: runtimeOk.runtime }); });
      }
      if (name === 'hub.listProjects') return Promise.resolve({ projects: [{ id: 'p1', name: 'demo-project', path: '/tmp/demo-project' }, { id: 'p2', name: 'other-project', path: '/tmp/other-project' }], focusedWorkspaceId: 'folder-1', focusedBranch: 'feat/demo-feature', cliStatus });
      if (name === 'hub.loadProject') {
        const project = input?.mode === 'manual' && input.path
          ? { ...snapshot.project, path: input.path, name: String(input.path).split('/').filter(Boolean).pop() || 'manual-project' }
          : snapshot.project;
        const baseTemplates = (snapshot.buildTemplates || []).map(row => {
          const patch = window.__templateOverrides?.[String(row.templateId)];
          return patch ? { ...row, ...patch } : row;
        });
        return Promise.resolve({ ...snapshot, project, apps: [...snapshot.apps, ...(window.__extraApps || [])], buildTemplates: [...baseTemplates, ...(window.__extraBuildTemplates || [])], details: { ...snapshot.details, ...(window.__extraDetails || {}) } });
      }
      if (name === 'hub.checkEnvironment') return Promise.resolve({ state: 'ready', version: '1.2.3', message: '' });
      if (name === 'hub.initCcloudConfig') return Promise.resolve({ ok:true, message:'已初始化 .ccloud.yml' });
      if (name === 'hub.loadAppDetails') return Promise.resolve({ details: snapshot.details, cliStatus });
      if (name === 'hub.loadBuildTemplates') {
        const extra = Object.fromEntries((input?.extraTemplateIds || []).map(id => [String(id), { templateId:id, name:'extra-template-' + id, branch:'main', buildName:'MavenJarBuild', taskCode:'BUILD_MAVEN_JAR_IMAGE', artifactKind:'image', matchedAppId:null, enabledIncrementalBuild:false }]));
        return Promise.resolve({ templateDetails: { ...snapshot.templateDetails, ...extra }, cliStatus });
      }
      if (name === 'hub.searchBuildTemplates') {
        window.__lastTemplateSearch = input;
        return Promise.resolve({ ok:true, templates:[{ templateId:9999, name:'extra-template', branch:'main' }], keyword: input?.keyword || '' });
      }
      if (name === 'hub.getAppRuntime') {
        if (window.__runtimeFailures > 0) { window.__runtimeFailures -= 1; return Promise.resolve({ ok: false, error: '模拟运行态加载失败' }); }
        if (window.__useBadRuntime) return Promise.resolve(JSON.parse(JSON.stringify(runtimeBad)));
        return Promise.resolve({ ...runtimeOk, runtime: runtimeOk.runtime });
      }
      if (name === 'hub.getCanaryStatus') return Promise.resolve(window.__canaryMode === 'active' ? canaryActive : canaryStatus);
      if (name === 'hub.startCanary') { window.__mutations.push({ name, input }); return Promise.resolve({ ok:true, message:'已创建灰发发布 #98765（20261228.1 · 2 副本）', jobId:98765, canaryAppVersionId:versionPre.appVersionId }); }
      if (name === 'hub.controlCanary') { window.__mutations.push({ name, input }); return Promise.resolve({ ok:true, message:'灰发控制请求已提交', jobId:input?.jobId ?? 98765 }); }
      if (name === 'hub.createAppVersion') { window.__mutations.push({ name, input }); return Promise.resolve({ ok:true, message:'已创建发布版本：20261228.1 · 2 副本', appVersionId:versionV2.appVersionId }); }
      if (name === 'hub.deleteAppVersion') { window.__mutations.push({ name, input }); return Promise.resolve({ ok:true, message:'已删除应用版本' }); }
      if (name === 'hub.setAppTraffic') { window.__mutations.push({ name, input }); return Promise.resolve({ ok:true, message:'已提交流量权重（WEIGHT）' }); }
      if (name === 'hub.deployApp') { window.__mutations.push({ name, input }); return Promise.resolve({ ok:true, message:'发布任务已提交', runtime: runtimeOk.runtime }); }
      if (name === 'hub.getImagePushParameter') {
        if (window.__pushGate) return Promise.resolve({ ok:true, parameter:{ lastParamFound:false, remoteRepo:'', imageName:'' }, sourceAppUrl:'http://ccloud.gz.cvte.cn/apps', targetClusters:[] });
        return Promise.resolve({ ok:true, parameter:{ lastParamFound:true, remoteRepo:'registry.example.invalid/demo-org', imageName:'demo-service' }, sourceAppUrl:'http://ccloud.gz.cvte.cn/apps', targetClusters:[{ clusterId:101, clusterName:'ccloud-pro', isPro:true, envLabels:['PRO'] }, { clusterId:50, clusterName:'ccloud-fat', isPro:false, sameService:true, envLabels:['FAT'] }] });
      }
      if (name === 'hub.pushAppImage') {
        if (window.__pushOutcome === 'lastParamMissing') return Promise.resolve({ ok:false, lastParamMissing:true, message:'推送参数缺失' });
        window.__mutations.push({ name, input });
        const pushTask = { taskId:4001, kind:'push-image', stateDesc:'推送中', phase:'running', terminal:false, error:'', pushMeta:{ sourceAppId:input.sourceAppId, sourceAppName:'demo-service', remoteRepo:'registry.example.invalid/demo-org', imageName:'demo-service', imageTag:input.imageTag, dstClusterId:input.dstClusterId, dstClusterName:'ccloud-pro' } };
        taskById.set(String(pushTask.taskId), pushTask);
        return Promise.resolve({ ok:true, message:'推送任务已创建', task: pushTask });
      }
      if (name === 'hub.getLocalDebugConfig') return Promise.resolve({ ok:true, rules: debugRules, suggestedLocalIp:'192.168.1.30' });
      if (name === 'hub.addLocalDebugConfig') {
        window.__mutations.push({ name, input });
        if (input.matchExpression === 'x-debug-user=lisi') debugRules = debugRules.map(r => r.matchExpression === input.matchExpression ? { ...r, localIp: input.localAddr, enabled: true } : r);
        else debugRules = [...debugRules, { matchExpression: input.matchExpression, localIp: input.localAddr, enabled: true }];
        return Promise.resolve({ ok:true, message:'本地调试规则已保存', rules: debugRules });
      }
      if (name === 'hub.disableLocalDebugConfig') {
        window.__mutations.push({ name, input });
        debugRules = debugRules.map(r => r.matchExpression === input.matchExpression ? { ...r, enabled: false } : r);
        return Promise.resolve({ ok:true, message:'本地调试规则已停用', rules: debugRules });
      }
      if (name === 'hub.auditDatabaseSql') {
        window.__auditCalls.push(input);
        if (/drop\\s+/i.test(input.sql || '')) return Promise.resolve({ ok:true, passed:false, summary:'SQL 预审未通过：DROP 语句风险过高', warnings:['高危 DDL'] });
        return Promise.resolve({ ok:true, passed:true, summary:'SQL 预审通过', warnings: /create\\s+(unique\\s+)?index/i.test(input.sql || '') ? ['CREATE INDEX 可能锁表'] : [] });
      }
      if (name === 'hub.startDatabaseChange') {
        window.__mutations.push({ name, input });
        if (window.__dbChangeOutcome === 'started_unconfirmed') return Promise.resolve({ ok:true, outcome:'started_unconfirmed', message:'请求超时，结果未确认' });
        return Promise.resolve({ ok:true, outcome:'started_confirmed', message:'数据库变更流水线已创建', pipelineId:777, psdcloudId:888, pipelineUrl:'http://ccloud.gz.cvte.cn/pipeline/777', pipelineState:'RUNNING' });
      }
      if (name === 'hub.searchDatabaseChangePipelines') return Promise.resolve({ ok:true, pipelines:[{ name:'db-change-demo_app_db', state:'RUNNING', pipelineId:777, psdcloudId:888, pipelineUrl:'http://ccloud.gz.cvte.cn/pipeline/777', currentNode:{ title:'执行 SQL', state:'RUNNING' }, updateTime:'2026-12-28 10:00:00' }] });
      if (name === 'hub.getPipelineSummary') return Promise.resolve({ ok:true, item:{ name:'db-change-demo_app_db', state:'RUNNING', pipelineId:777, psdcloudId:888, pipelineUrl:'http://ccloud.gz.cvte.cn/pipeline/777', currentNode:{ title:'执行 SQL', state:'RUNNING' }, updateTime:'2026-12-28 10:00:00' } });
      if (name === 'hub.getAppRoutes') return Promise.resolve({ ok:true, routes:{ l5:[{ssl:true, hostName:'demo-service.fat.example.invalid', requestPath:'/api/v1/demo-platform/very/long/path/for/overflow/verification/endpoint', url:'https://demo-service.fat.example.invalid/api/v1/demo-platform/very/long/path/for/overflow/verification/endpoint'}], l4:[{protocol:'TCP', endpoint:'10.20.30.40:8080'}] } });
      if (name === 'hub.getBuildStatus') {
        const known = taskById.get(String(input?.taskId));
        if (input.kind === 'push-image') {
          if (known) {
            const done = { ...JSON.parse(JSON.stringify(known)), taskId: input.taskId, kind:'push-image', stateDesc:'推送成功', phase:'succeeded', terminal:true, pushMeta: input.pushMeta || known.pushMeta || null };
            taskById.set(String(input.taskId), done);
            return Promise.resolve({ ok:true, task: done });
          }
          return Promise.resolve({ ok:true, task:{ taskId:input.taskId, kind:'push-image', stateDesc:'推送成功', phase:'succeeded', terminal:true, error:'', pushMeta: input.pushMeta || null } });
        }
        if (known) return Promise.resolve({ ok:true, task: JSON.parse(JSON.stringify(known)) });
        return Promise.resolve({ ok:true, task:{ taskId: input.taskId ?? 3036924, templateId: input.templateId ?? null, kind:'build', stateDesc:'构建中', phase:'running', terminal:false, image:{ imageName:'registry.example/demo-service', imageTag:'20261228.1', fullImageRef:'registry.example/demo-service:20261228.1' }, error:'' } });
      }
      if (name === 'hub.checkGitBuildHint') return Promise.resolve({ branch:'feat/demo-feature', dirtyCount:0, aheadCount:0, warning:null });
      if (name === 'hub.listGitBranches') {
        if (window.__gitBranchesFail) return Promise.reject(new Error('mock git branches failure'));
        if (window.__gitBranchesDefer) {
          return new Promise((resolve, reject) => {
            window.__gitBranchesQueue.push({ resolve, reject, input });
          });
        }
        return Promise.resolve({ branches: [...window.__gitBranches] });
      }
      if (name === 'hub.triggerBuild') {
        window.__lastTrigger = input;
        const task = { taskId:3036925, kind:'build', templateId:input.templateId, appId:input.appId, branch:input.branch, stateDesc:'排队中', phase:'pending', terminal:false, error:'' };
        if (window.__triggerBuildImage) task.image = { imageName:'registry.example/demo-service', imageTag:':20261229.1', fullImageRef:'registry.example/demo-service::20261229.1' };
        taskById.set(String(task.taskId), task);
        return Promise.resolve({ ok:true, task, message:'已触发构建 #3036925（' + input.branch + '）' });
      }
      if (name === 'hub.getBuildLog') {
        window.__logCalls += 1;
        const pos = Number(input.position || 0);
        const slice = baseLog.slice(pos, pos + 6000);
        const known = taskById.get(String(input?.taskId));
        const terminal = known ? Boolean(known.terminal) : false;
        const stateDesc = known?.stateDesc || '构建中';
        const phase = known?.phase || 'running';
        return Promise.resolve({ ok:true, content: slice, position: pos + slice.length, stateDesc, phase, terminal });
      }
      if (name === 'hub.cancelBuild') { window.__mutations.push({ name, input }); return Promise.resolve({ ok:true, message:'任务已取消' }); }
      if (name === 'hub.copyText') return Promise.resolve({ ok:true });
      return Promise.resolve({ ok:true });
    }
  },
  shell: { openExternal: (url) => { window.__openedExternal.push(url); return Promise.resolve() } },
  storage: {
    get(key) { const map = window.__storageRead(); return Promise.resolve(Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null) },
    set(key, value) { const map = window.__storageRead(); map[key] = value; localStorage.setItem('__orca_storage_mock__', JSON.stringify(map)); return Promise.resolve() },
    delete(key) { const map = window.__storageRead(); delete map[key]; localStorage.setItem('__orca_storage_mock__', JSON.stringify(map)); return Promise.resolve() },
    keys() { return Promise.resolve(Object.keys(window.__storageRead())) },
    onDidChange() { return { dispose() {} } }
  },
  host: {
    has(name) { return name === 'editor.readTypography' },
    call(name) { return name === 'editor.readTypography' ? Promise.resolve({ ...window.__typography }) : Promise.reject(Object.assign(new Error('unknown method'), { code: 'unknown_method' })) }
  },
  on(event, handler) { (window.__listeners[event] ||= []).push(handler); return { dispose() {} } }
};
window.__emit = (event, payload) => {
  for (const handler of window.__listeners[event] || []) handler(payload);
};
window.__setTypography = (next) => {
  window.__typography = { ...window.__typography, ...next };
  window.__emit('editor.typography.changed', { ...window.__typography });
};
window.__setTheme = (colorScheme) => {
  document.documentElement.classList.toggle('dark', colorScheme === 'dark');
  document.documentElement.classList.toggle('light', colorScheme === 'light');
  window.__emit('theme', { colorScheme });
};
window.__runtimeFailures = 0;
window.__useBadRuntime = false;
window.__hangMutation = '';
window.__hangCalls = 0;
window.__triggerBuildImage = false;
window.__extraApps = [];
window.__extraDetails = {};
window.__extraBuildTemplates = [];
window.__templateOverrides = {};
window.__openedExternal = [];
window.__gitBranches = ['zeta/last', 'release', 'hotfix/999', 'feat/branch-search-target', 'feat/a/b', 'fat', 'dev', 'develop', 'master', 'main'];
window.__gitBranchesFail = false;
window.__gitBranchesDefer = false;
window.__gitBranchesQueue = [];
window.__setTemplateImage = (templateId, image) => {
  const id = String(templateId);
  const td = snapshot.templateDetails?.[id];
  snapshot.localLatestBuilds = snapshot.localLatestBuilds || {};
  const latest = td?.latestBuild || snapshot.localLatestBuilds[id];
  if (latest) {
    latest.image = image;
    taskById.set(String(latest.taskId), latest);
    snapshot.localLatestBuilds[id] = { ...(snapshot.localLatestBuilds[id] || {}), ...latest, image };
  }
  return true;
};
window.__runtimeBad = runtimeBad;
await import('/src/panel.js');
</script>
</body></html>`

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${port}`)
    if (url.pathname === '/harness.html') { res.writeHead(200, { 'content-type': types['.html'] }); res.end(harnessHtml); return }
    if (url.pathname === '/snapshot.json') { res.writeHead(200, { 'content-type': types['.json'] }); res.end(await readFile(process.env.SNAPSHOT_PATH || join(harnessDir, 'snapshot-envelope.json'))); return }
    const path = normalize(join(repo, url.pathname))
    if (!path.startsWith(repo)) { res.writeHead(403); res.end('forbidden'); return }
    const data = await readFile(path)
    res.writeHead(200, { 'content-type': types[extname(path)] || 'application/octet-stream' }); res.end(data)
  } catch (e) { res.writeHead(404); res.end('not found') }
})
server.listen(port, '127.0.0.1', () => console.log(`harness http://127.0.0.1:${port}/harness.html`))

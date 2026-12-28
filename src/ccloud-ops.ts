// Extended CCloud CLI parsers & safe runners for:
// 1. Runtime health (`app detail`, `app pods`, `app images`) + non-PRO `app deploy`
// 2. Local debug routing (`app get/add/disable-local-debug-config`) + local LAN IPv4 detection
// 3. App domains & routes (`lb list-l5`, `lb list-l4`)
// 4. Cross-cluster Docker image push (`build image-push-parameter`, `build push-image --yes`)
// 5. Database change pipeline (`pipeline sql-audit`, `pipeline database-change --yes`, fallback search/summary)
// Strictly zero shell interpolation, strict allowlist parsing, and zero secret persistence.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  buildAugmentedEnv,
  classifyBuildState,
  defaultExecFileRunner,
  extractJsonObject,
  isAuthRequiredError,
  isPositiveIntId,
  SAFE_APP_ID_RE,
  sanitizeCliErrorMessage,
  type ExecFileRunner
} from './ccloud-cli.ts'
import type {
  AppImageTag,
  AppL4Route,
  AppL5Route,
  AppPodRuntime,
  AppRoutesSummary,
  AppRuntimeHealth,
  AppTrafficWeight,
  AppVersionRuntime,
  AuditDatabaseSqlResult,
  BuildTaskSummary,
  CanaryControlAction,
  CanaryExecution,
  CanaryJobStatus,
  CanaryVersionInfo,
  CCloudApp,
  ImagePushParameter,
  LocalDebugRule,
  PipelineNodeSummary,
  PipelineOverviewItem,
  PushImageTaskMeta,
  StartDatabaseChangeResult
} from './protocol.ts'
import {
  buildCCloudBuildTaskUrl,
  buildCCloudPipelineUrl,
  buildL5RouteUrl,
  DEFAULT_CCLOUD_BUILD_ORIGIN,
  extractUrlOrigin,
  parseValidPort,
  sanitizeExternalUrl
} from './url.ts'

export const DEFAULT_RUNTIME_TIMEOUT_MS = 14_000
export const DEFAULT_DEPLOY_TIMEOUT_MS = 30_000
export const DEFAULT_LOCAL_DEBUG_TIMEOUT_MS = 14_000
export const DEFAULT_ROUTES_TIMEOUT_MS = 14_000
export const DEFAULT_PIPELINE_TIMEOUT_MS = 16_000
export const DEFAULT_DB_CHANGE_TIMEOUT_MS = 45_000
export const DEFAULT_IMAGE_PUSH_TIMEOUT_MS = 30_000

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/
const SAFE_VERSION_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/
export const SAFE_IMAGE_TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/
const SAFE_LOCAL_ADDR_RE = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/
const MAX_SQL_LENGTH = 1_048_576
const UNSUPPORTED_LOCAL_DEBUG_RE =
  /跨云|cross[- ]?cloud|not supported|当前内网鲸云|找不到应用|app not found|不存在|未找到该应用/i
const OUTCOME_UNKNOWN_RE = /DATABASE_CHANGE_START_OUTCOME_UNKNOWN/i
const NO_ACTIVE_CANARY_RE =
  /没有进行中的\s*canary|no active canary|canary job.*not.*(?:found|exist)|当前应用没有.*(?:灰度|canary)|no.*canary.*job/i
const CANARY_TERMINAL_STATES = new Set(['COMPLETE', 'COMPLETED', 'FAILED', 'CANCELED', 'CANCELLED'])
const CANARY_ACTIVE_STATES = new Set(['EXECUTING', 'PAUSE', 'PAUSED', 'RUNNING', 'PENDING', 'WAITING'])
const NETWORK_ERROR_RE = /ECONNRESET|ETIMEDOUT|socket hang up|network|EPIPE|EAI_AGAIN/i

function asNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

function asFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}

function asNonNegInt(raw: unknown, fallback = 0): number {
  const n = asFiniteNumber(raw)
  if (n === null || n < 0) return fallback
  return Math.floor(n)
}

function extractDataField(rawStdout: string): unknown {
  const root = extractJsonObject(rawStdout)
  if (!root) return null
  return 'data' in root ? root.data : root
}

// ============================================================================
// Feature 1: Runtime Health (`app detail`, `app pods`, `app images`) + Deploy
// ============================================================================

export function selectPrimaryAppVersion(
  versions: readonly AppVersionRuntime[]
): AppVersionRuntime | null {
  if (versions.length === 0) return null
  const sorted = [...versions].sort((a, b) => {
    const aRel = a.scenario?.toUpperCase() === 'RELEASE' ? 1 : 0
    const bRel = b.scenario?.toUpperCase() === 'RELEASE' ? 1 : 0
    const aEnabled = a.trafficState?.toUpperCase() === 'ENABLE' ? 1 : 0
    const bEnabled = b.trafficState?.toUpperCase() === 'ENABLE' ? 1 : 0
    const aActiveRel = aRel && aEnabled && (a.trafficWeight ?? 0) > 0 ? 1 : 0
    const bActiveRel = bRel && bEnabled && (b.trafficWeight ?? 0) > 0 ? 1 : 0
    if (aActiveRel !== bActiveRel) return bActiveRel - aActiveRel

    const weightDiff = (b.trafficWeight ?? -1) - (a.trafficWeight ?? -1)
    if (weightDiff !== 0) return weightDiff

    if (aRel !== bRel) return bRel - aRel
    if (aEnabled !== bEnabled) return bEnabled - aEnabled

    return (b.versionNum ?? -1) - (a.versionNum ?? -1)
  })
  return sorted[0] ?? null
}

export function parseAppDetailOutput(
  rawStdout: string
): { versions: AppVersionRuntime[]; primaryVersion: AppVersionRuntime | null } | null {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const rec = data as Record<string, unknown>
  const rawVersions = Array.isArray(rec.versions) ? rec.versions : []

  const versions: AppVersionRuntime[] = []
  for (const item of rawVersions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const v = item as Record<string, unknown>
    const appVersionId = asNonEmptyString(v.appVersionId)
    if (!appVersionId) continue
    versions.push({
      appVersionId,
      versionNum: asFiniteNumber(v.versionNum),
      versionName: asNonEmptyString(v.versionName),
      scenario: asNonEmptyString(v.scenario),
      trafficState: asNonEmptyString(v.trafficState),
      trafficWeight: asFiniteNumber(v.trafficWeight),
      replicaNum: asNonNegInt(v.replicaNum, 0),
      readyReplicaNum: asNonNegInt(v.readyReplicaNum ?? v.availableReplicas, 0),
      availableReplicas: asNonNegInt(v.availableReplicas ?? v.readyReplicaNum, 0),
      unavailableReplicas: asNonNegInt(v.unavailableReplicas, 0),
      currentReplicaNum: asNonNegInt(v.currentReplicaNum ?? v.replicaNum, 0),
      imageName: asNonEmptyString(v.imageName),
      imageTag: asNonEmptyString(v.imageTag)
    })
  }

  return {
    versions,
    primaryVersion: selectPrimaryAppVersion(versions)
  }
}

export function parseAppPodsOutput(rawStdout: string): AppPodRuntime[] {
  const data = extractDataField(rawStdout)
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).pods)
      ? ((data as Record<string, unknown>).pods as unknown[])
      : []

  const pods: AppPodRuntime[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const p = item as Record<string, unknown>
    const podName = asNonEmptyString(p.podName)
    if (!podName) continue
    pods.push({
      podName,
      appVersionId: asNonEmptyString(p.appVersionId),
      phase: asNonEmptyString(p.phase) ?? 'Unknown',
      ready: Boolean(p.ready),
      restartCount: asNonNegInt(p.restartCount, 0),
      podIP: asNonEmptyString(p.podIP),
      startTime: asNonEmptyString(p.startTime)
    })
  }
  return pods
}

export function parseAppImagesOutput(rawStdout: string): AppImageTag[] {
  const data = extractDataField(rawStdout)
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).images)
      ? ((data as Record<string, unknown>).images as unknown[])
      : []

  const seen = new Set<string>()
  const images: AppImageTag[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const img = item as Record<string, unknown>
    const tag = asNonEmptyString(img.tag ?? img.imageTag)
    if (!tag || seen.has(tag)) continue
    seen.add(tag)
    images.push({
      tag,
      buildTime: asFiniteNumber(img.buildTime)
    })
  }
  images.sort((a, b) => (b.buildTime ?? 0) - (a.buildTime ?? 0))
  return images
}

export async function fetchAppRuntimeHealth(params: {
  cliPath: string
  appId: string
  clusterId: number
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
  now?: () => number
}): Promise<{
  ok: boolean
  aborted?: boolean
  authRequired?: boolean
  runtime: AppRuntimeHealth | null
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const now = params.now ?? Date.now
  const timeoutMs = params.timeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS

  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, runtime: null, error: '无效的 appId 或 clusterId' }
  }

  const env = buildAugmentedEnv(params.cliPath)
  const commonArgs = ['--app-id', params.appId, '--cluster-id', String(params.clusterId), '--request-timeout', '12']

  const [detailRes, podsRes, imagesRes] = await Promise.all([
    runner(params.cliPath, ['app', 'detail', ...commonArgs], {
      timeoutMs,
      signal: params.signal,
      env
    }),
    runner(params.cliPath, ['app', 'pods', ...commonArgs], {
      timeoutMs,
      signal: params.signal,
      env
    }),
    runner(params.cliPath, ['app', 'images', ...commonArgs], {
      timeoutMs,
      signal: params.signal,
      env
    })
  ])

  if (detailRes.aborted || podsRes.aborted || imagesRes.aborted || params.signal?.aborted) {
    return { ok: false, aborted: true, runtime: null }
  }

  for (const r of [detailRes, podsRes, imagesRes]) {
    if (r.exitCode !== 0 && isAuthRequiredError(`${r.stderr}\n${r.stdout}`)) {
      return {
        ok: false,
        authRequired: true,
        runtime: null,
        error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
      }
    }
  }

  if (detailRes.exitCode !== 0) {
    const errMsg = detailRes.timedOut
      ? '拉取应用运行状态超时'
      : sanitizeCliErrorMessage(
          detailRes.stderr,
          detailRes.stdout,
          detailRes.errorMessage ?? '拉取应用运行状态失败'
        )
    return {
      ok: false,
      runtime: {
        appId: params.appId,
        clusterId: params.clusterId,
        versions: [],
        primaryVersion: null,
        pods: [],
        totalRestarts: 0,
        unreadyPods: 0,
        images: [],
        fetchedAt: now(),
        fromCache: false,
        error: errMsg
      },
      error: errMsg
    }
  }

  const parsedDetail = parseAppDetailOutput(detailRes.stdout)
  if (!parsedDetail) {
    const errMsg = '无法解析 app detail 返回数据'
    return { ok: false, runtime: null, error: errMsg }
  }

  const pods = podsRes.exitCode === 0 ? parseAppPodsOutput(podsRes.stdout) : []
  const images = imagesRes.exitCode === 0 ? parseAppImagesOutput(imagesRes.stdout) : []

  const primaryId = parsedDetail.primaryVersion?.appVersionId ?? null
  const relevantPods =
    primaryId && pods.some((p) => p.appVersionId === primaryId)
      ? pods.filter((p) => p.appVersionId === primaryId)
      : pods

  const totalRestarts = relevantPods.reduce((acc, p) => acc + p.restartCount, 0)
  const unreadyPods = relevantPods.filter((p) => !p.ready || p.phase.toLowerCase() !== 'running').length

  return {
    ok: true,
    runtime: {
      appId: params.appId,
      clusterId: params.clusterId,
      versions: parsedDetail.versions,
      primaryVersion: parsedDetail.primaryVersion,
      pods,
      totalRestarts,
      unreadyPods,
      images,
      fetchedAt: now(),
      fromCache: false,
      error: null
    }
  }
}

export async function runAppDeploy(params: {
  cliPath: string
  appId: string
  clusterId: number
  appVersionId: string
  imageTag: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{ ok: boolean; authRequired?: boolean; message: string }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const cleanVersionId = params.appVersionId.trim()
  const cleanTag = params.imageTag.trim()

  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, message: '无效的 appId 或 clusterId' }
  }
  if (!SAFE_VERSION_ID_RE.test(cleanVersionId)) {
    return { ok: false, message: '无效的 appVersionId' }
  }
  if (!SAFE_IMAGE_TAG_RE.test(cleanTag)) {
    return { ok: false, message: '无效的镜像 Tag' }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'deploy',
      '--yes',
      '--app-id',
      params.appId,
      '--cluster-id',
      String(params.clusterId),
      '--app-version-id',
      cleanVersionId,
      '--image-tag',
      cleanTag,
      '--request-timeout',
      '25'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, message: '部署请求已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    const msg = res.timedOut
      ? '部署请求超时，请刷新运行状态确认是否已生效（勿盲目重试）'
      : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '部署失败')
    return { ok: false, message: msg }
  }

  return { ok: true, message: `已提交部署 ${cleanTag}，正在跟踪滚动更新…` }
}

// ============================================================================
// Feature 1b: Canary Release, Version Management & Traffic Weights
// ============================================================================

function asPositiveInteger(raw: unknown): number | null {
  const n = asFiniteNumber(raw)
  if (n === null || !Number.isInteger(n) || n <= 0) return null
  return n
}

function asNullableNonNegInt(raw: unknown): number | null {
  const n = asFiniteNumber(raw)
  if (n === null || n < 0) return null
  return Math.floor(n)
}

function parseCanaryVersionInfo(raw: unknown): CanaryVersionInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const nested =
    rec.appVersion && typeof rec.appVersion === 'object' && !Array.isArray(rec.appVersion)
      ? (rec.appVersion as Record<string, unknown>)
      : null
  const src = nested ?? rec
  const appVersionId =
    asNonEmptyString(src.appVersionId) ?? asNonEmptyString(rec.appVersionId)
  const versionName = asNonEmptyString(src.versionName) ?? asNonEmptyString(rec.versionName)
  const versionNum = asFiniteNumber(src.versionNum ?? rec.versionNum)
  const imageTag = asNonEmptyString(src.imageTag) ?? asNonEmptyString(rec.imageTag)
  const scenario = asNonEmptyString(src.scenario) ?? asNonEmptyString(rec.scenario)
  const trafficWeight = asFiniteNumber(
    rec.trafficWeight ??
      src.trafficWeight ??
      (typeof rec.weight === 'number' ? rec.weight : undefined) ??
      (typeof rec.traffic === 'number' ? rec.traffic : undefined)
  )
  const replicaNum = asNullableNonNegInt(
    src.replicaNum ?? rec.replicaNum ?? src.replicas ?? rec.replicas
  )
  const readyReplicaNum = asNullableNonNegInt(
    src.readyReplicaNum ??
      rec.readyReplicaNum ??
      src.availableReplicas ??
      rec.availableReplicas
  )

  if (
    !appVersionId &&
    !imageTag &&
    !versionName &&
    versionNum === null &&
    replicaNum === null &&
    trafficWeight === null
  ) {
    return null
  }
  return {
    appVersionId,
    versionNum,
    versionName,
    scenario,
    imageTag,
    trafficWeight,
    replicaNum,
    readyReplicaNum
  }
}

function parseCanaryExecution(raw: unknown): CanaryExecution | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const step = asFiniteNumber(
    rec.step ?? rec.stepIndex ?? rec.trafficStep ?? rec.index ?? rec.seq
  )
  const trafficWeight = asFiniteNumber(
    rec.trafficWeight ?? rec.weight ?? (typeof rec.traffic === 'number' ? rec.traffic : undefined)
  )
  const status = asNonEmptyString(rec.status ?? rec.state)
  const startTime = asNonEmptyString(rec.startTime ?? rec.startedAt)
  const endTime = asNonEmptyString(rec.endTime ?? rec.finishedAt ?? rec.endedAt)
  const estimatedRemainSeconds = asFiniteNumber(
    rec.estimatedRemainSeconds ??
      rec.estimatedRemainTime ??
      rec.remainSeconds ??
      rec.remainingSeconds ??
      rec.restTime
  )
  const log = asNonEmptyString(rec.log ?? rec.message ?? rec.error)
  if (
    step === null &&
    trafficWeight === null &&
    !status &&
    !startTime &&
    !endTime &&
    estimatedRemainSeconds === null &&
    !log
  ) {
    return null
  }
  return {
    step,
    trafficWeight,
    status,
    startTime,
    endTime,
    estimatedRemainSeconds,
    log
  }
}

export function parseCanaryStatusOutput(
  rawStdout: string,
  fallbackJobId?: number | null
): CanaryJobStatus | null {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  let rec = data as Record<string, unknown>
  for (const key of ['canaryJob', 'canaryStatus', 'job', 'canaryInfo']) {
    const nested = rec[key]
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      rec = { ...(nested as Record<string, unknown>), ...rec }
    }
  }

  const status = asNonEmptyString(rec.status ?? rec.jobStatus ?? rec.state)
  let retainAppVersion = parseCanaryVersionInfo(
    rec.retainAppVersion ?? rec.oldAppVersion ?? rec.retainVersion
  )
  if (!retainAppVersion) {
    const id = asNonEmptyString(rec.retainAppVersionId)
    if (id) {
      retainAppVersion = {
        appVersionId: id,
        versionNum: null,
        versionName: null,
        scenario: null,
        imageTag: null,
        trafficWeight: null,
        replicaNum: null,
        readyReplicaNum: null
      }
    }
  }
  let canaryAppVersion = parseCanaryVersionInfo(
    rec.canaryAppVersion ?? rec.newAppVersion ?? rec.canaryVersion
  )
  if (!canaryAppVersion) {
    const id = asNonEmptyString(rec.canaryAppVersionId)
    if (id) {
      canaryAppVersion = {
        appVersionId: id,
        versionNum: null,
        versionName: null,
        scenario: null,
        imageTag: null,
        trafficWeight: null,
        replicaNum: null,
        readyReplicaNum: null
      }
    }
  }

  const rawExecutions = Array.isArray(rec.executions)
    ? rec.executions
    : Array.isArray(rec.executionList)
      ? rec.executionList
      : Array.isArray(rec.steps)
        ? rec.steps
        : []
  const executions: CanaryExecution[] = []
  for (const item of rawExecutions) {
    const parsed = parseCanaryExecution(item)
    if (parsed) executions.push(parsed)
  }
  const log = asNonEmptyString(rec.log ?? rec.canaryLog)
  const jobId =
    asPositiveInteger(rec.jobId ?? rec.canaryJobId ?? rec.id) ??
    (fallbackJobId !== undefined && fallbackJobId !== null && isPositiveIntId(fallbackJobId)
      ? fallbackJobId
      : null)

  if (!status && !retainAppVersion && !canaryAppVersion && executions.length === 0) {
    return null
  }

  return {
    jobId,
    status: (status ?? 'UNKNOWN').toUpperCase(),
    retainAppVersion,
    canaryAppVersion,
    executions,
    log
  }
}

export function isActiveCanaryStatus(status: CanaryJobStatus | null): boolean {
  if (!status) return false
  const normalized = status.status.toUpperCase()
  if (CANARY_TERMINAL_STATES.has(normalized)) return false
  if (CANARY_ACTIVE_STATES.has(normalized)) return true
  return normalized !== 'UNKNOWN'
}

export async function fetchCanaryStatus(params: {
  cliPath: string
  appId: string
  clusterId: number
  jobId?: number | null
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  status: CanaryJobStatus | null
  active: boolean
  authRequired?: boolean
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, status: null, active: false, error: '无效的 appId 或 clusterId' }
  }
  const jobId =
    params.jobId === undefined || params.jobId === null ? null : asPositiveInteger(params.jobId)
  if (params.jobId !== undefined && params.jobId !== null && jobId === null) {
    return { ok: false, status: null, active: false, error: '无效的 jobId' }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'canary-status',
      '--app-id',
      params.appId,
      '--cluster-id',
      String(params.clusterId),
      ...(jobId ? ['--job-id', String(jobId)] : []),
      '--request-timeout',
      '12'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, status: null, active: false, error: '查询灰发状态已取消' }
  }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      status: null,
      active: false,
      authRequired: true,
      error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }
  if (res.exitCode !== 0) {
    if (NO_ACTIVE_CANARY_RE.test(combined)) {
      return { ok: true, status: null, active: false }
    }
    return {
      ok: false,
      status: null,
      active: false,
      error: res.timedOut
        ? '查询灰发状态超时'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '查询灰发状态失败')
    }
  }

  const parsed = parseCanaryStatusOutput(res.stdout, jobId)
  if (!parsed) {
    return { ok: false, status: null, active: false, error: '无法解析 canary-status 返回数据' }
  }
  return { ok: true, status: parsed, active: isActiveCanaryStatus(parsed) }
}

export function normalizeCanaryTrafficSteps(
  raw: string | undefined | null
): { ok: boolean; value?: string; message?: string } {
  const input = String(raw ?? '').trim() || '1,10,50,100'
  const parts = input.split(',').map((part) => part.trim())
  if (parts.length > 50) return { ok: false, message: '流量阶梯数量过多（最多 50 个）' }
  const values = new Set<number>()
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return { ok: false, message: '流量阶梯必须是 1-100 的整数，使用英文逗号分隔' }
    }
    const n = Number(part)
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      return { ok: false, message: '流量阶梯必须位于 1-100 之间' }
    }
    values.add(n)
  }
  values.add(100)
  return { ok: true, value: [...values].sort((a, b) => a - b).join(',') }
}

function validateReplicaCount(raw: number): number | null {
  const n = asFiniteNumber(raw)
  if (n === null || !Number.isInteger(n) || n < 1 || n > 1000) return null
  return n
}

export async function runStartCanary(params: {
  cliPath: string
  appId: string
  clusterId: number
  retainAppVersionId: string
  imageTag: string
  replicas: number
  trafficSteps?: string
  intervalSecond?: number
  canaryAppVersionId?: string | null
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  message: string
  jobId?: number | null
  canaryAppVersionId?: string | null
  outcomeUnknown?: boolean
  authRequired?: boolean
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const retainId = String(params.retainAppVersionId ?? '').trim()
  const cleanTag = String(params.imageTag ?? '').trim()
  const replicas = validateReplicaCount(params.replicas)
  const steps = normalizeCanaryTrafficSteps(params.trafficSteps)
  const intervalSecond =
    params.intervalSecond === undefined || params.intervalSecond === null
      ? 30
      : asPositiveInteger(params.intervalSecond)
  const canaryVersionId = params.canaryAppVersionId
    ? String(params.canaryAppVersionId).trim()
    : ''

  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, message: '无效的 appId 或 clusterId' }
  }
  if (!SAFE_VERSION_ID_RE.test(retainId)) {
    return { ok: false, message: '请选择有效的旧版本（retainAppVersionId）' }
  }
  if (!SAFE_IMAGE_TAG_RE.test(cleanTag)) {
    return { ok: false, message: '无效的镜像 Tag（仅允许字母、数字及 . _ -）' }
  }
  if (replicas === null) {
    return { ok: false, message: '副本数必须为 1-1000 的正整数' }
  }
  if (!steps.ok || !steps.value) {
    return { ok: false, message: steps.message ?? '无效的流量阶梯' }
  }
  if (intervalSecond === null || intervalSecond > 86_400) {
    return { ok: false, message: '间隔秒数必须为 1-86400 的正整数' }
  }
  if (canaryVersionId && !SAFE_VERSION_ID_RE.test(canaryVersionId)) {
    return { ok: false, message: '无效的目标应用版本 ID' }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'canary',
      '--yes',
      '--app-id',
      params.appId,
      '--cluster-id',
      String(params.clusterId),
      '--retain-app-version-id',
      retainId,
      '--image-tag',
      cleanTag,
      '--replicas',
      String(replicas),
      '--traffic-steps',
      steps.value,
      '--interval-second',
      String(intervalSecond),
      ...(canaryVersionId ? ['--canary-app-version-id', canaryVersionId] : []),
      '--request-timeout',
      '25'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: '创建灰发请求已中断，后端可能已受理，请先刷新灰发状态核验（勿盲目重试）'
    }
  }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }
  if (res.timedOut) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: '创建灰发超时，后端可能已受理，请先刷新灰发状态核验（勿盲目重试）'
    }
  }
  if (res.exitCode !== 0) {
    const isNetErr = NETWORK_ERROR_RE.test(combined)
    return {
      ok: false,
      ...(isNetErr ? { outcomeUnknown: true } : {}),
      message: isNetErr
        ? '创建灰发时网络中断，后端可能已受理，请先刷新灰发状态核验（勿盲目重试）'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '创建灰发失败')
    }
  }

  const data = extractDataField(res.stdout)
  let jobId: number | null = null
  let canaryAppVersionId: string | null = canaryVersionId || null
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>
    const job =
      rec.canaryJob && typeof rec.canaryJob === 'object' && !Array.isArray(rec.canaryJob)
        ? (rec.canaryJob as Record<string, unknown>)
        : null
    const version =
      rec.canaryAppVersion &&
      typeof rec.canaryAppVersion === 'object' &&
      !Array.isArray(rec.canaryAppVersion)
        ? (rec.canaryAppVersion as Record<string, unknown>)
        : null
    jobId = asPositiveInteger(rec.jobId ?? rec.canaryJobId ?? job?.jobId ?? job?.id)
    canaryAppVersionId =
      asNonEmptyString(rec.canaryAppVersionId ?? version?.appVersionId ?? rec.appVersionId) ??
      canaryAppVersionId
  }

  return {
    ok: true,
    jobId,
    canaryAppVersionId,
    message: `已创建灰发发布${jobId ? ` #${jobId}` : ''}（${cleanTag} · ${replicas} 副本 · 阶梯 ${steps.value} · 间隔 ${intervalSecond}s）`
  }
}

export async function runControlCanary(params: {
  cliPath: string
  appId: string
  clusterId: number
  action: CanaryControlAction
  jobId?: number | null
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  message: string
  jobId?: number | null
  outcomeUnknown?: boolean
  authRequired?: boolean
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const meta: Record<
    CanaryControlAction,
    { command: string; confirmFlag: boolean; label: string }
  > = {
    pause: { command: 'canary-pause', confirmFlag: false, label: '暂停灰发' },
    resume: { command: 'canary-resume', confirmFlag: true, label: '恢复灰发' },
    'step-up': { command: 'canary-step-up', confirmFlag: true, label: '推进灰发阶梯' },
    cancel: { command: 'canary-cancel', confirmFlag: true, label: '取消灰发' }
  }
  if (!Object.prototype.hasOwnProperty.call(meta, params.action)) {
    return { ok: false, message: '无效的灰发控制动作' }
  }
  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, message: '无效的 appId 或 clusterId' }
  }
  const jobId =
    params.jobId === undefined || params.jobId === null ? null : asPositiveInteger(params.jobId)
  if (params.jobId !== undefined && params.jobId !== null && jobId === null) {
    return { ok: false, message: '无效的 jobId' }
  }
  const action = meta[params.action]

  const res = await runner(
    params.cliPath,
    [
      'app',
      action.command,
      ...(action.confirmFlag ? ['--yes'] : []),
      '--app-id',
      params.appId,
      '--cluster-id',
      String(params.clusterId),
      ...(jobId ? ['--job-id', String(jobId)] : []),
      '--request-timeout',
      '25'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: `${action.label}请求已中断，后端可能已受理，请先刷新状态核验（勿盲目重试）`
    }
  }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }
  if (res.timedOut) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: `${action.label}超时，后端可能已受理，请先刷新状态核验（勿盲目重试）`
    }
  }
  if (res.exitCode !== 0) {
    const isNetErr = NETWORK_ERROR_RE.test(combined)
    return {
      ok: false,
      ...(isNetErr ? { outcomeUnknown: true } : {}),
      message: isNetErr
        ? `${action.label}时网络中断，后端可能已受理，请先刷新状态核验（勿盲目重试）`
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? `${action.label}失败`)
    }
  }

  const data = extractDataField(res.stdout)
  let acceptedJobId: number | null = jobId
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>
    const job =
      rec.canaryJob && typeof rec.canaryJob === 'object' && !Array.isArray(rec.canaryJob)
        ? (rec.canaryJob as Record<string, unknown>)
        : null
    acceptedJobId = asPositiveInteger(rec.jobId ?? rec.canaryJobId ?? job?.jobId ?? job?.id) ?? acceptedJobId
  }
  return {
    ok: true,
    jobId: acceptedJobId,
    message: `${action.label}请求已提交${acceptedJobId ? `（#${acceptedJobId}）` : ''}，正在刷新实际状态…`
  }
}

export async function runCreateAppVersion(params: {
  cliPath: string
  appId: string
  clusterId: number
  imageTag: string
  replicas: number
  pre?: boolean
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  message: string
  appVersionId?: string | null
  outcomeUnknown?: boolean
  authRequired?: boolean
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const cleanTag = String(params.imageTag ?? '').trim()
  const replicas = validateReplicaCount(params.replicas)
  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, message: '无效的 appId 或 clusterId' }
  }
  if (!SAFE_IMAGE_TAG_RE.test(cleanTag)) {
    return { ok: false, message: '无效的镜像 Tag（仅允许字母、数字及 . _ -）' }
  }
  if (replicas === null) {
    return { ok: false, message: '副本数必须为 1-1000 的正整数' }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'new-app-version',
      '--yes',
      '--app-id',
      params.appId,
      '--cluster-id',
      String(params.clusterId),
      '--replicas',
      String(replicas),
      '--image-tag',
      cleanTag,
      ...(params.pre ? ['--pre'] : []),
      '--request-timeout',
      '25'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: '创建应用版本请求已中断，后端可能已受理，请先刷新版本列表核验（勿盲目重试）'
    }
  }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }
  if (res.timedOut) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: '创建应用版本超时，后端可能已受理，请先刷新版本列表核验（勿盲目重试）'
    }
  }
  if (res.exitCode !== 0) {
    const isNetErr = NETWORK_ERROR_RE.test(combined)
    return {
      ok: false,
      ...(isNetErr ? { outcomeUnknown: true } : {}),
      message: isNetErr
        ? '创建应用版本时网络中断，后端可能已受理，请先刷新版本列表核验（勿盲目重试）'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '创建应用版本失败')
    }
  }

  const data = extractDataField(res.stdout)
  let appVersionId: string | null = null
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>
    const version =
      rec.appVersion && typeof rec.appVersion === 'object' && !Array.isArray(rec.appVersion)
        ? (rec.appVersion as Record<string, unknown>)
        : null
    appVersionId = asNonEmptyString(rec.appVersionId ?? version?.appVersionId)
  }
  const kind = params.pre ? '预发版本（PRE_RELEASE）' : '发布版本（RELEASE）'
  return {
    ok: true,
    appVersionId,
    message: `已创建${kind}：${cleanTag} · ${replicas} 副本${appVersionId ? ` · ${appVersionId.slice(0, 8)}` : ''}，请刷新版本列表并确认就绪`
  }
}

export async function runDeleteAppVersion(params: {
  cliPath: string
  appId: string
  clusterId: number
  appVersionId: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  message: string
  outcomeUnknown?: boolean
  authRequired?: boolean
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const cleanVersionId = String(params.appVersionId ?? '').trim()
  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, message: '无效的 appId 或 clusterId' }
  }
  if (!SAFE_VERSION_ID_RE.test(cleanVersionId)) {
    return { ok: false, message: '无效的 appVersionId' }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'delete-app-version',
      '--yes',
      '--app-id',
      params.appId,
      '--cluster-id',
      String(params.clusterId),
      '--app-version-id',
      cleanVersionId,
      '--request-timeout',
      '25'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: '删除应用版本请求已中断，后端可能已受理，请先刷新版本列表核验（勿盲目重试）'
    }
  }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }
  if (res.timedOut) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: '删除应用版本超时，后端可能已受理，请先刷新版本列表核验（勿盲目重试）'
    }
  }
  if (res.exitCode !== 0) {
    const isNetErr = NETWORK_ERROR_RE.test(combined)
    return {
      ok: false,
      ...(isNetErr ? { outcomeUnknown: true } : {}),
      message: isNetErr
        ? '删除应用版本时网络中断，后端可能已受理，请先刷新版本列表核验（勿盲目重试）'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '删除应用版本失败')
    }
  }
  return {
    ok: true,
    message: `已删除应用版本 ${cleanVersionId.slice(0, 8)}，请核对保留版本的流量结果`
  }
}

export async function runSetAppTraffic(params: {
  cliPath: string
  appId: string
  clusterId: number
  traffic: readonly AppTrafficWeight[]
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  message: string
  outcomeUnknown?: boolean
  authRequired?: boolean
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, message: '无效的 appId 或 clusterId' }
  }
  const rows = Array.isArray(params.traffic) ? params.traffic : []
  if (rows.length !== 2) {
    return { ok: false, message: '流量权重必须恰好包含两个 RELEASE 版本' }
  }
  const seen = new Set<string>()
  const normalized: AppTrafficWeight[] = []
  for (const row of rows) {
    const id = String(row?.appVersionId ?? '').trim()
    const weight = asFiniteNumber(row?.weight)
    if (!SAFE_VERSION_ID_RE.test(id)) {
      return { ok: false, message: '无效的 appVersionId' }
    }
    if (seen.has(id)) {
      return { ok: false, message: '两个版本的 appVersionId 不能重复' }
    }
    seen.add(id)
    if (weight === null || !Number.isInteger(weight) || weight < 0 || weight > 100) {
      return { ok: false, message: '流量权重必须为 0-100 的整数' }
    }
    normalized.push({ appVersionId: id, weight })
  }
  const total = normalized.reduce((sum, row) => sum + row.weight, 0)
  if (total !== 100) {
    return { ok: false, message: `流量权重合计必须为 100（当前 ${total}）` }
  }
  const trafficValue = normalized.map((row) => `${row.appVersionId}=${row.weight}`).join(',')

  const res = await runner(
    params.cliPath,
    [
      'app',
      'traffic',
      '--yes',
      '--app-id',
      params.appId,
      '--cluster-id',
      String(params.clusterId),
      '--traffic',
      trafficValue,
      '--traffic-type',
      'WEIGHT',
      '--request-timeout',
      '25'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_DEPLOY_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: '调整流量请求已中断，后端可能已受理，请先刷新运行状态核验（勿盲目重试）'
    }
  }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }
  if (res.timedOut) {
    return {
      ok: false,
      outcomeUnknown: true,
      message: '调整流量超时，后端可能已受理，请先刷新运行状态核验（勿盲目重试）'
    }
  }
  if (res.exitCode !== 0) {
    const isNetErr = NETWORK_ERROR_RE.test(combined)
    return {
      ok: false,
      ...(isNetErr ? { outcomeUnknown: true } : {}),
      message: isNetErr
        ? '调整流量时网络中断，后端可能已受理，请先刷新运行状态核验（勿盲目重试）'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '调整流量失败')
    }
  }
  return {
    ok: true,
    message: `已提交流量权重（WEIGHT）：${normalized
      .map((row) => `${row.appVersionId.slice(0, 8)}=${row.weight}%`)
      .join(' / ')}，请刷新确认终态`
  }
}

// ============================================================================
// Feature 2: Local Debug Routing (`local-debug-config`) + LAN IPv4 Detection
// ============================================================================

function isPrivateLanIpv4(addr: string): boolean {
  if (addr.startsWith('10.')) return true
  if (addr.startsWith('192.168.')) return true
  const m = /^172\.(\d{1,3})\./.exec(addr)
  if (m) {
    const second = Number(m[1])
    return second >= 16 && second <= 31
  }
  return false
}

export function detectLocalLanIpv4(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string | null {
  const candidates: Array<{ address: string; score: number }> = []
  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue
    for (const info of entries) {
      const fam = String(info.family)
      if ((fam !== 'IPv4' && fam !== '4') || info.internal) continue
      const addr = info.address?.trim()
      if (!addr || addr.startsWith('169.254.') || addr.startsWith('127.')) continue

      let score = 10
      if (isPrivateLanIpv4(addr)) score += 50
      const lowerName = ifaceName.toLowerCase()
      if (lowerName === 'en0' || lowerName === 'eth0' || lowerName === 'wlan0') score += 20
      else if (lowerName.startsWith('en') || lowerName.startsWith('eth')) score += 10
      else if (
        lowerName.startsWith('utun') ||
        lowerName.startsWith('docker') ||
        lowerName.startsWith('bridge') ||
        lowerName.startsWith('veth')
      ) {
        score -= 15
      }
      candidates.push({ address: addr, score })
    }
  }
  candidates.sort((a, b) => b.score - a.score)
  return candidates[0]?.address ?? null
}

export function parseLocalDebugConfigOutput(rawStdout: string): LocalDebugRule[] {
  const data = extractDataField(rawStdout)
  if (!Array.isArray(data)) return []

  const rules: LocalDebugRule[] = []
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const matchExpression = asNonEmptyString(rec.matchExpression)
    const localIp = asNonEmptyString(rec.localIp ?? rec.localAddr) ?? ''
    if (!matchExpression) continue
    rules.push({
      matchExpression,
      localIp,
      enabled: Boolean(rec.enabled)
    })
  }
  return rules
}

export function isValidLocalDebugAddr(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 253 || CONTROL_CHARS_RE.test(trimmed)) return false
  if (trimmed.includes('://') || trimmed.includes('/')) return false
  if (!SAFE_LOCAL_ADDR_RE.test(trimmed)) return false
  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx > 0) {
    return parseValidPort(trimmed.slice(colonIdx + 1)) !== null
  }
  return true
}

export async function fetchLocalDebugConfig(params: {
  cliPath: string
  appId: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  rules: LocalDebugRule[]
  unsupported?: boolean
  authRequired?: boolean
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  if (!SAFE_APP_ID_RE.test(params.appId)) {
    return { ok: false, rules: [], error: '无效的 appId' }
  }

  const res = await runner(
    params.cliPath,
    ['app', 'get-local-debug-config', '--app-id', params.appId, '--request-timeout', '10'],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_LOCAL_DEBUG_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, rules: [], error: '请求已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      rules: [],
      authRequired: true,
      error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    const rawMsg = sanitizeCliErrorMessage(
      res.stderr,
      res.stdout,
      res.errorMessage ?? '获取本地联调配置失败'
    )
    if (UNSUPPORTED_LOCAL_DEBUG_RE.test(combined)) {
      return {
        ok: false,
        rules: [],
        unsupported: true,
        error: '当前应用不支持本地联调（仅当前内网鲸云管理的非生产应用支持）'
      }
    }
    return { ok: false, rules: [], error: res.timedOut ? '获取联调配置超时' : rawMsg }
  }

  return {
    ok: true,
    rules: parseLocalDebugConfigOutput(res.stdout)
  }
}

export async function runAddLocalDebugConfig(params: {
  cliPath: string
  appId: string
  matchExpression: string
  localAddr: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{ ok: boolean; rules: LocalDebugRule[]; authRequired?: boolean; message: string }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const matchExpr = params.matchExpression.trim()
  const localAddr = params.localAddr.trim()

  if (!SAFE_APP_ID_RE.test(params.appId)) {
    return { ok: false, rules: [], message: '无效的 appId' }
  }
  if (!matchExpr || matchExpr.length > 512 || CONTROL_CHARS_RE.test(matchExpr)) {
    return { ok: false, rules: [], message: '请填写有效的匹配表达式（如 http_x_debug==yourname）' }
  }
  if (!isValidLocalDebugAddr(localAddr)) {
    return {
      ok: false,
      rules: [],
      message: '本机地址格式无效，请使用 IP/域名[:端口]（如 10.0.0.8:8080，勿带 http:// 或路径）'
    }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'add-local-debug-config',
      '--yes',
      '--app-id',
      params.appId,
      '--match-expression',
      matchExpr,
      '--local-addr',
      localAddr,
      '--request-timeout',
      '12'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_LOCAL_DEBUG_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, rules: [], message: '保存联调规则已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      rules: [],
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    return {
      ok: false,
      rules: [],
      message: res.timedOut
        ? '保存联调规则超时，请刷新规则列表核验状态'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '保存联调规则失败')
    }
  }

  const rules = parseLocalDebugConfigOutput(res.stdout)
  return {
    ok: true,
    rules,
    message: `已启用联调规则 ${matchExpr} → ${localAddr}`
  }
}

export async function runDisableLocalDebugConfig(params: {
  cliPath: string
  appId: string
  matchExpression: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{ ok: boolean; rules: LocalDebugRule[]; authRequired?: boolean; message: string }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const matchExpr = params.matchExpression.trim()

  if (!SAFE_APP_ID_RE.test(params.appId)) {
    return { ok: false, rules: [], message: '无效的 appId' }
  }
  if (!matchExpr || matchExpr.length > 512 || CONTROL_CHARS_RE.test(matchExpr)) {
    return { ok: false, rules: [], message: '无效的匹配表达式' }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'disable-local-debug-config',
      '--yes',
      '--app-id',
      params.appId,
      '--match-expression',
      matchExpr,
      '--request-timeout',
      '12'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_LOCAL_DEBUG_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, rules: [], message: '停用联调规则已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      rules: [],
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    return {
      ok: false,
      rules: [],
      message: res.timedOut
        ? '停用联调规则超时，请刷新规则列表核验状态'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '停用联调规则失败')
    }
  }

  const rules = parseLocalDebugConfigOutput(res.stdout)
  return {
    ok: true,
    rules,
    message: `已停用联调规则 ${matchExpr}`
  }
}

// ============================================================================
// Feature 3: App Domains & Routes (`lb list-l5` / `lb list-l4`)
// ============================================================================

export function parseLbListL5Output(rawStdout: string): AppL5Route[] {
  const data = extractDataField(rawStdout)
  if (!Array.isArray(data)) return []

  const seen = new Set<string>()
  const routes: AppL5Route[] = []

  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const hostName = asNonEmptyString(rec.hostName ?? rec.domain ?? rec.host)
    if (!hostName) continue
    const requestPath = asNonEmptyString(rec.requestPath ?? rec.path) ?? '/'
    const ssl = Boolean(rec.ssl)
    const url = buildL5RouteUrl(hostName, requestPath, ssl)
    const key = `${ssl ? 'https' : 'http'}|${hostName.toLowerCase()}|${requestPath}`
    if (seen.has(key)) continue
    seen.add(key)

    routes.push({
      hostName,
      requestPath,
      ssl,
      matchMode: asNonEmptyString(rec.matchMode),
      ingressClass: asNonEmptyString(rec.ingressClass),
      containerPort: parseValidPort(rec.containerPort),
      url
    })
  }
  return routes
}

export function parseLbListL4Output(rawStdout: string): AppL4Route[] {
  const data = extractDataField(rawStdout)
  if (!Array.isArray(data)) return []

  const seen = new Set<string>()
  const routes: AppL4Route[] = []

  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const protocol = (asNonEmptyString(rec.lbType ?? rec.protocol) ?? 'tcp').toUpperCase()
    const host = asNonEmptyString(rec.hostName ?? rec.host ?? rec.vip ?? rec.ip ?? rec.lbKey)
    const lbPort = parseValidPort(rec.lbPort ?? rec.port ?? rec.listenPort)
    const containerPort = parseValidPort(rec.containerPort)
    const ingressClass = asNonEmptyString(rec.ingressClass)

    const hostPort = host && lbPort ? `${host}:${lbPort}` : host ?? (lbPort ? `:${lbPort}` : '')
    const endpoint = hostPort
      ? containerPort
        ? `${protocol} ${hostPort} → :${containerPort}`
        : `${protocol} ${hostPort}`
      : containerPort
        ? `${protocol} :${containerPort}`
        : protocol

    const key = `${protocol}|${host ?? ''}|${lbPort ?? ''}|${containerPort ?? ''}|${ingressClass ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)

    routes.push({
      protocol,
      host,
      lbPort,
      containerPort,
      ingressClass,
      endpoint
    })
  }
  return routes
}

export async function fetchAppRoutes(params: {
  cliPath: string
  appId: string
  clusterId: number
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
  now?: () => number
}): Promise<{
  ok: boolean
  aborted?: boolean
  authRequired?: boolean
  routes: AppRoutesSummary | null
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const now = params.now ?? Date.now
  const timeoutMs = params.timeoutMs ?? DEFAULT_ROUTES_TIMEOUT_MS

  if (!SAFE_APP_ID_RE.test(params.appId) || !isPositiveIntId(params.clusterId)) {
    return { ok: false, routes: null, error: '无效的 appId 或 clusterId' }
  }

  const env = buildAugmentedEnv(params.cliPath)
  const commonArgs = ['--cluster-id', String(params.clusterId), '--app-id', params.appId, '--request-timeout', '12']

  const [l5Res, l4Res] = await Promise.all([
    runner(params.cliPath, ['lb', 'list-l5', ...commonArgs], {
      timeoutMs,
      signal: params.signal,
      env
    }),
    runner(params.cliPath, ['lb', 'list-l4', ...commonArgs], {
      timeoutMs,
      signal: params.signal,
      env
    })
  ])

  if (l5Res.aborted || l4Res.aborted || params.signal?.aborted) {
    return { ok: false, aborted: true, routes: null }
  }

  for (const r of [l5Res, l4Res]) {
    if (r.exitCode !== 0 && isAuthRequiredError(`${r.stderr}\n${r.stdout}`)) {
      return {
        ok: false,
        authRequired: true,
        routes: null,
        error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
      }
    }
  }

  if (l5Res.exitCode !== 0 && l4Res.exitCode !== 0) {
    const errMsg = sanitizeCliErrorMessage(
      l5Res.stderr || l4Res.stderr,
      l5Res.stdout || l4Res.stdout,
      l5Res.errorMessage ?? '拉取域名与路由失败'
    )
    return {
      ok: false,
      routes: {
        appId: params.appId,
        clusterId: params.clusterId,
        l5: [],
        l4: [],
        fetchedAt: now(),
        fromCache: false,
        error: errMsg
      },
      error: errMsg
    }
  }

  return {
    ok: true,
    routes: {
      appId: params.appId,
      clusterId: params.clusterId,
      l5: l5Res.exitCode === 0 ? parseLbListL5Output(l5Res.stdout) : [],
      l4: l4Res.exitCode === 0 ? parseLbListL4Output(l4Res.stdout) : [],
      fetchedAt: now(),
      fromCache: false,
      error: null
    }
  }
}

// ============================================================================
// Feature 4: Cross-Cluster Docker Image Push (`image-push-parameter`, `push-image`)
// ============================================================================

export function parseImagePushParameterOutput(
  rawStdout: string,
  fallbackAppId?: string
): ImagePushParameter | null {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const rec = data as Record<string, unknown>
  const appId = asNonEmptyString(rec.appId) ?? fallbackAppId?.trim() ?? ''
  if (!appId) return null
  return {
    appId,
    imageName: asNonEmptyString(rec.imageName),
    remoteRepo: asNonEmptyString(rec.remoteRepo),
    lastParamFound: rec.lastParamFound === true
  }
}

export async function fetchImagePushParameter(params: {
  cliPath: string
  appId: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  parameter: ImagePushParameter | null
  authRequired?: boolean
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  if (!SAFE_APP_ID_RE.test(params.appId)) {
    return { ok: false, parameter: null, error: '无效的 appId' }
  }

  const res = await runner(
    params.cliPath,
    ['build', 'image-push-parameter', '--app-id', params.appId, '--request-timeout', '12'],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { ok: false, parameter: null, error: '查询推送参数已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      parameter: null,
      authRequired: true,
      error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    return {
      ok: false,
      parameter: null,
      error: res.timedOut
        ? '查询镜像推送参数超时'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '查询镜像推送参数失败')
    }
  }

  const parameter = parseImagePushParameterOutput(res.stdout, params.appId)
  if (!parameter) {
    return { ok: false, parameter: null, error: '无法解析 image-push-parameter 返回数据' }
  }
  return { ok: true, parameter }
}

export function parsePushImageTriggerOutput(
  rawStdout: string,
  options: {
    pushMeta: PushImageTaskMeta
    ccloudOrigin?: string | null
  }
): BuildTaskSummary | null {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const rec = data as Record<string, unknown>
  const taskId = asFiniteNumber(rec.taskId ?? rec.id)
  if (!isPositiveIntId(taskId)) return null

  const state = asFiniteNumber(rec.state)
  const stateDesc = asNonEmptyString(rec.stateDesc) ?? '调度中'
  const { phase, terminal } = classifyBuildState(state ?? 0, stateDesc)
  const origin = extractUrlOrigin(options.ccloudOrigin) ?? DEFAULT_CCLOUD_BUILD_ORIGIN

  return {
    taskId,
    kind: 'push-image',
    templateId: null,
    appId: asNonEmptyString(rec.appId) ?? options.pushMeta.sourceAppId,
    branch: null,
    state: state ?? 0,
    stateDesc,
    phase,
    terminal,
    triggerTime: asFiniteNumber(rec.triggerTime) ?? Date.now(),
    caller: asNonEmptyString(rec.caller),
    image: null,
    pushMeta: options.pushMeta,
    error: null,
    taskUrl: buildCCloudBuildTaskUrl({ taskId, ccloudOrigin: origin }),
    artifactUrl: null
  }
}

export async function runPushAppImage(params: {
  cliPath: string
  sourceAppId: string
  imageTag: string
  dstClusterId: number
  pushMeta: PushImageTaskMeta
  ccloudOrigin?: string | null
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  task: BuildTaskSummary | null
  message: string
  outcomeUnknown?: boolean
  authRequired?: boolean
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const cleanTag = params.imageTag.trim()

  if (!SAFE_APP_ID_RE.test(params.sourceAppId)) {
    return { ok: false, task: null, message: '无效的源应用 ID' }
  }
  if (!SAFE_IMAGE_TAG_RE.test(cleanTag)) {
    return { ok: false, task: null, message: '无效的镜像 Tag（仅允许字母、数字及 . _ -）' }
  }
  if (!isPositiveIntId(params.dstClusterId)) {
    return { ok: false, task: null, message: '无效的目标集群 ID（必须为正整数）' }
  }

  const res = await runner(
    params.cliPath,
    [
      'build',
      'push-image',
      '--yes',
      '--app-id',
      params.sourceAppId,
      '--image-tag',
      cleanTag,
      '--dst-cluster-id',
      String(params.dstClusterId),
      '--request-timeout',
      '25'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_IMAGE_PUSH_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  // Strictly NO automatic retry on timeout or network/abort interruption!
  if (res.aborted || params.signal?.aborted) {
    return {
      ok: false,
      task: null,
      outcomeUnknown: true,
      message: '推送镜像请求已中断，后端可能已受理，严禁自动重试。请先核对鲸云构建记录。'
    }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      task: null,
      authRequired: true,
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.timedOut) {
    return {
      ok: false,
      task: null,
      outcomeUnknown: true,
      message: '推送镜像请求超时，后端可能已创建推送任务，严禁自动重试。请先核对鲸云构建记录。'
    }
  }

  if (res.exitCode !== 0) {
    const isNetErr = /ECONNRESET|ETIMEDOUT|socket hang up|network|EPIPE|EAI_AGAIN/i.test(combined)
    return {
      ok: false,
      task: null,
      ...(isNetErr ? { outcomeUnknown: true } : {}),
      message: isNetErr
        ? '推送镜像时发生网络中断，严禁自动重试，请先核对鲸云构建记录。'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '推送镜像失败')
    }
  }

  const task = parsePushImageTriggerOutput(res.stdout, {
    pushMeta: params.pushMeta,
    ccloudOrigin: params.ccloudOrigin
  })
  if (!task) {
    return {
      ok: false,
      task: null,
      outcomeUnknown: true,
      message: '推送镜像已提交但未解析到 taskId，请核对鲸云构建记录（勿盲目重试）'
    }
  }

  return {
    ok: true,
    task,
    message: `已发起镜像推送 #${task.taskId}（${cleanTag} → ${params.pushMeta.dstClusterName}）`
  }
}

// ============================================================================
// Pipeline Summary & DB-Change Fallback Helpers (`pipeline search`, `pipeline summary`)
// ============================================================================

function parsePipelineNode(raw: unknown): PipelineNodeSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const n = raw as Record<string, unknown>
  const title = asNonEmptyString(n.title ?? n.name)
  if (!title) return null
  return {
    title,
    state: asNonEmptyString(n.state),
    processorName: asNonEmptyString(n.processorName),
    nodeId: asFiniteNumber(n.nodeId)
  }
}

export function parsePipelineSummaryRecord(
  rec: Record<string, unknown>,
  source: PipelineOverviewItem['source'],
  options?: {
    fallbackPsdcloudId?: number | null
    ccloudOrigin?: string | null
    apps?: readonly Pick<CCloudApp, 'clusterId' | 'appUrl'>[]
  }
): PipelineOverviewItem | null {
  const psdcloudId = asFiniteNumber(rec.psdcloudId) ?? options?.fallbackPsdcloudId ?? null
  const pipelineId = asFiniteNumber(rec.pipelineId)
  if (!isPositiveIntId(psdcloudId) || !isPositiveIntId(pipelineId)) return null

  const name = asNonEmptyString(rec.name) ?? `流水线 #${pipelineId}`
  const state = (asNonEmptyString(rec.state ?? rec.pipelineState) ?? 'UNKNOWN').toUpperCase()
  const pipelineUrl = buildCCloudPipelineUrl({
    psdcloudId,
    pipelineId,
    pipelineUrl: asNonEmptyString(rec.pipelineUrl),
    ccloudOrigin: options?.ccloudOrigin,
    apps: options?.apps
  })

  return {
    psdcloudId,
    pipelineId,
    name,
    teamId: asNonEmptyString(rec.teamId),
    teamName: asNonEmptyString(rec.teamName),
    templateName: asNonEmptyString(rec.templateName),
    templateCode: asNonEmptyString(rec.templateCode),
    state,
    currentSeq: asFiniteNumber(rec.currentSeq),
    currentNode: parsePipelineNode(rec.currentNode),
    updateTime: asNonEmptyString(rec.updateTime),
    pipelineUrl,
    source
  }
}

export function parsePipelineSearchOutput(
  rawStdout: string,
  source: PipelineOverviewItem['source'] = 'db-change',
  options?: {
    ccloudOrigin?: string | null
    apps?: readonly Pick<CCloudApp, 'clusterId' | 'appUrl'>[]
  }
): { count: number; items: PipelineOverviewItem[] } {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { count: 0, items: [] }
  }
  const rec = data as Record<string, unknown>
  const count = asNonNegInt(rec.count, 0)
  const rows = Array.isArray(rec.data) ? rec.data : []

  const items: PipelineOverviewItem[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const item = parsePipelineSummaryRecord(row as Record<string, unknown>, source, options)
    if (item) items.push(item)
  }
  return { count, items }
}

export function parsePipelineSummaryOutput(
  rawStdout: string,
  options?: {
    ccloudOrigin?: string | null
    apps?: readonly Pick<CCloudApp, 'clusterId' | 'appUrl'>[]
  }
): PipelineOverviewItem | null {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  return parsePipelineSummaryRecord(data as Record<string, unknown>, 'summary', options)
}

export async function fetchPipelineSearch(params: {
  cliPath: string
  states?: string[]
  relations?: string[]
  teamIds?: string[]
  templateCodes?: string[]
  name?: string
  size?: number
  source?: PipelineOverviewItem['source']
  ccloudOrigin?: string | null
  apps?: readonly Pick<CCloudApp, 'clusterId' | 'appUrl'>[]
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  authRequired?: boolean
  count: number
  items: PipelineOverviewItem[]
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const args: string[] = ['pipeline', 'search']
  if (params.states && params.states.length > 0) {
    args.push('--states', params.states.join(','))
  }
  if (params.relations && params.relations.length > 0) {
    args.push('--relations', params.relations.join(','))
  }
  if (params.teamIds && params.teamIds.length > 0) {
    args.push('--team-ids', params.teamIds.join(','))
  }
  if (params.templateCodes && params.templateCodes.length > 0) {
    args.push('--template-codes', params.templateCodes.join(','))
  }
  if (params.name?.trim()) {
    args.push('--name', params.name.trim())
  }
  const size = Math.max(1, Math.min(100, Math.floor(params.size ?? 10)))
  args.push('--size', String(size), '--request-timeout', '12')

  const res = await runner(params.cliPath, args, {
    timeoutMs: params.timeoutMs ?? DEFAULT_PIPELINE_TIMEOUT_MS,
    signal: params.signal,
    env: buildAugmentedEnv(params.cliPath)
  })
  if (res.aborted || params.signal?.aborted) return { ok: false, count: 0, items: [] }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      count: 0,
      items: [],
      error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }
  if (res.exitCode !== 0) {
    return {
      ok: false,
      count: 0,
      items: [],
      error: sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '查询流水线失败')
    }
  }
  const parsed = parsePipelineSearchOutput(res.stdout, params.source ?? 'db-change', {
    ccloudOrigin: params.ccloudOrigin,
    apps: params.apps
  })
  return { ok: true, count: parsed.count, items: parsed.items }
}

export async function fetchPipelineSummary(params: {
  cliPath: string
  psdcloudId: number
  pipelineId: number
  ccloudOrigin?: string | null
  apps?: readonly Pick<CCloudApp, 'clusterId' | 'appUrl'>[]
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{
  ok: boolean
  authRequired?: boolean
  item: PipelineOverviewItem | null
  error?: string | null
}> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  if (!isPositiveIntId(params.psdcloudId) || !isPositiveIntId(params.pipelineId)) {
    return { ok: false, item: null, error: '无效的 psdcloudId 或 pipelineId' }
  }
  const res = await runner(
    params.cliPath,
    [
      'pipeline',
      'summary',
      '--psdcloud-id',
      String(params.psdcloudId),
      '--pipeline-id',
      String(params.pipelineId),
      '--request-timeout',
      '12'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_PIPELINE_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )
  if (res.aborted || params.signal?.aborted) return { ok: false, item: null }
  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      item: null,
      error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }
  if (res.exitCode !== 0) {
    return {
      ok: false,
      item: null,
      error: sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '查询流水线状态失败')
    }
  }
  const item = parsePipelineSummaryOutput(res.stdout, {
    ccloudOrigin: params.ccloudOrigin,
    apps: params.apps
  })
  if (!item) {
    return { ok: false, item: null, error: '无法解析流水线摘要' }
  }
  return { ok: true, item }
}

// ============================================================================
// Feature 5: Database Change Pipeline (`sql-audit` & `database-change`)
// ============================================================================

async function withTempSqlFile<T>(sql: string, fn: (sqlFilePath: string) => Promise<T>): Promise<T> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccloud-hub-sql-'))
  const sqlFilePath = path.join(tmpDir, 'change.sql')
  try {
    await writeFile(sqlFilePath, sql, { encoding: 'utf8', mode: 0o600 })
    return await fn(sqlFilePath)
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

export function buildDatabaseChangeCliArgs(
  action: 'sql-audit' | 'database-change',
  params: {
    clusterId: number
    resourceId: number
    sqlFilePath: string
    needDbaApproval?: boolean
    needVerify?: boolean
    verifyStep?: string
  }
): string[] {
  const args: string[] = [
    'pipeline',
    action,
    '--cluster-id',
    String(params.clusterId),
    '--resource-id',
    String(params.resourceId),
    '--sql-file',
    params.sqlFilePath
  ]

  // Only pass optional risk-control flags when explicitly enabled by user; NEVER fabricate defaults.
  if (params.needDbaApproval === true) {
    args.push('--need-dba-approval')
  }
  if (params.needVerify === true) {
    args.push('--need-verify')
    const step = params.verifyStep?.trim()
    if (step) {
      args.push('--verify-step', step)
    }
  }

  if (action === 'database-change') {
    args.push('--yes')
  }

  args.push('--request-timeout', '30')
  return args
}

function collectStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim())
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>
      const msg =
        asNonEmptyString(rec.message) ??
        asNonEmptyString(rec.errorMessage) ??
        asNonEmptyString(rec.advice) ??
        asNonEmptyString(rec.reason) ??
        asNonEmptyString(rec.summary)
      const level = asNonEmptyString(rec.level ?? rec.severity ?? rec.errorLevel)
      if (msg) {
        out.push(level ? `[${level}] ${msg}` : msg)
      }
    }
  }
  return out
}

export function parseSqlAuditOutput(rawStdout: string): AuditDatabaseSqlResult {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: true,
      passed: null,
      summary: 'SQL 预审已返回结果',
      warnings: [],
      details: []
    }
  }

  const rec = data as Record<string, unknown>
  const warnings: string[] = [
    ...collectStringList(rec.warnings),
    ...collectStringList(rec.errors),
    ...collectStringList(rec.risks)
  ]
  const details: string[] = [
    ...collectStringList(rec.details),
    ...collectStringList(rec.results),
    ...collectStringList(rec.items),
    ...collectStringList(rec.auditItems),
    ...collectStringList(rec.statements)
  ]

  const templateCode = asNonEmptyString(rec.templateCode)
  const autoApproval =
    typeof rec.autoApproval === 'boolean'
      ? rec.autoApproval
      : typeof rec.needDbaApproval === 'boolean'
        ? !rec.needDbaApproval
        : null
  const affectedRows = asFiniteNumber(rec.affectedRows ?? rec.estimateAffectedRows)
  const sqlType = asNonEmptyString(rec.sqlType ?? rec.operationType)

  if (templateCode) details.unshift(`模板: ${templateCode}`)
  if (sqlType) details.push(`语句类型: ${sqlType}`)
  if (affectedRows !== null) details.push(`预估影响行数: ${affectedRows}`)
  if (autoApproval !== null) {
    details.push(autoApproval ? '审批判定: 可自动审批' : '审批判定: 需人工/DBA审批')
  }

  let passed: boolean | null = null
  if (typeof rec.passed === 'boolean') passed = rec.passed
  else if (typeof rec.pass === 'boolean') passed = rec.pass
  else if (typeof rec.success === 'boolean') passed = rec.success
  else {
    const status = asNonEmptyString(rec.status ?? rec.auditStatus ?? rec.result ?? rec.auditResult)?.toUpperCase()
    if (status) {
      if (status.includes('PASS') || status === 'SUCCESS' || status === 'OK') passed = true
      else if (status.includes('FAIL') || status.includes('REJECT') || status.includes('ERROR')) passed = false
    }
  }

  const explicitSummary =
    asNonEmptyString(rec.summary) ??
    asNonEmptyString(rec.message) ??
    asNonEmptyString(rec.infoTip) ??
    asNonEmptyString(rec.auditSummary)

  const summary =
    explicitSummary ??
    (passed === true
      ? 'SQL 预审通过'
      : passed === false
        ? 'SQL 预审未通过，请查看风险提示'
        : warnings.length > 0
          ? `SQL 预审返回 ${warnings.length} 条提示`
          : 'SQL 预审完成')

  return {
    ok: true,
    passed,
    summary,
    warnings: [...new Set(warnings)].slice(0, 12),
    details: [...new Set(details)].slice(0, 12),
    error: null
  }
}

export function parseDatabaseChangeOutput(
  rawStdout: string,
  options?: {
    ccloudOrigin?: string | null
    apps?: readonly Pick<CCloudApp, 'clusterId' | 'appUrl'>[]
  }
): StartDatabaseChangeResult {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      outcome: 'outcome_unknown',
      psdcloudId: null,
      pipelineId: null,
      pipelineState: null,
      templateCode: null,
      pipelineUrl: null,
      currentSeq: null,
      warning: '返回结构无法解析，请只读查询流水线确认结果，切勿直接重试',
      message: '变更发起结果未确认，请点击「查流水线状态」只读核验'
    }
  }

  const rec = data as Record<string, unknown>
  const psdcloudId = asFiniteNumber(rec.psdcloudId)
  const pipelineId = asFiniteNumber(rec.pipelineId)
  const currentSeq = asFiniteNumber(rec.currentSeq)
  const pipelineState = asNonEmptyString(rec.pipelineState ?? rec.state)
  const templateCode = asNonEmptyString(rec.templateCode)
  const rawResultState = asNonEmptyString(rec.resultState)?.toUpperCase() ?? ''
  const warning = asNonEmptyString(rec.warning)
  const pipelineUrl =
    sanitizeExternalUrl(rec.pipelineUrl) ??
    (isPositiveIntId(pipelineId)
      ? buildCCloudPipelineUrl({
          psdcloudId,
          pipelineId,
          ccloudOrigin: options?.ccloudOrigin,
          apps: options?.apps
        })
      : null)

  if (rawResultState === 'STARTED_UNCONFIRMED') {
    return {
      ok: true,
      outcome: 'started_unconfirmed',
      psdcloudId: isPositiveIntId(psdcloudId) ? psdcloudId : null,
      pipelineId: isPositiveIntId(pipelineId) ? pipelineId : null,
      pipelineState,
      templateCode,
      pipelineUrl,
      currentSeq,
      warning:
        warning ??
        '变更流水线已发起但后置状态确认失败（STARTED_UNCONFIRMED），请只读查询状态或直接打开链接，切勿重复发起',
      message: pipelineId
        ? `变更流水线 #${pipelineId} 已发起（状态待确认，请勿重试）`
        : '变更流水线已发起（STARTED_UNCONFIRMED，请勿重试）'
    }
  }

  if (OUTCOME_UNKNOWN_RE.test(rawResultState) || OUTCOME_UNKNOWN_RE.test(rawStdout)) {
    return {
      ok: false,
      outcome: 'outcome_unknown',
      psdcloudId: isPositiveIntId(psdcloudId) ? psdcloudId : null,
      pipelineId: isPositiveIntId(pipelineId) ? pipelineId : null,
      pipelineState,
      templateCode,
      pipelineUrl,
      currentSeq,
      warning:
        warning ??
        '变更发起结果未知（DATABASE_CHANGE_START_OUTCOME_UNKNOWN），禁止自动重试，请先只读查询确认',
      message: '发起结果未知（DATABASE_CHANGE_START_OUTCOME_UNKNOWN），请只读查询流水线确认'
    }
  }

  return {
    ok: true,
    outcome: 'started_confirmed',
    psdcloudId: isPositiveIntId(psdcloudId) ? psdcloudId : null,
    pipelineId: isPositiveIntId(pipelineId) ? pipelineId : null,
    pipelineState: pipelineState ?? 'RUNNING',
    templateCode,
    pipelineUrl,
    currentSeq,
    warning,
    message: pipelineId
      ? `已发起数据库变更流水线 #${pipelineId}`
      : '已发起数据库变更流水线'
  }
}

export async function runPipelineSqlAudit(params: {
  cliPath: string
  clusterId: number
  resourceId: number
  sql: string
  needDbaApproval?: boolean
  needVerify?: boolean
  verifyStep?: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<AuditDatabaseSqlResult> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const cleanSql = params.sql.trim()

  if (!isPositiveIntId(params.clusterId) || !isPositiveIntId(params.resourceId)) {
    return {
      ok: false,
      passed: null,
      summary: '无效的 clusterId 或 resourceId',
      warnings: [],
      details: [],
      error: '无效的 clusterId 或 resourceId'
    }
  }
  if (!cleanSql) {
    return {
      ok: false,
      passed: null,
      summary: 'SQL 不能为空',
      warnings: [],
      details: [],
      error: '请输入要预审的 SQL 语句'
    }
  }
  if (cleanSql.length > MAX_SQL_LENGTH) {
    return {
      ok: false,
      passed: null,
      summary: 'SQL 超过最大长度限制',
      warnings: [],
      details: [],
      error: 'SQL 长度超过 1MB 上限'
    }
  }
  if (params.needVerify === true && !params.verifyStep?.trim()) {
    return {
      ok: false,
      passed: null,
      summary: '缺少验收步骤',
      warnings: [],
      details: [],
      error: '已勾选执行后验证，请填写验收步骤（verifyStep）'
    }
  }

  return await withTempSqlFile(cleanSql, async (sqlFilePath) => {
    const args = buildDatabaseChangeCliArgs('sql-audit', {
      clusterId: params.clusterId,
      resourceId: params.resourceId,
      sqlFilePath,
      needDbaApproval: params.needDbaApproval,
      needVerify: params.needVerify,
      verifyStep: params.verifyStep
    })

    const res = await runner(params.cliPath, args, {
      timeoutMs: params.timeoutMs ?? DEFAULT_DB_CHANGE_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    })

    if (res.aborted || params.signal?.aborted) {
      return {
        ok: false,
        passed: null,
        summary: 'SQL 预审已取消',
        warnings: [],
        details: [],
        error: 'SQL 预审已取消'
      }
    }

    const combined = `${res.stderr}\n${res.stdout}`
    if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
      return {
        ok: false,
        passed: null,
        summary: '未登录',
        warnings: [],
        details: [],
        authRequired: true,
        error: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
      }
    }

    if (res.exitCode !== 0) {
      const msg = res.timedOut
        ? 'SQL 预审超时，请稍后重试'
        : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? 'SQL 预审失败')
      return {
        ok: false,
        passed: false,
        summary: 'SQL 预审失败',
        warnings: [msg],
        details: [],
        error: msg
      }
    }

    return parseSqlAuditOutput(res.stdout)
  })
}

export async function runPipelineDatabaseChange(params: {
  cliPath: string
  clusterId: number
  resourceId: number
  sql: string
  needDbaApproval?: boolean
  needVerify?: boolean
  verifyStep?: string
  ccloudOrigin?: string | null
  apps?: readonly Pick<CCloudApp, 'clusterId' | 'appUrl'>[]
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<StartDatabaseChangeResult> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const cleanSql = params.sql.trim()

  if (!isPositiveIntId(params.clusterId) || !isPositiveIntId(params.resourceId)) {
    return {
      ok: false,
      outcome: 'failed',
      psdcloudId: null,
      pipelineId: null,
      pipelineState: null,
      templateCode: null,
      pipelineUrl: null,
      currentSeq: null,
      warning: null,
      message: '无效的 clusterId 或 resourceId'
    }
  }
  if (!cleanSql) {
    return {
      ok: false,
      outcome: 'failed',
      psdcloudId: null,
      pipelineId: null,
      pipelineState: null,
      templateCode: null,
      pipelineUrl: null,
      currentSeq: null,
      warning: null,
      message: 'SQL 不能为空'
    }
  }
  if (cleanSql.length > MAX_SQL_LENGTH) {
    return {
      ok: false,
      outcome: 'failed',
      psdcloudId: null,
      pipelineId: null,
      pipelineState: null,
      templateCode: null,
      pipelineUrl: null,
      currentSeq: null,
      warning: null,
      message: 'SQL 长度超过 1MB 上限'
    }
  }
  if (params.needVerify === true && !params.verifyStep?.trim()) {
    return {
      ok: false,
      outcome: 'failed',
      psdcloudId: null,
      pipelineId: null,
      pipelineState: null,
      templateCode: null,
      pipelineUrl: null,
      currentSeq: null,
      warning: null,
      message: '已勾选执行后验证，请填写验收步骤（verifyStep）'
    }
  }

  return await withTempSqlFile(cleanSql, async (sqlFilePath) => {
    const args = buildDatabaseChangeCliArgs('database-change', {
      clusterId: params.clusterId,
      resourceId: params.resourceId,
      sqlFilePath,
      needDbaApproval: params.needDbaApproval,
      needVerify: params.needVerify,
      verifyStep: params.verifyStep
    })

    const res = await runner(params.cliPath, args, {
      timeoutMs: params.timeoutMs ?? DEFAULT_DB_CHANGE_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    })

    if (res.aborted || params.signal?.aborted) {
      return {
        ok: false,
        outcome: 'outcome_unknown',
        psdcloudId: null,
        pipelineId: null,
        pipelineState: null,
        templateCode: null,
        pipelineUrl: null,
        currentSeq: null,
        warning: '请求已中止，后端可能已受理，请只读查询流水线确认，切勿直接重试',
        message: '请求已中止（状态未知，请只读查询流水线）'
      }
    }

    const combined = `${res.stderr}\n${res.stdout}`
    if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
      return {
        ok: false,
        outcome: 'failed',
        psdcloudId: null,
        pipelineId: null,
        pipelineState: null,
        templateCode: null,
        pipelineUrl: null,
        currentSeq: null,
        warning: null,
        authRequired: true,
        message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
      }
    }

    if (OUTCOME_UNKNOWN_RE.test(combined) || res.timedOut) {
      return {
        ok: false,
        outcome: 'outcome_unknown',
        psdcloudId: null,
        pipelineId: null,
        pipelineState: null,
        templateCode: null,
        pipelineUrl: null,
        currentSeq: null,
        warning: res.timedOut
          ? '发起变更请求超时（结果未知），严禁自动重试，请点击「查流水线状态」只读确认'
          : '后端返回 DATABASE_CHANGE_START_OUTCOME_UNKNOWN，严禁自动重试，请点击「查流水线状态」只读确认',
        message: res.timedOut
          ? '发起变更超时（状态未知，请勿重试）'
          : 'DATABASE_CHANGE_START_OUTCOME_UNKNOWN（请只读查询流水线，切勿重试）'
      }
    }

    if (res.exitCode !== 0) {
      return {
        ok: false,
        outcome: 'failed',
        psdcloudId: null,
        pipelineId: null,
        pipelineState: null,
        templateCode: null,
        pipelineUrl: null,
        currentSeq: null,
        warning: null,
        message: sanitizeCliErrorMessage(
          res.stderr,
          res.stdout,
          res.errorMessage ?? '发起数据库变更流水线失败'
        )
      }
    }

    return parseDatabaseChangeOutput(res.stdout, {
      ccloudOrigin: params.ccloudOrigin,
      apps: params.apps
    })
  })
}

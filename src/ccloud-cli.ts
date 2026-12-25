// Safe `ccloud-cli` discovery, environment probe, `app comprehensive` allowlist parser,
// `config init`, and bounded-concurrency runner. Never uses shell interpolation.
import { execFile } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppComprehensiveSummary, CliEnvironmentStatus } from './protocol.ts'
import { resolveExternalUrl } from './url.ts'

export const DEFAULT_COMPREHENSIVE_TIMEOUT_MS = 15_000
export const DEFAULT_PROBE_TIMEOUT_MS = 8_000
export const DEFAULT_CONFIG_INIT_TIMEOUT_MS = 60_000
export const DEFAULT_CONCURRENCY = 2

const SAFE_APP_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/
const AUTH_REQUIRED_RE = /\[AUTH_REQUIRED\]|\bAUTH_REQUIRED\b|请先执行\s+ccloud-cli\s+auth\s+login|当前未登录/i

export type ExecFileResult = {
  stdout: string
  stderr: string
  exitCode: number
  timedOut?: boolean
  aborted?: boolean
  errorMessage?: string
}

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: {
    cwd?: string
    timeoutMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }
) => Promise<ExecFileResult>

export type BinaryResolver = () => Promise<string | null>

export function buildCommonBinDirs(homeDir = os.homedir()): string[] {
  const dirs: string[] = [
    path.join(homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, 'Library', 'pnpm'),
    path.join(homeDir, '.local', 'share', 'pnpm'),
    path.join(homeDir, '.pnpm-global', 'bin'),
    '/usr/bin'
  ]
  if (process.execPath) {
    dirs.unshift(path.dirname(process.execPath))
  }
  return dirs
}

export function buildAugmentedEnv(
  cliPath?: string | null,
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): NodeJS.ProcessEnv {
  const currentPath = baseEnv.PATH ?? ''
  const parts = currentPath ? currentPath.split(path.delimiter) : []
  const extras = [...buildCommonBinDirs(homeDir)]
  if (cliPath) {
    extras.unshift(path.dirname(cliPath))
  }
  const seen = new Set<string>()
  const merged: string[] = []
  for (const dir of [...parts, ...extras]) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    merged.push(dir)
  }
  return {
    ...baseEnv,
    PATH: merged.join(path.delimiter)
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function findCCloudCliBinary(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  checkExecutable: (candidate: string) => Promise<boolean> = isExecutableFile
): Promise<string | null> {
  const pathDirs = (env.PATH ?? '')
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean)
  const searchDirs = Array.from(new Set([...pathDirs, ...buildCommonBinDirs(homeDir)]))
  const names =
    process.platform === 'win32'
      ? ['ccloud-cli.cmd', 'ccloud-cli.exe', 'ccloud-cli']
      : ['ccloud-cli']

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (await checkExecutable(candidate)) {
        return candidate
      }
    }
  }
  return null
}

export const defaultExecFileRunner: ExecFileRunner = (file, args, options) => {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ stdout: '', stderr: '', exitCode: 1, aborted: true, errorMessage: 'aborted' })
      return
    }

    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        signal: options.signal,
        env: options.env,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 })
          return
        }
        const errObj = err as NodeJS.ErrnoException & {
          killed?: boolean
          signal?: string | null
          code?: string | number
        }
        const aborted = Boolean(options.signal?.aborted) || errObj.code === 'ABORT_ERR'
        const timedOut = !aborted && (errObj.killed === true || errObj.code === 'ETIMEDOUT')
        const exitCode = typeof errObj.code === 'number' ? errObj.code : 1
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode,
          timedOut,
          aborted,
          errorMessage: err.message
        })
      }
    )
  })
}

export function isAuthRequiredError(text: string): boolean {
  return AUTH_REQUIRED_RE.test(text)
}

export function sanitizeCliErrorMessage(stderr: string, stdout: string, fallback: string): string {
  const combined = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('⚡') && !l.startsWith('执行 `ccloud-cli update`'))
  const firstLine = combined[0] ?? fallback
  return firstLine.length > 220 ? `${firstLine.slice(0, 217)}...` : firstLine
}

export function extractJsonObject(rawStdout: string): Record<string, unknown> | null {
  const trimmed = rawStdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    // Fallback if CLI prepended/appended non-JSON banner lines.
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
}

/**
 * Strictly allowlist-extracts safe navigation links and Apollo App ID from
 * `ccloud-cli app comprehensive` JSON output.
 * NEVER reads, stores, logs, or forwards `envConfigList` or any credential fields.
 */
export function parseAppComprehensiveOutput(
  rawStdout: string,
  appId: string,
  clusterId: number,
  appUrl: string | null,
  now = Date.now()
): AppComprehensiveSummary | null {
  const root = extractJsonObject(rawStdout)
  if (!root) return null

  const data =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root

  const appOtherConfig =
    data.appOtherConfig &&
    typeof data.appOtherConfig === 'object' &&
    !Array.isArray(data.appOtherConfig)
      ? (data.appOtherConfig as Record<string, unknown>)
      : null

  const accessInfo =
    data.accessInfo && typeof data.accessInfo === 'object' && !Array.isArray(data.accessInfo)
      ? (data.accessInfo as Record<string, unknown>)
      : null

  const monitorDetailInfo =
    accessInfo?.monitorDetailInfo &&
    typeof accessInfo.monitorDetailInfo === 'object' &&
    !Array.isArray(accessInfo.monitorDetailInfo)
      ? (accessInfo.monitorDetailInfo as Record<string, unknown>)
      : null

  const rawApolloAppId = appOtherConfig?.apolloAppId
  const apolloAppId =
    typeof rawApolloAppId === 'string' && rawApolloAppId.trim() ? rawApolloAppId.trim() : null

  const rawApolloUrl = resolveExternalUrl(accessInfo?.apolloUrl, appUrl)
  const apolloUrl =
    rawApolloUrl && !rawApolloUrl.includes('${') && !rawApolloUrl.includes('%24%7B')
      ? rawApolloUrl
      : null

  return {
    appId,
    clusterId,
    apolloAppId,
    apolloUrl,
    logSystemUrl: resolveExternalUrl(accessInfo?.logSystemUrl, appUrl),
    apmUrl: resolveExternalUrl(accessInfo?.apmUrl, appUrl),
    containerMonitorUrl: resolveExternalUrl(accessInfo?.containerMonitorUrl, appUrl),
    grafanaContainerMonitorUrl: resolveExternalUrl(
      monitorDetailInfo?.containerMonitorUrl,
      appUrl
    ),
    nginxAccessLogUrl: resolveExternalUrl(accessInfo?.nginxAccessLogUrl, appUrl),
    fetchedAt: now,
    fromCache: false,
    error: null
  }
}

export async function probeCCloudCliEnvironment(options?: {
  findBinary?: BinaryResolver
  execFileRunner?: ExecFileRunner
  signal?: AbortSignal
  now?: () => number
}): Promise<CliEnvironmentStatus> {
  const findBinary = options?.findBinary ?? (() => findCCloudCliBinary())
  const runner = options?.execFileRunner ?? defaultExecFileRunner
  const now = options?.now ?? Date.now

  const cliPath = await findBinary()
  if (!cliPath) {
    return {
      state: 'missing',
      cliPath: null,
      version: null,
      message: '未在 PATH 或常见安装目录中找到 ccloud-cli',
      checkedAt: now()
    }
  }

  const env = buildAugmentedEnv(cliPath)
  const versionRes = await runner(cliPath, ['--version'], {
    timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    signal: options?.signal,
    env
  })
  const version =
    versionRes.exitCode === 0
      ? versionRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) ?? null
      : null

  // Lightweight read-only auth check.
  const authRes = await runner(cliPath, ['team', 'list', '--request-timeout', '6'], {
    timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
    signal: options?.signal,
    env
  })

  if (authRes.exitCode === 0) {
    return {
      state: 'ready',
      cliPath,
      version,
      message: null,
      checkedAt: now()
    }
  }

  const combined = `${authRes.stderr}\n${authRes.stdout}`
  if (isAuthRequiredError(combined)) {
    return {
      state: 'unauthenticated',
      cliPath,
      version,
      message: 'ccloud-cli 尚未登录，请先执行 ccloud-cli auth login',
      checkedAt: now()
    }
  }

  return {
    state: 'error',
    cliPath,
    version,
    message: authRes.timedOut
      ? 'ccloud-cli 环境检测超时，请检查内网/VPN 连接'
      : sanitizeCliErrorMessage(authRes.stderr, authRes.stdout, authRes.errorMessage ?? '检测失败'),
    checkedAt: now()
  }
}

export type ComprehensiveFetchOutcome =
  | { kind: 'ok'; summary: AppComprehensiveSummary }
  | { kind: 'auth_required'; message: string }
  | { kind: 'aborted' }
  | { kind: 'error'; summary: AppComprehensiveSummary }

export async function fetchAppComprehensive(params: {
  cliPath: string
  appId: string
  clusterId: number
  appUrl: string | null
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
  now?: () => number
}): Promise<ComprehensiveFetchOutcome> {
  const now = params.now ?? Date.now
  const runner = params.execFileRunner ?? defaultExecFileRunner

  if (!SAFE_APP_ID_RE.test(params.appId) || !Number.isInteger(params.clusterId) || params.clusterId <= 0) {
    return {
      kind: 'error',
      summary: emptyErrorSummary(params.appId, params.clusterId, '无效的 appId 或 clusterId', now())
    }
  }

  const res = await runner(
    params.cliPath,
    [
      'app',
      'comprehensive',
      '--cluster-id',
      String(params.clusterId),
      '--app-id',
      params.appId,
      '--request-timeout',
      '12'
    ],
    {
      timeoutMs: params.timeoutMs ?? DEFAULT_COMPREHENSIVE_TIMEOUT_MS,
      signal: params.signal,
      env: buildAugmentedEnv(params.cliPath)
    }
  )

  if (res.aborted || params.signal?.aborted) {
    return { kind: 'aborted' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      kind: 'auth_required',
      message: 'ccloud-cli 登录已失效，请执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    const msg = res.timedOut
      ? '拉取超时（15s），可稍后点击刷新详情'
      : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '拉取应用详情失败')
    return {
      kind: 'error',
      summary: emptyErrorSummary(params.appId, params.clusterId, msg, now())
    }
  }

  const summary = parseAppComprehensiveOutput(
    res.stdout,
    params.appId,
    params.clusterId,
    params.appUrl,
    now()
  )
  if (!summary) {
    return {
      kind: 'error',
      summary: emptyErrorSummary(params.appId, params.clusterId, '无法解析应用详情返回数据', now())
    }
  }

  return { kind: 'ok', summary }
}

function emptyErrorSummary(
  appId: string,
  clusterId: number,
  error: string,
  fetchedAt: number
): AppComprehensiveSummary {
  return {
    appId,
    clusterId,
    apolloAppId: null,
    apolloUrl: null,
    logSystemUrl: null,
    apmUrl: null,
    containerMonitorUrl: null,
    grafanaContainerMonitorUrl: null,
    nginxAccessLogUrl: null,
    fetchedAt,
    fromCache: false,
    error
  }
}

export async function runCCloudConfigInit(params: {
  cliPath: string
  projectPath: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: ExecFileRunner
}): Promise<{ ok: boolean; authRequired?: boolean; message: string }> {
  const runner = params.execFileRunner ?? defaultExecFileRunner
  const res = await runner(params.cliPath, ['config', 'init'], {
    cwd: params.projectPath,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_INIT_TIMEOUT_MS,
    signal: params.signal,
    env: buildAugmentedEnv(params.cliPath)
  })

  if (res.aborted) {
    return { ok: false, message: '初始化已取消' }
  }

  const combined = `${res.stderr}\n${res.stdout}`
  if (res.exitCode !== 0 && isAuthRequiredError(combined)) {
    return {
      ok: false,
      authRequired: true,
      message: 'ccloud-cli 未登录，请先执行 ccloud-cli auth login'
    }
  }

  if (res.exitCode !== 0) {
    const msg = res.timedOut
      ? '初始化 .ccloud.yml 超时，请检查网络或在终端手动执行 ccloud-cli config init'
      : sanitizeCliErrorMessage(res.stderr, res.stdout, res.errorMessage ?? '初始化 .ccloud.yml 失败')
    return { ok: false, message: msg }
  }

  return { ok: true, message: '已初始化 .ccloud.yml' }
}

/**
 * Runs async tasks with a strict concurrency cap and AbortSignal support.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  workerFn: (item: T) => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))
  let nextIndex = 0

  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      if (signal?.aborted) return
      const idx = nextIndex++
      await workerFn(items[idx])
    }
  })

  await Promise.all(runners)
}

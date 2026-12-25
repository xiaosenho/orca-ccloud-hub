// Zero-spawn local Git metadata reader (.git/config + .git/HEAD, including worktrees)
// plus explicit on-demand non-blocking dirty/unpushed build hint check.
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { defaultExecFileRunner, type ExecFileRunner } from './ccloud-cli.ts'
import type { GitBuildHint, GitRemoteEntry, GitRepoInfo } from './protocol.ts'
import {
  buildSuggestedCcloudRemoteCommand,
  isStandardScpSshRemote,
  normalizeGitRemoteUrl
} from './url.ts'

/**
 * Parses `[remote "<name>"]` sections from a git config file string.
 */
export function parseGitConfigRemotes(content: string): GitRemoteEntry[] {
  const remotes: GitRemoteEntry[] = []
  const seen = new Map<string, string>()
  let currentRemote: string | null = null

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue

    if (line.startsWith('[')) {
      const remoteMatch = /^\[remote\s+"([^"]+)"\]/i.exec(line)
      currentRemote = remoteMatch ? remoteMatch[1] : null
      continue
    }

    if (currentRemote) {
      const kvMatch = /^url\s*=\s*(.+)$/i.exec(line)
      if (kvMatch) {
        let url = kvMatch[1].trim()
        if (
          (url.startsWith('"') && url.endsWith('"')) ||
          (url.startsWith("'") && url.endsWith("'"))
        ) {
          url = url.slice(1, -1).trim()
        }
        if (url && !seen.has(currentRemote)) {
          seen.set(currentRemote, url)
          remotes.push({ name: currentRemote, url })
        }
      }
    }
  }

  return remotes
}

/**
 * Parses `.git/HEAD` content into a branch name (or short commit hash when detached).
 */
export function parseGitHead(content: string): string | null {
  const trimmed = content.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('ref:')) {
    const ref = trimmed.slice(4).trim()
    if (ref.startsWith('refs/heads/')) {
      return ref.slice('refs/heads/'.length) || null
    }
    return ref || null
  }
  if (/^[0-9a-f]{7,64}$/i.test(trimmed)) {
    return trimmed.slice(0, 7)
  }
  return null
}

/**
 * Parses `git status --porcelain --branch` output into a non-blocking remote build warning.
 */
export function parseGitStatusPorcelain(stdout: string): GitBuildHint {
  const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0)
  let branch: string | null = null
  let aheadCount = 0
  let dirtyCount = 0

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const header = line.slice(3).trim()
      const aheadMatch = /ahead\s+(\d+)/i.exec(header)
      if (aheadMatch) {
        aheadCount = Number(aheadMatch[1]) || 0
      }
      const branchPart = header.split('...')[0]?.trim() || ''
      const noCommitsMatch = /^No commits yet on\s+(.+)$/i.exec(branchPart)
      if (noCommitsMatch) {
        branch = noCommitsMatch[1].trim() || null
      } else if (branchPart && !branchPart.startsWith('HEAD')) {
        branch = branchPart
      }
      continue
    }
    dirtyCount++
  }

  const parts: string[] = []
  if (dirtyCount > 0) {
    parts.push(`${dirtyCount} 处未提交改动`)
  }
  if (aheadCount > 0) {
    parts.push(`${aheadCount} 个未推送提交`)
  }

  return {
    branch,
    dirtyCount,
    aheadCount,
    warning:
      parts.length > 0
        ? `本地存在 ${parts.join('、')}，远端构建仅拉取 GitLab 远端分支代码`
        : null
  }
}

/**
 * Explicit on-demand local git status hint check (only called when user opens the build confirm UI).
 * Never hard-blocks; returns an empty warning if git is unavailable or times out.
 */
export async function checkLocalGitBuildHint(
  repoPath: string,
  options?: {
    execFileRunner?: ExecFileRunner
    signal?: AbortSignal
    timeoutMs?: number
  }
): Promise<GitBuildHint> {
  const runner = options?.execFileRunner ?? defaultExecFileRunner
  try {
    const res = await runner('git', ['status', '--porcelain', '--branch'], {
      cwd: repoPath,
      timeoutMs: options?.timeoutMs ?? 3_000,
      signal: options?.signal
    })
    if (res.exitCode !== 0 || res.aborted || res.timedOut) {
      return { branch: null, dirtyCount: 0, aheadCount: 0, warning: null }
    }
    return parseGitStatusPorcelain(res.stdout)
  } catch {
    return { branch: null, dirtyCount: 0, aheadCount: 0, warning: null }
  }
}

async function resolveGitDirs(
  repoPath: string
): Promise<{ gitDir: string; commonDir: string } | null> {
  const dotGitPath = path.join(repoPath, '.git')
  let st
  try {
    st = await stat(dotGitPath)
  } catch {
    return null
  }

  if (st.isDirectory()) {
    return { gitDir: dotGitPath, commonDir: dotGitPath }
  }

  if (st.isFile()) {
    // Git worktree: `.git` is a file containing `gitdir: <path>`
    try {
      const raw = await readFile(dotGitPath, 'utf8')
      const match = /^gitdir:\s*(.+)$/im.exec(raw)
      if (!match) return null
      const gitDir = path.resolve(repoPath, match[1].trim())
      let commonDir = gitDir
      try {
        const commonRaw = (await readFile(path.join(gitDir, 'commondir'), 'utf8')).trim()
        if (commonRaw) {
          commonDir = path.resolve(gitDir, commonRaw)
        }
      } catch {
        // Standalone gitdir without commondir file.
      }
      return { gitDir, commonDir }
    } catch {
      return null
    }
  }

  return null
}

/**
 * Reads local Git repository metadata (remotes, normalized GitLab URLs, branch,
 * SCP SSH remote check) purely via fs without spawning `git`.
 */
export async function readLocalGitInfo(
  repoPath: string,
  fallbackBranch?: string | null
): Promise<GitRepoInfo> {
  const repoName = path.basename(repoPath)
  const dirs = await resolveGitDirs(repoPath)

  let remotes: GitRemoteEntry[] = []
  let branch: string | null = fallbackBranch ?? null

  if (dirs) {
    try {
      const configText = await readFile(path.join(dirs.commonDir, 'config'), 'utf8')
      remotes = parseGitConfigRemotes(configText)
    } catch {
      // Missing or unreadable git config.
    }

    try {
      const headText = await readFile(path.join(dirs.gitDir, 'HEAD'), 'utf8')
      const parsedBranch = parseGitHead(headText)
      if (parsedBranch) branch = parsedBranch
    } catch {
      // Fall back to workspace branch if available.
    }
  }

  const ordered = [
    ...remotes.filter((r) => r.name === 'origin'),
    ...remotes.filter((r) => r.name === 'ccloud'),
    ...remotes.filter((r) => r.name !== 'origin' && r.name !== 'ccloud')
  ]

  let primaryRemote: GitRemoteEntry | null = null
  let normalized = null
  for (const remote of ordered) {
    const candidate = normalizeGitRemoteUrl(remote.url)
    if (candidate) {
      primaryRemote = remote
      normalized = candidate
      break
    }
  }

  const hasStandardScpSshRemote = remotes.some((r) => isStandardScpSshRemote(r.url))
  const suggestedSshRemoteCommand =
    !hasStandardScpSshRemote && normalized
      ? buildSuggestedCcloudRemoteCommand(normalized.host, normalized.repoPath)
      : null

  return {
    repoName,
    branch,
    primaryRemoteName: primaryRemote?.name ?? null,
    primaryRemoteUrl: primaryRemote?.url ?? null,
    webUrl: normalized?.webUrl ?? null,
    mergeRequestsUrl: normalized?.mergeRequestsUrl ?? null,
    pipelinesUrl: normalized?.pipelinesUrl ?? null,
    host: normalized?.host ?? null,
    repoPath: normalized?.repoPath ?? null,
    hasStandardScpSshRemote,
    suggestedSshRemoteCommand,
    remotes
  }
}

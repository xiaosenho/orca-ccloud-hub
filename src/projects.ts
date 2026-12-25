// Aggregates Orca's local project.list + workspace.list, deduplicates by projectId/realpath,
// enforces repo-name-only primary titles, and validates explicit paths via realpath allowlist.
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ProjectOption } from './protocol.ts'

export type RawProjectRow = {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
  hidden?: boolean
}

export type RawWorkspaceRow = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

export type ResolvedWorkspaceEntry = {
  id: string
  name: string
  projectId: string | null
  projectName: string | null
  realPath: string
  branch: string | null
}

export type LocalProjectCatalog = {
  projects: ProjectOption[]
  workspacesById: Map<string, ResolvedWorkspaceEntry>
  projectById: Map<string, ProjectOption>
  projectByRealPath: Map<string, ProjectOption>
  allowedRealPaths: Set<string>
}

function isLocalHost(hostId: string | null | undefined): boolean {
  return hostId === null || hostId === undefined || hostId === 'local'
}

export type RealpathFn = (p: string) => Promise<string>

async function safeRealpath(targetPath: string, realpathFn: RealpathFn): Promise<string | null> {
  if (!targetPath || !path.isAbsolute(targetPath)) return null
  try {
    return await realpathFn(targetPath)
  } catch {
    return null
  }
}

/**
 * Primary title rule: project.name -> workspace.project -> basename(realPath).
 * NEVER uses workspace.name or branch as the primary title.
 */
function pickRepoTitle(
  projectName: string | null | undefined,
  workspaceProject: string | null | undefined,
  canonicalPath: string
): string {
  const fromProject = projectName?.trim()
  if (fromProject) return fromProject
  const fromWorkspace = workspaceProject?.trim()
  if (fromWorkspace) return fromWorkspace
  return path.basename(canonicalPath) || canonicalPath
}

export async function buildLocalProjectCatalog(
  rawProjects: readonly RawProjectRow[],
  rawWorkspaces: readonly RawWorkspaceRow[],
  realpathFn: RealpathFn = realpath
): Promise<LocalProjectCatalog> {
  const projects: ProjectOption[] = []
  const workspacesById = new Map<string, ResolvedWorkspaceEntry>()
  const projectById = new Map<string, ProjectOption>()
  const projectByRealPath = new Map<string, ProjectOption>()
  const allowedRealPaths = new Set<string>()

  // 1. Ingest project.list first (authoritative project.name & projectId)
  for (const row of rawProjects) {
    if (!isLocalHost(row.hostId)) continue
    const rp = await safeRealpath(row.path, realpathFn)
    if (!rp) continue
    allowedRealPaths.add(rp)

    const existing = projectById.get(row.id) ?? projectByRealPath.get(rp)
    if (existing) {
      if (!existing.projectId && row.id) {
        existing.projectId = row.id
        projectById.set(row.id, existing)
      }
      if (row.name?.trim()) {
        existing.name = row.name.trim()
      }
      continue
    }

    const option: ProjectOption = {
      id: row.id || rp,
      name: pickRepoTitle(row.name, null, rp),
      path: rp,
      projectId: row.id || null,
      workspaceIds: [],
      branch: null
    }
    projects.push(option)
    if (row.id) projectById.set(row.id, option)
    projectByRealPath.set(rp, option)
  }

  // 2. Ingest workspace.list, linking to existing projects by projectId or realpath,
  //    or adding standalone local folder/worktree projects.
  for (const ws of rawWorkspaces) {
    if (!isLocalHost(ws.hostId)) continue
    const rp = await safeRealpath(ws.path, realpathFn)
    if (!rp) continue
    allowedRealPaths.add(rp)

    const wsEntry: ResolvedWorkspaceEntry = {
      id: ws.id,
      name: ws.name?.trim() || '',
      projectId: ws.projectId ?? null,
      projectName: ws.project?.trim() || null,
      realPath: rp,
      branch: ws.branch?.trim() || null
    }
    workspacesById.set(ws.id, wsEntry)

    const existing =
      (ws.projectId ? projectById.get(ws.projectId) : undefined) ?? projectByRealPath.get(rp)

    if (existing) {
      if (!existing.workspaceIds.includes(ws.id)) {
        existing.workspaceIds.push(ws.id)
      }
      if (!existing.branch && wsEntry.branch) {
        existing.branch = wsEntry.branch
      }
      projectByRealPath.set(rp, existing)
      continue
    }

    const option: ProjectOption = {
      id: ws.projectId || rp,
      name: pickRepoTitle(null, ws.project, rp),
      path: rp,
      projectId: ws.projectId ?? null,
      workspaceIds: [ws.id],
      branch: wsEntry.branch
    }
    projects.push(option)
    if (ws.projectId) projectById.set(ws.projectId, option)
    projectByRealPath.set(rp, option)
  }

  projects.sort((a, b) => a.name.localeCompare(b.name))

  return {
    projects,
    workspacesById,
    projectById,
    projectByRealPath,
    allowedRealPaths
  }
}

export async function fetchLocalProjectCatalog(
  orca: OrcaWorkerApi,
  realpathFn: RealpathFn = realpath
): Promise<{
  catalog: LocalProjectCatalog
  focusedWorkspaceId: string | null
  focusedBranch: string | null
  focusedDisplayName: string | null
}> {
  const [projectsRes, workspacesRes, contextRes] = await Promise.all([
    orca.host.has('project.list')
      ? orca.host.call('project.list').catch(() => ({ projects: [], truncated: false }))
      : Promise.resolve({ projects: [], truncated: false }),
    orca.host.has('workspace.list')
      ? orca.host.call('workspace.list').catch(() => ({ workspaces: [], truncated: false }))
      : Promise.resolve({ workspaces: [], truncated: false }),
    orca.host.has('workspace.readContext')
      ? orca.host.call('workspace.readContext').catch(() => null)
      : Promise.resolve(null)
  ])

  const catalog = await buildLocalProjectCatalog(
    projectsRes.projects,
    workspacesRes.workspaces,
    realpathFn
  )

  return {
    catalog,
    focusedWorkspaceId: contextRes?.workspaceId ?? null,
    focusedBranch: contextRes?.branch?.trim() || null,
    focusedDisplayName: contextRes?.displayName?.trim() || null
  }
}

export class PathAccessError extends Error {
  readonly code = 'not_permitted'
  constructor(message: string) {
    super(message)
    this.name = 'PathAccessError'
  }
}

/**
 * Validates that an explicit projectPath resolves via `realpath` to a path inside
 * Orca's local project/workspace catalog. Rejects traversal or unknown paths.
 */
export async function validateAllowedProjectPath(
  requestedPath: string,
  catalog: LocalProjectCatalog,
  realpathFn: RealpathFn = realpath
): Promise<string> {
  if (!requestedPath || typeof requestedPath !== 'string' || !path.isAbsolute(requestedPath)) {
    throw new PathAccessError('无效的项目路径')
  }
  const canonical = await safeRealpath(requestedPath, realpathFn)
  if (!canonical || !catalog.allowedRealPaths.has(canonical)) {
    throw new PathAccessError('拒绝访问：目标路径不在当前 Orca 本地项目或工作区列表中')
  }
  return canonical
}

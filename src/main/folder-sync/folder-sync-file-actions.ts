import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, basename } from 'node:path'
import { renameFileWithWindowsRetryAsync } from '../../shared/file-write/windows-retry-file-operations'
import {
  folderSyncConflictPath,
  folderSyncTempName
} from '../../shared/folder-sync/folder-sync-path-rules'
import {
  judgeFolderSyncContent,
  type FolderSyncAction,
  type FolderSyncBaseEntry,
  type FolderSyncFileMeta
} from '../../shared/folder-sync/folder-sync-plan'
import {
  localSyncPath,
  pruneEmptyLocalParents,
  sha256OfLocalFile,
  statLocalSyncFile
} from './local-sync-folder'
import type { RemoteSyncFolder } from './remote-sync-folder'

export type FolderSyncActionContext = {
  root: string
  remote: Pick<RemoteSyncFolder, 'stat' | 'download' | 'upload' | 'delete'>
  /** The agreed state; each settled action updates it. */
  base: Map<string, FolderSyncBaseEntry>
  /** What the plan saw; an action that finds either side moved since leaves the path for later. */
  localSeen: ReadonlyMap<string, FolderSyncFileMeta>
  remoteSeen: ReadonlyMap<string, FolderSyncFileMeta>
  signal: AbortSignal
  trash: (filePath: string) => Promise<void>
  now: () => Date
  onConflict: () => void
}

/** `retry`: a side moved while the action ran; nothing was lost and the next pass decides again. */
export type FolderSyncActionOutcome = 'done' | 'retry'

function sameMeta(a: FolderSyncFileMeta | undefined, b: FolderSyncFileMeta | undefined): boolean {
  return a === b || (!!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs)
}

async function tempBeside(filePath: string): Promise<string> {
  await mkdir(dirname(filePath), { recursive: true })
  return join(dirname(filePath), folderSyncTempName(basename(filePath), randomUUID()))
}

/** Hashes a local file, or null when it changed while being read. */
async function stableLocalSha256(
  context: FolderSyncActionContext,
  path: string
): Promise<{ sha256: string; meta: FolderSyncFileMeta } | null> {
  const before = await statLocalSyncFile(context.root, path)
  if (!before) {
    return null
  }
  const sha256 = await sha256OfLocalFile(localSyncPath(context.root, path))
  return sameMeta(before, await statLocalSyncFile(context.root, path))
    ? { sha256, meta: before }
    : null
}

/** Downloads the remote file beside its local name, or null when it changed while being read. */
async function stableRemoteCopy(
  context: FolderSyncActionContext,
  path: string
): Promise<{ sha256: string; meta: FolderSyncFileMeta; tempPath: string } | null> {
  const before = await context.remote.stat(path, context.signal)
  if (!before) {
    return null
  }
  const tempPath = await tempBeside(localSyncPath(context.root, path))
  try {
    const { sha256 } = await context.remote.download(path, tempPath, context.signal)
    if (sameMeta(before, await context.remote.stat(path, context.signal))) {
      return { sha256, meta: before, tempPath }
    }
  } catch (error) {
    await rm(tempPath, { force: true })
    throw error
  }
  await rm(tempPath, { force: true })
  return null
}

async function upload(
  context: FolderSyncActionContext,
  path: string,
  expectedRemoteSha256: string | null
): Promise<FolderSyncActionOutcome> {
  const local = await statLocalSyncFile(context.root, path)
  if (!local) {
    return 'retry'
  }
  const sent = await context.remote.upload(
    path,
    localSyncPath(context.root, path),
    expectedRemoteSha256,
    context.signal
  )
  if (sent === null) {
    return 'retry'
  }
  const remote = await context.remote.stat(path, context.signal)
  if (!remote) {
    context.base.delete(path)
    return 'retry'
  }
  // `local` is the metadata from before the read: an edit during the upload shows as moved next pass.
  context.base.set(path, { sha256: sent, local, remote })
  return 'done'
}

/** Puts a verified remote copy in place, provided the local file is still what the plan saw. */
async function adopt(
  context: FolderSyncActionContext,
  path: string,
  copy: { sha256: string; meta: FolderSyncFileMeta; tempPath: string }
): Promise<FolderSyncActionOutcome> {
  const target = localSyncPath(context.root, path)
  if (!sameMeta(context.localSeen.get(path), await statLocalSyncFile(context.root, path))) {
    await rm(copy.tempPath, { force: true })
    return 'retry'
  }
  await renameFileWithWindowsRetryAsync(copy.tempPath, target)
  const local = await statLocalSyncFile(context.root, path)
  if (!local) {
    return 'retry'
  }
  context.base.set(path, { sha256: copy.sha256, local, remote: copy.meta })
  return 'done'
}

async function download(
  context: FolderSyncActionContext,
  path: string,
  baseSha256: string | null
): Promise<FolderSyncActionOutcome> {
  const copy = await stableRemoteCopy(context, path)
  if (!copy) {
    return 'retry'
  }
  const base = context.base.get(path)
  if (
    base &&
    baseSha256 === copy.sha256 &&
    sameMeta(base.local, await statLocalSyncFile(context.root, path))
  ) {
    // Only the remote's timestamp moved.
    await rm(copy.tempPath, { force: true })
    context.base.set(path, { ...base, remote: copy.meta })
    return 'done'
  }
  return adopt(context, path, copy)
}

async function compare(
  context: FolderSyncActionContext,
  path: string,
  baseSha256: string | null
): Promise<FolderSyncActionOutcome> {
  const local = await stableLocalSha256(context, path)
  if (!local) {
    return 'retry'
  }
  const copy = await stableRemoteCopy(context, path)
  if (!copy) {
    return 'retry'
  }
  const verdict = judgeFolderSyncContent(baseSha256, local.sha256, copy.sha256)
  if (verdict === 'download') {
    return adopt(context, path, copy)
  }
  if (verdict === 'agree') {
    await rm(copy.tempPath, { force: true })
    context.base.set(path, { sha256: local.sha256, local: local.meta, remote: copy.meta })
    return 'done'
  }
  if (verdict === 'conflict') {
    // The remote's bytes stay as a copy beside the file; the local bytes then win the name.
    const conflictPath = localSyncPath(context.root, folderSyncConflictPath(path, context.now()))
    await renameFileWithWindowsRetryAsync(copy.tempPath, conflictPath)
    context.onConflict()
  } else {
    await rm(copy.tempPath, { force: true })
  }
  return upload(context, path, copy.sha256)
}

async function deleteRemote(
  context: FolderSyncActionContext,
  path: string
): Promise<FolderSyncActionOutcome> {
  const base = context.base.get(path)
  const [local, remote] = await Promise.all([
    statLocalSyncFile(context.root, path),
    context.remote.stat(path, context.signal)
  ])
  // Removed only while the remote still holds exactly what was synced and the local file is still gone.
  if (local || !base || (remote && !sameMeta(remote, base.remote))) {
    return 'retry'
  }
  if (remote) {
    await context.remote.delete(path, context.signal)
  }
  context.base.delete(path)
  return 'done'
}

async function trashLocal(
  context: FolderSyncActionContext,
  path: string
): Promise<FolderSyncActionOutcome> {
  const base = context.base.get(path)
  const [local, remote] = await Promise.all([
    statLocalSyncFile(context.root, path),
    context.remote.stat(path, context.signal)
  ])
  if (remote || !base || (local && !sameMeta(local, base.local))) {
    return 'retry'
  }
  if (local) {
    await context.trash(localSyncPath(context.root, path))
    await pruneEmptyLocalParents(context.root, path)
  }
  context.base.delete(path)
  return 'done'
}

export async function applyFolderSyncAction(
  context: FolderSyncActionContext,
  action: FolderSyncAction
): Promise<FolderSyncActionOutcome> {
  context.signal.throwIfAborted()
  switch (action.kind) {
    case 'upload': {
      const base = context.base.get(action.path)
      const local = action.baseSha256 ? await stableLocalSha256(context, action.path) : null
      if (
        base &&
        local &&
        local.sha256 === action.baseSha256 &&
        context.remoteSeen.has(action.path)
      ) {
        // Only the local timestamp moved.
        context.base.set(action.path, { ...base, local: local.meta })
        return 'done'
      }
      return upload(context, action.path, action.baseSha256)
    }
    case 'download':
      return download(context, action.path, action.baseSha256)
    case 'compare':
      return compare(context, action.path, action.baseSha256)
    case 'delete-remote':
      return deleteRemote(context, action.path)
    case 'trash-local':
      return trashLocal(context, action.path)
    case 'forget':
      context.base.delete(action.path)
      return 'done'
  }
}

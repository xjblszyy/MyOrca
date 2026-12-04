import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, rmdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { FolderSyncFileMeta } from '../../shared/folder-sync/folder-sync-plan'
import {
  isFolderSyncIgnoredDirectory,
  isFolderSyncIgnoredFile
} from '../../shared/folder-sync/folder-sync-path-rules'

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  )
}

export function localSyncPath(root: string, relativePath: string): string {
  return join(root, ...relativePath.split('/'))
}

/** A regular file's metadata; a missing path, folder or link reads as no file. */
export async function statLocalSyncFile(
  root: string,
  relativePath: string
): Promise<FolderSyncFileMeta | undefined> {
  try {
    const stats = await lstat(localSyncPath(root, relativePath))
    return stats.isFile() ? { size: stats.size, mtimeMs: stats.mtimeMs } : undefined
  } catch (error) {
    if (isMissing(error)) {
      return undefined
    }
    throw error
  }
}

/**
 * Every synced regular file under `root`. Throws instead of returning a partial listing: a
 * folder that cannot be read must not look like one whose files were deleted.
 */
export async function scanLocalSyncFolder(
  root: string,
  ignoredNames: readonly string[],
  signal: AbortSignal,
  startDirectory = ''
): Promise<Map<string, FolderSyncFileMeta>> {
  if (!(await lstat(root)).isDirectory()) {
    throw new Error(`${root} is not a folder.`)
  }
  const files = new Map<string, FolderSyncFileMeta>()
  const pending = [startDirectory]
  while (pending.length > 0) {
    signal.throwIfAborted()
    const directory = pending.pop()
    if (directory === undefined) {
      break
    }
    const entries = await readdir(localSyncPath(root, directory), { withFileTypes: true })
    for (const entry of entries) {
      const relativePath = directory ? `${directory}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!isFolderSyncIgnoredDirectory(entry.name, ignoredNames)) {
          pending.push(relativePath)
        }
      } else if (entry.isFile() && !isFolderSyncIgnoredFile(entry.name, ignoredNames)) {
        const meta = await statLocalSyncFile(root, relativePath)
        if (meta) {
          files.set(relativePath, meta)
        }
      }
    }
  }
  return files
}

export async function sha256OfLocalFile(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

/** Removes the folders a removed file left empty, never the root. A folder still in use stays. */
export async function pruneEmptyLocalParents(root: string, relativePath: string): Promise<void> {
  let directory = dirname(localSyncPath(root, relativePath))
  while (directory.length > root.length && directory.startsWith(root)) {
    try {
      await rmdir(directory)
    } catch {
      return
    }
    directory = dirname(directory)
  }
}

import type { FsChangeEvent } from '../../shared/file-watch/filesystem-change-event'
import {
  folderSyncRelativePath,
  isFolderSyncPathIncluded
} from '../../shared/folder-sync/folder-sync-path-rules'
import type { FolderSyncFileMeta } from '../../shared/folder-sync/folder-sync-plan'
import { scanLocalSyncFolder, statLocalSyncFile } from './local-sync-folder'
import type { RemoteSyncFolder } from './remote-sync-folder'

export type FolderSyncObservation = {
  local: Map<string, FolderSyncFileMeta>
  remote: Map<string, FolderSyncFileMeta>
  /** The paths the observation covers; undefined when it covers everything. */
  scope: Set<string> | undefined
}

/** What the watchers reported since the last pass, and how to turn it into an observation. */
export class FolderSyncPendingChanges {
  private readonly paths = new Set<string>()
  private readonly localSubtrees = new Set<string>()
  private readonly remoteSubtrees = new Set<string>()
  /** Set whenever what changed is unknown: at start, after a gap, after a watcher overflow. */
  needsFullScan = true

  hasWork(): boolean {
    return (
      this.needsFullScan || this.paths.size + this.localSubtrees.size + this.remoteSubtrees.size > 0
    )
  }

  addPath(relativePath: string): void {
    this.paths.add(relativePath)
  }

  note(
    side: 'local' | 'remote',
    root: string,
    events: readonly FsChangeEvent[],
    ignoredNames: readonly string[],
    knownPaths: Iterable<string>
  ): void {
    const known = [...knownPaths]
    for (const event of events) {
      if (event.kind === 'overflow') {
        this.needsFullScan = true
        continue
      }
      for (const absolutePath of [event.absolutePath, event.oldAbsolutePath]) {
        if (!absolutePath || absolutePath === root) {
          continue
        }
        const relativePath = folderSyncRelativePath(root, absolutePath)
        if (relativePath === null) {
          // A path outside the known root (a linked root, say) cannot be mapped: look at everything.
          this.needsFullScan = true
          continue
        }
        // As a folder: is anything under it synced at all?
        if (!isFolderSyncPathIncluded(`${relativePath}/x`, ignoredNames)) {
          continue
        }
        if (event.isDirectory === true && event.kind !== 'delete') {
          ;(side === 'local' ? this.localSubtrees : this.remoteSubtrees).add(relativePath)
        }
        if (isFolderSyncPathIncluded(relativePath, ignoredNames)) {
          this.paths.add(relativePath)
        }
        // A removed or renamed folder reports itself, not the files it held.
        for (const path of known) {
          if (path.startsWith(`${relativePath}/`)) {
            this.paths.add(path)
          }
        }
      }
    }
  }

  /** What both sides hold now: everything on a full pass, else only the paths that changed. */
  async observe(
    localPath: string,
    remote: RemoteSyncFolder,
    ignoredNames: readonly string[],
    signal: AbortSignal,
    onFullScan: () => void
  ): Promise<FolderSyncObservation> {
    if (this.needsFullScan) {
      this.needsFullScan = false
      this.paths.clear()
      this.localSubtrees.clear()
      this.remoteSubtrees.clear()
      onFullScan()
      const [local, remoteFiles] = await Promise.all([
        scanLocalSyncFolder(localPath, ignoredNames, signal),
        remote.scan(ignoredNames, signal)
      ])
      return { local, remote: remoteFiles, scope: undefined }
    }
    const scope = new Set(this.paths)
    this.paths.clear()
    const nothing = (): Map<string, FolderSyncFileMeta> => new Map()
    for (const subtree of this.localSubtrees) {
      // A folder that vanished again holds nothing to add.
      const found = await scanLocalSyncFolder(localPath, ignoredNames, signal, subtree).catch(
        nothing
      )
      found.forEach((_meta, path) => scope.add(path))
    }
    this.localSubtrees.clear()
    for (const subtree of this.remoteSubtrees) {
      const found = await remote.scan(ignoredNames, signal, subtree).catch(nothing)
      found.forEach((_meta, path) => scope.add(path))
    }
    this.remoteSubtrees.clear()
    const local = new Map<string, FolderSyncFileMeta>()
    const remoteFiles = new Map<string, FolderSyncFileMeta>()
    for (const path of scope) {
      const [localMeta, remoteMeta] = await Promise.all([
        statLocalSyncFile(localPath, path),
        remote.stat(path, signal)
      ])
      if (localMeta) {
        local.set(path, localMeta)
      }
      if (remoteMeta) {
        remoteFiles.set(path, remoteMeta)
      }
    }
    return { local, remote: remoteFiles, scope }
  }
}

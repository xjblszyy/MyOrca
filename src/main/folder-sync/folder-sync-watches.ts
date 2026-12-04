import type { FsChangeEvent } from '../../shared/file-watch/filesystem-change-event'
import { getRuntimeEnvironmentRegistryRoot } from '../ipc/runtime-environments/catalog/runtime-environment-registry-root'
import { subscribeRuntimeEnvironment } from '../ipc/runtime-environments/requests/runtime-environment-subscription-routing'
import { watchFileExplorerInWatcherProcess } from '../runtime/files/watch/file-watcher-host'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isChangeEvent(value: unknown): value is FsChangeEvent {
  return isRecord(value) && typeof value.kind === 'string' && typeof value.absolutePath === 'string'
}

export type FolderSyncWatchListener = {
  onLocal: (events: FsChangeEvent[]) => void
  onRemote: (events: FsChangeEvent[]) => void
  /** Events may have been missed: only a full look can tell what changed. */
  onGap: () => void
  /** The paired Orca's stream ended on its own. */
  onRemoteClosed: () => void
}

/** Watches both halves of a pair; the returned function closes both. */
export async function openFolderSyncWatches(
  environmentId: string,
  localPath: string,
  remoteWorktree: string,
  listener: FolderSyncWatchListener,
  signal: AbortSignal
): Promise<() => void> {
  const closeLocal = await watchFileExplorerInWatcherProcess(
    localPath,
    listener.onLocal,
    listener.onGap,
    signal
  )
  let closed = false
  let readyCount = 0
  try {
    const subscription = await subscribeRuntimeEnvironment(
      getRuntimeEnvironmentRegistryRoot(),
      environmentId,
      'files.watch',
      { worktree: remoteWorktree, batchCadence: 'interval' },
      15_000,
      {
        onEvent: (payload) => {
          if (payload.type !== 'response' || !payload.response.ok) {
            return
          }
          const result: unknown = payload.response.result
          if (!isRecord(result)) {
            return
          }
          if (result.type === 'changed' && Array.isArray(result.events)) {
            listener.onRemote(result.events.filter(isChangeEvent))
          } else if (result.type === 'ready') {
            // A second `ready` means the stream was replayed after a reconnect.
            readyCount += 1
            if (readyCount > 1) {
              listener.onGap()
            }
          } else if (result.type !== 'starting') {
            listener.onGap()
          }
        },
        onClose: () => {
          if (!closed) {
            listener.onRemoteClosed()
          }
        }
      },
      () => !closed,
      signal
    )
    return () => {
      closed = true
      subscription.close()
      void closeLocal()
    }
  } catch (error) {
    await closeLocal()
    throw error
  }
}

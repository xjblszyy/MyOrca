import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

/** One local folder kept in step with a folder project on a paired Orca. */
export const FolderSyncPairSchema = lazyZodSchema(() =>
  z.object({
    id: z.string().min(1),
    environmentId: z.string().min(1),
    localPath: z.string().min(1),
    /** Absolute path of the folder project on the paired Orca. */
    remotePath: z.string().min(1),
    /** Extra file or folder names left out, on top of the built-in ones. */
    ignoredNames: z.array(z.string().min(1)).max(200),
    paused: z.boolean(),
    createdAt: z.number().finite()
  })
)

export type FolderSyncPair = z.infer<typeof FolderSyncPairSchema>

export type FolderSyncPhase =
  /** The paired Orca is not connected; nothing moves until it is. */
  | 'offline'
  | 'paused'
  | 'scanning'
  | 'syncing'
  | 'idle'
  /** A pass wants to remove more files than is plausible; it waits for the user. */
  | 'awaiting-deletion-approval'
  | 'error'

export type FolderSyncStatus = {
  pairId: string
  phase: FolderSyncPhase
  trackedFiles: number
  /** Files still to move in the running pass. */
  pendingFiles: number
  lastSyncedAt: number | null
  /** Conflict copies written since the pair was started. */
  conflicts: number
  /** Removals the waiting pass holds. */
  pendingDeletions: number
  error: string | null
}

export type FolderSyncPairView = FolderSyncPair & { status: FolderSyncStatus }

export type FolderSyncCreateRequest = {
  environmentId: string
  localPath: string
  /** Name of the folder project to create on the paired Orca. */
  remoteName: string
  /** Absolute folder on the paired Orca to create it in; absent uses that Orca's default. */
  remoteParentPath?: string
}

export const FOLDER_SYNC_STATUS_CHANNEL = 'folderSync:statusChanged'

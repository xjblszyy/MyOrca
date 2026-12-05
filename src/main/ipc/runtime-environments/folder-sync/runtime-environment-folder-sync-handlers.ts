import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { join } from 'node:path'
import { z } from 'zod'
import {
  FOLDER_SYNC_STATUS_CHANNEL,
  type FolderSyncStatus
} from '../../../../shared/folder-sync/folder-sync-pair'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { FolderSyncService } from '../../../folder-sync/folder-sync-service'
import { onRuntimeEnvironmentRemoved } from '../catalog/runtime-environment-removal-hooks'
import { onRuntimeEnvironmentTransportGenerationRetired } from '../connections/runtime-environment-transport-generation'
import { onRuntimeEnvironmentStatusPublished } from '../status/runtime-environment-status-owner'
import { trackRuntimeEnvironmentVerifiedTransitions } from '../status/runtime-environment-verified-transitions'

const PairId = lazyZodSchema(() => z.object({ pairId: z.string().min(1).max(64) }))
const Create = lazyZodSchema(() =>
  z.object({
    environmentId: z.string().trim().min(1).max(256),
    localPath: z.string().min(1).max(4096),
    remoteName: z.string().trim().min(1).max(128),
    remoteParentPath: z.string().trim().max(4096).optional()
  })
)

const CHANNELS = [
  'folderSync:list',
  'folderSync:create',
  'folderSync:defaultRemoteParent',
  'folderSync:setPaused',
  'folderSync:remove',
  'folderSync:approveDeletions',
  'folderSync:syncNow'
] as const

function publishStatus(status: FolderSyncStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) {
      continue
    }
    try {
      window.webContents.send(FOLDER_SYNC_STATUS_CHANNEL, status)
    } catch {
      // A renderer can disappear between isDestroyed() and send().
    }
  }
}

let service: FolderSyncService | null = null

/** Folder sync runs from this desktop only: the paired Orca serves it with its ordinary file RPCs. */
export function registerRuntimeEnvironmentFolderSyncHandlers(): void {
  if (!service) {
    const created = new FolderSyncService({
      directory: join(app.getPath('userData'), 'folder-sync'),
      trash: (filePath) => shell.trashItem(filePath),
      publish: publishStatus
    })
    service = created
    onRuntimeEnvironmentTransportGenerationRetired((environmentId) =>
      created.environmentDisconnected(environmentId)
    )
    onRuntimeEnvironmentStatusPublished(
      trackRuntimeEnvironmentVerifiedTransitions((environmentId) =>
        created.environmentConnected(environmentId)
      )
    )
    onRuntimeEnvironmentRemoved((environmentId) => void created.environmentRemoved(environmentId))
    void created.load()
  }
  const sync = service
  for (const channel of CHANNELS) {
    ipcMain.removeHandler(channel)
  }
  ipcMain.handle('folderSync:list', () => sync.list())
  ipcMain.handle('folderSync:create', (_event, input: unknown) => sync.create(Create.parse(input)))
  ipcMain.handle('folderSync:defaultRemoteParent', (_event, input: unknown) =>
    sync.defaultRemoteParent(
      z.object({ environmentId: z.string().trim().min(1).max(256) }).parse(input).environmentId
    )
  )
  ipcMain.handle('folderSync:setPaused', (_event, input: unknown) => {
    const args = PairId.extend({ paused: z.boolean() }).parse(input)
    return sync.setPaused(args.pairId, args.paused)
  })
  ipcMain.handle('folderSync:remove', (_event, input: unknown) =>
    sync.remove(PairId.parse(input).pairId)
  )
  ipcMain.handle('folderSync:approveDeletions', (_event, input: unknown) =>
    sync.approveDeletions(PairId.parse(input).pairId)
  )
  ipcMain.handle('folderSync:syncNow', (_event, input: unknown) =>
    sync.syncNow(PairId.parse(input).pairId)
  )
}

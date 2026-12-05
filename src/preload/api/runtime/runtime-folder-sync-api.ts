/** Folders on this computer kept in step with a paired Orca; desktop-only, so web clients leave it undefined. */
import { ipcRenderer } from 'electron'
import {
  FOLDER_SYNC_STATUS_CHANNEL,
  type FolderSyncCreateRequest,
  type FolderSyncPairView,
  type FolderSyncStatus
} from '../../../shared/folder-sync/folder-sync-pair'

export type RuntimeFolderSyncPreloadApi = {
  list: () => Promise<FolderSyncPairView[]>
  /** Creates a folder project on the paired Orca and starts syncing the local folder into it. */
  create: (args: FolderSyncCreateRequest) => Promise<FolderSyncPairView>
  /** The folder on the paired Orca a new project lands in unless another is named. */
  defaultRemoteParent: (args: { environmentId: string }) => Promise<string>
  setPaused: (args: { pairId: string; paused: boolean }) => Promise<void>
  /** Stops syncing; files on both sides stay. */
  remove: (args: { pairId: string }) => Promise<void>
  approveDeletions: (args: { pairId: string }) => Promise<void>
  syncNow: (args: { pairId: string }) => Promise<void>
  onStatusChanged: (callback: (status: FolderSyncStatus) => void) => () => void
}

export const runtimeFolderSyncApi: RuntimeFolderSyncPreloadApi = {
  list: () => ipcRenderer.invoke('folderSync:list'),
  create: (args) => ipcRenderer.invoke('folderSync:create', args),
  defaultRemoteParent: (args) => ipcRenderer.invoke('folderSync:defaultRemoteParent', args),
  setPaused: (args) => ipcRenderer.invoke('folderSync:setPaused', args),
  remove: (args) => ipcRenderer.invoke('folderSync:remove', args),
  approveDeletions: (args) => ipcRenderer.invoke('folderSync:approveDeletions', args),
  syncNow: (args) => ipcRenderer.invoke('folderSync:syncNow', args),
  onStatusChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, status: FolderSyncStatus): void =>
      callback(status)
    ipcRenderer.on(FOLDER_SYNC_STATUS_CHANNEL, listener)
    return () => ipcRenderer.removeListener(FOLDER_SYNC_STATUS_CHANNEL, listener)
  }
}

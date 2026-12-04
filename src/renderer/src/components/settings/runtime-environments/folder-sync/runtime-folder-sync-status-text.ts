import type { useTranslate } from '@/i18n/use-translate'
import type { FolderSyncStatus } from '../../../../../../shared/folder-sync/folder-sync-pair'

/** One line saying what a synced folder is doing now. */
export function runtimeFolderSyncStatusText(
  status: FolderSyncStatus,
  t: ReturnType<typeof useTranslate>
): string {
  switch (status.phase) {
    case 'paused':
      return t('auto.components.settings.folderSync.paused', 'Paused')
    case 'offline':
      return status.error
        ? t(
            'auto.components.settings.folderSync.waitingWithReason',
            'Waiting to sync: {{reason}}',
            {
              reason: status.error
            }
          )
        : t('auto.components.settings.folderSync.waiting', 'Waiting for the server')
    case 'scanning':
      return t('auto.components.settings.folderSync.scanning', 'Comparing both folders…')
    case 'syncing':
      return t('auto.components.settings.folderSync.syncing', 'Syncing {{count}} files…', {
        count: status.pendingFiles,
        defaultValue_one: 'Syncing {{count}} file…'
      })
    case 'awaiting-deletion-approval':
      return t(
        'auto.components.settings.folderSync.deletionsHeld',
        '{{count}} deletions are waiting for you',
        {
          count: status.pendingDeletions,
          defaultValue_one: '{{count}} deletion is waiting for you'
        }
      )
    case 'error':
      return t(
        'auto.components.settings.folderSync.someFailed',
        'Some files did not sync: {{reason}}',
        {
          reason: status.error ?? ''
        }
      )
    case 'idle':
      return t('auto.components.settings.folderSync.upToDate', 'Up to date · {{count}} files', {
        count: status.trackedFiles,
        defaultValue_one: 'Up to date · {{count}} file'
      })
  }
}

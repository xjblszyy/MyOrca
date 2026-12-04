import { FolderSync, MoreHorizontal } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { FolderSyncPairView } from '../../../../../../shared/folder-sync/folder-sync-pair'
import { Button } from '../../../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '../../../ui/dropdown-menu'
import { runtimeFolderSyncStatusText } from './runtime-folder-sync-status-text'

export type RuntimeFolderSyncListProps = {
  pairs: readonly FolderSyncPairView[]
  /** Server names by environment id; a pair whose server is gone shows its id. */
  serverNames: ReadonlyMap<string, string>
  canAdd: boolean
  onAdd: () => void
  onSetPaused: (pairId: string, paused: boolean) => void
  onSyncNow: (pairId: string) => void
  onApproveDeletions: (pairId: string) => void
  onRemove: (pairId: string) => void
}

/** Folders on this computer that a server holds a synced copy of. */
export function RuntimeFolderSyncList(props: RuntimeFolderSyncListProps): React.JSX.Element {
  const t = useTranslate()
  return (
    <div data-settings-section="folder-sync" className="scroll-mt-8 space-y-2">
      <div className="flex items-center justify-between gap-2 px-4">
        <h3 className="text-xs font-medium text-muted-foreground">
          {t('auto.components.settings.folderSync.title', 'Synced folders')}
        </h3>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={!props.canAdd}
          onClick={props.onAdd}
        >
          {t('auto.components.settings.folderSync.add', 'Sync a Folder…')}
        </Button>
      </div>
      {props.pairs.length === 0 ? (
        <p className="rounded-lg border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
          {props.canAdd
            ? t(
                'auto.components.settings.folderSync.empty',
                'Keep a folder on this computer in step with a copy on a server, so agents there can work on it.'
              )
            : t(
                'auto.components.settings.folderSync.emptyNoServer',
                'Add a server first; a folder here can then be synced to it.'
              )}
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {props.pairs.map((pair) => (
            <li key={pair.id} className="flex min-h-12 items-center gap-2 px-4 py-2">
              <FolderSync aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium" title={pair.localPath}>
                  {pair.localPath}
                </div>
                <div className="truncate text-xs text-muted-foreground" title={pair.remotePath}>
                  {t('auto.components.settings.folderSync.target', '{{server}} · {{path}}', {
                    server: props.serverNames.get(pair.environmentId) ?? pair.environmentId,
                    path: pair.remotePath
                  })}
                </div>
                <div
                  role="status"
                  className={`truncate text-xs ${pair.status.phase === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}
                >
                  {runtimeFolderSyncStatusText(pair.status, t)}
                  {pair.status.conflicts > 0
                    ? ` · ${t(
                        'auto.components.settings.folderSync.conflicts',
                        '{{count}} conflict copies',
                        {
                          count: pair.status.conflicts,
                          defaultValue_one: '{{count}} conflict copy'
                        }
                      )}`
                    : ''}
                </div>
              </div>
              {pair.status.phase === 'awaiting-deletion-approval' ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="shrink-0"
                  onClick={() => props.onApproveDeletions(pair.id)}
                >
                  {t(
                    'auto.components.settings.folderSync.applyDeletions',
                    'Delete {{count}} Files',
                    {
                      count: pair.status.pendingDeletions,
                      defaultValue_one: 'Delete {{count}} File'
                    }
                  )}
                </Button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="shrink-0"
                    aria-label={t('auto.components.settings.folderSync.more', 'More actions')}
                  >
                    <MoreHorizontal aria-hidden className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    disabled={pair.paused}
                    onSelect={() => props.onSyncNow(pair.id)}
                  >
                    {t('auto.components.settings.folderSync.syncNow', 'Sync Now')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => props.onSetPaused(pair.id, !pair.paused)}>
                    {pair.paused
                      ? t('auto.components.settings.folderSync.resume', 'Resume')
                      : t('auto.components.settings.folderSync.pause', 'Pause')}
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onSelect={() => props.onRemove(pair.id)}>
                    {t('auto.components.settings.folderSync.stop', 'Stop Syncing')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

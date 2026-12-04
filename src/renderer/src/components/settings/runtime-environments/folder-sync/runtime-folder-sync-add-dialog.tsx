import { useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../../../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../../../ui/dialog'
import { Input } from '../../../ui/input'
import { Label } from '../../../ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../ui/select'

export type RuntimeFolderSyncAddDialogProps = {
  open: boolean
  servers: readonly { id: string; name: string }[]
  busy: boolean
  error: string | null
  onPickFolder: () => Promise<string | null>
  onClose: () => void
  onSubmit: (request: { environmentId: string; localPath: string; remoteName: string }) => void
}

function folderName(folderPath: string): string {
  return folderPath.split(/[\\/]/).findLast((segment) => segment.length > 0) ?? ''
}

export function RuntimeFolderSyncAddDialog(
  props: RuntimeFolderSyncAddDialogProps
): React.JSX.Element {
  const t = useTranslate()
  const [environmentId, setEnvironmentId] = useState(props.servers[0]?.id ?? '')
  const [localPath, setLocalPath] = useState('')
  const [remoteName, setRemoteName] = useState('')
  const ready = environmentId !== '' && localPath !== '' && remoteName.trim() !== ''

  return (
    <Dialog open={props.open} onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t('auto.components.settings.folderSync.addTitle', 'Sync a folder')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'auto.components.settings.folderSync.addDescription',
              'Orca creates a folder project on the server and keeps it in step with this folder. Git data, dependencies and build output stay out.'
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="folder-sync-local">
              {t('auto.components.settings.folderSync.localFolder', 'Folder on this computer')}
            </Label>
            <div className="flex gap-2">
              <Input id="folder-sync-local" readOnly value={localPath} className="min-w-0 flex-1" />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  void props.onPickFolder().then((picked) => {
                    if (picked) {
                      setLocalPath(picked)
                      setRemoteName((current) => current || folderName(picked))
                    }
                  })
                }
              >
                {t('auto.components.settings.folderSync.choose', 'Choose…')}
              </Button>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="folder-sync-server">
              {t('auto.components.settings.folderSync.server', 'Server')}
            </Label>
            <Select value={environmentId} onValueChange={setEnvironmentId}>
              <SelectTrigger id="folder-sync-server" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {props.servers.map((server) => (
                  <SelectItem key={server.id} value={server.id}>
                    {server.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="folder-sync-remote-name">
              {t('auto.components.settings.folderSync.remoteName', 'Project name on the server')}
            </Label>
            <Input
              id="folder-sync-remote-name"
              value={remoteName}
              onChange={(event) => setRemoteName(event.target.value)}
            />
          </div>
          {props.error ? (
            <p role="alert" className="text-xs text-destructive">
              {props.error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={props.onClose}>
            {t('auto.components.settings.folderSync.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!ready || props.busy}
            onClick={() =>
              props.onSubmit({ environmentId, localPath, remoteName: remoteName.trim() })
            }
          >
            {t('auto.components.settings.folderSync.start', 'Start Syncing')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

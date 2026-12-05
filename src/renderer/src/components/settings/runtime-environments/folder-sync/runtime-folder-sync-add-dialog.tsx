import { useEffect, useState } from 'react'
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
  /** Where the chosen server creates projects by default; rejects while it is unreachable. */
  onLoadDefaultParent: (environmentId: string) => Promise<string>
  onClose: () => void
  onSubmit: (request: {
    environmentId: string
    localPath: string
    remoteName: string
    remoteParentPath?: string
  }) => void
}

function folderName(folderPath: string): string {
  return folderPath.split(/[\\/]/).findLast((segment) => segment.length > 0) ?? ''
}

function joinRemotePath(parent: string, name: string): string {
  const separator = parent.includes('\\') && !parent.includes('/') ? '\\' : '/'
  return `${parent.replace(/[\\/]+$/, '')}${separator}${name}`
}

export function RuntimeFolderSyncAddDialog(
  props: RuntimeFolderSyncAddDialogProps
): React.JSX.Element {
  const t = useTranslate()
  const [environmentId, setEnvironmentId] = useState(props.servers[0]?.id ?? '')
  const [localPath, setLocalPath] = useState('')
  const [remoteName, setRemoteName] = useState('')
  const [nameEdited, setNameEdited] = useState(false)
  const [remoteParent, setRemoteParent] = useState('')
  const [parentEdited, setParentEdited] = useState(false)
  const ready = environmentId !== '' && localPath !== '' && remoteName.trim() !== ''
  const { onLoadDefaultParent } = props

  useEffect(() => {
    if (!environmentId || parentEdited) {
      return undefined
    }
    let current = true
    // An unreachable server leaves the field empty; creating then uses its default.
    onLoadDefaultParent(environmentId).then(
      (parent) => (current ? setRemoteParent(parent) : undefined),
      () => (current ? setRemoteParent('') : undefined)
    )
    return () => {
      current = false
    }
  }, [environmentId, parentEdited, onLoadDefaultParent])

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
                      if (!nameEdited) {
                        setRemoteName(folderName(picked))
                      }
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
              onChange={(event) => {
                setNameEdited(true)
                setRemoteName(event.target.value)
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="folder-sync-remote-parent">
              {t('auto.components.settings.folderSync.remoteParent', 'Location on the server')}
            </Label>
            <Input
              id="folder-sync-remote-parent"
              value={remoteParent}
              spellCheck={false}
              onChange={(event) => {
                setParentEdited(true)
                setRemoteParent(event.target.value)
              }}
            />
            {remoteParent.trim() && remoteName.trim() ? (
              <p className="break-all text-xs text-muted-foreground">
                {t('auto.components.settings.folderSync.remoteTarget', 'Syncs into {{path}}', {
                  path: joinRemotePath(remoteParent.trim(), remoteName.trim())
                })}
              </p>
            ) : null}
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
              props.onSubmit({
                environmentId,
                localPath,
                remoteName: remoteName.trim(),
                ...(remoteParent.trim() ? { remoteParentPath: remoteParent.trim() } : {})
              })
            }
          >
            {t('auto.components.settings.folderSync.start', 'Start Syncing')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

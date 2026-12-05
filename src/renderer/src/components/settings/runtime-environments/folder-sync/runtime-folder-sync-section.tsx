import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FolderSyncPairView } from '../../../../../../shared/folder-sync/folder-sync-pair'
import { RuntimeFolderSyncAddDialog } from './runtime-folder-sync-add-dialog'
import { RuntimeFolderSyncList } from './RuntimeFolderSyncList'

/** Desktop only: the folders of this computer that servers hold a synced copy of. */
export function RuntimeFolderSyncSection(props: {
  servers: readonly { id: string; name: string }[]
}): React.JSX.Element | null {
  const api = window.api.runtimeEnvironments.folderSync
  const [pairs, setPairs] = useState<FolderSyncPairView[]>([])
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(() => {
    void api?.list().then(setPairs, () => undefined)
  }, [api])

  useEffect(() => {
    if (!api) {
      return undefined
    }
    reload()
    return api.onStatusChanged((status) =>
      setPairs((current) =>
        current.map((pair) => (pair.id === status.pairId ? { ...pair, status } : pair))
      )
    )
  }, [api, reload])

  const loadDefaultParent = useCallback(
    (environmentId: string) =>
      api ? api.defaultRemoteParent({ environmentId }) : Promise.reject(new Error('unavailable')),
    [api]
  )

  const serverNames = useMemo(
    () => new Map(props.servers.map((server) => [server.id, server.name])),
    [props.servers]
  )

  if (!api) {
    return null
  }
  const run = (action: Promise<unknown>): void => void action.then(reload, reload)
  return (
    <>
      <RuntimeFolderSyncList
        pairs={pairs}
        serverNames={serverNames}
        canAdd={props.servers.length > 0}
        onAdd={() => {
          setError(null)
          setAdding(true)
        }}
        onSetPaused={(pairId, paused) => run(api.setPaused({ pairId, paused }))}
        onSyncNow={(pairId) => run(api.syncNow({ pairId }))}
        onApproveDeletions={(pairId) => run(api.approveDeletions({ pairId }))}
        onRemove={(pairId) => run(api.remove({ pairId }))}
      />
      {adding ? (
        <RuntimeFolderSyncAddDialog
          open
          servers={props.servers}
          busy={busy}
          error={error}
          onPickFolder={() => window.api.repos.pickDirectory()}
          onLoadDefaultParent={loadDefaultParent}
          onClose={() => setAdding(false)}
          onSubmit={(request) => {
            setBusy(true)
            setError(null)
            api
              .create(request)
              .then(
                () => setAdding(false),
                (failure: unknown) =>
                  setError(failure instanceof Error ? failure.message : String(failure))
              )
              .finally(() => {
                setBusy(false)
                reload()
              })
          }}
        />
      ) : null}
    </>
  )
}

import type {
  FolderSyncPairView,
  FolderSyncStatus
} from '../../../../../../shared/folder-sync/folder-sync-pair'
import { defineFixture } from '../../../../component-fixtures/component-fixture'
import { RuntimeFolderSyncList } from './RuntimeFolderSyncList'

// Settings content column.
const WIDTH = 640

function pair(
  id: string,
  localPath: string,
  status: Partial<FolderSyncStatus>
): FolderSyncPairView {
  return {
    id,
    environmentId: 'env-mini',
    localPath,
    remotePath: `/Users/dev/orca/projects/${localPath.split('/').at(-1)}`,
    ignoredNames: [],
    paused: status.phase === 'paused',
    createdAt: 0,
    status: {
      pairId: id,
      phase: 'idle',
      trackedFiles: 1284,
      pendingFiles: 0,
      lastSyncedAt: 0,
      conflicts: 0,
      pendingDeletions: 0,
      error: null,
      ...status
    }
  }
}

function list(pairs: FolderSyncPairView[], canAdd = true): React.JSX.Element {
  return (
    <RuntimeFolderSyncList
      pairs={pairs}
      serverNames={new Map([['env-mini', 'Mac mini']])}
      canAdd={canAdd}
      onAdd={() => {}}
      onSetPaused={() => {}}
      onSyncNow={() => {}}
      onApproveDeletions={() => {}}
      onRemove={() => {}}
    />
  )
}

export const empty = defineFixture({ width: WIDTH, render: () => list([]) })

export const states = defineFixture({
  width: WIDTH,
  render: () =>
    list([
      pair('a', '/Users/me/code/storefront', { conflicts: 2 }),
      pair('b', '/Users/me/code/billing-service', { phase: 'syncing', pendingFiles: 37 }),
      pair('c', '/Users/me/code/docs', {
        phase: 'awaiting-deletion-approval',
        pendingDeletions: 412
      }),
      pair('d', '/Users/me/code/experiments', { phase: 'offline' }),
      pair('e', '/Users/me/code/archive', { phase: 'paused' })
    ])
})

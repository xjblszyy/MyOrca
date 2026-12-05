import { defineFixture } from '../../../../component-fixtures/component-fixture'
import { RuntimeFolderSyncAddDialog } from './runtime-folder-sync-add-dialog'

export const picked = defineFixture({
  width: 520,
  render: () => (
    <RuntimeFolderSyncAddDialog
      open
      servers={[{ id: 'env-mini', name: 'Mac mini' }]}
      busy={false}
      error={null}
      onPickFolder={async () => '/root/aaa/bbb'}
      onLoadDefaultParent={async () => '/Users/dev/orca/projects'}
      onClose={() => undefined}
      onSubmit={() => undefined}
    />
  ),
  interact: async () => {
    document.querySelectorAll('button').forEach((button) => {
      if (button.textContent?.includes('Choose')) {
        button.click()
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
})

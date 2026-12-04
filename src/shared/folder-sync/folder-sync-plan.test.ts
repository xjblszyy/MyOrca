import { describe, expect, it } from 'vitest'
import {
  folderSyncDeletionsNeedConfirmation,
  planFolderSync,
  type FolderSyncBaseEntry,
  type FolderSyncFileMeta
} from './folder-sync-plan'

const SYNCED: FolderSyncFileMeta = { size: 10, mtimeMs: 1_000 }
const EDITED: FolderSyncFileMeta = { size: 12, mtimeMs: 2_000 }
const SHA = 'a'.repeat(64)

function entry(): FolderSyncBaseEntry {
  return { sha256: SHA, local: SYNCED, remote: SYNCED }
}

function plan(args: {
  base?: Record<string, FolderSyncBaseEntry>
  local?: Record<string, FolderSyncFileMeta>
  remote?: Record<string, FolderSyncFileMeta>
  scope?: string[]
}) {
  return planFolderSync({
    base: new Map(Object.entries(args.base ?? {})),
    local: new Map(Object.entries(args.local ?? {})),
    remote: new Map(Object.entries(args.remote ?? {})),
    scope: args.scope ? new Set(args.scope) : undefined
  })
}

describe('folder sync plan', () => {
  it('never removes a file from a side that changed it, and never without a base', () => {
    const result = plan({
      base: {
        deletedHere: entry(),
        deletedThere: entry(),
        editedThereDeletedHere: entry(),
        editedHereDeletedThere: entry()
      },
      local: { deletedThere: SYNCED, editedHereDeletedThere: EDITED, onlyHere: SYNCED },
      remote: { deletedHere: SYNCED, editedThereDeletedHere: EDITED, onlyThere: SYNCED }
    })
    expect(result.actions).toEqual([
      { kind: 'delete-remote', path: 'deletedHere' },
      { kind: 'trash-local', path: 'deletedThere' },
      { kind: 'upload', path: 'editedHereDeletedThere', baseSha256: null },
      { kind: 'download', path: 'editedThereDeletedHere', baseSha256: null },
      { kind: 'upload', path: 'onlyHere', baseSha256: null },
      { kind: 'download', path: 'onlyThere', baseSha256: null }
    ])
    expect(result.deletions).toBe(2)
  })

  it('leaves a path outside an incremental pass alone instead of reading it as deleted', () => {
    const result = plan({
      base: { watched: entry(), unobserved: entry() },
      local: { watched: EDITED },
      remote: { watched: SYNCED },
      scope: ['watched']
    })
    expect(result.actions).toEqual([{ kind: 'upload', path: 'watched', baseSha256: SHA }])
  })

  it('sends two-sided changes to a content comparison, never straight to an overwrite', () => {
    const result = plan({
      base: { both: entry() },
      local: { both: EDITED, fresh: SYNCED },
      remote: { both: { size: 99, mtimeMs: 3_000 }, fresh: EDITED }
    })
    expect(result.actions).toEqual([
      { kind: 'compare', path: 'both', baseSha256: SHA },
      { kind: 'compare', path: 'fresh', baseSha256: null }
    ])
  })

  it('holds a pass that would remove a large share of the tracked files', () => {
    expect(folderSyncDeletionsNeedConfirmation(10, 20)).toBe(false)
    expect(folderSyncDeletionsNeedConfirmation(11, 20)).toBe(true)
    expect(folderSyncDeletionsNeedConfirmation(300, 1_000)).toBe(false)
    expect(folderSyncDeletionsNeedConfirmation(301, 1_000)).toBe(true)
  })
})

// The actions against two real folders: nothing here may lose bytes either side still wants.
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  FolderSyncBaseEntry,
  FolderSyncFileMeta
} from '../../shared/folder-sync/folder-sync-plan'
import { applyFolderSyncAction, type FolderSyncActionContext } from './folder-sync-file-actions'

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function requireMeta(filePath: string): FolderSyncFileMeta {
  const stats = statSync(filePath)
  return { size: stats.size, mtimeMs: stats.mtimeMs }
}

function meta(filePath: string): FolderSyncFileMeta | undefined {
  return existsSync(filePath) ? requireMeta(filePath) : undefined
}

describe('folder sync file actions', () => {
  let work: string
  let local: string
  let remote: string
  let trashed: string[]
  let base: Map<string, FolderSyncBaseEntry>

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'orca-folder-sync-'))
    local = join(work, 'local')
    remote = join(work, 'remote')
    mkdirSync(local)
    mkdirSync(remote)
    trashed = []
    base = new Map()
  })

  afterEach(() => {
    rmSync(work, { recursive: true, force: true })
  })

  function context(): FolderSyncActionContext {
    const seen = (root: string): Map<string, FolderSyncFileMeta> =>
      new Map(readdirSync(root).map((name) => [name, requireMeta(join(root, name))]))
    return {
      root: local,
      base,
      localSeen: seen(local),
      remoteSeen: seen(remote),
      signal: new AbortController().signal,
      trash: async (filePath) => {
        trashed.push(filePath)
        rmSync(filePath)
      },
      now: () => new Date(2026, 11, 4, 15, 30, 0),
      onConflict: () => {},
      // The paired Orca's contract, over a second folder: a swap refuses unless the bytes still match.
      remote: {
        stat: async (path) => meta(join(remote, path)),
        download: async (path, destination) => {
          copyFileSync(join(remote, path), destination)
          return {
            sha256: sha(readFileSync(destination, 'utf8')),
            size: statSync(destination).size
          }
        },
        upload: async (path, localPath, expectedSha256) => {
          const target = join(remote, path)
          const sent = sha(readFileSync(localPath, 'utf8'))
          if (
            existsSync(target) &&
            sha(readFileSync(target, 'utf8')) !== (expectedSha256 ?? sent)
          ) {
            return null
          }
          mkdirSync(dirname(target), { recursive: true })
          copyFileSync(localPath, target)
          return sent
        },
        delete: async (path) => rmSync(join(remote, path))
      }
    }
  }

  function synced(path: string, text: string): void {
    writeFileSync(join(local, path), text)
    writeFileSync(join(remote, path), text)
    base.set(path, {
      sha256: sha(text),
      local: requireMeta(join(local, path)),
      remote: requireMeta(join(remote, path))
    })
  }

  it('keeps both versions when both sides changed a file', async () => {
    synced('notes.md', 'original')
    writeFileSync(join(local, 'notes.md'), 'edited here')
    writeFileSync(join(remote, 'notes.md'), 'edited there')

    const outcome = await applyFolderSyncAction(context(), {
      kind: 'compare',
      path: 'notes.md',
      baseSha256: sha('original')
    })

    expect(outcome).toBe('done')
    expect(readFileSync(join(local, 'notes.md'), 'utf8')).toBe('edited here')
    expect(readFileSync(join(remote, 'notes.md'), 'utf8')).toBe('edited here')
    expect(readFileSync(join(local, 'notes.sync-conflict-20261204-153000.md'), 'utf8')).toBe(
      'edited there'
    )
    expect(base.get('notes.md')?.sha256).toBe(sha('edited here'))
  })

  it('refuses a planned removal once the other side holds bytes the base never saw', async () => {
    synced('kept-remote.txt', 'synced')
    synced('kept-local.txt', 'synced')
    rmSync(join(local, 'kept-remote.txt'))
    rmSync(join(remote, 'kept-local.txt'))
    const planned = context()
    // Both edits land after the plan and before the removals run.
    writeFileSync(join(remote, 'kept-remote.txt'), 'edited there, later')
    writeFileSync(join(local, 'kept-local.txt'), 'edited here, later')

    expect(
      await applyFolderSyncAction(planned, { kind: 'delete-remote', path: 'kept-remote.txt' })
    ).toBe('retry')
    expect(
      await applyFolderSyncAction(planned, { kind: 'trash-local', path: 'kept-local.txt' })
    ).toBe('retry')

    expect(readFileSync(join(remote, 'kept-remote.txt'), 'utf8')).toBe('edited there, later')
    expect(readFileSync(join(local, 'kept-local.txt'), 'utf8')).toBe('edited here, later')
    expect(trashed).toEqual([])
  })

  it('does not overwrite a local edit made after the plan with a download', async () => {
    synced('report.txt', 'synced')
    writeFileSync(join(remote, 'report.txt'), 'edited there')
    const planned = context()
    writeFileSync(join(local, 'report.txt'), 'edited here, after the plan')

    const outcome = await applyFolderSyncAction(planned, {
      kind: 'download',
      path: 'report.txt',
      baseSha256: sha('synced')
    })

    expect(outcome).toBe('retry')
    expect(readFileSync(join(local, 'report.txt'), 'utf8')).toBe('edited here, after the plan')
    expect(readdirSync(local)).toEqual(['report.txt'])
  })
})

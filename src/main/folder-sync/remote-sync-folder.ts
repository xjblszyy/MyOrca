import { createHash, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { LOCAL_EXECUTION_HOST_ID } from '../../shared/execution-host/execution-host'
import {
  FILE_BYTES_WRITE_CHUNK_BYTES,
  FILE_REPLACE_WITH_UPLOAD_METHOD
} from '../../shared/file-write/file-bytes-write'
import { parseFileWriteResult } from '../../shared/file-write/file-write-disk-precondition'
import type { FolderSyncFileMeta } from '../../shared/folder-sync/folder-sync-plan'
import {
  folderSyncTempName,
  isFolderSyncIgnoredDirectory,
  isFolderSyncIgnoredFile
} from '../../shared/folder-sync/folder-sync-path-rules'
import { getRuntimeEnvironmentRegistryRoot } from '../ipc/runtime-environments/catalog/runtime-environment-registry-root'
import { callRuntimeEnvironment } from '../ipc/runtime-environments/requests/runtime-environment-transport-routing'
import { SyncTransferChunkSize } from './sync-transfer-chunk-size'

const CALL_TIMEOUT_MS = 30_000
const DIR_PAGE_ENTRIES = 2_000
const STAT_CONCURRENCY = 8

type DirEntry = { name: string; isDirectory: boolean; isSymlink: boolean }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isDirEntry(value: unknown): value is DirEntry {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.isDirectory === 'boolean' &&
    typeof value.isSymlink === 'boolean'
  )
}

/** Calls one RPC on a paired Orca and unwraps its result; a refusal throws its message. */
export async function callSyncEnvironment(
  environmentId: string,
  method: string,
  params: unknown,
  signal?: AbortSignal
): Promise<unknown> {
  const response = await callRuntimeEnvironment(
    getRuntimeEnvironmentRegistryRoot(),
    environmentId,
    method,
    params,
    CALL_TIMEOUT_MS,
    undefined,
    undefined,
    { signal, background: true }
  )
  if (!response.ok) {
    throw new Error(response.error.message || response.error.code)
  }
  return response.result
}

/** Where the paired Orca creates projects when no folder is named. */
export async function readDefaultRemoteSyncParent(environmentId: string): Promise<string> {
  const parent = await callSyncEnvironment(environmentId, 'repo.defaultCreateParent', {})
  if (!isRecord(parent) || typeof parent.parentPath !== 'string') {
    throw new Error('The paired Orca did not say where it creates projects.')
  }
  return parent.parentPath
}

/** Creates the folder project the pair syncs into and returns its absolute path on that Orca. */
export async function createRemoteSyncFolder(
  environmentId: string,
  name: string,
  parentPath?: string
): Promise<string> {
  const created = await callSyncEnvironment(environmentId, 'repo.create', {
    parentPath: parentPath || (await readDefaultRemoteSyncParent(environmentId)),
    name,
    kind: 'folder'
  })
  const repo = isRecord(created) ? created.repo : undefined
  if (!isRecord(repo) || typeof repo.path !== 'string') {
    const reason = isRecord(created) && typeof created.message === 'string' ? created.message : null
    throw new Error(reason ?? `The paired Orca could not create a folder named ${name}.`)
  }
  return repo.path
}

function parentOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/')
  return slash === -1 ? '' : relativePath.slice(0, slash)
}

/** The remote half of a pair: a folder project on a paired Orca, addressed by relative paths. */
export class RemoteSyncFolder {
  private readonly worktree: string
  private readonly chunk = new SyncTransferChunkSize(FILE_BYTES_WRITE_CHUNK_BYTES)

  constructor(
    readonly environmentId: string,
    readonly remotePath: string
  ) {
    this.worktree = `path:${remotePath}`
  }

  private call(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    return callSyncEnvironment(
      this.environmentId,
      method,
      { worktree: this.worktree, ...params },
      signal
    )
  }

  /** A call that changes the folder: the server refuses one that does not name the host it expects. */
  private mutate(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    // The pair's folder is created on the paired Orca's own disk.
    return this.call(
      method,
      { ...params, expectedExecutionHostId: LOCAL_EXECUTION_HOST_ID },
      signal
    )
  }

  private async readDirectory(relativePath: string, signal: AbortSignal): Promise<DirEntry[]> {
    const entries: DirEntry[] = []
    let after: { name: string; isDirectory: boolean } | undefined
    for (;;) {
      const page = await this.call(
        'files.readDir',
        { relativePath, limit: DIR_PAGE_ENTRIES, ...(after ? { after } : {}) },
        signal
      )
      if (!isRecord(page) || !Array.isArray(page.entries)) {
        throw new Error('The paired Orca returned an unreadable folder listing.')
      }
      entries.push(...page.entries.filter(isDirEntry))
      const last = entries.at(-1)
      if (page.hasMore !== true || !last) {
        return entries
      }
      after = { name: last.name, isDirectory: last.isDirectory }
    }
  }

  /** A regular file's metadata; a missing path or a folder reads as no file. */
  async stat(relativePath: string, signal?: AbortSignal): Promise<FolderSyncFileMeta | undefined> {
    try {
      const result = await this.call('files.stat', { relativePath }, signal)
      if (
        !isRecord(result) ||
        typeof result.size !== 'number' ||
        typeof result.mtime !== 'number'
      ) {
        throw new Error('The paired Orca returned unreadable file details.')
      }
      return result.isDirectory === true ? undefined : { size: result.size, mtimeMs: result.mtime }
    } catch (error) {
      // Only a confirmed absence may read as "no file": any other failure must stop the pass.
      const existence = await this.call(
        'files.pathsExist',
        { relativePaths: [relativePath] },
        signal
      )
      const first = Array.isArray(existence) ? existence[0] : undefined
      if (isRecord(first) && first.exists === false) {
        return undefined
      }
      throw error
    }
  }

  /** Every synced regular file. Throws instead of returning a partial listing. */
  async scan(
    ignoredNames: readonly string[],
    signal: AbortSignal,
    startDirectory = ''
  ): Promise<Map<string, FolderSyncFileMeta>> {
    const filePaths: string[] = []
    const pending = [startDirectory]
    while (pending.length > 0) {
      const directory = pending.pop()
      if (directory === undefined) {
        break
      }
      for (const entry of await this.readDirectory(directory, signal)) {
        if (entry.isSymlink) {
          continue
        }
        const relativePath = directory ? `${directory}/${entry.name}` : entry.name
        if (entry.isDirectory) {
          if (!isFolderSyncIgnoredDirectory(entry.name, ignoredNames)) {
            pending.push(relativePath)
          }
        } else if (!isFolderSyncIgnoredFile(entry.name, ignoredNames)) {
          filePaths.push(relativePath)
        }
      }
    }
    const files = new Map<string, FolderSyncFileMeta>()
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < filePaths.length) {
        const relativePath = filePaths[next++]
        const meta = await this.stat(relativePath, signal)
        if (meta) {
          files.set(relativePath, meta)
        }
      }
    }
    await Promise.all(Array.from({ length: STAT_CONCURRENCY }, worker))
    return files
  }

  /** Streams the remote file into `destinationPath` and returns the hash of what arrived. */
  async download(
    relativePath: string,
    destinationPath: string,
    signal: AbortSignal
  ): Promise<{ sha256: string; size: number }> {
    const hash = createHash('sha256')
    const handle = await open(destinationPath, 'wx')
    try {
      let offset = 0
      for (;;) {
        const length = this.chunk.bytes
        const chunk = await this.chunk.timed(() =>
          this.call('files.readChunk', { relativePath, offset, length }, signal)
        )
        if (!isRecord(chunk) || typeof chunk.contentBase64 !== 'string') {
          throw new Error('The paired Orca returned an unreadable file chunk.')
        }
        const bytes = Buffer.from(chunk.contentBase64, 'base64')
        if (bytes.length !== chunk.bytesRead) {
          throw new Error(`${relativePath} arrived incomplete.`)
        }
        hash.update(bytes)
        await handle.write(bytes)
        offset += bytes.length
        if (chunk.eof === true || bytes.length === 0) {
          return { sha256: hash.digest('hex'), size: offset }
        }
      }
    } finally {
      await handle.close()
    }
  }

  /**
   * Sends a local file beside its remote name, then swaps it in only if the remote still holds
   * `expectedSha256` (or nothing). Returns the hash sent, or null when the remote had moved.
   */
  async upload(
    relativePath: string,
    localPath: string,
    expectedSha256: string | null,
    signal: AbortSignal
  ): Promise<string | null> {
    const directory = parentOf(relativePath)
    const fileName = relativePath.slice(directory ? directory.length + 1 : 0)
    const tempName = folderSyncTempName(fileName, randomUUID())
    const tempRelativePath = directory ? `${directory}/${tempName}` : tempName
    const hash = createHash('sha256')
    const handle = await open(localPath, 'r')
    try {
      const buffer = Buffer.allocUnsafe(FILE_BYTES_WRITE_CHUNK_BYTES)
      let offset = 0
      for (;;) {
        const length = this.chunk.bytes
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        if (bytesRead === 0 && offset > 0) {
          break
        }
        const slice = buffer.subarray(0, bytesRead)
        hash.update(slice)
        await this.chunk.timed(() =>
          this.mutate(
            'files.writeBase64Chunk',
            {
              relativePath: tempRelativePath,
              contentBase64: slice.toString('base64'),
              append: offset > 0
            },
            signal
          )
        )
        offset += bytesRead
        if (bytesRead < length) {
          break
        }
      }
      const sha256 = hash.digest('hex')
      const result = parseFileWriteResult(
        await this.mutate(
          FILE_REPLACE_WITH_UPLOAD_METHOD,
          {
            tempRelativePath,
            finalRelativePath: relativePath,
            // A new file names its own bytes: an unexpected remote file with other bytes refuses.
            bytesPrecondition: { expectedSha256: expectedSha256 ?? sha256, allowMissing: true }
          },
          signal
        )
      )
      return result.ok ? sha256 : null
    } catch (error) {
      // The host removes the temp file once it swaps; a failed upload leaves it there.
      await this.mutate('files.delete', { relativePath: tempRelativePath, recursive: false }).catch(
        () => undefined
      )
      throw error
    } finally {
      await handle.close()
    }
  }

  async delete(relativePath: string, signal: AbortSignal): Promise<void> {
    // Emptied folders stay: the host removes a folder only recursively, unsynced contents included.
    await this.mutate('files.delete', { relativePath, recursive: false }, signal)
  }

  get worktreeSelector(): string {
    return this.worktree
  }
}

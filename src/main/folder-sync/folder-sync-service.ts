import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import type {
  FolderSyncCreateRequest,
  FolderSyncPair,
  FolderSyncPairView,
  FolderSyncStatus
} from '../../shared/folder-sync/folder-sync-pair'
import { FolderSyncSession } from './folder-sync-session'
import { FolderSyncStore } from './folder-sync-store'
import { createRemoteSyncFolder, readDefaultRemoteSyncParent } from './remote-sync-folder'

export type FolderSyncServiceOptions = {
  directory: string
  trash: (filePath: string) => Promise<void>
  publish: (status: FolderSyncStatus) => void
}

function contains(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)
}

/** Owns every pair's session on this computer, the side whose folders are synced out. */
export class FolderSyncService {
  private readonly store: FolderSyncStore
  private readonly sessions = new Map<
    string,
    { pair: FolderSyncPair; session: FolderSyncSession }
  >()
  private loaded: Promise<void> | null = null

  constructor(private readonly options: FolderSyncServiceOptions) {
    this.store = new FolderSyncStore(options.directory)
  }

  private open(pair: FolderSyncPair): FolderSyncSession {
    const session = new FolderSyncSession(pair, {
      store: this.store,
      trash: this.options.trash,
      publish: this.options.publish
    })
    this.sessions.set(pair.id, { pair, session })
    return session
  }

  /** Loads the saved pairs once and starts them; an unreachable Orca just leaves its pairs waiting. */
  load(): Promise<void> {
    this.loaded ??= this.store.listPairs().then((pairs) => {
      for (const pair of pairs) {
        this.open(pair).start()
      }
    })
    return this.loaded
  }

  async list(): Promise<FolderSyncPairView[]> {
    await this.load()
    return [...this.sessions.values()].map(({ pair, session }) => ({
      ...pair,
      status: session.getStatus()
    }))
  }

  async create(request: FolderSyncCreateRequest): Promise<FolderSyncPairView> {
    await this.load()
    const localPath = resolve(request.localPath)
    if (!(await stat(localPath)).isDirectory()) {
      throw new Error(`${localPath} is not a folder.`)
    }
    for (const { pair } of this.sessions.values()) {
      // Two pairs over one tree would each undo what the other just wrote.
      if (contains(pair.localPath, localPath) || contains(localPath, pair.localPath)) {
        throw new Error(
          `${pair.localPath} is already synced; a folder inside or around it cannot be.`
        )
      }
    }
    const remotePath = await createRemoteSyncFolder(
      request.environmentId,
      request.remoteName,
      request.remoteParentPath?.trim()
    )
    const pair: FolderSyncPair = {
      id: randomUUID(),
      environmentId: request.environmentId,
      localPath,
      remotePath,
      ignoredNames: [],
      paused: false,
      createdAt: Date.now()
    }
    await this.store.changePairs((pairs) => [...pairs, pair])
    const session = this.open(pair)
    session.start()
    return { ...pair, status: session.getStatus() }
  }

  defaultRemoteParent(environmentId: string): Promise<string> {
    return readDefaultRemoteSyncParent(environmentId)
  }

  async setPaused(pairId: string, paused: boolean): Promise<void> {
    const entry = this.sessions.get(pairId)
    if (!entry) {
      return
    }
    entry.pair = { ...entry.pair, paused }
    await this.store.changePairs((pairs) =>
      pairs.map((pair) => (pair.id === pairId ? { ...pair, paused } : pair))
    )
    entry.session.setPaused(paused)
  }

  /** Stops syncing; the files on both sides stay where they are. */
  async remove(pairId: string): Promise<void> {
    const entry = this.sessions.get(pairId)
    this.sessions.delete(pairId)
    await entry?.session.dispose()
    await this.store.changePairs((pairs) => pairs.filter((pair) => pair.id !== pairId))
    await this.store.forgetIndex(pairId)
  }

  approveDeletions(pairId: string): void {
    this.sessions.get(pairId)?.session.approveDeletions()
  }

  syncNow(pairId: string): void {
    this.sessions.get(pairId)?.session.start()
  }

  /** A paired Orca came back: its pairs look at everything again. */
  environmentConnected(environmentId: string): void {
    for (const { pair, session } of this.sessions.values()) {
      if (pair.environmentId === environmentId) {
        session.start()
      }
    }
  }

  environmentDisconnected(environmentId: string): void {
    for (const { pair, session } of this.sessions.values()) {
      if (pair.environmentId === environmentId) {
        session.connectionLost()
      }
    }
  }

  async environmentRemoved(environmentId: string): Promise<void> {
    const gone = [...this.sessions.values()].filter(
      ({ pair }) => pair.environmentId === environmentId
    )
    await Promise.all(gone.map(({ pair }) => this.remove(pair.id)))
  }
}

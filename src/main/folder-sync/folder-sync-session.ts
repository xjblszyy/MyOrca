import type { FolderSyncPair, FolderSyncStatus } from '../../shared/folder-sync/folder-sync-pair'
import {
  folderSyncDeletionsNeedConfirmation,
  planFolderSync,
  type FolderSyncAction,
  type FolderSyncBaseEntry
} from '../../shared/folder-sync/folder-sync-plan'
import { isRuntimeEnvironmentManuallyDisconnected } from '../ipc/runtime-environments/connectivity/runtime-environment-manual-disconnect'
import { applyFolderSyncAction } from './folder-sync-file-actions'
import { FolderSyncPendingChanges, type FolderSyncObservation } from './folder-sync-pending-changes'
import type { FolderSyncStore } from './folder-sync-store'
import { openFolderSyncWatches } from './folder-sync-watches'
import { RemoteSyncFolder } from './remote-sync-folder'

const CHANGE_SETTLE_MS = 800
const RETRY_MS = 5_000
const MAX_RETRY_MS = 5 * 60_000
const OFFLINE_RETRY_MS = 30_000
// A paired Orca that stops answering fails every file; stop the pass instead of failing them all.
const MAX_CONSECUTIVE_FAILURES = 5
const INDEX_SAVE_EVERY_ACTIONS = 50

export type FolderSyncSessionDependencies = {
  store: FolderSyncStore
  trash: (filePath: string) => Promise<void>
  publish: (status: FolderSyncStatus) => void
}

function isDeletion(action: FolderSyncAction): boolean {
  return action.kind === 'delete-remote' || action.kind === 'trash-local'
}

/** Keeps one pair in step: watches both sides, plans what moved, and applies it one file at a time. */
export class FolderSyncSession {
  private readonly remote: RemoteSyncFolder
  private readonly changes = new FolderSyncPendingChanges()
  private base: Map<string, FolderSyncBaseEntry> | null = null
  private deletionsApproved = false
  /** Passes in a row that left work behind; each one waits longer before the next. */
  private unsettledPasses = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private running: Promise<void> | null = null
  private lifetime = new AbortController()
  private closeWatches: (() => void) | null = null
  private status: FolderSyncStatus

  constructor(
    private pair: FolderSyncPair,
    private readonly deps: FolderSyncSessionDependencies
  ) {
    this.remote = new RemoteSyncFolder(pair.environmentId, pair.remotePath)
    this.status = {
      pairId: pair.id,
      phase: pair.paused ? 'paused' : 'offline',
      trackedFiles: 0,
      pendingFiles: 0,
      lastSyncedAt: null,
      conflicts: 0,
      pendingDeletions: 0,
      error: null
    }
  }

  getStatus(): FolderSyncStatus {
    return this.status
  }

  private update(patch: Partial<FolderSyncStatus>): void {
    this.status = { ...this.status, ...patch }
    this.deps.publish(this.status)
  }

  /** Starts (or restarts) syncing; a pass that cannot reach the paired Orca retries on its own. */
  start(): void {
    this.changes.needsFullScan = true
    this.schedule(0)
  }

  setPaused(paused: boolean): void {
    this.pair = { ...this.pair, paused }
    if (paused) {
      this.halt()
      this.update({ phase: 'paused', pendingFiles: 0, error: null })
    } else {
      this.lifetime = new AbortController()
      this.start()
    }
  }

  /** The paired Orca went away: watches are dead and whatever changed meanwhile is unknown. */
  connectionLost(): void {
    this.stopWatching()
    this.changes.needsFullScan = true
    this.schedule(RETRY_MS)
  }

  approveDeletions(): void {
    this.deletionsApproved = true
    this.start()
  }

  async dispose(): Promise<void> {
    this.halt()
    await this.running?.catch(() => undefined)
  }

  private halt(): void {
    this.lifetime.abort()
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.stopWatching()
  }

  private stopWatching(): void {
    this.closeWatches?.()
    this.closeWatches = null
  }

  private schedule(delayMs: number): void {
    if (this.lifetime.signal.aborted || this.pair.paused) {
      return
    }
    if (this.timer) {
      clearTimeout(this.timer)
    }
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.running) {
        // The running pass picks the new changes up when it ends.
        return
      }
      this.running = this.runPass().finally(() => {
        this.running = null
        const unsettled = this.changes.hasWork()
        this.unsettledPasses = unsettled ? this.unsettledPasses + 1 : 0
        if (unsettled) {
          // A file that keeps failing (too large, unreadable) must not be retried in a tight loop.
          const backoff = Math.min(RETRY_MS * 2 ** (this.unsettledPasses - 1), MAX_RETRY_MS)
          this.schedule(this.status.phase === 'offline' ? OFFLINE_RETRY_MS : backoff)
        }
      })
    }, delayMs)
  }

  private async watch(signal: AbortSignal): Promise<void> {
    if (this.closeWatches) {
      return
    }
    const note =
      (side: 'local' | 'remote', root: string) =>
      (events: Parameters<FolderSyncPendingChanges['note']>[2]) => {
        this.changes.note(side, root, events, this.pair.ignoredNames, this.base?.keys() ?? [])
        this.schedule(CHANGE_SETTLE_MS)
      }
    this.closeWatches = await openFolderSyncWatches(
      this.pair.environmentId,
      this.pair.localPath,
      this.remote.worktreeSelector,
      {
        onLocal: note('local', this.pair.localPath),
        onRemote: note('remote', this.pair.remotePath),
        onGap: () => {
          this.changes.needsFullScan = true
          this.schedule(CHANGE_SETTLE_MS)
        },
        onRemoteClosed: () => this.connectionLost()
      },
      signal
    )
  }

  private async apply(
    actions: readonly FolderSyncAction[],
    base: Map<string, FolderSyncBaseEntry>,
    seen: FolderSyncObservation,
    signal: AbortSignal
  ): Promise<string | null> {
    let failures = 0
    let lastError: string | null = null
    for (const [index, action] of actions.entries()) {
      try {
        const outcome = await applyFolderSyncAction(
          {
            root: this.pair.localPath,
            remote: this.remote,
            base,
            localSeen: seen.local,
            remoteSeen: seen.remote,
            signal,
            trash: this.deps.trash,
            now: () => new Date(),
            onConflict: () => this.update({ conflicts: this.status.conflicts + 1 })
          },
          action
        )
        if (outcome === 'retry') {
          this.changes.addPath(action.path)
        }
        failures = 0
      } catch (error) {
        signal.throwIfAborted()
        lastError = `${action.path}: ${error instanceof Error ? error.message : String(error)}`
        this.changes.addPath(action.path)
        failures += 1
        if (failures >= MAX_CONSECUTIVE_FAILURES) {
          throw error
        }
      }
      if ((index + 1) % INDEX_SAVE_EVERY_ACTIONS === 0) {
        await this.deps.store.writeIndex(this.pair.id, base)
        this.update({ pendingFiles: actions.length - index - 1, trackedFiles: base.size })
      }
    }
    return lastError
  }

  private async runPass(): Promise<void> {
    const signal = this.lifetime.signal
    try {
      if (isRuntimeEnvironmentManuallyDisconnected(this.pair.environmentId)) {
        this.changes.needsFullScan = true
        this.update({ phase: 'offline', pendingFiles: 0 })
        return
      }
      this.base ??= await this.deps.store.readIndex(this.pair.id)
      const base = this.base
      // Watch before looking, so nothing that changes during the look is missed.
      await this.watch(signal)
      const seen = await this.changes.observe(
        this.pair.localPath,
        this.remote,
        this.pair.ignoredNames,
        signal,
        () => this.update({ phase: 'scanning', error: null })
      )
      const plan = planFolderSync({ base, ...seen })
      const hold =
        !this.deletionsApproved && folderSyncDeletionsNeedConfirmation(plan.deletions, base.size)
      this.deletionsApproved = false
      const actions = hold ? plan.actions.filter((action) => !isDeletion(action)) : plan.actions
      this.update({ phase: 'syncing', pendingFiles: actions.length, error: null })
      const lastError = await this.apply(actions, base, seen, signal)
      await this.deps.store.writeIndex(this.pair.id, base)
      // An incremental pass looks at a few paths; removals an earlier pass held are still held.
      const held = hold ? plan.deletions : seen.scope ? this.status.pendingDeletions : 0
      this.update({
        phase: held > 0 ? 'awaiting-deletion-approval' : lastError ? 'error' : 'idle',
        pendingFiles: 0,
        pendingDeletions: held,
        trackedFiles: base.size,
        lastSyncedAt: Date.now(),
        error: lastError
      })
    } catch (error) {
      if (signal.aborted) {
        return
      }
      // Whatever the pass was looking at is unknown now; the retry looks at everything again.
      this.changes.needsFullScan = true
      if (this.base) {
        await this.deps.store.writeIndex(this.pair.id, this.base).catch(() => undefined)
      }
      this.stopWatching()
      this.update({
        phase: 'offline',
        pendingFiles: 0,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
}

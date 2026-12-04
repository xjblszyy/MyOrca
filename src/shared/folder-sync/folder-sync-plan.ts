/** What one side reported for a path. Equal metadata is taken as equal bytes; anything else is hashed. */
export type FolderSyncFileMeta = { size: number; mtimeMs: number }

/** The last state both sides agreed on for a path. */
export type FolderSyncBaseEntry = {
  sha256: string
  local: FolderSyncFileMeta
  remote: FolderSyncFileMeta
}

export type FolderSyncAction =
  /** Local bytes go to the remote, which must still hold `baseSha256` (or be missing). */
  | { kind: 'upload'; path: string; baseSha256: string | null }
  /** Remote bytes come here; the local file must still match the base (or be missing). */
  | { kind: 'download'; path: string; baseSha256: string | null }
  /** Both sides moved (or both are new): only their bytes can tell an agreement from a conflict. */
  | { kind: 'compare'; path: string; baseSha256: string | null }
  | { kind: 'delete-remote'; path: string }
  | { kind: 'trash-local'; path: string }
  /** Gone on both sides. */
  | { kind: 'forget'; path: string }

export type FolderSyncPlan = {
  actions: FolderSyncAction[]
  /** Removals of files the other side still holds unchanged: the ones a wrong scan would destroy. */
  deletions: number
}

function sameMeta(a: FolderSyncFileMeta, b: FolderSyncFileMeta): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs
}

function planPath(
  path: string,
  base: FolderSyncBaseEntry | undefined,
  local: FolderSyncFileMeta | undefined,
  remote: FolderSyncFileMeta | undefined
): FolderSyncAction | null {
  if (!base) {
    if (local && remote) {
      return { kind: 'compare', path, baseSha256: null }
    }
    if (local) {
      return { kind: 'upload', path, baseSha256: null }
    }
    return remote ? { kind: 'download', path, baseSha256: null } : null
  }
  const localMoved = local !== undefined && !sameMeta(local, base.local)
  const remoteMoved = remote !== undefined && !sameMeta(remote, base.remote)
  if (!local && !remote) {
    return { kind: 'forget', path }
  }
  if (!local) {
    // An edit outlives a delete: the delete saw only the bytes the base knew.
    return remoteMoved
      ? { kind: 'download', path, baseSha256: null }
      : { kind: 'delete-remote', path }
  }
  if (!remote) {
    return localMoved ? { kind: 'upload', path, baseSha256: null } : { kind: 'trash-local', path }
  }
  if (localMoved && remoteMoved) {
    return { kind: 'compare', path, baseSha256: base.sha256 }
  }
  if (localMoved) {
    return { kind: 'upload', path, baseSha256: base.sha256 }
  }
  return remoteMoved ? { kind: 'download', path, baseSha256: base.sha256 } : null
}

/**
 * Decides what each path needs from the base and what both sides hold now. `scope` limits the
 * decision to the paths the observations cover, so an incremental pass never reads an
 * unobserved path as deleted.
 */
export function planFolderSync(args: {
  base: ReadonlyMap<string, FolderSyncBaseEntry>
  local: ReadonlyMap<string, FolderSyncFileMeta>
  remote: ReadonlyMap<string, FolderSyncFileMeta>
  scope?: ReadonlySet<string>
}): FolderSyncPlan {
  const paths =
    args.scope ?? new Set([...args.base.keys(), ...args.local.keys(), ...args.remote.keys()])
  const actions: FolderSyncAction[] = []
  let deletions = 0
  for (const path of [...paths].sort()) {
    const action = planPath(path, args.base.get(path), args.local.get(path), args.remote.get(path))
    if (!action) {
      continue
    }
    actions.push(action)
    if (action.kind === 'delete-remote' || action.kind === 'trash-local') {
      deletions += 1
    }
  }
  return { actions, deletions }
}

const BULK_DELETION_MIN_FILES = 10
const BULK_DELETION_SHARE = 0.3

/** A pass that removes this much is more often a vanished disk or a wrong root than intent. */
export function folderSyncDeletionsNeedConfirmation(
  deletions: number,
  trackedFiles: number
): boolean {
  return deletions > Math.max(BULK_DELETION_MIN_FILES, trackedFiles * BULK_DELETION_SHARE)
}

export type FolderSyncContentVerdict =
  | 'agree'
  /** Only the local bytes left the base: they go up. */
  | 'upload'
  | 'download'
  | 'conflict'

/** Settles a `compare` once both sides are hashed. */
export function judgeFolderSyncContent(
  baseSha256: string | null,
  localSha256: string,
  remoteSha256: string
): FolderSyncContentVerdict {
  if (localSha256 === remoteSha256) {
    return 'agree'
  }
  if (baseSha256 === localSha256) {
    return 'download'
  }
  return baseSha256 === remoteSha256 ? 'upload' : 'conflict'
}

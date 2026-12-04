import { WATCHER_IGNORE_DIRS } from '../file-watch/watcher-ignore-dirs'

// The host's watcher never reports these folders, so a change inside one could not be seen.
const IGNORED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  ...WATCHER_IGNORE_DIRS,
  '.nuxt',
  '.pnpm-store',
  '.yarn',
  '.terraform',
  '.idea'
])

const IGNORED_FILE_NAMES: ReadonlySet<string> = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

// Orca's own in-flight transfer files, on either side.
const TRANSFER_TEMP_NAME = /^\..*\.orca-(sync|save|upload)-[0-9a-zA-Z-]+$/

export const FOLDER_SYNC_TEMP_INFIX = '.orca-sync-'

export function folderSyncTempName(fileName: string, nonce: string): string {
  return `.${fileName}${FOLDER_SYNC_TEMP_INFIX}${nonce}`
}

/** Whether a folder (by name, at any depth) is left out of the sync on both sides. */
export function isFolderSyncIgnoredDirectory(name: string, extraNames: readonly string[]): boolean {
  return IGNORED_DIRECTORY_NAMES.has(name) || extraNames.includes(name)
}

export function isFolderSyncIgnoredFile(name: string, extraNames: readonly string[]): boolean {
  return IGNORED_FILE_NAMES.has(name) || TRANSFER_TEMP_NAME.test(name) || extraNames.includes(name)
}

/** Whether a `/`-separated relative path is synced: no segment of it is ignored. */
export function isFolderSyncPathIncluded(
  relativePath: string,
  extraNames: readonly string[]
): boolean {
  const segments = relativePath.split('/')
  const fileName = segments.pop()
  if (!fileName || isFolderSyncIgnoredFile(fileName, extraNames)) {
    return false
  }
  return segments.every((segment) => !isFolderSyncIgnoredDirectory(segment, extraNames))
}

/**
 * A root-relative `/` path for an absolute path under `root`, or null when it is not inside it.
 * Both sides report absolute paths in their own flavor; a Windows root also matches `\`.
 */
export function folderSyncRelativePath(root: string, absolutePath: string): string | null {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(root)
  const normalize = (value: string): string => (windows ? value.replaceAll('\\', '/') : value)
  const base = normalize(root).replace(/\/+$/, '')
  const target = normalize(absolutePath)
  const matches = windows
    ? target.toLowerCase().startsWith(`${base.toLowerCase()}/`)
    : target.startsWith(`${base}/`)
  if (!matches) {
    return null
  }
  const relative = target.slice(base.length + 1).replace(/\/+$/, '')
  return relative.length > 0 ? relative : null
}

/** `notes.md` becomes `notes.sync-conflict-20261204-153000.md`: beside the file, same extension. */
export function folderSyncConflictPath(relativePath: string, at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp =
    `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}` +
    `-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
  const slash = relativePath.lastIndexOf('/')
  const directory = relativePath.slice(0, slash + 1)
  const fileName = relativePath.slice(slash + 1)
  const dot = fileName.lastIndexOf('.')
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName
  const extension = dot > 0 ? fileName.slice(dot) : ''
  return `${directory}${stem}.sync-conflict-${stamp}${extension}`
}

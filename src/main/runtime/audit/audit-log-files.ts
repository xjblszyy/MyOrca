import { appendFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

const FILE_NAME = /^audit-(\d+)\.jsonl$/
const WRITE_DELAY_MS = 200
// A disk that stops accepting writes must not grow this process without bound.
const MAX_BUFFERED_CHARS = 32_000_000

/** The audit files in a directory, oldest first. */
export async function listAuditLogFiles(directory: string): Promise<string[]> {
  const names = await readdir(directory).catch(() => [])
  return names
    .filter((name) => FILE_NAME.test(name))
    .sort((a, b) => Number(FILE_NAME.exec(a)?.[1]) - Number(FILE_NAME.exec(b)?.[1]))
}

/**
 * Appends records to `audit-<startedAt>.jsonl`, one JSON object a line, starting a new file at
 * `maxFileBytes` and keeping the newest `maxFiles`. A write never delays or fails a request.
 */
export class AuditLogFiles {
  private buffered: string[] = []
  private bufferedChars = 0
  private dropped = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private writing: Promise<void> = Promise.resolve()
  private current: { name: string; bytes: number } | null = null

  constructor(
    private readonly directory: string,
    private readonly maxFileBytes: number,
    private readonly maxFiles: number,
    private readonly now: () => number = Date.now
  ) {}

  append(line: string): void {
    if (this.bufferedChars + line.length > MAX_BUFFERED_CHARS) {
      this.dropped += 1
      return
    }
    this.buffered.push(line)
    this.bufferedChars += line.length
    this.timer ??= setTimeout(() => {
      this.timer = null
      void this.flush()
    }, WRITE_DELAY_MS)
  }

  /** Resolves once everything appended so far is on disk, or has failed to be. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.writing = this.writing.then(() => this.writeBuffered())
    return this.writing
  }

  private async writeBuffered(): Promise<void> {
    if (this.buffered.length === 0 && this.dropped === 0) {
      return
    }
    const lines = this.buffered
    const dropped = this.dropped
    this.buffered = []
    this.bufferedChars = 0
    this.dropped = 0
    if (dropped > 0) {
      // The trail says where it has a hole instead of reading as complete.
      lines.push(JSON.stringify({ ts: new Date(this.now()).toISOString(), kind: 'gap', dropped }))
    }
    const text = `${lines.join('\n')}\n`
    try {
      const file = await this.fileFor(Buffer.byteLength(text))
      await appendFile(join(this.directory, file.name), text, { mode: 0o600 })
      file.bytes += Buffer.byteLength(text)
    } catch (error) {
      this.dropped += lines.length - (dropped > 0 ? 1 : 0) + dropped
      console.error('[audit] Failed to write the audit trail:', error)
    }
  }

  private async fileFor(incomingBytes: number): Promise<{ name: string; bytes: number }> {
    if (!this.current) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const newest = (await listAuditLogFiles(this.directory)).at(-1)
      if (newest) {
        const { size } = await stat(join(this.directory, newest))
        this.current = { name: newest, bytes: size }
      }
    }
    if (!this.current || this.current.bytes + incomingBytes > this.maxFileBytes) {
      this.current = { name: `audit-${this.now()}.jsonl`, bytes: 0 }
      await this.prune()
    }
    return this.current
  }

  private async prune(): Promise<void> {
    const files = await listAuditLogFiles(this.directory)
    // The file about to be created counts toward the limit.
    for (const name of files.slice(0, Math.max(0, files.length - (this.maxFiles - 1)))) {
      await rm(join(this.directory, name), { force: true })
    }
  }
}

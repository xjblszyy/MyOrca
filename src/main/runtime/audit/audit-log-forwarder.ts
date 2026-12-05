import { open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { listAuditLogFiles } from './audit-log-files'

const Cursor = lazyZodSchema(() =>
  z.object({ file: z.string().min(1), offset: z.number().int().nonnegative() })
)
type ForwardCursor = z.infer<typeof Cursor>

const CURSOR_FILE = 'forward-cursor.json'
const MAX_BATCH_BYTES = 1_000_000
const IDLE_DELAY_MS = 5_000
const MAX_RETRY_DELAY_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 30_000

export type AuditForwardTarget = { url: string; token: string | null }

/**
 * Sends the audit files to an HTTP endpoint as newline-delimited JSON, in order, from a saved
 * position: what was written while the endpoint was down, or this server was, is sent later.
 */
export class AuditLogForwarder {
  private timer: ReturnType<typeof setTimeout> | null = null
  private failures = 0

  constructor(
    private readonly directory: string,
    private readonly target: AuditForwardTarget,
    private readonly send: typeof fetch = fetch
  ) {}

  start(): void {
    this.schedule(IDLE_DELAY_MS)
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = null
      void this.forwardOnce().then((delay) => this.schedule(delay))
    }, delayMs)
    // Forwarding alone must not keep a stopping server alive.
    this.timer.unref?.()
  }

  /** Sends at most one batch; returns how long to wait before the next. */
  async forwardOnce(): Promise<number> {
    try {
      const sent = await this.sendNextBatch()
      this.failures = 0
      return sent ? 0 : IDLE_DELAY_MS
    } catch (error) {
      this.failures += 1
      if (this.failures === 1) {
        console.error('[audit] Forwarding the audit trail failed; it will be retried:', error)
      }
      return Math.min(IDLE_DELAY_MS * 2 ** (this.failures - 1), MAX_RETRY_DELAY_MS)
    }
  }

  private async sendNextBatch(): Promise<boolean> {
    const files = await listAuditLogFiles(this.directory)
    const saved = await this.readCursor()
    // A file removed by retention before it was sent is lost; resume at the oldest one left.
    let index = saved ? files.indexOf(saved.file) : -1
    let offset = index >= 0 && saved ? saved.offset : 0
    index = Math.max(index, 0)
    for (; index < files.length; index += 1, offset = 0) {
      const batch = await this.readBatch(files[index], offset)
      if (batch) {
        await this.post(batch.text)
        await this.writeCursor({ file: files[index], offset: offset + batch.bytes })
        return true
      }
      if (index === files.length - 1 && (saved?.file !== files[index] || saved.offset !== offset)) {
        await this.writeCursor({ file: files[index], offset })
      }
    }
    return false
  }

  /** Whole lines only: a record still being appended is left for the next batch. */
  private async readBatch(
    file: string,
    offset: number
  ): Promise<{ text: string; bytes: number } | null> {
    const handle = await open(join(this.directory, file), 'r')
    try {
      const buffer = Buffer.alloc(MAX_BATCH_BYTES)
      const { bytesRead } = await handle.read(buffer, 0, MAX_BATCH_BYTES, offset)
      const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1
      return end > 0 ? { text: buffer.toString('utf8', 0, end), bytes: end } : null
    } finally {
      await handle.close()
    }
  }

  private async post(body: string): Promise<void> {
    const response = await this.send(this.target.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-ndjson',
        ...(this.target.token ? { authorization: `Bearer ${this.target.token}` } : {})
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) {
      throw new Error(`audit endpoint answered ${response.status}`)
    }
  }

  private async readCursor(): Promise<ForwardCursor | null> {
    const text = await readFile(join(this.directory, CURSOR_FILE), 'utf8').catch(() => null)
    if (text === null) {
      return null
    }
    try {
      const parsed = Cursor.safeParse(JSON.parse(text))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  private async writeCursor(cursor: ForwardCursor): Promise<void> {
    const file = join(this.directory, CURSOR_FILE)
    await writeFile(`${file}.tmp`, JSON.stringify(cursor), { mode: 0o600 })
    await rename(`${file}.tmp`, file)
  }
}

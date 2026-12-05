import { AuditLogFiles } from './audit-log-files'
import { AuditLogForwarder } from './audit-log-forwarder'
import {
  isAuditExcludedMethod,
  loadAuditTrailConfig,
  type AuditTrailConfig
} from './audit-trail-config'

/** Who a recorded request came from. `device` is null for this computer's own CLI. */
export type AuditCaller = {
  device: string | null
  deviceName?: string
  scope?: string
  client?: string
  transport?: string
  connection?: string
}

export type AuditRecord = {
  kind: 'request' | 'response' | 'event' | 'end'
  /** Joins a request to its response and stream events. */
  call: string
  method: string
  caller?: AuditCaller
  params?: unknown
  ok?: boolean
  error?: { code: string; message: string }
  result?: unknown
  durationMs?: number
  /** Stream events the call sent; terminal streams are counted, not kept. */
  events?: number
}

type Sink = { files: AuditLogFiles; forwarder: AuditLogForwarder | null; config: AuditTrailConfig }

/**
 * The server's record of what was asked of it and what it answered. Records made before the
 * configuration is read are held, then written or discarded with it.
 */
export class AuditTrail {
  private sink: Sink | null = null
  private pending: string[] | null = []
  private sequence = 0

  constructor(
    userDataPath: string,
    env: Readonly<Record<string, string | undefined>>,
    private readonly now: () => number = Date.now
  ) {
    void loadAuditTrailConfig(userDataPath, env)
      .catch((error) => {
        console.error('[audit] Failed to read the audit configuration:', error)
        return null
      })
      .then((config) => this.configure(config))
  }

  private configure(config: AuditTrailConfig | null): void {
    const pending = this.pending ?? []
    this.pending = null
    if (!config) {
      return
    }
    const files = new AuditLogFiles(config.directory, config.maxFileBytes, config.maxFiles)
    const forwarder = config.forwardUrl
      ? new AuditLogForwarder(config.directory, {
          url: config.forwardUrl,
          token: config.forwardToken
        })
      : null
    this.sink = { files, forwarder, config }
    for (const line of pending) {
      files.append(line)
    }
    forwarder?.start()
    console.log(
      `[audit] Recording requests to ${config.directory}${config.forwardUrl ? ` and forwarding to ${new URL(config.forwardUrl).origin}` : ''}`
    )
  }

  /** False once the configuration says a method, or everything, goes unrecorded. */
  records(method: string): boolean {
    if (this.pending) {
      return true
    }
    return this.sink !== null && !isAuditExcludedMethod(method, this.sink.config.excludeMethods)
  }

  record(record: AuditRecord): void {
    if (!this.records(record.method)) {
      return
    }
    this.sequence += 1
    let line: string
    try {
      line = JSON.stringify({
        ts: new Date(this.now()).toISOString(),
        seq: this.sequence,
        ...record
      })
    } catch {
      return
    }
    if (this.pending) {
      // Startup is brief; a configuration that never loads must not hold records forever.
      if (this.pending.length < 5_000) {
        this.pending.push(line)
      }
      return
    }
    this.sink?.files.append(line)
  }

  /** Resolves once everything recorded so far is on disk. */
  async flush(): Promise<void> {
    await this.sink?.files.flush()
  }
}

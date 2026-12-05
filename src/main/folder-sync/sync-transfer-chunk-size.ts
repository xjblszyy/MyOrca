const MIN_BYTES = 16 * 1024
const START_BYTES = 64 * 1024
const GROW_UNDER_MS = 1_000
const SHRINK_OVER_MS = 4_000

/**
 * How many file bytes one transfer call carries. A chunk is one frame on the control connection,
 * and nothing else (keepalive included) passes while it is in flight: on a slow link a large one
 * reads as a dead connection. Sized so a call stays near a second.
 */
export class SyncTransferChunkSize {
  private current: number

  constructor(
    private readonly maxBytes: number,
    private readonly now: () => number = Date.now
  ) {
    this.current = Math.min(START_BYTES, maxBytes)
  }

  get bytes(): number {
    return this.current
  }

  /** Runs one chunk's call and sizes the next from how long this one took. */
  async timed<T>(run: () => Promise<T>): Promise<T> {
    const startedAt = this.now()
    try {
      const result = await run()
      const elapsedMs = this.now() - startedAt
      if (elapsedMs < GROW_UNDER_MS) {
        this.current = Math.min(this.current * 2, this.maxBytes)
      } else if (elapsedMs > SHRINK_OVER_MS) {
        this.current = Math.max(Math.floor(this.current / 2), MIN_BYTES)
      }
      return result
    } catch (error) {
      this.current = Math.max(Math.floor(this.current / 4), MIN_BYTES)
      throw error
    }
  }
}

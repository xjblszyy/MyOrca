// Pairs and each pair's last agreed state, beside the profile. Losing an index is safe: the next
// pass starts with no base, so it can only copy and write conflict copies, never delete.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  FolderSyncPairSchema,
  type FolderSyncPair
} from '../../shared/folder-sync/folder-sync-pair'
import type { FolderSyncBaseEntry } from '../../shared/folder-sync/folder-sync-plan'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { renameFileWithWindowsRetryAsync } from '../../shared/file-write/windows-retry-file-operations'

const PairsFile = lazyZodSchema(() =>
  z.object({ pairs: z.array(FolderSyncPairSchema.optional().catch(undefined)) })
)

const Meta = lazyZodSchema(() =>
  z.object({ size: z.number().nonnegative(), mtimeMs: z.number().finite() })
)
const IndexFile = lazyZodSchema(() =>
  z.object({
    entries: z.record(
      z.string(),
      z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), local: Meta, remote: Meta })
    )
  })
)

async function readJson(file: string): Promise<unknown> {
  const text = await readFile(file, 'utf8').catch(() => null)
  if (text === null) {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** A reader sees the old file or the new one, never a torn write. */
async function publishJson(directory: string, file: string, value: unknown): Promise<void> {
  await mkdir(directory, { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value))
    await renameFileWithWindowsRetryAsync(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

export class FolderSyncStore {
  private writes: Promise<unknown> = Promise.resolve()

  constructor(private readonly directory: string) {}

  private get pairsFile(): string {
    return join(this.directory, 'pairs.json')
  }

  private indexFile(pairId: string): string {
    return join(this.directory, `index-${pairId}.json`)
  }

  async listPairs(): Promise<FolderSyncPair[]> {
    const parsed = PairsFile.safeParse(await readJson(this.pairsFile))
    return parsed.success ? parsed.data.pairs.filter((pair): pair is FolderSyncPair => !!pair) : []
  }

  changePairs(next: (pairs: FolderSyncPair[]) => FolderSyncPair[]): Promise<void> {
    const write = this.writes.then(async () => {
      await publishJson(this.directory, this.pairsFile, { pairs: next(await this.listPairs()) })
    })
    this.writes = write.catch(() => undefined)
    return write
  }

  async readIndex(pairId: string): Promise<Map<string, FolderSyncBaseEntry>> {
    const parsed = IndexFile.safeParse(await readJson(this.indexFile(pairId)))
    return new Map(parsed.success ? Object.entries(parsed.data.entries) : [])
  }

  writeIndex(pairId: string, entries: ReadonlyMap<string, FolderSyncBaseEntry>): Promise<void> {
    const write = this.writes.then(() =>
      publishJson(this.directory, this.indexFile(pairId), { entries: Object.fromEntries(entries) })
    )
    this.writes = write.catch(() => undefined)
    return write
  }

  async forgetIndex(pairId: string): Promise<void> {
    await rm(this.indexFile(pairId), { force: true })
  }
}

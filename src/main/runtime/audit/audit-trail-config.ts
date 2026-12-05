import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

/** `<userData>/audit/config.json`; the environment overrides it for a headless server. */
const AuditTrailConfigFile = lazyZodSchema(() =>
  z.object({
    enabled: z.boolean().optional(),
    /** Where finished records are also sent, as newline-delimited JSON. */
    forwardUrl: z.url().optional(),
    /** Sent as `Authorization: Bearer`. */
    forwardToken: z.string().min(1).optional(),
    /** A request whose method is listed, or starts with a listed `prefix.`, is not recorded. */
    excludeMethods: z.array(z.string().min(1)).max(500).optional(),
    maxFileBytes: z.number().int().min(1_000_000).optional(),
    maxFiles: z.number().int().min(2).max(10_000).optional()
  })
)

export type AuditTrailConfig = {
  directory: string
  forwardUrl: string | null
  forwardToken: string | null
  excludeMethods: readonly string[]
  maxFileBytes: number
  maxFiles: number
}

// Pure transport bookkeeping: each is sent many times a second and says nothing about what was done.
const DEFAULT_EXCLUDED_METHODS = ['terminal.ackOutput', 'terminal.updateViewport']

export function auditTrailDirectory(userDataPath: string): string {
  return join(userDataPath, 'audit')
}

async function readConfigFile(directory: string): Promise<z.infer<typeof AuditTrailConfigFile>> {
  const text = await readFile(join(directory, 'config.json'), 'utf8').catch(() => null)
  if (text === null) {
    return {}
  }
  try {
    const parsed = AuditTrailConfigFile.safeParse(JSON.parse(text))
    if (parsed.success) {
      return parsed.data
    }
    console.error('[audit] Ignoring an invalid audit/config.json:', parsed.error.message)
  } catch (error) {
    console.error('[audit] Ignoring an unreadable audit/config.json:', error)
  }
  return {}
}

/** Null when this server keeps no audit trail. */
export async function loadAuditTrailConfig(
  userDataPath: string,
  env: Readonly<Record<string, string | undefined>>
): Promise<AuditTrailConfig | null> {
  const directory = auditTrailDirectory(userDataPath)
  const file = await readConfigFile(directory)
  const enabled = env.ORCA_AUDIT_LOG ? env.ORCA_AUDIT_LOG === '1' : file.enabled === true
  if (!enabled) {
    return null
  }
  return {
    directory: env.ORCA_AUDIT_DIR || join(directory, 'log'),
    forwardUrl: env.ORCA_AUDIT_FORWARD_URL || file.forwardUrl || null,
    forwardToken: env.ORCA_AUDIT_FORWARD_TOKEN || file.forwardToken || null,
    excludeMethods: file.excludeMethods ?? DEFAULT_EXCLUDED_METHODS,
    maxFileBytes: file.maxFileBytes ?? 50_000_000,
    maxFiles: file.maxFiles ?? 40
  }
}

export function isAuditExcludedMethod(method: string, excluded: readonly string[]): boolean {
  return excluded.some((entry) =>
    entry.endsWith('.') ? method.startsWith(entry) : method === entry
  )
}

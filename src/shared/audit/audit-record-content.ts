import { createHash } from 'node:crypto'

// A credential in the audit trail would let whoever reads the trail act as the device it names.
const SECRET_KEY =
  /token|secret|passw|passphrase|authorization|cookie|api[-_]?key|private[-_]?key|credential|pairingurl|webclienturl|^qr$/i
// File bytes are named by size and hash, never stored: a write is provable without a second copy of the file.
const FILE_CONTENT_KEY = /^(content|contents|text|data|chunk|bytes|patch|diff)$|base64$/i
const TERMINAL_CONTENT_KEY = /^(text|data|input|keys|output|buffer|lines|screen|content)$/i

const MAX_DEPTH = 12
const MAX_ARRAY_ITEMS = 200
const MAX_STRING_CHARS = 16_384
const MAX_NAMED_STRING_CHARS = 512
/** One record's params or result, serialized; larger ones keep a preview and a hash. */
export const AUDIT_MAX_VALUE_CHARS = 65_536
const PREVIEW_CHARS = 4_096

export type AuditOmittedContent = { omitted: 'content'; bytes: number; sha256?: string }

function isRecord(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function omitted(key: string, value: string): AuditOmittedContent {
  // The hash of the decoded bytes is the file's own hash, so it can be checked against the file.
  const bytes = /base64$/i.test(key) ? Buffer.from(value, 'base64') : Buffer.from(value, 'utf8')
  return { omitted: 'content', bytes: bytes.byteLength, sha256: sha256(bytes) }
}

export function isTerminalAuditMethod(method: string): boolean {
  return method.startsWith('terminal.') || method.startsWith('terminalDaemon.')
}

// A hash of a few typed keys can be guessed back, so terminal content is only counted.
type ContentRules = { contentKey: RegExp | null; maxStringChars: number; hashed: boolean }

function rulesFor(method: string): ContentRules {
  if (isTerminalAuditMethod(method)) {
    return {
      contentKey: TERMINAL_CONTENT_KEY,
      maxStringChars: MAX_NAMED_STRING_CHARS,
      hashed: false
    }
  }
  if (method.startsWith('files.')) {
    return { contentKey: FILE_CONTENT_KEY, maxStringChars: MAX_NAMED_STRING_CHARS, hashed: true }
  }
  return { contentKey: null, maxStringChars: MAX_STRING_CHARS, hashed: true }
}

function reduce(key: string, value: unknown, rules: ContentRules, depth: number): unknown {
  // Counters such as `inputTokens` are numbers; a credential never is.
  if (key && SECRET_KEY.test(key) && (typeof value === 'string' || isRecord(value))) {
    return '[redacted]'
  }
  if (typeof value === 'string') {
    const isContent = rules.contentKey?.test(key) === true
    if (!isContent && value.length <= rules.maxStringChars) {
      return value
    }
    const content = omitted(key, value)
    return rules.hashed ? content : { omitted: content.omitted, bytes: content.bytes }
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' || typeof value === 'symbol' ? undefined : value
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    const bytes = Buffer.from(
      value instanceof ArrayBuffer ? value : value.buffer,
      value instanceof ArrayBuffer ? 0 : value.byteOffset,
      value.byteLength
    )
    return rules.hashed
      ? { omitted: 'content', bytes: bytes.byteLength, sha256: sha256(bytes) }
      : { omitted: 'content', bytes: bytes.byteLength }
  }
  if (depth >= MAX_DEPTH) {
    return '[too deep]'
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => reduce(key, item, rules, depth + 1) ?? null)
    return value.length > MAX_ARRAY_ITEMS
      ? [...items, `[${value.length - MAX_ARRAY_ITEMS} more]`]
      : items
  }
  const reduced: Record<string, unknown> = {}
  for (const [childKey, child] of Object.entries(value)) {
    reduced[childKey] = reduce(childKey, child, rules, depth + 1)
  }
  return reduced
}

/**
 * What the audit trail keeps of one request's params, result or stream event: credentials
 * redacted, file and terminal content replaced by size and hash, and the whole bounded in size.
 */
export function auditContent(method: string, value: unknown): unknown {
  if (value === undefined) {
    return undefined
  }
  const reduced = reduce('', value, rulesFor(method), 0)
  const text = JSON.stringify(reduced)
  if (text === undefined || text.length <= AUDIT_MAX_VALUE_CHARS) {
    return reduced
  }
  return {
    truncated: true,
    chars: text.length,
    sha256: sha256(text),
    preview: text.slice(0, PREVIEW_CHARS)
  }
}

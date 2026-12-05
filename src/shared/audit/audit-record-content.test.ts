import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { AUDIT_MAX_VALUE_CHARS, auditContent } from './audit-record-content'

describe('what the audit trail keeps of a request', () => {
  it('never keeps a credential, file bytes or terminal content', () => {
    const fileBytes = Buffer.from('launch codes')
    const kept = JSON.stringify([
      auditContent('pairing.createOffer', {
        deviceId: 'device-1',
        pairingUrl: 'orca://pair#s3cr3t-offer',
        relay: { pairingUrl: 'orca://pair#s3cr3t-relay' },
        nested: [{ deviceToken: 's3cr3t-token', apiKey: 's3cr3t-key' }]
      }),
      auditContent('files.writeBase64Chunk', {
        relativePath: 'notes/plan.md',
        contentBase64: fileBytes.toString('base64')
      }),
      auditContent('files.read', { content: 'launch codes' }),
      auditContent('terminal.send', { terminal: 't1', text: 'hunter2\n' }),
      auditContent('agentSession.send', { prompt: 'fix the login bug', usage: { inputTokens: 12 } })
    ])

    expect(kept).not.toMatch(/s3cr3t|launch codes|hunter2/)
    expect(kept).not.toContain(fileBytes.toString('base64'))
    // What stays is enough to say who changed which file to which bytes, and what an agent was asked.
    expect(kept).toContain('notes/plan.md')
    expect(kept).toContain(createHash('sha256').update(fileBytes).digest('hex'))
    expect(kept).toContain('fix the login bug')
    expect(kept).toContain('"inputTokens":12')
    // A few typed keys could be guessed back from their hash.
    expect(JSON.stringify(auditContent('terminal.send', { text: 'y' }))).toBe(
      '{"text":{"omitted":"content","bytes":1}}'
    )
  })

  it('bounds one value however large the answer was', () => {
    const rows = Array.from({ length: 150 }, (_, index) => ({ index, note: 'x'.repeat(1_000) }))
    const kept = JSON.stringify(auditContent('github.listIssues', { rows }))
    expect(kept.length).toBeLessThan(AUDIT_MAX_VALUE_CHARS)
    expect(kept).toContain('"truncated":true')
  })
})

import {
  closeTestStores,
  createStore,
  testState,
  writeDataFile
} from '../../persistence-test-harness'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDefaultPersistedState } from '../../../../shared/orca-profiles/constants'

vi.mock('electron', () => ({
  app: { getPath: () => testState.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(plaintext, 'utf-8'),
    decryptString: (ciphertext: Buffer) => ciphertext.toString('utf-8')
  }
}))
vi.mock('../../../telemetry/client', () => ({ track: vi.fn() }))

async function loadWith(settings: Record<string, unknown>): Promise<boolean> {
  const defaults = getDefaultPersistedState(testState.dir)
  writeDataFile({ ...defaults, settings: { ...defaults.settings, ...settings } })
  return (await createStore()).getSettings().claudeOAuthUsageEnabled
}

beforeEach(() => {
  testState.dir = mkdtempSync(join(tmpdir(), 'orca-claude-usage-'))
})
afterEach(async () => {
  await closeTestStores()
  rmSync(testState.dir, { recursive: true, force: true })
})

it('turns Claude usage polling off once for a profile saved while it defaulted on', async () => {
  expect(getDefaultPersistedState(testState.dir).settings.claudeOAuthUsageEnabled).toBe(false)
  expect(
    await loadWith({ claudeOAuthUsageEnabled: true, claudeOAuthUsageDefaultOffMigrated: undefined })
  ).toBe(false)
})

it('keeps polling on for a profile that turned it on after the migration', async () => {
  expect(
    await loadWith({ claudeOAuthUsageEnabled: true, claudeOAuthUsageDefaultOffMigrated: true })
  ).toBe(true)
})

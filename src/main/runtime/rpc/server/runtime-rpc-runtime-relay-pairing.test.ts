// A runtime access link may carry Orca Relay, but only for a grant whose link was minted with it.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parsePairingCode } from '../../../../shared/remote-runtime/pairing/pairing'
import { getOrcaCloudAuthConfig } from '../../../orca-profiles/cloud-auth/profile-cloud-auth-config'
import { DesktopRelayService } from '../../mobile-cloud-relay/desktop-relay-service'
import { OrcaRuntimeService } from '../../orca-runtime'
import { denyRpcMethodForCaller } from '../callers/rpc-caller-scope'
import { createOwnerPairingOffer } from './pairing/pairing-offer-requests'
import { OrcaRuntimeRpcServer } from './runtime-rpc'
import type { MobileRelayPairingProvider } from './runtime-rpc-pairing-types'

const RELAY_HOST_ID = 'relayHostId00001'
const DIRECTOR_URL = 'https://director.example.com'
const NOW = 1_800_000_000_000
const INVITE_EXPIRES_AT = NOW + 60_000

function relayProvider(
  overrides: Partial<MobileRelayPairingProvider> = {}
): MobileRelayPairingProvider {
  return {
    createPairingRelay: async (relayDeviceId) => ({
      relay: {
        v: 1,
        directorUrl: DIRECTOR_URL,
        cellUrl: 'https://cell.example.com',
        assignmentEpoch: 1,
        relayHostId: RELAY_HOST_ID,
        inviteToken: 'A'.repeat(43),
        e2eeFraming: 2,
        inviteExpiresAt: INVITE_EXPIRES_AT
      },
      binding: {
        relayDirectorUrl: DIRECTOR_URL,
        relayHostId: RELAY_HOST_ID,
        relayDeviceId,
        ownerIdentityKey: 'owner',
        inviteExpiresAt: INVITE_EXPIRES_AT
      }
    }),
    onDeviceRevokeQueued: () => {},
    getEndpoints: async () => {
      throw new Error('unused')
    },
    provisionRelay: async () => {
      throw new Error('unused')
    },
    ...overrides
  }
}

async function withServer(
  run: (server: OrcaRuntimeRpcServer, userDataPath: string) => Promise<void>,
  options: { pinnedBindHost?: string } = {}
): Promise<void> {
  // Only Date: the offer schema checks invite expiry against now; server timers stay real.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  const userDataPath = mkdtempSync(join(tmpdir(), 'orca-runtime-relay-pairing-'))
  const server = new OrcaRuntimeRpcServer({
    runtime: new OrcaRuntimeService(),
    userDataPath,
    enableWebSocket: true,
    wsPort: 0,
    ...options
  })
  await server.start()
  try {
    await run(server, userDataPath)
  } finally {
    await server.stop()
    rmSync(userDataPath, { recursive: true, force: true })
  }
}

function pendingRevokes(server: OrcaRuntimeRpcServer): readonly { relayDeviceId: string }[] {
  return server.getRelayRevokeOutbox().pendingFor('owner', RELAY_HOST_ID, DIRECTOR_URL)
}

describe('runtime access links through Orca Relay', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('prints a Relay link beside an unchanged direct link for the same grant', async () => {
    await withServer(async (server) => {
      server.setMobileRelayPairingProvider(relayProvider())
      const offer = await server.createRuntimeRelayPairingOffer({ address: '127.0.0.1' })
      if (!offer.available || !offer.relay.available) {
        throw new Error('runtime Relay offer unavailable')
      }

      // Older clients refuse a runtime offer that carries Relay, so the direct link must not.
      const direct = parsePairingCode(offer.pairingUrl)!
      expect(direct.scope).toBe('runtime')
      expect(direct.relay).toBeUndefined()

      const relay = parsePairingCode(offer.relay.pairingUrl)!
      expect(relay).toMatchObject({
        scope: 'runtime',
        deviceToken: direct.deviceToken,
        endpoint: direct.endpoint,
        publicKeyB64: direct.publicKeyB64,
        pairedDeviceId: offer.deviceId,
        relay: { directorUrl: DIRECTOR_URL, relayHostId: RELAY_HOST_ID, e2eeFraming: 2 }
      })
      expect(offer.relay.inviteExpiresAt).toBe(INVITE_EXPIRES_AT)

      const registry = server.getDeviceRegistry()!
      // The binding names its director so a self-hosted relay switch can scope the cleanup.
      expect(registry.getDevice(offer.deviceId)?.relayBinding).toMatchObject({
        relayDirectorUrl: DIRECTOR_URL,
        relayHostId: RELAY_HOST_ID,
        relayDeviceId: offer.deviceId
      })
      expect(registry.isRelayEnabled(offer.deviceId)).toBe(true)
    })
  })

  it('keeps the direct link when the Relay invite cannot be minted', async () => {
    await withServer(async (server) => {
      server.setMobileRelayPairingProvider(
        relayProvider({
          createPairingRelay: async () => {
            throw new Error('relay offline')
          }
        })
      )
      const offer = await server.createRuntimeRelayPairingOffer({ address: '127.0.0.1' })
      if (!offer.available) {
        throw new Error('runtime offer unavailable')
      }
      expect(parsePairingCode(offer.pairingUrl)?.scope).toBe('runtime')
      expect(offer.relay).toMatchObject({
        available: false,
        failure: { code: 'relay_mint_failed' }
      })
      expect(server.getDeviceRegistry()!.isRelayEnabled(offer.deviceId)).toBe(false)
    })
  })

  it('refuses a Relay credential to a grant whose link was minted without Relay', async () => {
    await withServer(async (server, userDataPath) => {
      const direct = server.createPairingOffer({ address: '127.0.0.1', scope: 'runtime' })
      if (!direct.available) {
        throw new Error('runtime offer unavailable')
      }
      expect(server.getDeviceRegistry()!.isRelayEnabled(direct.deviceId)).toBe(false)

      const auth = getOrcaCloudAuthConfig({}, true, false, undefined)
      if (!auth.configured) {
        throw new Error('auth config unavailable')
      }
      const service = new DesktopRelayService({
        authConfig: auth.config,
        userDataPath,
        appVersion: '0.0.0-test',
        runtimeRpc: server,
        onStatus: () => {}
      })
      try {
        const context = {
          deviceId: direct.deviceId,
          connectionId: 'connection-1',
          transport: { transport: 'direct' as const }
        }
        // An authenticated direct socket may install a credential, so the grant itself must gate it.
        await expect(
          service.provisionRelay(context, {
            reqId: 'install-request-1',
            newResumeTokenHash: 'A'.repeat(43)
          })
        ).rejects.toThrow('relay_disabled_for_device')
        await expect(service.getEndpoints(context, {})).resolves.toEqual({ v: 1, relay: null })
      } finally {
        service.stop()
      }
    })
  })

  it('lets a paired Orca reach only its own Relay credential calls, not pairing administration', () => {
    const paired = { kind: 'runtime-paired', grants: [], relayCredentialSelf: true } as const
    expect(
      denyRpcMethodForCaller(paired, 'pairing.getEndpoints', 'pairing-admin', undefined)
    ).toBeNull()
    expect(
      denyRpcMethodForCaller(paired, 'pairing.provisionRelay', 'pairing-admin', undefined)
    ).toBeNull()
    expect(
      denyRpcMethodForCaller(paired, 'pairing.createOffer', 'pairing-admin', undefined)
    ).toContain('pairing-admin')
  })

  it('queues the cloud credential revoke when the grant is revoked or its link rotated', async () => {
    await withServer(async (server) => {
      server.setMobileRelayPairingProvider(relayProvider())
      const first = await server.createRuntimeRelayPairingOffer({ address: '127.0.0.1' })
      if (!first.available) {
        throw new Error('runtime offer unavailable')
      }
      const rotated = await server.createRuntimeRelayPairingOffer({
        address: '127.0.0.1',
        rotate: true
      })
      if (!rotated.available) {
        throw new Error('rotated runtime offer unavailable')
      }
      expect(rotated.deviceId).not.toBe(first.deviceId)
      expect(pendingRevokes(server).map((item) => item.relayDeviceId)).toEqual([first.deviceId])

      server.getDeviceRegistry()!.updateLastSeen(rotated.deviceId)
      expect(server.revokeRuntimeAccess(rotated.deviceId)).toBe(true)
      expect(pendingRevokes(server).map((item) => item.relayDeviceId)).toEqual([
        first.deviceId,
        rotated.deviceId
      ])
    })
  })

  it('takes Relay away from a runtime grant on a relay-server switch but keeps its direct access', async () => {
    await withServer(async (server) => {
      server.setMobileRelayPairingProvider(relayProvider())
      const offer = await server.createRuntimeRelayPairingOffer({ address: '127.0.0.1' })
      if (!offer.available) {
        throw new Error('runtime offer unavailable')
      }
      const token = parsePairingCode(offer.pairingUrl)!.deviceToken
      const registry = server.getDeviceRegistry()!
      registry.updateLastSeen(offer.deviceId)

      await server.revokeCloudRelayPairings(DIRECTOR_URL)

      expect(registry.validateToken(token)?.deviceId).toBe(offer.deviceId)
      expect(registry.getDevice(offer.deviceId)?.relayBinding).toBeUndefined()
      expect(registry.isRelayEnabled(offer.deviceId)).toBe(false)
      expect(pendingRevokes(server).map((item) => item.relayDeviceId)).toEqual([offer.deviceId])
    })
  })

  it('offers a loopback-pinned host through Relay alone, without widening its bind', async () => {
    await withServer(
      async (server) => {
        server.setMobileRelayPairingProvider(relayProvider())
        const noRouteLookup = async (): Promise<null> => null

        const direct = await createOwnerPairingOffer(server, { scope: 'runtime' }, noRouteLookup)
        expect(direct).toMatchObject({ available: false, reason: 'invalid_advertised_endpoint' })

        const offer = await createOwnerPairingOffer(
          server,
          { scope: 'runtime', relay: true },
          noRouteLookup
        )
        expect(offer).toMatchObject({
          available: true,
          scope: 'runtime',
          endpoint: null,
          webClientUrl: null,
          relay: { available: true, inviteExpiresAt: INVITE_EXPIRES_AT }
        })
        expect(new URL(server.getWebSocketEndpoint()!).hostname).toBe('127.0.0.1')
      },
      { pinnedBindHost: '127.0.0.1' }
    )
  })
})

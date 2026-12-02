// One Orca reaching another through Orca Relay: a real host server, a local stand-in for the relay cell.
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import {
  createEnvironmentFromPairingOffer,
  type KnownRuntimeEnvironment
} from '../../../../shared/remote-runtime/host-catalog/runtime-environments'
import { parsePairingCode } from '../../../../shared/remote-runtime/pairing/pairing'
import type { PairedRuntimeConnection } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import type { MobileRelayEndpoint } from '../../../../shared/remote-runtime/relay/mobile-relay-credential-contract'
import { sendRemoteRuntimeRequestOnSocket } from '../../../../shared/remote-runtime/requests/remote-runtime-request-socket'
import type { RuntimeStatus } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { deriveRelayHostId } from '../../../runtime/mobile-cloud-relay/director/relay-http-client'
import { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import { OrcaRuntimeRpcServer } from '../../../runtime/rpc/server/runtime-rpc'
import { CloudRelayTransport } from '../../../runtime/rpc/transports/relay-transport'
import { pairRuntimeEnvironmentThroughRelay } from './runtime-environment-relay-pairing'
import {
  configureRuntimeEnvironmentRelayRoutes,
  getRuntimeEnvironmentRelayFailure,
  getRuntimeEnvironmentRoute,
  getRuntimeEnvironmentRouteConnection,
  saveRuntimeEnvironmentRelayRoute
} from './runtime-environment-relay-route'
import {
  resetRuntimeEnvironmentRelayRouteStoreForTests,
  runtimeEnvironmentRelayRoutesSettled,
  type RuntimeEnvironmentRelayRoute
} from './runtime-environment-relay-route-store'

const INVITE_TOKEN = 'I'.repeat(43)
const DIRECTOR_URL = 'https://director.example.com'
const CELL_URL = 'https://cell.example.com'
const NOW = 1_800_000_000_000

type Cleanup = () => Promise<void> | void

function hashCredential(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('base64url')
}

async function listen(server: WebSocketServer): Promise<number> {
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('expected a local TCP address')
  }
  return address.port
}

function forward(to: WebSocket, raw: RawData, isBinary: boolean): void {
  if (to.readyState === to.OPEN) {
    to.send(raw, { binary: isBinary })
  }
}

async function startServer(cleanups: Cleanup[]): Promise<OrcaRuntimeRpcServer> {
  const userDataPath = mkdtempSync(join(tmpdir(), 'orca-runtime-relay-host-'))
  const server = new OrcaRuntimeRpcServer({
    runtime: new OrcaRuntimeService(),
    userDataPath,
    enableWebSocket: true,
    wsPort: 0
  })
  await server.start()
  cleanups.push(async () => {
    await server.stop()
    rmSync(userDataPath, { recursive: true, force: true })
  })
  return server
}

/** A host server whose Relay provider and relay cell are local stand-ins. */
async function startRelayedHost(cleanups: Cleanup[]) {
  const server = await startServer(cleanups)
  const keypair = server.getE2EEKeypair()!
  const relayHostId = deriveRelayHostId(keypair.publicKey)
  const cell = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false })
  const port = await listen(cell)
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const client of cell.clients) {
          client.terminate()
        }
        cell.close(() => resolve())
      })
  )
  const endpoint: MobileRelayEndpoint = {
    v: 1,
    directorUrl: DIRECTOR_URL,
    cellUrl: CELL_URL,
    assignmentEpoch: 1,
    relayHostId,
    e2eeFraming: 2
  }
  let inviteDeviceId: string | null = null
  const installed = new Map<string, { relayDeviceId: string; reqId: string }>()
  const waitingClients = new Map<string, WebSocket>()
  let connections = 0

  const transport = new CloudRelayTransport({
    cellUrl: `http://127.0.0.1:${port}`,
    relayHostId,
    generation: 1
  })
  server
    .getMobileSocketWiring()!
    .attachTransport(transport, (socket) => transport.metadataFor(socket))
  await transport.start()
  cleanups.push(() => transport.stop())

  cell.on('connection', (socket, request) => {
    const hostData = /^\/v1\/host\/data\/(.+)$/.exec(request.url ?? '')
    if (hostData) {
      socket.once('message', () => {
        const client = waitingClients.get(hostData[1]!)
        waitingClients.delete(hostData[1]!)
        if (!client) {
          socket.close()
          return
        }
        socket.on('message', (raw, isBinary) => forward(client, raw, isBinary))
        client.on('message', (raw, isBinary) => forward(socket, raw, isBinary))
        socket.once('close', () => client.close())
        client.once('close', () => socket.close())
        const kind = client === inviteClient ? 'invite' : 'resume'
        client.send(
          JSON.stringify(
            kind === 'invite'
              ? {
                  type: 'relay-hello',
                  ok: true,
                  credentialKind: 'invite',
                  leaseExpiresAt: NOW + 60_000
                }
              : {
                  type: 'relay-hello',
                  ok: true,
                  credentialKind: 'resume',
                  leaseExpiresAt: NOW + 60_000,
                  acceptedCredentialVersion: 1,
                  acceptedAs: 'current',
                  resumeExpiresAt: NOW + 30 * 24 * 60 * 60 * 1000
                }
          )
        )
      })
      return
    }
    socket.once('message', (raw) => {
      const auth: unknown = JSON.parse(raw.toString())
      const credential =
        typeof auth === 'object' &&
        auth !== null &&
        'credential' in auth &&
        typeof auth.credential === 'string'
          ? auth.credential
          : ''
      const resume = installed.get(hashCredential(credential))
      const relayDeviceId =
        credential === INVITE_TOKEN && inviteDeviceId ? inviteDeviceId : resume?.relayDeviceId
      if (!relayDeviceId) {
        socket.close(4401, 'bad credential')
        return
      }
      if (credential === INVITE_TOKEN) {
        inviteClient = socket
      }
      const connId = `connection-${++connections}`
      waitingClients.set(connId, socket)
      void transport.openConnection({
        connId,
        connTicket: 'A'.repeat(43),
        kind: credential === INVITE_TOKEN ? 'invite' : 'resume',
        relayDeviceId,
        attachDeadlineMs: 5_000
      })
    })
  })
  let inviteClient: WebSocket | null = null

  server.setMobileRelayPairingProvider({
    createPairingRelay: async (relayDeviceId) => {
      inviteDeviceId = relayDeviceId
      const inviteExpiresAt = NOW + 5 * 60_000
      return {
        relay: {
          v: 1,
          directorUrl: DIRECTOR_URL,
          cellUrl: CELL_URL,
          assignmentEpoch: 1,
          relayHostId,
          inviteToken: INVITE_TOKEN,
          e2eeFraming: 2,
          inviteExpiresAt
        },
        binding: {
          relayDirectorUrl: DIRECTOR_URL,
          relayHostId,
          relayDeviceId,
          ownerIdentityKey: 'owner',
          inviteExpiresAt
        }
      }
    },
    onDeviceRevokeQueued: () => {},
    provisionRelay: async (context, params) => {
      if (!server.getDeviceRegistry()!.isRelayEnabled(context.deviceId)) {
        throw new Error('relay_disabled_for_device')
      }
      installed.set(params.newResumeTokenHash, {
        relayDeviceId: context.deviceId,
        reqId: params.reqId
      })
      return {
        v: 1,
        reqId: params.reqId,
        authorizationMode:
          context.transport.transport === 'direct' ? 'authenticated-direct' : 'relay-basis',
        currentVersion: 1,
        resumeExpiresAt: NOW + 30 * 24 * 60 * 60 * 1000
      }
    },
    getEndpoints: async (_context, params) => ({
      v: 1,
      relay: endpoint,
      ...(params.installReqId
        ? {
            installStatus: {
              v: 1,
              reqId: params.installReqId,
              state: 'committed',
              result: {
                v: 1,
                reqId: params.installReqId,
                authorizationMode: 'relay-basis',
                currentVersion: 1,
                resumeExpiresAt: NOW + 30 * 24 * 60 * 60 * 1000
              }
            }
          }
        : {})
    })
  })

  return {
    server,
    relayHostId,
    connectUrl: (_baseUrl: string, hostId: string) => `ws://127.0.0.1:${port}/v1/connect/${hostId}`,
    forgetCredentials: () => installed.clear()
  }
}

function status(connection: PairedRuntimeConnection) {
  return sendRemoteRuntimeRequestOnSocket<RuntimeStatus>(connection, 'status.get', undefined, 8_000)
}

function environmentAt(
  offer: NonNullable<ReturnType<typeof parsePairingCode>>,
  endpoint: string
): KnownRuntimeEnvironment {
  return createEnvironmentFromPairingOffer({
    id: 'environment-1',
    name: 'Other Orca',
    now: NOW,
    offer: { ...offer, endpoint }
  })
}

describe('reaching a paired Orca through Orca Relay', () => {
  const cleanups: Cleanup[] = []

  beforeEach(() => {
    // Only Date: the offer schema checks invite expiry against now; sockets and timers stay real.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })

  afterEach(async () => {
    vi.useRealTimers()
    await configureRuntimeEnvironmentRelayRoutes(null)
    await runtimeEnvironmentRelayRoutesSettled()
    resetRuntimeEnvironmentRelayRouteStoreForTests()
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup()
    }
  })

  async function pairOverRelay(host: Awaited<ReturnType<typeof startRelayedHost>>) {
    const offered = await host.server.createRuntimeRelayPairingOffer({ address: '127.0.0.1' })
    if (!offered.available || !offered.relay.available) {
      throw new Error('runtime Relay offer unavailable')
    }
    const offer = parsePairingCode(offered.relay.pairingUrl)!
    const paired = await pairRuntimeEnvironmentThroughRelay(offer, offer.relay!, {
      // As from another network: the paired address is never tried.
      directUsable: false,
      connectUrl: host.connectUrl
    })
    if (!paired.ok) {
      throw new Error(`pairing failed: ${paired.message}`)
    }
    cleanups.push(paired.release)
    return { offer, paired }
  }

  async function configureRoutes(
    host: Awaited<ReturnType<typeof startRelayedHost>>,
    route: RuntimeEnvironmentRelayRoute
  ) {
    const userDataPath = mkdtempSync(join(tmpdir(), 'orca-runtime-relay-client-'))
    cleanups.push(() => rmSync(userDataPath, { recursive: true, force: true }))
    const onRouteChanged = vi.fn()
    await configureRuntimeEnvironmentRelayRoutes({
      userDataPath: () => userDataPath,
      onRouteChanged,
      connectUrl: host.connectUrl
    })
    saveRuntimeEnvironmentRelayRoute('environment-1', route)
    return onRouteChanged
  }

  it('pairs through the invite and installs a Relay credential of its own', async () => {
    const host = await startRelayedHost(cleanups)
    const { offer, paired } = await pairOverRelay(host)

    expect(paired.runtimeStatus.runtimeId).toBeTruthy()
    expect(paired.route).toMatchObject({
      hostPublicKeyB64: offer.publicKeyB64,
      pairedDeviceId: offer.pairedDeviceId,
      endpoint: { relayHostId: host.relayHostId, directorUrl: DIRECTOR_URL }
    })
    // The connection pairing hands back keeps working on the new credential, not the spent invite.
    expect(paired.connection.relay).toEqual({ relayHostId: host.relayHostId })
    await expect(status(paired.connection)).resolves.toMatchObject({ ok: true })
  })

  it('refuses a Relay credential to a link minted without Relay', async () => {
    const host = await startRelayedHost(cleanups)
    const direct = host.server.createPairingOffer({ address: '127.0.0.1', scope: 'runtime' })
    if (!direct.available) {
      throw new Error('runtime offer unavailable')
    }
    const offer = parsePairingCode(direct.pairingUrl)!
    const reply = await sendRemoteRuntimeRequestOnSocket(
      { ...directConnection(offer), endpoint: offer.endpoint },
      'pairing.provisionRelay',
      { reqId: 'install-1', newResumeTokenHash: 'A'.repeat(43) },
      8_000
    )
    expect(reply).toMatchObject({ ok: false })
  })

  it('stays on the paired address while the paired host answers there', async () => {
    const host = await startRelayedHost(cleanups)
    const { offer, paired } = await pairOverRelay(host)
    const onRouteChanged = await configureRoutes(host, paired.route!)

    // 127.0.0.1 is loopback, which only a tunnel dependency makes dialable.
    const environment: KnownRuntimeEnvironment = {
      ...environmentAt(offer, offer.endpoint),
      connectionDependency: 'ssh-tunnel'
    }
    const connection = getRuntimeEnvironmentRouteConnection(environment)
    expect(connection.endpoint).toBe(offer.endpoint)
    expect(connection.relay).toBeUndefined()
    await expect(status(connection)).resolves.toMatchObject({ ok: true })
    await vi.waitFor(() => expect(getRuntimeEnvironmentRoute('environment-1')).toBe('direct'))
    expect(onRouteChanged).not.toHaveBeenCalled()
  })

  it('moves to Relay when the paired address answers as a different server', async () => {
    const host = await startRelayedHost(cleanups)
    const { offer, paired } = await pairOverRelay(host)
    const onRouteChanged = await configureRoutes(host, paired.route!)
    const impostor = await startServer(cleanups)

    const environment: KnownRuntimeEnvironment = {
      ...environmentAt(offer, impostor.getWebSocketEndpoint()!),
      connectionDependency: 'ssh-tunnel'
    }
    // The address is tried first; the server there cannot prove the paired key.
    expect(getRuntimeEnvironmentRouteConnection(environment).relay).toBeUndefined()
    await vi.waitFor(() => expect(onRouteChanged).toHaveBeenCalledWith('environment-1'))
    expect(getRuntimeEnvironmentRoute('environment-1')).toBe('relay')

    const connection = getRuntimeEnvironmentRouteConnection(environment)
    expect(connection.relay).toEqual({ relayHostId: host.relayHostId })
    expect(connection.hostPublicKeyB64).toBe(offer.publicKeyB64)
    const reply = await status(connection)
    expect(reply).toMatchObject({ ok: true })
    const hostStatus = await status({ ...directConnection(offer), endpoint: offer.endpoint })
    expect(reply.ok && hostStatus.ok && reply.result.runtimeId).toBe(
      hostStatus.ok && hostStatus.result.runtimeId
    )
  })

  it('dials Relay at once for an address only the server itself can reach, and reports a refused credential', async () => {
    const host = await startRelayedHost(cleanups)
    const { offer, paired } = await pairOverRelay(host)
    await configureRoutes(host, paired.route!)

    const environment = environmentAt(offer, 'ws://127.0.0.1:1')
    const connection = getRuntimeEnvironmentRouteConnection(environment)
    expect(connection.relay).toEqual({ relayHostId: host.relayHostId })
    await expect(status(connection)).resolves.toMatchObject({ ok: true })

    // The host revoked the grant, or took Relay away from it: the relay no longer knows the token.
    host.forgetCredentials()
    await expect(status(getRuntimeEnvironmentRouteConnection(environment))).rejects.toThrow()
    expect(getRuntimeEnvironmentRelayFailure('environment-1')).toEqual({
      kind: 'credential-refused'
    })
  })
})

function directConnection(
  offer: NonNullable<ReturnType<typeof parsePairingCode>>
): PairedRuntimeConnection {
  return {
    endpoint: offer.endpoint,
    hostPublicKeyB64: offer.publicKeyB64,
    credential: { kind: 'token', deviceToken: offer.deviceToken },
    ...(offer.pairedDeviceId ? { pairedDeviceId: offer.pairedDeviceId } : {})
  }
}

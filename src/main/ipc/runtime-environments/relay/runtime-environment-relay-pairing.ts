import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { publicKeyFromBase64 } from '../../../../shared/remote-runtime/e2ee/node/e2ee-crypto'
import type {
  PairingOffer,
  PairingRelay
} from '../../../../shared/remote-runtime/pairing/mobile-relay-pairing-offer'
import {
  pairedRuntimeConnectionFromOffer,
  type PairedRuntimeConnection
} from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import {
  verifyRemotePairingRuntimeStatus,
  type RemotePairingFailure
} from '../../../../shared/remote-runtime/pairing/remote-pairing-verification'
import { ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES } from '../../../../shared/remote-runtime/protocol/electron-remote-runtime-client-capabilities'
import {
  DeviceCredentialInstalledSchema,
  PairingGetEndpointsResultSchema,
  type MobileRelayEndpoint
} from '../../../../shared/remote-runtime/relay/mobile-relay-credential-contract'
import { RemoteRuntimeClientError } from '../../../../shared/remote-runtime/remote-runtime-client-error'
import { sendRemoteRuntimeRequestOnSocket } from '../../../../shared/remote-runtime/requests/remote-runtime-request-socket'
import type { RuntimeStatus } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { deriveRelayHostId } from '../../../runtime/mobile-cloud-relay/director/relay-http-client'
import type {
  RuntimeRelayCredential,
  RuntimeRelayLegFailure
} from './runtime-environment-relay-leg'
import type { RuntimeEnvironmentRelayRoute } from './runtime-environment-relay-route-store'
import { RuntimeEnvironmentRelayTunnel } from './runtime-environment-relay-tunnel'

// Short: an address that does not answer is exactly what the Relay half of the link is for.
const DIRECT_ATTEMPT_TIMEOUT_MS = 4_000
const RELAY_REQUEST_TIMEOUT_MS = 20_000

export type RuntimeRelayPairing = {
  ok: true
  runtimeStatus: RuntimeStatus
  /** Null when the server was reached directly but could not issue a Relay credential. */
  route: RuntimeEnvironmentRelayRoute | null
  /** The path that worked, for the calls that finish pairing. */
  connection: PairedRuntimeConnection
  /** Closes the tunnels pairing dialed through; call once pairing has finished. */
  release: () => void
}

export type RuntimeRelayPairingOptions = {
  /** False for an address that only reaches the server from the server itself. */
  directUsable: boolean
  // Tests dial a local plain-ws relay; production always forces wss.
  connectUrl?: (baseUrl: string, relayHostId: string) => string
}

// Why the text, not the bytes: the relay stores a digest of the serialized bearer it receives.
export function hashRuntimeRelayCredential(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('base64url')
}

class PairingRefused extends Error {
  constructor(readonly failure: RemotePairingFailure) {
    super(failure.message)
  }
}

/**
 * Pairs with a link that carries Orca Relay: verifies the server at its address when that answers
 * as the paired host and through Relay otherwise, then installs this computer's own Relay credential.
 */
export async function pairRuntimeEnvironmentThroughRelay(
  offer: PairingOffer,
  relay: PairingRelay,
  options: RuntimeRelayPairingOptions
): Promise<RuntimeRelayPairing | RemotePairingFailure> {
  let hostPublicKey: Uint8Array
  try {
    hostPublicKey = publicKeyFromBase64(offer.publicKeyB64)
  } catch {
    return failure('access-link-invalid', 'This access link contains invalid connection details.')
  }
  const pairedDeviceId = offer.pairedDeviceId
  // A tampered link could aim Relay at another host; E2EE would refuse it later, but fail clearly now.
  if (!pairedDeviceId || deriveRelayHostId(hostPublicKey) !== relay.relayHostId) {
    return failure('access-link-invalid', 'This access link contains invalid Orca Relay details.')
  }
  const direct = pairedRuntimeConnectionFromOffer(offer)
  const endpoint: MobileRelayEndpoint = {
    v: 1,
    directorUrl: relay.directorUrl,
    cellUrl: relay.cellUrl,
    assignmentEpoch: relay.assignmentEpoch,
    relayHostId: relay.relayHostId,
    e2eeFraming: 2
  }
  const tunnels: RuntimeEnvironmentRelayTunnel[] = []
  const release = (): void => tunnels.forEach((tunnel) => tunnel.dispose())
  let relayFailure: RuntimeRelayLegFailure | null = null
  const through = (credential: RuntimeRelayCredential): PairedRuntimeConnection => {
    const tunnel = new RuntimeEnvironmentRelayTunnel({
      leg: () => ({ endpoint, credential, connectUrl: options.connectUrl }),
      onLegFailure: (legFailure) => {
        relayFailure = legFailure
      }
    })
    tunnels.push(tunnel)
    return { ...direct, endpoint: tunnel.endpoint, relay: { relayHostId: relay.relayHostId } }
  }
  const token = randomBytes(32).toString('base64url')
  const reqId = `install-${randomUUID()}`
  const install = { reqId, newResumeTokenHash: hashRuntimeRelayCredential(token) }
  try {
    const directStatus = options.directUsable ? await readDirectStatus(direct) : null
    if (directStatus && !directStatus.ok) {
      return directStatus
    }
    let runtimeStatus = directStatus?.runtimeStatus ?? null
    let installReply: Awaited<ReturnType<typeof sendRemoteRuntimeRequestOnSocket>>
    try {
      // The invite is spent by one socket, so the server is verified and the credential installed on it.
      installReply = await sendRemoteRuntimeRequestOnSocket(
        runtimeStatus ? direct : through({ kind: 'invite', token: relay.inviteToken }),
        'pairing.provisionRelay',
        install,
        RELAY_REQUEST_TIMEOUT_MS,
        undefined,
        runtimeStatus
          ? undefined
          : (response) => {
              const verified = response.ok
                ? verifyRemotePairingRuntimeStatus(response.result)
                : failure('connection-interrupted', response.error.message)
              if (!verified.ok) {
                throw new PairingRefused(verified)
              }
              runtimeStatus = verified.runtimeStatus
            },
        undefined,
        ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES
      )
    } catch (error) {
      if (directStatus) {
        // The address works; Relay is an extra this server could not give right now.
        return {
          ok: true,
          runtimeStatus: directStatus.runtimeStatus,
          route: null,
          connection: direct,
          release
        }
      }
      release()
      return describeRelayPairingError(error, relayFailure)
    }
    if (!runtimeStatus) {
      release()
      return failure('connection-interrupted', 'The Orca server did not report its status.')
    }
    const working = directStatus ? direct : through({ kind: 'resume', token })
    const route = installReply.ok
      ? await confirmInstalledRoute(working, installReply.result, {
          reqId,
          token,
          hostPublicKeyB64: offer.publicKeyB64,
          pairedDeviceId
        })
      : null
    if (!route && !directStatus) {
      release()
      return failure(
        'connection-interrupted',
        installReply.ok
          ? 'Orca Relay did not confirm the new credential.'
          : `The Orca server did not issue an Orca Relay credential (${installReply.error.code}).`
      )
    }
    return { ok: true, runtimeStatus, route, connection: working, release }
  } catch (error) {
    release()
    throw error
  }
}

async function readDirectStatus(
  direct: PairedRuntimeConnection
): Promise<{ ok: true; runtimeStatus: RuntimeStatus } | RemotePairingFailure | null> {
  try {
    const response = await sendRemoteRuntimeRequestOnSocket<RuntimeStatus>(
      direct,
      'status.get',
      undefined,
      DIRECT_ATTEMPT_TIMEOUT_MS,
      undefined,
      undefined,
      undefined,
      ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES
    )
    return response.ok ? verifyRemotePairingRuntimeStatus(response.result) : null
  } catch (error) {
    // Only the paired host can refuse this token under its key; any other miss leaves Relay to try.
    return isAccessRefusal(error) ? expiredLinkFailure() : null
  }
}

async function confirmInstalledRoute(
  connection: PairedRuntimeConnection,
  installResult: unknown,
  binding: { reqId: string; token: string; hostPublicKeyB64: string; pairedDeviceId: string }
): Promise<RuntimeEnvironmentRelayRoute | null> {
  const installed = DeviceCredentialInstalledSchema.safeParse(installResult)
  if (!installed.success) {
    return null
  }
  try {
    const reply = await sendRemoteRuntimeRequestOnSocket(
      connection,
      'pairing.getEndpoints',
      { installReqId: binding.reqId },
      RELAY_REQUEST_TIMEOUT_MS,
      undefined,
      undefined,
      undefined,
      ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES
    )
    const endpoints = reply.ok ? PairingGetEndpointsResultSchema.safeParse(reply.result) : null
    // Only the committed install record proves the cloud now accepts this token.
    if (
      !endpoints?.success ||
      endpoints.data.installStatus?.state !== 'committed' ||
      !endpoints.data.relay
    ) {
      return null
    }
    return {
      hostPublicKeyB64: binding.hostPublicKeyB64,
      pairedDeviceId: binding.pairedDeviceId,
      endpoint: endpoints.data.relay,
      credential: {
        token: binding.token,
        version: installed.data.currentVersion,
        expiresAt: installed.data.resumeExpiresAt
      }
    }
  } catch {
    return null
  }
}

function describeRelayPairingError(
  error: unknown,
  relayFailure: RuntimeRelayLegFailure | null
): RemotePairingFailure {
  if (error instanceof PairingRefused) {
    return error.failure
  }
  if (isAccessRefusal(error) || relayFailure?.kind === 'credential-refused') {
    return expiredLinkFailure()
  }
  if (error instanceof RemoteRuntimeClientError && error.pairingStage === 'host-identity') {
    return failure(
      'host-identity-mismatch',
      'Orca Relay reached a server that does not match this access link.'
    )
  }
  if (relayFailure?.kind === 'host-offline') {
    return failure(
      'host-unreachable',
      'The Orca server is not connected to Orca Relay. Confirm it is running and signed in, then generate a new link.'
    )
  }
  const detail =
    relayFailure?.kind === 'unreachable'
      ? relayFailure.message
      : error instanceof Error
        ? error.message
        : String(error)
  return failure('host-unreachable', `Cannot reach the Orca server through Orca Relay (${detail}).`)
}

function isAccessRefusal(error: unknown): boolean {
  return (
    error instanceof RemoteRuntimeClientError &&
    (error.code === 'unauthorized' || error.pairingStage === 'access-grant')
  )
}

function expiredLinkFailure(): RemotePairingFailure {
  return failure(
    'access-link-invalid',
    'This access link has expired or was already used. Generate a new link on the Orca server.'
  )
}

function failure(kind: RemotePairingFailure['kind'], message: string): RemotePairingFailure {
  return { ok: false, kind, message }
}

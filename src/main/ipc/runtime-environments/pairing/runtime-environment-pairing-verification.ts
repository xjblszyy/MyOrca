import { pairedRuntimeConnectionFromOffer } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import {
  addOrUpdateEnvironmentFromPairingCode,
  resolveEnvironment,
  updateEnvironmentFromPairingCode
} from '../../../../shared/remote-runtime/host-store/runtime-environment-store'
import { RuntimeEnvironmentStoreError } from '../../../../shared/remote-runtime/host-store/runtime-environment-store-records'
import {
  parseHostAccessLink,
  type ParsedHostAccessLink
} from '../../../../shared/remote-runtime/pairing/remote-pairing-address'
import {
  verifyRemotePairingRuntimeStatus,
  type RemotePairingFailure,
  type VerifyAndAddRuntimeEnvironmentResult
} from '../../../../shared/remote-runtime/pairing/remote-pairing-verification'
import { RemoteRuntimeClientError } from '../../../../shared/remote-runtime/remote-runtime-client-error'
import { exchangeSavedEnvironmentPairing } from '../../../../shared/remote-runtime/host-store/runtime-environment-pairing-exchange'
import { sendRemoteRuntimeRequestOnSocket } from '../../../../shared/remote-runtime/requests/remote-runtime-request-socket'
import { ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES } from '../../../../shared/remote-runtime/protocol/electron-remote-runtime-client-capabilities'
import {
  getPreferredPairingOffer,
  isEphemeralVmRuntimeEnvironment,
  redactRuntimeEnvironment
} from '../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { RuntimeStatus } from '../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { encodePairingOffer } from '../../../../shared/remote-runtime/pairing/pairing'
import type { PairingOffer } from '../../../../shared/remote-runtime/pairing/mobile-relay-pairing-offer'
import {
  pairRuntimeEnvironmentThroughRelay,
  type RuntimeRelayPairing
} from '../relay/runtime-environment-relay-pairing'
import {
  forgetRuntimeEnvironmentRelayRoute,
  saveRuntimeEnvironmentRelayRoute
} from '../relay/runtime-environment-relay-route'
import {
  remoteServerPairingFailureText,
  type RemoteServerPairingFailureCode
} from '../../../../shared/remote-runtime/pairing/remote-server-pairing-failure-copy'

type VerifyAndAddRuntimeEnvironmentArgs = {
  name: string
  pairingCode: string
  allowLoopback?: boolean
}

type VerifiedPairingCode = {
  ok: true
  link: ParsedHostAccessLink
  runtimeStatus: RuntimeStatus
  /** Present for a link that carries Orca Relay. */
  relay?: Pick<RuntimeRelayPairing, 'route' | 'connection' | 'release'>
}

/** Proves a pairing link reaches a compatible host that accepts it, without saving anything. */
async function verifyPairingCode(
  pairingCode: string,
  allowLoopback: boolean | undefined
): Promise<VerifiedPairingCode | RemotePairingFailure> {
  const parsed = parseHostAccessLink(pairingCode)
  if (!parsed.ok) {
    return { ok: false, kind: 'access-link-invalid', message: parsed.message }
  }
  const relay = parsed.value.pairing.relay
  if (relay) {
    // Relay, not a tunnel, reaches a host that advertises only its own loopback.
    const paired = await pairRuntimeEnvironmentThroughRelay(parsed.value.pairing, relay, {
      directUsable: parsed.value.endpointKind !== 'loopback' || allowLoopback === true
    })
    return paired.ok
      ? { ok: true, link: parsed.value, runtimeStatus: paired.runtimeStatus, relay: paired }
      : paired
  }
  if (parsed.value.endpointKind === 'loopback' && !allowLoopback) {
    return {
      ok: false,
      kind: 'host-unreachable',
      message: 'This access link points back to this device.'
    }
  }
  try {
    const response = await sendRemoteRuntimeRequestOnSocket<RuntimeStatus>(
      pairedRuntimeConnectionFromOffer(parsed.value.pairing),
      'status.get',
      undefined,
      15_000,
      undefined,
      undefined,
      undefined,
      ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES,
      undefined,
      undefined
    )
    if (!response.ok) {
      return {
        ok: false,
        kind: 'connection-interrupted',
        message: response.error.message
      }
    }
    const statusVerification = verifyRemotePairingRuntimeStatus(response.result)
    if (!statusVerification.ok) {
      return statusVerification
    }
    return {
      ok: true,
      link: parsed.value,
      runtimeStatus: statusVerification.runtimeStatus
    }
  } catch (error) {
    return classifyPairingVerificationError(error, parsed.value.displayEndpoint)
  }
}

export async function verifyAndAddRuntimeEnvironmentFromPairingCode(
  userDataPath: string,
  args: VerifyAndAddRuntimeEnvironmentArgs
): Promise<VerifyAndAddRuntimeEnvironmentResult> {
  const verified = await verifyPairingCode(args.pairingCode, args.allowLoopback)
  if (!verified.ok) {
    return verified
  }
  const { link, runtimeStatus } = verified
  const usesSshTunnel = link.endpointKind === 'loopback' && args.allowLoopback === true
  const pairing = verifiedPairing(args.pairingCode, verified)
  let outcome: Awaited<ReturnType<typeof addOrUpdateEnvironmentFromPairingCode>>
  let environment: Awaited<ReturnType<typeof exchangeSavedEnvironmentPairing>>
  try {
    outcome = await addOrUpdateEnvironmentFromPairingCode(userDataPath, {
      ...args,
      pairingCode: pairing.pairingCode,
      // Only a verified key match permits updating an existing server identity.
      runtimeId: runtimeStatus.runtimeId,
      hostPlatform: runtimeStatus.hostPlatform,
      ...(usesSshTunnel ? { connectionDependency: 'ssh-tunnel' as const } : {})
    })
    // Save a token only this computer holds; the link stops working once it is used.
    environment = await exchangeSavedEnvironmentPairing({
      userDataPath,
      saved: outcome.environment,
      offer: pairing.offer,
      hostCapabilities: runtimeStatus.capabilities,
      send: pairing.send
    })
  } catch (error) {
    return pairingSaveFailure(error, 'hostSaveFailed')
  } finally {
    verified.relay?.release()
  }
  applyVerifiedRelayRoute(environment.id, verified)
  return {
    ok: true,
    environment: redactRuntimeEnvironment(environment),
    runtimeStatus,
    ...(outcome.updatedExisting ? { updatedExisting: true as const } : {})
  }
}

/** Replace pairing only after verifying the saved host key; invalid or foreign links leave it untouched. */
export async function verifyAndRepairRuntimeEnvironmentFromPairingCode(
  userDataPath: string,
  args: { selector: string; pairingCode: string }
): Promise<VerifyAndAddRuntimeEnvironmentResult> {
  const existing = await resolveEnvironment(userDataPath, args.selector)
  if (isEphemeralVmRuntimeEnvironment(existing)) {
    return pairingSaveFailure(null, 'repairCloudWorkspace')
  }
  // SSH tunnel pairings legitimately use loopback links.
  const verified = await verifyPairingCode(
    args.pairingCode,
    existing.connectionDependency === 'ssh-tunnel'
  )
  if (!verified.ok) {
    return verified
  }
  // Host key persists across restarts; runtimeId does not.
  if (verified.link.pairing.publicKeyB64 !== getPreferredPairingOffer(existing).publicKeyB64) {
    verified.relay?.release()
    return {
      ok: false,
      kind: 'different-server',
      message: 'This pairing link is for a different server.'
    }
  }
  const pairing = verifiedPairing(args.pairingCode, verified)
  let environment: Awaited<ReturnType<typeof updateEnvironmentFromPairingCode>>
  try {
    const saved = await updateEnvironmentFromPairingCode(userDataPath, existing.id, {
      pairingCode: pairing.pairingCode,
      // The verified same host may have restarted with a new runtimeId.
      runtimeId: verified.runtimeStatus.runtimeId,
      hostPlatform: verified.runtimeStatus.hostPlatform
    })
    environment = await exchangeSavedEnvironmentPairing({
      userDataPath,
      saved,
      offer: pairing.offer,
      hostCapabilities: verified.runtimeStatus.capabilities,
      send: pairing.send
    })
  } catch (error) {
    return pairingSaveFailure(error, 'repairSaveFailed')
  } finally {
    verified.relay?.release()
  }
  applyVerifiedRelayRoute(environment.id, verified)
  return {
    ok: true,
    environment: redactRuntimeEnvironment(environment),
    runtimeStatus: verified.runtimeStatus
  }
}

/** What to save for a verified link, and how the token exchange reaches its host. */
function verifiedPairing(
  pairingCode: string,
  verified: VerifiedPairingCode
): { pairingCode: string; offer: PairingOffer; send?: typeof sendRemoteRuntimeRequestOnSocket } {
  const { relay } = verified
  if (!relay) {
    return { pairingCode, offer: verified.link.pairing }
  }
  // The invite is spent and expires within minutes; the saved pairing keeps only what signs in.
  const { relay: _spentInvite, ...offer } = verified.link.pairing
  return {
    pairingCode: encodePairingOffer(offer),
    offer,
    // The address may not answer from here; finish over the path pairing already proved.
    send: (connection, ...rest) =>
      sendRemoteRuntimeRequestOnSocket(
        { ...relay.connection, credential: connection.credential },
        ...rest
      )
  }
}

/** The saved pairing is a new grant: it reaches Relay only if this link installed a credential for it. */
function applyVerifiedRelayRoute(environmentId: string, verified: VerifiedPairingCode): void {
  try {
    if (verified.relay?.route) {
      saveRuntimeEnvironmentRelayRoute(environmentId, verified.relay.route)
    } else {
      forgetRuntimeEnvironmentRelayRoute(environmentId)
    }
  } catch (error) {
    // The server is paired and reachable at its address; only the Relay fallback is missing.
    console.warn('[runtime-environments] Could not save the Orca Relay route:', error)
  }
}

/** A store refusal keeps its own message and code; anything else gets the generic save failure. */
function pairingSaveFailure(
  error: unknown,
  fallback: RemoteServerPairingFailureCode
): RemotePairingFailure {
  if (error instanceof RuntimeEnvironmentStoreError && error.code === 'invalid_argument') {
    return {
      ok: false,
      kind: 'environment-save-failed',
      message: error.message,
      ...error.pairingFailure
    }
  }
  return {
    ok: false,
    kind: 'environment-save-failed',
    message: remoteServerPairingFailureText(fallback),
    errorCode: fallback
  }
}

function classifyPairingVerificationError(error: unknown, endpoint: string): RemotePairingFailure {
  if (error instanceof RemoteRuntimeClientError) {
    if (error.code === 'invalid_argument') {
      return invalidAccessLinkResult()
    }
    if (error.code === 'unauthorized' || error.pairingStage === 'access-grant') {
      return {
        ok: false,
        kind: 'access-link-invalid',
        message: 'This access link is no longer valid. Generate a new link on the other host.'
      }
    }
    if (error.pairingStage === 'host-identity') {
      return {
        ok: false,
        kind: 'host-identity-mismatch',
        message: `Orca reached ${endpoint}, but that host does not match this access link.`
      }
    }
    if (error.pairingStage === 'runtime') {
      return {
        ok: false,
        kind: 'connection-interrupted',
        message: `The connection to ${endpoint} was interrupted during verification.`
      }
    }
    if (error.pairingStage === 'connect') {
      return unreachableHostResult(endpoint)
    }
  }
  if (error instanceof Error) {
    return error.message.startsWith('Invalid public key')
      ? invalidAccessLinkResult()
      : { ok: false, kind: 'connection-interrupted', message: error.message }
  }
  return unreachableHostResult(endpoint)
}

function invalidAccessLinkResult(): RemotePairingFailure {
  return {
    ok: false,
    kind: 'access-link-invalid',
    message: 'This access link contains invalid connection details.'
  }
}

function unreachableHostResult(endpoint: string): RemotePairingFailure {
  return {
    ok: false,
    kind: 'host-unreachable',
    message: `Cannot reach Orca at ${endpoint}. Confirm the other host is running and reachable.`
  }
}

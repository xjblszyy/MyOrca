import { randomUUID } from 'node:crypto'
import type { PairedRuntimeConnection } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import { ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES } from '../../../../shared/remote-runtime/protocol/electron-remote-runtime-client-capabilities'
import { PairingGetEndpointsResultSchema } from '../../../../shared/remote-runtime/relay/mobile-relay-credential-contract'
import { RemoteRuntimeClientError } from '../../../../shared/remote-runtime/remote-runtime-client-error'
import { sendRemoteRuntimeRequestOnSocket } from '../../../../shared/remote-runtime/requests/remote-runtime-request-socket'
import type { RuntimeEnvironmentRelayRoute } from './runtime-environment-relay-route-store'

// A direct miss is followed by a switch to Relay, so it must not wait out a full connect bound.
const DIRECT_PROBE_TIMEOUT_MS = 4_000
const RELAY_REQUEST_TIMEOUT_MS = 15_000

/**
 * The address counts only once the paired host has authenticated there: a status answer sealed
 * under the pinned key. Anything else at that address, including another Orca, is a miss.
 */
export async function probeDirectAddress(
  connection: PairedRuntimeConnection
): Promise<'reached' | 'refused' | 'missed'> {
  try {
    await sendRemoteRuntimeRequestOnSocket(
      connection,
      'status.get',
      undefined,
      DIRECT_PROBE_TIMEOUT_MS,
      undefined,
      undefined,
      undefined,
      ELECTRON_REMOTE_RUNTIME_CLIENT_CAPABILITIES
    )
    return 'reached'
  } catch (error) {
    return error instanceof RemoteRuntimeClientError &&
      error.code === 'unauthorized' &&
      error.pairingStage === 'access-grant'
      ? 'refused'
      : 'missed'
  }
}

/** Confirms the resume credential on a Relay socket, which renews it; null when nothing changed. */
export async function confirmRelayResumeCredential(
  relayConnection: PairedRuntimeConnection,
  saved: RuntimeEnvironmentRelayRoute
): Promise<Pick<RuntimeEnvironmentRelayRoute, 'endpoint' | 'credential'> | null> {
  try {
    const response = await sendRemoteRuntimeRequestOnSocket(
      relayConnection,
      'pairing.getEndpoints',
      { resumeConfirmReqId: `resume-${randomUUID()}` },
      RELAY_REQUEST_TIMEOUT_MS
    )
    const parsed = response.ok ? PairingGetEndpointsResultSchema.safeParse(response.result) : null
    const confirmation = parsed?.success ? parsed.data.resumeConfirmation : undefined
    if (!parsed?.success || !confirmation?.renewed) {
      return null
    }
    return {
      endpoint: parsed.data.relay ?? saved.endpoint,
      credential: {
        ...saved.credential,
        version: confirmation.currentVersion,
        expiresAt: confirmation.resumeExpiresAt
      }
    }
  } catch (error) {
    // Best effort: the stored credential stays valid and a later connection tries again.
    console.warn(
      '[runtime-environment-relay] Resume confirmation failed:',
      error instanceof Error ? error.message : String(error)
    )
    return null
  }
}

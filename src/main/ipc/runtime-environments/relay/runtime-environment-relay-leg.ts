import type WebSocket from 'ws'
import { createEnvProxiedWebSocket } from '../../../../shared/network/websocket/env-proxy-websocket-agent'
import { REMOTE_RUNTIME_MAX_WEBSOCKET_FRAME_BYTES } from '../../../../shared/remote-runtime/remote-runtime-memory-limits'
import { MOBILE_RELAY_CLOSE_CODE } from '../../../../shared/remote-runtime/relay/mobile-relay-close-codes'
import type { MobileRelayEndpoint } from '../../../../shared/remote-runtime/relay/mobile-relay-credential-contract'
import {
  RelayMovedSchema,
  RelayPhoneHelloSchema
} from '../../../../shared/remote-runtime/relay/mobile-relay-phone-protocol'
import { parseRemoteRuntimeJsonText } from '../../../../shared/remote-runtime/requests/remote-runtime-request-frames'
import {
  resolveRuntimeRelayEndpoint,
  RuntimeRelayResolveError
} from './runtime-environment-relay-director'

// Short enough that the client stack's own connect bound has not elapsed when this gives up.
const RELAY_ADMISSION_TIMEOUT_MS = 9_000

export type RuntimeRelayCredential = { kind: 'invite' | 'resume'; token: string }

export type RuntimeRelayLegFailure =
  /** Relay no longer accepts this credential: the grant, or its Relay access, is gone. */
  | { kind: 'credential-refused' }
  | { kind: 'host-offline' }
  | { kind: 'unreachable'; message: string }

export type RuntimeRelayLegTarget = {
  endpoint: MobileRelayEndpoint
  credential: RuntimeRelayCredential
  /** A resume credential's host moved cells; the caller persists where it now lives. */
  onEndpointMoved?: (endpoint: MobileRelayEndpoint) => void
  /** The relay accepted the credential and spliced this socket to the host. */
  onAdmitted?: () => void
  // Tests dial a local plain-ws relay; production always forces wss.
  connectUrl?: (baseUrl: string, relayHostId: string) => string
}

type Admission =
  | { kind: 'admitted'; ws: WebSocket }
  | { kind: 'refused'; code: number }
  | { kind: 'moved'; cellUrl: string; assignmentEpoch: number }
  | { kind: 'failed'; message: string }

/** The relay's client connect socket for `relayHostId`, on a cell or on the director. */
export function relayConnectWebSocketUrl(baseUrl: string, relayHostId: string): string {
  const url = new URL(baseUrl)
  url.protocol = 'wss:'
  url.pathname = `/v1/connect/${encodeURIComponent(relayHostId)}`
  return url.toString()
}

/**
 * A Relay socket spliced to the host, past the relay's own credential check and nothing more.
 * Everything after it is the client's end-to-end session with the host, which the relay cannot read.
 */
export async function openRuntimeRelayLeg(
  target: RuntimeRelayLegTarget
): Promise<{ ok: true; ws: WebSocket } | { ok: false; failure: RuntimeRelayLegFailure }> {
  const dial = (baseUrl: string): Promise<Admission> => admit(target, baseUrl)
  let admission = await dial(target.endpoint.cellUrl)
  if (admission.kind === 'refused' && isCellMove(admission.code)) {
    // A cell also answers an unknown or revoked credential this way; only the director names it.
    admission =
      target.credential.kind === 'resume'
        ? await followResumeMove(target, dial)
        : await followInviteMove(target, dial)
  }
  if (admission.kind === 'admitted') {
    target.onAdmitted?.()
    return { ok: true, ws: admission.ws }
  }
  return { ok: false, failure: describe(admission) }
}

async function followResumeMove(
  target: RuntimeRelayLegTarget,
  dial: (baseUrl: string) => Promise<Admission>
): Promise<Admission> {
  let moved: MobileRelayEndpoint
  try {
    moved = await resolveRuntimeRelayEndpoint(target.endpoint, target.credential.token)
  } catch (error) {
    if (error instanceof RuntimeRelayResolveError && error.status === 401) {
      return { kind: 'refused', code: MOBILE_RELAY_CLOSE_CODE.BAD_OUTER_CREDENTIAL }
    }
    return {
      kind: 'failed',
      message: `Orca Relay could not locate this server (${error instanceof Error ? error.message : String(error)}).`
    }
  }
  const admission = await dial(moved.cellUrl)
  if (admission.kind === 'admitted') {
    target.onEndpointMoved?.(moved)
  }
  return admission
}

async function followInviteMove(
  target: RuntimeRelayLegTarget,
  dial: (baseUrl: string) => Promise<Admission>
): Promise<Admission> {
  // The director answers an invite with the cell that now owns the host, or refuses a spent one.
  const director = await dial(target.endpoint.directorUrl)
  if (director.kind === 'moved' && director.assignmentEpoch > target.endpoint.assignmentEpoch) {
    return await dial(director.cellUrl)
  }
  return director
}

function admit(target: RuntimeRelayLegTarget, baseUrl: string): Promise<Admission> {
  return new Promise((resolve) => {
    let settled = false
    let ws: WebSocket
    try {
      ws = createEnvProxiedWebSocket(
        (target.connectUrl ?? relayConnectWebSocketUrl)(baseUrl, target.endpoint.relayHostId),
        {
          perMessageDeflate: false,
          maxPayload: REMOTE_RUNTIME_MAX_WEBSOCKET_FRAME_BYTES,
          handshakeTimeout: RELAY_ADMISSION_TIMEOUT_MS
        }
      )
    } catch (error) {
      resolve({ kind: 'failed', message: error instanceof Error ? error.message : String(error) })
      return
    }
    const timer = setTimeout(
      () => settle({ kind: 'failed', message: 'Orca Relay did not answer in time' }),
      RELAY_ADMISSION_TIMEOUT_MS
    )
    const onMessage = (data: WebSocket.RawData, isBinary: boolean): void => {
      if (isBinary) {
        settle({ kind: 'failed', message: 'Orca Relay answered with an unexpected frame' })
        return
      }
      try {
        settle(readAdmission(parseRemoteRuntimeJsonText(data.toString()), target.credential.kind))
      } catch {
        settle({ kind: 'failed', message: 'Orca Relay answered with an invalid frame' })
      }
    }
    const onError = (error: Error): void => settle({ kind: 'failed', message: error.message })
    const onClose = (code: number, reason: Buffer): void =>
      settle(
        code >= 4400 && code < 4600
          ? { kind: 'refused', code }
          : { kind: 'failed', message: reason.toString() || `Orca Relay closed (${code})` }
      )

    function settle(outcome: Admission | { kind: 'hello-ok' }): void {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      ws.off('message', onMessage)
      ws.off('error', onError)
      ws.off('close', onClose)
      if (outcome.kind === 'hello-ok') {
        resolve({ kind: 'admitted', ws })
        return
      }
      // A late transport error after the outcome is chosen must not become an unhandled event.
      ws.on('error', () => {})
      ws.terminate()
      resolve(outcome)
    }

    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'relay-auth',
          v: 1,
          mode: 'connect',
          credential: target.credential.token
        })
      )
    })
    ws.on('message', onMessage)
    ws.on('error', onError)
    ws.on('close', onClose)
  })
}

function readAdmission(
  value: unknown,
  credentialKind: RuntimeRelayCredential['kind']
): Exclude<Admission, { kind: 'admitted' }> | { kind: 'hello-ok' } {
  const moved = RelayMovedSchema.safeParse(value)
  if (moved.success) {
    return {
      kind: 'moved',
      cellUrl: moved.data.cellUrl,
      assignmentEpoch: moved.data.assignmentEpoch
    }
  }
  const hello = RelayPhoneHelloSchema.parse(value)
  if (!hello.ok) {
    return { kind: 'refused', code: hello.code }
  }
  return hello.credentialKind === credentialKind
    ? { kind: 'hello-ok' }
    : { kind: 'failed', message: 'Orca Relay resolved the credential as an unexpected kind' }
}

function isCellMove(code: number): boolean {
  return code === MOBILE_RELAY_CLOSE_CODE.WRONG_CELL || code === MOBILE_RELAY_CLOSE_CODE.DRAINING
}

function describe(admission: Exclude<Admission, { kind: 'admitted' }>): RuntimeRelayLegFailure {
  if (admission.kind === 'failed') {
    return { kind: 'unreachable', message: admission.message }
  }
  if (admission.kind === 'moved') {
    return { kind: 'unreachable', message: 'Orca Relay moved this server' }
  }
  if (admission.code === MOBILE_RELAY_CLOSE_CODE.HOST_OFFLINE) {
    return { kind: 'host-offline' }
  }
  // A spent invite or a revoked resume token reads as a wrong cell until the director refuses it.
  if (
    admission.code === MOBILE_RELAY_CLOSE_CODE.BAD_OUTER_CREDENTIAL ||
    isCellMove(admission.code)
  ) {
    return { kind: 'credential-refused' }
  }
  return {
    kind: 'unreachable',
    message:
      admission.code === MOBILE_RELAY_CLOSE_CODE.LIMIT_EXCEEDED
        ? 'Orca Relay connection limit reached for this server'
        : `Orca Relay refused the connection (${admission.code})`
  }
}

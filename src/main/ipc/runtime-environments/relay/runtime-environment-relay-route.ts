import {
  getPreferredPairedRuntimeConnection,
  type KnownRuntimeEnvironment
} from '../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { PairedRuntimeConnection } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import { classifyRemotePairingHostname } from '../../../../shared/remote-runtime/pairing/remote-pairing-address'
import type { RuntimeRelayLegFailure } from './runtime-environment-relay-leg'
import {
  confirmRelayResumeCredential,
  probeDirectAddress
} from './runtime-environment-relay-route-requests'
import {
  deleteRuntimeEnvironmentRelayRoute,
  deleteRuntimeEnvironmentRelayRoutesForDirector,
  loadRuntimeEnvironmentRelayRoutes,
  readRuntimeEnvironmentRelayRoute,
  writeRuntimeEnvironmentRelayRoute,
  type RuntimeEnvironmentRelayRoute
} from './runtime-environment-relay-route-store'
import { RuntimeEnvironmentRelayTunnel } from './runtime-environment-relay-tunnel'

// After a direct miss, stay on Relay for a while instead of re-testing the address on every hiccup.
const RELAY_ROUTE_PREFERENCE_MS = 5 * 60_000
const DIRECT_PROBE_MIN_INTERVAL_MS = 3_000
// A confirmed resume renews to the cell's full TTL (30 days); confirming about daily keeps it alive.
const RESUME_RENEWAL_REMAINING_MS = 29 * 24 * 60 * 60 * 1000
const RESUME_RENEWAL_RETRY_MS = 60 * 60_000

export type RuntimeEnvironmentRouteKind = 'direct' | 'relay'

type RouteConfiguration = {
  userDataPath: () => string
  /** Sockets on the old route must be redialed; the new route applies to the next connection. */
  onRouteChanged: (environmentId: string) => void
  // Tests dial a local plain-ws relay; production always forces wss.
  connectUrl?: (baseUrl: string, relayHostId: string) => string
  probeDirect?: (connection: PairedRuntimeConnection) => Promise<'reached' | 'refused' | 'missed'>
}

type RouteState = {
  key: string
  route: RuntimeEnvironmentRouteKind
  direct: PairedRuntimeConnection
  /** False when the paired endpoint only reaches the server from the server itself. */
  directUsable: boolean
  tunnel: RuntimeEnvironmentRelayTunnel | null
  probing: boolean
  lastProbeAt: number
  reprobeTimer: ReturnType<typeof setTimeout> | null
  renewalAttemptedAt: number
  lastRelayFailure: RuntimeRelayLegFailure | null
}

let configuration: RouteConfiguration | null = null
const states = new Map<string, RouteState>()

/** Until this runs (CLI, tests) every environment is dialed at its paired address only. */
export async function configureRuntimeEnvironmentRelayRoutes(
  next: RouteConfiguration | null
): Promise<void> {
  for (const environmentId of states.keys()) {
    disposeRuntimeEnvironmentRelayRoute(environmentId)
  }
  configuration = next
  if (next) {
    await loadRuntimeEnvironmentRelayRoutes(next.userDataPath())
  }
}

/**
 * The connection a transport should dial. A server paired with Orca Relay is dialed at its paired
 * address while that address proves to be the paired host, and through an in-process Relay tunnel
 * otherwise. The host key and credential are the paired ones on both routes.
 */
export function getRuntimeEnvironmentRouteConnection(
  environment: KnownRuntimeEnvironment
): PairedRuntimeConnection {
  const direct = getPreferredPairedRuntimeConnection(environment)
  const saved = savedRoute(environment.id, direct)
  if (!saved) {
    disposeRuntimeEnvironmentRelayRoute(environment.id)
    return direct
  }
  const state = stateFor(environment, direct)
  if (state.route === 'direct') {
    return direct
  }
  state.tunnel ??= createTunnel(environment.id, state)
  return {
    ...direct,
    endpoint: state.tunnel.endpoint,
    relay: { relayHostId: saved.endpoint.relayHostId }
  }
}

/** How the next connection reaches this server; null for a server without a Relay route. */
export function getRuntimeEnvironmentRoute(
  environmentId: string
): RuntimeEnvironmentRouteKind | null {
  return states.get(environmentId)?.route ?? null
}

export function getRuntimeEnvironmentRelayFailure(
  environmentId: string
): RuntimeRelayLegFailure | null {
  return states.get(environmentId)?.lastRelayFailure ?? null
}

/** The address stopped answering (or Relay did): find out which route works now. */
export function noteRuntimeEnvironmentContactLost(environmentId: string): void {
  const state = states.get(environmentId)
  if (state) {
    void probeDirect(environmentId, state)
  }
}

export function saveRuntimeEnvironmentRelayRoute(
  environmentId: string,
  route: RuntimeEnvironmentRelayRoute
): void {
  if (!configuration) {
    return
  }
  writeRuntimeEnvironmentRelayRoute(configuration.userDataPath(), environmentId, route)
  disposeRuntimeEnvironmentRelayRoute(environmentId)
}

/** The server was removed, or paired again without Relay. */
export function forgetRuntimeEnvironmentRelayRoute(environmentId: string): void {
  disposeRuntimeEnvironmentRelayRoute(environmentId)
  if (configuration) {
    deleteRuntimeEnvironmentRelayRoute(configuration.userDataPath(), environmentId)
  }
}

/**
 * This computer left a relay server: routes through it are dead weight that would keep dialing it.
 * The servers stay paired at their direct addresses; pairing again with a new link restores Relay.
 */
export function forgetRuntimeEnvironmentRelayRoutesForDirector(relayDirectorUrl: string): void {
  if (!configuration) {
    return
  }
  const { onRouteChanged, userDataPath } = configuration
  for (const environmentId of deleteRuntimeEnvironmentRelayRoutesForDirector(
    userDataPath(),
    relayDirectorUrl
  )) {
    const wasRelay = states.get(environmentId)?.route === 'relay'
    disposeRuntimeEnvironmentRelayRoute(environmentId)
    if (wasRelay) {
      onRouteChanged(environmentId)
    }
  }
}

export function disposeRuntimeEnvironmentRelayRoute(environmentId: string): void {
  const state = states.get(environmentId)
  if (!state) {
    return
  }
  states.delete(environmentId)
  if (state.reprobeTimer) {
    clearTimeout(state.reprobeTimer)
  }
  state.tunnel?.dispose()
}

function savedRoute(
  environmentId: string,
  direct: PairedRuntimeConnection
): RuntimeEnvironmentRelayRoute | null {
  if (!configuration) {
    return null
  }
  const saved = readRuntimeEnvironmentRelayRoute(configuration.userDataPath(), environmentId)
  // A route from an earlier pairing of this server belongs to a grant that no longer signs in.
  return saved &&
    saved.hostPublicKeyB64 === direct.hostPublicKeyB64 &&
    saved.pairedDeviceId === direct.pairedDeviceId
    ? saved
    : null
}

function stateFor(
  environment: KnownRuntimeEnvironment,
  direct: PairedRuntimeConnection
): RouteState {
  const key = [
    direct.endpoint,
    direct.hostPublicKeyB64,
    'deviceToken' in direct.credential ? direct.credential.deviceToken : direct.credential.deviceId,
    environment.connectionDependency ?? ''
  ].join('\0')
  const existing = states.get(environment.id)
  if (existing?.key === key) {
    return existing
  }
  disposeRuntimeEnvironmentRelayRoute(environment.id)
  const directUsable = isDirectEndpointUsable(environment, direct.endpoint)
  const state: RouteState = {
    key,
    // The paired address is tried first; an unanswered probe moves this server to Relay.
    route: directUsable ? 'direct' : 'relay',
    direct,
    directUsable,
    tunnel: null,
    probing: false,
    lastProbeAt: 0,
    reprobeTimer: null,
    renewalAttemptedAt: 0,
    lastRelayFailure: null
  }
  states.set(environment.id, state)
  void probeDirect(environment.id, state)
  return state
}

// A host shared without a dialable address advertises loopback, which only an SSH tunnel reaches.
function isDirectEndpointUsable(environment: KnownRuntimeEnvironment, endpoint: string): boolean {
  try {
    return (
      environment.connectionDependency === 'ssh-tunnel' ||
      classifyRemotePairingHostname(new URL(endpoint).hostname) !== 'loopback'
    )
  } catch {
    return false
  }
}

function createTunnel(environmentId: string, state: RouteState): RuntimeEnvironmentRelayTunnel {
  return new RuntimeEnvironmentRelayTunnel({
    leg: () => {
      const saved = savedRoute(environmentId, state.direct)
      return saved && configuration
        ? {
            endpoint: saved.endpoint,
            credential: { kind: 'resume', token: saved.credential.token },
            connectUrl: configuration.connectUrl,
            onEndpointMoved: (endpoint) => updateRoute(environmentId, state, { endpoint }),
            onAdmitted: () => {
              state.lastRelayFailure = null
              void renewResumeIfDue(environmentId, state)
            }
          }
        : null
    },
    onLegFailure: (failure) => {
      state.lastRelayFailure = failure
      // Relay failing may mean the network changed back to one where the address answers.
      void probeDirect(environmentId, state)
    }
  })
}

function updateRoute(
  environmentId: string,
  state: RouteState,
  change: Partial<Pick<RuntimeEnvironmentRelayRoute, 'endpoint' | 'credential'>>
): void {
  const saved = savedRoute(environmentId, state.direct)
  if (saved && configuration) {
    try {
      writeRuntimeEnvironmentRelayRoute(configuration.userDataPath(), environmentId, {
        ...saved,
        ...change
      })
    } catch (error) {
      console.warn('[runtime-environment-relay] Could not save the Relay route:', error)
    }
  }
}

async function probeDirect(environmentId: string, state: RouteState): Promise<void> {
  const config = configuration
  if (
    !config ||
    !state.directUsable ||
    state.probing ||
    Date.now() - state.lastProbeAt < DIRECT_PROBE_MIN_INTERVAL_MS
  ) {
    return
  }
  state.probing = true
  state.lastProbeAt = Date.now()
  let outcome: 'reached' | 'refused' | 'missed'
  try {
    outcome = await (config.probeDirect ?? probeDirectAddress)(state.direct)
  } catch {
    outcome = 'missed'
  } finally {
    state.probing = false
  }
  if (states.get(environmentId) !== state || configuration !== config) {
    return
  }
  // The paired host answering under its key is authoritative even when it refuses this access:
  // Relay cannot reach a grant the host itself has revoked.
  const route: RuntimeEnvironmentRouteKind = outcome === 'missed' ? 'relay' : 'direct'
  if (state.reprobeTimer) {
    clearTimeout(state.reprobeTimer)
    state.reprobeTimer = null
  }
  if (route === 'relay') {
    state.reprobeTimer = setTimeout(() => {
      state.reprobeTimer = null
      void probeDirect(environmentId, state)
    }, RELAY_ROUTE_PREFERENCE_MS)
    state.reprobeTimer.unref?.()
  }
  if (route === state.route) {
    return
  }
  state.route = route
  if (route === 'direct') {
    state.tunnel?.dispose()
    state.tunnel = null
  }
  config.onRouteChanged(environmentId)
}

async function renewResumeIfDue(environmentId: string, state: RouteState): Promise<void> {
  const saved = savedRoute(environmentId, state.direct)
  const now = Date.now()
  if (
    !saved ||
    !state.tunnel ||
    saved.credential.expiresAt - now > RESUME_RENEWAL_REMAINING_MS ||
    now - state.renewalAttemptedAt < RESUME_RENEWAL_RETRY_MS
  ) {
    return
  }
  state.renewalAttemptedAt = now
  const renewed = await confirmRelayResumeCredential(
    {
      ...state.direct,
      endpoint: state.tunnel.endpoint,
      relay: { relayHostId: saved.endpoint.relayHostId }
    },
    saved
  )
  if (renewed) {
    updateRoute(environmentId, state, renewed)
  }
}

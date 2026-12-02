import type { RuntimeHostStatusSnapshot } from '../../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  getRuntimeEnvironmentRelayFailure,
  getRuntimeEnvironmentRoute
} from './runtime-environment-relay-route'

/** Adds how a Relay-capable server is being reached; a server without a Relay route is left as is. */
export function withRuntimeEnvironmentRoute(
  snapshot: RuntimeHostStatusSnapshot
): RuntimeHostStatusSnapshot {
  const route = getRuntimeEnvironmentRoute(snapshot.environmentId)
  if (!route) {
    return snapshot
  }
  const relayFailure =
    route === 'relay' ? getRuntimeEnvironmentRelayFailure(snapshot.environmentId)?.kind : undefined
  return { ...snapshot, route, ...(relayFailure ? { relayFailure } : {}) }
}

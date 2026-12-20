import { onRuntimeEnvironmentRemoved } from '../catalog/runtime-environment-removal-hooks'
import { onRuntimeEnvironmentStatusPublished } from '../status/runtime-environment-status-owner'
import {
  configureRuntimeEnvironmentRelayRoutes,
  forgetRuntimeEnvironmentRelayRoute,
  noteRuntimeEnvironmentContactLost
} from './runtime-environment-relay-route'

let stopWatches: (() => void) | null = null

/** Loads the saved Orca Relay routes and keeps them in step with lost contact and removed servers. */
export async function startRuntimeEnvironmentRelayRoutes(
  userDataPath: () => string,
  onRouteChanged: (environmentId: string) => unknown
): Promise<void> {
  await configureRuntimeEnvironmentRelayRoutes({
    userDataPath,
    onRouteChanged: (environmentId) => {
      void onRouteChanged(environmentId)
    }
  })
  stopWatches?.()
  const stopStatusWatch = onRuntimeEnvironmentStatusPublished((snapshot) => {
    if (snapshot.transport === 'disconnected') {
      noteRuntimeEnvironmentContactLost(snapshot.environmentId)
    }
  })
  const stopRemovalWatch = onRuntimeEnvironmentRemoved(forgetRuntimeEnvironmentRelayRoute)
  stopWatches = () => {
    stopStatusWatch()
    stopRemovalWatch()
  }
}

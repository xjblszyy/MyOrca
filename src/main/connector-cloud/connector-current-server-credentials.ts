import { cleanCloudServiceOrigin } from '../../shared/network/cloud-service-url'
import { getAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import {
  getOrcaCloudAuthConfig,
  type OrcaCloudAuthConfig
} from '../orca-profiles/cloud-auth/profile-cloud-auth-config'
import { requiresExplicitCloudServiceUrl } from '../orca-profiles/cloud-auth/profile-cloud-server-preferences'
import type { ConnectorCloudOptions } from './connector-cloud'
import { SIGNED_OUT } from './connector-cloud-request'

type Credentials = Pick<ConnectorCloudOptions, 'mintFor' | 'signIn'>

/** Connector sign-in that follows the custom cloud server, which can change while this runs. */
export function currentServerCredentials(
  initial: OrcaCloudAuthConfig,
  userDataPath: string,
  mint: {
    connectorAccount: (userDataPath: string) => string | null
    desktopConnectorCredentials: (config: OrcaCloudAuthConfig, userDataPath: string) => Credentials
  }
): Credentials & Pick<ConnectorCloudOptions, 'account'> {
  const args = {
    initial,
    account: () => mint.connectorAccount(userDataPath),
    credentialsFor: (config: OrcaCloudAuthConfig) =>
      mint.desktopConnectorCredentials(config, userDataPath)
  }
  const explicitOrigin = cleanCloudServiceOrigin(
    process.env.ORCA_CONNECTOR_URL,
    !getAppEnvironment().isPackaged()
  )
  const usable = (current = getOrcaCloudAuthConfig()): boolean =>
    current.configured && !requiresExplicitCloudServiceUrl(current.config, explicitOrigin)
  return {
    ...args.credentialsFor(args.initial),
    account: () => (usable() ? args.account() : null),
    // Tokens are minted against the server in effect now, not the one this started with.
    mintFor: (account) => async () => {
      const current = getOrcaCloudAuthConfig()
      return current.configured && usable(current)
        ? args.credentialsFor(current.config).mintFor(account)()
        : SIGNED_OUT
    }
  }
}

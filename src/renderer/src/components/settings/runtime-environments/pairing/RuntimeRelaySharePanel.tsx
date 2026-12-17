import { Button } from '../../../ui/button'
import { appStoreActions } from '@/store/actions'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useOrcaProfileAuthStatusRefresh } from '../../../orca-profiles/use-orca-profile-auth-status-refresh'
import { useTranslate } from '@/i18n/use-translate'

export function useRuntimeRelayShareReady(): boolean {
  return useAppStoreKey('orcaProfileAuthStatus', (auth) => auth?.state === 'connected')
}

export function RuntimeRelaySharePanel(): React.JSX.Element {
  const t = useTranslate()
  const authStatus = useAppStoreKey('orcaProfileAuthStatus')
  const connect = appStoreActions.connectCurrentOrcaProfile
  const ready = useRuntimeRelayShareReady()
  useOrcaProfileAuthStatusRefresh()
  // An unconfigured build has no account to sign in to, so a Sign in button would be dead.
  const configured = authStatus?.configured !== false

  return (
    <div className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-3 text-xs">
      <div className="font-medium">
        {t('auto.components.settings.RuntimeRelayShare.title', 'Orca Relay')}
      </div>
      <p className="text-muted-foreground">
        {!configured
          ? t(
              'auto.components.settings.RuntimeRelayShare.unavailable',
              'Orca Relay isn’t available in this build. Share over LAN, Tailscale, or a custom address.'
            )
          : ready
            ? t(
                'auto.components.settings.RuntimeRelayShare.ready',
                'The other Orca tries this computer’s LAN or Tailscale address first, then Orca Relay. Traffic stays end-to-end encrypted.'
              )
            : t(
                'auto.components.settings.RuntimeRelayShare.signInRequired',
                'Sign in to an Orca account to share through Orca Relay.'
              )}
      </p>
      {configured && !ready ? (
        <Button type="button" size="sm" onClick={() => void connect()}>
          {authStatus?.state === 'reconnect-required'
            ? t('auto.components.settings.RuntimeRelayShare.signInAgain', 'Sign in again')
            : t('auto.components.settings.RuntimeRelayShare.signIn', 'Sign in')}
        </Button>
      ) : null}
    </div>
  )
}

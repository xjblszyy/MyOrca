import type { MobileRelayMintFailure } from '../../../../../../shared/remote-runtime/relay/mobile-relay-mint-failure'
import type { useTranslate } from '@/i18n/use-translate'

/** Why an "Any network" link could not be created, worded for the person sharing this computer. */
export function runtimeRelayShareFailureText(
  failure: MobileRelayMintFailure,
  t: ReturnType<typeof useTranslate>
): string {
  if (failure.stage === 'provider_missing') {
    return t(
      'auto.components.settings.RuntimeRelayShare.unavailableHere',
      'Orca Relay isn’t available on this computer. Share over LAN, Tailscale, or a custom address.'
    )
  }
  if (failure.code === 'relay_signed_out') {
    return t(
      'auto.components.settings.RuntimeRelayShare.signedOut',
      'Your Orca account session expired. Sign in again to share through Orca Relay.'
    )
  }
  if (failure.code === 'relay_not_entitled') {
    return t(
      'auto.components.settings.RuntimeRelayShare.notEntitled',
      'Orca Relay isn’t included with this Orca account.'
    )
  }
  return t(
    'auto.components.settings.RuntimeRelayShare.mintFailed',
    'Orca Relay could not create a link. Check this computer’s internet connection and try again, or share over LAN or Tailscale.'
  )
}

import type { PairingCreateOfferResult } from '../../../../../shared/remote-runtime/pairing/pairing-create-offer-contract'
import type { MobileRelayMintFailure } from '../../../../../shared/remote-runtime/relay/mobile-relay-mint-failure'
import type { RuntimeRelayPairing } from '../runtime-rpc-pairing-types'

// The terminal has no Relay notice: name the fix, and never suggest LAN to a loopback-only host.
export function ownerRelayGuidance(
  failure: MobileRelayMintFailure | undefined,
  loopbackPinned: boolean
): string | null {
  if (!failure) {
    return null
  }
  if (failure.code === 'relay_signed_out') {
    return 'Orca Relay needs this host signed in to Orca. Run `orca auth login` here, then retry.'
  }
  if (failure.code === 'relay_not_entitled') {
    return 'Orca Relay isn’t included with the Orca account this host is signed in to.'
  }
  if (failure.stage === 'provider_missing') {
    return 'Orca Relay isn’t running on this host yet. Retry in a moment; `orca auth status` shows whether this host is signed in.'
  }
  return loopbackPinned ? 'Orca Relay could not create a pairing invite. Retry.' : null
}

export function ownerRuntimeRelay(
  relay: RuntimeRelayPairing,
  loopbackPinned: boolean
): NonNullable<Extract<PairingCreateOfferResult, { available: true }>['relay']> {
  if (relay.available) {
    return { available: true, pairingUrl: relay.pairingUrl, inviteExpiresAt: relay.inviteExpiresAt }
  }
  return {
    available: false,
    guidance:
      ownerRelayGuidance(relay.failure, loopbackPinned) ??
      'Orca Relay could not create an access link. Retry.'
  }
}

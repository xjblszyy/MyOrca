/** Pairing offers requested by this host's owner: the desktop's Settings and `orca pair` mint the same offers. */
import type { MobilePairingConnectionMode } from '../../../../../shared/remote-runtime/pairing/mobile-pairing-connection-mode'
import type { PairingAdminRpcContext } from '../../core'
import type { DesktopPairingNotification } from '../../../../../shared/remote-runtime/pairing/desktop-pairing-notification'
import type {
  PairingCreateOfferParams,
  PairingCreateOfferResult
} from '../../../../../shared/remote-runtime/pairing/pairing-create-offer-contract'
import { classifyRemotePairingHostname } from '../../../../../shared/remote-runtime/pairing/remote-pairing-address'
import type { RuntimePairingReach } from '../../../../../shared/remote-runtime/pairing/runtime-pairing-reach'
import { renderServePairingQr } from '../../../../server/serve-pairing-output'
import { NETWORK_EXPOSURE_FAILED_GUIDANCE } from './network/network-exposure-guidance'
import { resolveAdvertisedPairingHostname } from './network/pairing-endpoint'
import {
  getDefaultPairingAddress,
  pinnedListenerAddress,
  type DefaultRouteInterfaceLookup
} from './network/pairing-network-interfaces'
import type { RuntimeDeviceGrant } from '../../callers/rpc-method-permission'
import type { RuntimeRpcPairing } from '../runtime-rpc-pairing'
import {
  pairingUnavailable,
  type MobilePairingOffer,
  type MobilePairingOfferAvailable,
  type PairingOfferUnavailable,
  type RuntimeRelayPairing,
  type RuntimeRelayPairingOffer
} from '../runtime-rpc-pairing-types'
import { ownerRelayGuidance, ownerRuntimeRelay } from './owner-relay-guidance'
import { getWindowsDefaultRouteInterfaceNames } from './network/windows-default-route-interfaces'

export type PairingOfferServer = Pick<
  RuntimeRpcPairing,
  'getNetworkExposureBindHost' | 'ensureNetworkExposure' | 'createPairingOffer'
> & {
  createMobilePairingOffer(args: {
    address?: string | null
    connectionMode?: MobilePairingConnectionMode
    name?: string
    rotate?: boolean
    offerTtlMs?: number
    createdByDeviceId?: string
    reach?: RuntimePairingReach
    exposure?: 'widen' | 'as-bound'
  }): Promise<MobilePairingOffer>
  createRuntimeRelayPairingOffer(args: {
    address?: string | null
    name?: string
    rotate?: boolean
    reach?: RuntimePairingReach
    grants?: readonly RuntimeDeviceGrant[]
    offerTtlMs?: number
    createdByDeviceId?: string
  }): Promise<PairingOfferUnavailable | RuntimeRelayPairingOffer>
  getBoundWebSocketHost(): string | null
}

type RuntimePairingOfferResult =
  | PairingOfferUnavailable
  | (Omit<RuntimeRelayPairingOffer, 'endpoint' | 'relay'> & {
      /** Null when only Relay can reach this host. */
      endpoint: string | null
      /** Present only when the request asked for a Relay link. */
      relay?: RuntimeRelayPairing
    })

const NO_PAIRING_ADDRESS_GUIDANCE =
  'No reachable network address is available for pairing. Connect to Wi‑Fi or Tailscale, or pick an address manually.'

const LOOPBACK_PINNED_GUIDANCE =
  'This Orca listens only on loopback, so nothing can dial it directly. Give an address that forwards to it, such as a tunnel or SSH port-forward.'

function isLoopbackPinned(server: PairingOfferServer): boolean {
  return pinnedListenerAddress(server.getNetworkExposureBindHost()) === null
}

function noPairingAddress(
  server: PairingOfferServer,
  scope: 'mobile' | 'runtime'
): PairingOfferUnavailable {
  if (!isLoopbackPinned(server)) {
    return pairingUnavailable('invalid_advertised_endpoint', NO_PAIRING_ADDRESS_GUIDANCE)
  }
  return pairingUnavailable(
    'invalid_advertised_endpoint',
    scope === 'mobile'
      ? `${LOOPBACK_PINNED_GUIDANCE} Or pair the phone through Orca Relay.`
      : LOOPBACK_PINNED_GUIDANCE
  )
}

// Only explicit this-computer intent plus a loopback address avoids widening; custom tunnel endpoints still need remote reach.
function servesThisComputerOnly(reach: RuntimePairingReach | undefined, address: string): boolean {
  if (reach !== 'this-computer') {
    return false
  }
  const hostname = resolveAdvertisedPairingHostname(address)
  return hostname !== null && classifyRemotePairingHostname(hostname) === 'loopback'
}

async function pairingAddress(
  server: PairingOfferServer,
  address: string | undefined,
  lookup: DefaultRouteInterfaceLookup
): Promise<string | null> {
  // Explicit interfaces support overlay networks unreachable through the default LAN candidate.
  return address ?? (await getDefaultPairingAddress(server.getNetworkExposureBindHost(), lookup))
}

export async function requestMobilePairingOffer(
  server: PairingOfferServer,
  args: {
    address?: string
    connectionMode?: MobilePairingConnectionMode
    rotate?: boolean
    // Unset leaves the offer without an expiry, as headless serve/orcad mint today.
    offerTtlMs?: number
    createdByDeviceId?: string
  },
  lookup: DefaultRouteInterfaceLookup = getWindowsDefaultRouteInterfaceNames
): Promise<
  | PairingOfferUnavailable
  | (Omit<MobilePairingOfferAvailable, 'endpoint'> & { endpoint: string | null })
> {
  const ip = await pairingAddress(server, args.address, lookup)
  // Relay works without a direct candidate; LAN-only must refuse when none is usable.
  if (!ip && args.connectionMode === 'local-only') {
    return noPairingAddress(server, 'mobile')
  }
  // Reuse never-scanned tokens until explicit rotation; authenticated entries remain independent.
  const offer = await server.createMobilePairingOffer({
    address: ip,
    connectionMode: args.connectionMode,
    // A Relay offer with no direct candidate advertises nothing a phone could dial, so it never
    // widens the listener beyond loopback for it, now or at a later launch (#36632, #53751).
    ...(ip ? {} : { exposure: 'as-bound' as const, reach: 'relay' as const }),
    rotate: args.rotate,
    name: `Mobile ${new Date().toLocaleDateString()}`,
    offerTtlMs: args.offerTtlMs,
    createdByDeviceId: args.createdByDeviceId
  })
  if (!offer.available) {
    return offer
  }
  // Unadvertised loopback fallback points at the scanning device; omit it from UI endpoints.
  return { ...offer, endpoint: ip ? offer.endpoint : null }
}

export async function requestRuntimePairingOffer(
  server: PairingOfferServer,
  args: {
    address?: string
    rotate?: boolean
    reach?: RuntimePairingReach
    grants?: readonly RuntimeDeviceGrant[]
    offerTtlMs?: number
    createdByDeviceId?: string
    /** Also mint a second, Relay-backed link for the same grant. */
    relay?: boolean
  },
  lookup: DefaultRouteInterfaceLookup = getWindowsDefaultRouteInterfaceNames
): Promise<RuntimePairingOfferResult> {
  const ip = await pairingAddress(server, args.address, lookup)
  const name = `Runtime ${new Date().toLocaleDateString()}`
  if (!ip) {
    if (!args.relay) {
      return noPairingAddress(server, 'runtime')
    }
    // Relay needs no direct candidate: keep the listener as bound and let only the Relay link leave.
    const offer = await server.createRuntimeRelayPairingOffer({
      address: null,
      rotate: args.rotate,
      name,
      reach: 'this-computer',
      grants: args.grants,
      offerTtlMs: args.offerTtlMs,
      createdByDeviceId: args.createdByDeviceId
    })
    if (!offer.available) {
      return offer
    }
    if (!offer.relay.available) {
      return {
        available: false,
        reason: 'relay_mint_failed',
        guidance:
          'Orca Relay could not create an access link, and this host has no address another Orca can dial directly.',
        relayFailure: offer.relay.failure
      }
    }
    // The fallback endpoint is this host's own loopback, which means nothing to the other Orca.
    return { ...offer, endpoint: null }
  }
  // Widen before advertising remote reach; this-computer intent must not trigger the irreversible widening (STA-2370).
  const thisComputerOnly = servesThisComputerOnly(args.reach, ip)
  if (!thisComputerOnly) {
    try {
      await server.ensureNetworkExposure()
    } catch (error) {
      console.error(
        '[mobile] Network exposure failed while creating a runtime pairing offer:',
        error
      )
      return pairingUnavailable('network_exposure_failed', NETWORK_EXPOSURE_FAILED_GUIDANCE)
    }
  }
  const offerArgs = {
    address: ip,
    rotate: args.rotate,
    name,
    // Persist local reach so local authentication cannot expose the next launch to the LAN.
    reach: thisComputerOnly ? ('this-computer' as const) : ('network' as const),
    grants: args.grants,
    offerTtlMs: args.offerTtlMs,
    createdByDeviceId: args.createdByDeviceId
  }
  if (args.relay) {
    return server.createRuntimeRelayPairingOffer(offerArgs)
  }
  // Web/desktop runtime clients need full access instead of the phone allow-list.
  return server.createPairingOffer({ ...offerArgs, scope: 'runtime' })
}

export async function createOwnerPairingOffer(
  server: PairingOfferServer,
  params: PairingCreateOfferParams,
  lookup?: DefaultRouteInterfaceLookup,
  createdByDeviceId?: string
): Promise<PairingCreateOfferResult> {
  if (params.scope === 'mobile') {
    const offer = await requestMobilePairingOffer(
      server,
      {
        address: params.address,
        // Relay stays an explicit opt-in here, as on the desktop.
        connectionMode: params.relay ? 'automatic' : 'local-only',
        rotate: params.rotate,
        createdByDeviceId
      },
      lookup
    )
    if (!offer.available) {
      return {
        available: false,
        reason: offer.reason,
        guidance:
          ownerRelayGuidance(offer.relayFailure, isLoopbackPinned(server)) ?? offer.guidance,
        ...(offer.relayFailure ? { relayFailure: offer.relayFailure } : {})
      }
    }
    return {
      available: true,
      scope: 'mobile',
      pairingUrl: offer.pairingUrl,
      endpoint: offer.endpoint,
      deviceId: offer.deviceId,
      webClientUrl: offer.webClientUrl,
      connectionMode: offer.connectionMode,
      qr: await renderServePairingQr(offer.pairingUrl)
    }
  }
  const offer = await requestRuntimePairingOffer(
    server,
    {
      address: params.address,
      rotate: params.rotate,
      grants: params.grantDesktopControl ? ['desktop-control'] : [],
      createdByDeviceId,
      relay: params.relay
    },
    lookup
  )
  if (!offer.available) {
    return {
      available: false,
      reason: offer.reason,
      guidance: ownerRelayGuidance(offer.relayFailure, isLoopbackPinned(server)) ?? offer.guidance
    }
  }
  return {
    available: true,
    scope: 'runtime',
    pairingUrl: offer.pairingUrl,
    endpoint: offer.endpoint,
    deviceId: offer.deviceId,
    // The browser client dials the endpoint itself, so it is offered only with a dialable one.
    webClientUrl: offer.endpoint ? offer.webClientUrl : null,
    connectionMode: null,
    qr: null,
    ...(offer.relay ? { relay: ownerRuntimeRelay(offer.relay, isLoopbackPinned(server)) } : {})
  }
}

export function createOwnerPairingAdminContext(args: {
  server: PairingOfferServer
  listDevices: PairingAdminRpcContext['listDevices']
  revokeDevice: PairingAdminRpcContext['revokeDevice']
  setOriginClientInstance: (deviceId: string, clientInstanceId: string) => void
  onOfferCreated: (notification: DesktopPairingNotification) => void
}): PairingAdminRpcContext {
  return {
    listDevices: args.listDevices,
    revokeDevice: args.revokeDevice,
    create: async (params, createdByDeviceId, createdByClientInstanceId) => {
      const offer = await createOwnerPairingOffer(args.server, params, undefined, createdByDeviceId)
      if (offer.available) {
        if (createdByClientInstanceId) {
          args.setOriginClientInstance(offer.deviceId, createdByClientInstanceId)
        }
        args.onOfferCreated({
          kind: 'cli-offer-created',
          deviceId: offer.deviceId,
          scope: offer.scope,
          createdAt: Date.now()
        })
      }
      return offer
    }
  }
}

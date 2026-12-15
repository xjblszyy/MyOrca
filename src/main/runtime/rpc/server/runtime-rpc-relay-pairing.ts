import {
  mobileRelayMintFailureFromUnknown,
  type MobileRelayMintFailure
} from '../../../../shared/remote-runtime/relay/mobile-relay-mint-failure'
import { encodePairingOffer } from '../../../../shared/remote-runtime/pairing/pairing'
import {
  PAIRING_OFFER_VERSION,
  type PairingRelay
} from '../../../../shared/remote-runtime/pairing/mobile-relay-pairing-offer'
import type { RuntimePairingReach } from '../../../../shared/remote-runtime/pairing/runtime-pairing-reach'
import { withTimeout } from '../../../../shared/concurrency/promise-timeout-fallback'
import type { RuntimeDeviceGrant } from '../callers/rpc-method-permission'
import type { DeviceEntry } from './pairing/device-entry'
import { RuntimeRpcBotShareOffers } from './runtime-rpc-bot-share-offers'
import type {
  MobileRelayPairingProvider,
  PairingOfferUnavailable,
  RuntimeRelayPairingOffer
} from './runtime-rpc-pairing-types'

// How long a mint waits for an on-demand Relay install before reporting it missing.
const RELAY_PROVIDER_INSTALL_WAIT_MS = 15_000

export type PairingRelayMint =
  | { kind: 'minted'; relay: PairingRelay; deviceToken: string; publicKeyB64: string }
  | { kind: 'failed'; failure: MobileRelayMintFailure }
  | { kind: 'superseded' }

const RELAY_BINDING_FAILURE: MobileRelayMintFailure = {
  code: 'relay_binding_failed',
  stage: 'binding_failed',
  message: 'Could not store Relay binding for the pairing device'
}

const RELAY_REQUEST_SUPERSEDED: MobileRelayMintFailure = {
  code: 'relay_request_superseded',
  stage: 'binding_failed',
  message: 'Relay pairing request superseded'
}

/** Relay invite minting shared by phone pairing and runtime (Orca-to-Orca) access links. */
export class RuntimeRpcRelayPairing extends RuntimeRpcBotShareOffers {
  // Runtime Relay links mint one at a time; a relay-server switch bumps the generation to supersede them.
  protected runtimeRelayPairingOfferQueue: Promise<void> = Promise.resolve()
  protected runtimeRelayPairingOfferGeneration = 0

  /** Before the relay server changes: revokes phones paired through Relay, and takes Relay away from
   *  runtime grants, which keep their direct access. */
  async revokeCloudRelayPairings(relayDirectorUrl: string | null): Promise<void> {
    this.mobilePairingOfferGeneration += 1
    this.runtimeRelayPairingOfferGeneration += 1
    await this.mobileRelayPairingOfferQueue
    await this.runtimeRelayPairingOfferQueue
    const registry = this.deviceRegistry
    if (!registry) {
      throw new Error('device_registry_unavailable')
    }
    const devices = registry.listDevices().filter((device) => device.relayBinding)
    if (
      !relayDirectorUrl &&
      (this.relayRevokeOutbox.hasUnscopedBindings() ||
        devices.some((device) => !device.relayBinding?.relayDirectorUrl))
    ) {
      throw new Error(
        'Restore the previous relay server configuration before switching servers; legacy relay bindings have no known director.'
      )
    }
    if (relayDirectorUrl) {
      this.relayRevokeOutbox.bindUnscopedTo(relayDirectorUrl)
    }
    for (const device of devices) {
      if (relayDirectorUrl && device.relayBinding && !device.relayBinding.relayDirectorUrl) {
        registry.setRelayBinding(device.deviceId, { ...device.relayBinding, relayDirectorUrl })
      }
    }
    const current = devices
      .map((device) => registry.getDevice(device.deviceId))
      .filter((device): device is DeviceEntry => device !== null)
    // A grant whose link was minted with Relay works directly too; only its cloud credential belongs to the old server.
    for (const device of current.filter((entry) => entry.scope === 'runtime')) {
      if (
        !device.relayBinding ||
        !this.queueRelayDeviceRevoke(device.relayBinding) ||
        !registry.clearRelayBinding(device.deviceId)
      ) {
        throw new Error('relay_pairing_cleanup_failed')
      }
    }
    const phones = current.filter((entry) => entry.scope === 'mobile')
    if (!phones.every((phone) => this.revokeDeviceEntry(phone))) {
      throw new Error('relay_pairing_cleanup_failed')
    }
    this.mobileDesktopRelay?.phonesChanged()
  }

  /** A runtime access link plus a second, Relay-backed link for the same grant. The direct link stays
   *  byte-compatible with older clients, which refuse a runtime offer that carries Relay. */
  async createRuntimeRelayPairingOffer(args: {
    address?: string | null
    name?: string
    rotate?: boolean
    reach?: RuntimePairingReach
    grants?: readonly RuntimeDeviceGrant[]
    offerTtlMs?: number
    createdByDeviceId?: string
  }): Promise<PairingOfferUnavailable | RuntimeRelayPairingOffer> {
    const generation = this.runtimeRelayPairingOfferGeneration
    const request = this.runtimeRelayPairingOfferQueue.then(() =>
      this.createRuntimeRelayPairingOfferSerial(args, generation)
    )
    // One mint at a time: concurrent requests reuse one pending row and would race its binding.
    this.runtimeRelayPairingOfferQueue = request.then(
      () => undefined,
      () => undefined
    )
    return request
  }

  private async createRuntimeRelayPairingOfferSerial(
    args: Parameters<RuntimeRpcRelayPairing['createRuntimeRelayPairingOffer']>[0],
    generation: number
  ): Promise<PairingOfferUnavailable | RuntimeRelayPairingOffer> {
    this.discardExpiredRuntimeRelayOffers()
    const direct = this.createPairingOffer({ ...args, scope: 'runtime' })
    if (!direct.available) {
      return direct
    }
    const minted = await this.mintPairingRelay(
      direct.deviceId,
      () => generation === this.runtimeRelayPairingOfferGeneration
    )
    if (minted.kind !== 'minted') {
      return {
        ...direct,
        relay: {
          available: false,
          failure: minted.kind === 'failed' ? minted.failure : RELAY_REQUEST_SUPERSEDED
        }
      }
    }
    const hostDescriptor = this.hostDescriptor
    return {
      ...direct,
      relay: {
        available: true,
        pairingUrl: encodePairingOffer({
          v: PAIRING_OFFER_VERSION,
          endpoint: direct.endpoint,
          deviceToken: minted.deviceToken,
          publicKeyB64: minted.publicKeyB64,
          pairedDeviceId: direct.deviceId,
          scope: 'runtime',
          // The client pins host identity before it trusts either path.
          ...(hostDescriptor ? { hostDescriptor } : {}),
          relay: minted.relay
        }),
        inviteExpiresAt: minted.relay.inviteExpiresAt
      }
    }
  }

  /** Mints a Relay invite for a pending device and records its binding before the offer can leave. */
  protected async mintPairingRelay(
    deviceId: string,
    isCurrent: () => boolean = () => true
  ): Promise<PairingRelayMint> {
    if (!this.mobileRelayPairingProvider && this.mobileRelayPairingProviderInstaller) {
      // Bounded: the install waits for the persisted proxy, which has no time limit of its own.
      await withTimeout(
        this.mobileRelayPairingProviderInstaller(),
        RELAY_PROVIDER_INSTALL_WAIT_MS,
        undefined
      )
    }
    const relayProvider = this.mobileRelayPairingProvider
    if (!relayProvider) {
      return {
        kind: 'failed',
        failure: {
          code: 'relay_provider_unavailable',
          stage: 'provider_missing',
          message: 'Orca Relay is not available on this host'
        }
      }
    }
    const deviceToken = this.deviceRegistry?.getSessionToken(deviceId)
    const publicKeyB64 = this.getE2EEPublicKey()
    if (!deviceToken || !publicKeyB64) {
      return {
        kind: 'failed',
        failure: {
          code: 'e2ee_key_unavailable',
          stage: 'e2ee_missing',
          message: 'E2EE public key unavailable for Relay pairing'
        }
      }
    }
    let relayPairing: Awaited<ReturnType<MobileRelayPairingProvider['createPairingRelay']>>
    try {
      relayPairing = await relayProvider.createPairingRelay(deviceId)
    } catch (error) {
      // Provider errors may contain credentials/metadata; log validated codes only.
      const failure = mobileRelayMintFailureFromUnknown({
        stage: 'create_pairing_relay',
        error,
        fallbackCode: 'relay_mint_failed',
        fallbackMessage: 'Relay pairing invite request failed'
      })
      console.warn(`[runtime] Failed to create Relay pairing invite: ${failure.code}`)
      return { kind: 'failed', failure }
    }
    if (
      !isCurrent() ||
      relayProvider !== this.mobileRelayPairingProvider ||
      !this.deviceRegistry?.matchesDeviceToken(deviceId, deviceToken)
    ) {
      this.queueOrRetainRelayDeviceRevoke(deviceId, relayPairing.binding)
      return { kind: 'superseded' }
    }
    try {
      if (!(await this.setRelayDeviceBinding(deviceId, relayPairing.binding))) {
        this.queueOrRetainRelayDeviceRevoke(deviceId, relayPairing.binding)
        return { kind: 'failed', failure: RELAY_BINDING_FAILURE }
      }
    } catch (error) {
      console.warn('[runtime] Failed to persist Relay pairing binding:', error)
      this.queueOrRetainRelayDeviceRevoke(deviceId, relayPairing.binding)
      return { kind: 'failed', failure: RELAY_BINDING_FAILURE }
    }
    return { kind: 'minted', relay: relayPairing.relay, deviceToken, publicKeyB64 }
  }

  // The registry keeps an expired offer that holds a Relay binding until its invite is queued for revoke.
  private discardExpiredRuntimeRelayOffers(): void {
    for (const expired of this.deviceRegistry?.listExpiredPairingOffers('runtime') ?? []) {
      if (expired.relayBinding && !this.queueRelayDeviceRevoke(expired.relayBinding)) {
        continue
      }
      try {
        this.deviceRegistry?.removeDevice(expired.deviceId)
      } catch (error) {
        console.error('[runtime] Failed to drop an expired runtime access link:', error)
      }
    }
  }
}

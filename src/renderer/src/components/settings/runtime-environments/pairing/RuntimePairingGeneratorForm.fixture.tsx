import { defineFixture } from '../../../../component-fixtures/component-fixture'
import { RuntimePairingGeneratorForm } from './RuntimePairingGeneratorForm'
import { RUNTIME_PAIRING_RELAY_SELECTION } from './runtime-pairing-link-state'

// "Share this computer" body width: sm:max-w-xl (576) minus p-6.
const DIALOG_WIDTH = 528
const EXPIRES_AT = Date.UTC(2026, 10, 20, 15, 10)

function relayForm(link: string | null): React.JSX.Element {
  return (
    <div className="space-y-3">
      <RuntimePairingGeneratorForm
        intent="relay"
        loopbackAddress="127.0.0.1"
        networkInterfaces={[{ name: 'en0', address: '192.168.4.191' }]}
        disconnectedInterface={null}
        selectedAddress={RUNTIME_PAIRING_RELAY_SELECTION}
        refreshingNetworkInterfaces={false}
        isGeneratingPairing={false}
        webClientUrl={null}
        runtimePairingUrl={link}
        copiedTarget={null}
        generatedAddress={link ? RUNTIME_PAIRING_RELAY_SELECTION : null}
        grantRemoved={false}
        linkExpiry={link ? { kind: 'expires', at: EXPIRES_AT } : null}
        onIntentChange={() => {}}
        onSelectedAddressChange={() => {}}
        onRefreshNetworkInterfaces={() => {}}
        onGenerate={() => {}}
        onCopy={() => {}}
      />
    </div>
  )
}

export const anyNetworkUnavailable = defineFixture({
  width: DIALOG_WIDTH,
  render: () => relayForm(null)
})

export const anyNetworkLink = defineFixture({
  width: DIALOG_WIDTH,
  render: () => relayForm('orca://pair#eyJ2IjoyLCJlbmRwb2ludCI6IndzOi8vMTkyLjE2OC40LjE5MTo2NzY4In0')
})

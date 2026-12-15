/** A paired Orca whose access link was minted with Orca Relay reaches this host through Relay, as a phone does. */
export function isRelayRuntimeGrant(
  device: { scope: string; relayBinding?: unknown } | null | undefined
): boolean {
  return device?.scope === 'runtime' && device.relayBinding !== undefined
}

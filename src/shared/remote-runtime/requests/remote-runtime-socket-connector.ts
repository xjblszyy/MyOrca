import type { Duplex } from 'node:stream'
import WebSocket, { type ClientOptions } from 'ws'
import { remoteRuntimeConnectOptions } from '../remote-runtime-connect-bound'

type RemoteRuntimeSocketConnector = () => Duplex

const connectors = new Map<string, RemoteRuntimeSocketConnector>()

/**
 * Routes sockets for `endpoint` through an in-process stream instead of a TCP/TLS connect.
 * Why: a server reached through Orca Relay is dialed through a local tunnel that owns the Relay
 * socket, so the remote-runtime transports keep their own framing, retries and errors.
 */
export function registerRemoteRuntimeSocketConnector(
  endpoint: string,
  connector: RemoteRuntimeSocketConnector
): () => void {
  connectors.set(endpoint, connector)
  return () => {
    if (connectors.get(endpoint) === connector) {
      connectors.delete(endpoint)
    }
  }
}

export function withRemoteRuntimeSocketConnector<TOptions extends ClientOptions>(
  endpoint: string,
  options: TOptions
): TOptions {
  const connector = connectors.get(endpoint)
  if (!connector) {
    return options
  }
  return {
    ...options,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: ws passes this to http.request, which only reads and writes bytes on the returned stream; any Duplex works, a net.Socket is not required.
    createConnection: connector as unknown as NonNullable<ClientOptions['createConnection']>
  }
}

/** Opens a paired-runtime socket: bounded connect, through the endpoint's tunnel when it has one. */
export function openRemoteRuntimeSocket(
  endpoint: string,
  options?: ClientOptions,
  connectTimeoutMs?: number
): WebSocket {
  return new WebSocket(
    endpoint,
    withRemoteRuntimeSocketConnector(
      endpoint,
      remoteRuntimeConnectOptions(options, connectTimeoutMs)
    )
  )
}

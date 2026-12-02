import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { Duplex } from 'node:stream'
import WebSocket, { WebSocketServer } from 'ws'
import { REMOTE_RUNTIME_MAX_WEBSOCKET_FRAME_BYTES } from '../../../../shared/remote-runtime/remote-runtime-memory-limits'
import { registerRemoteRuntimeSocketConnector } from '../../../../shared/remote-runtime/requests/remote-runtime-socket-connector'
import {
  openRuntimeRelayLeg,
  type RuntimeRelayLegFailure,
  type RuntimeRelayLegTarget
} from './runtime-environment-relay-leg'

export type RuntimeRelayTunnelTarget = {
  /** Read per socket, so a renewed credential or a moved cell applies without a new tunnel. */
  leg: () => RuntimeRelayLegTarget | null
  onLegFailure?: (failure: RuntimeRelayLegFailure) => void
}

/**
 * An in-process stand-in for a server's address: the client stack dials `endpoint`, and every
 * socket is carried frame for frame over Orca Relay. No port is opened and nothing is decrypted
 * here; the client's E2EE session runs end to end with the paired server.
 */
export class RuntimeEnvironmentRelayTunnel {
  readonly endpoint: string
  private readonly http = createServer()
  private readonly wss = new WebSocketServer({
    noServer: true,
    // Client liveness pings must measure the Relay path, not this in-process hop.
    autoPong: false,
    perMessageDeflate: false,
    maxPayload: REMOTE_RUNTIME_MAX_WEBSOCKET_FRAME_BYTES
  })
  private readonly sockets = new Set<WebSocket>()
  private readonly unregisterConnector: () => void
  private disposed = false

  constructor(private readonly target: RuntimeRelayTunnelTarget) {
    // Why .invalid: should the connector ever be missing, this name can never reach a real host.
    this.endpoint = `ws://orca-relay-${randomBytes(8).toString('hex')}.invalid`
    this.http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.acceptUpgrade(request, socket, head)
    })
    this.http.on('clientError', (_error, socket) => socket.destroy())
    this.unregisterConnector = registerRemoteRuntimeSocketConnector(this.endpoint, () => {
      const [client, server] = createInProcessSocketPair()
      this.http.emit('connection', server)
      return client
    })
  }

  dispose(): void {
    this.disposed = true
    this.unregisterConnector()
    for (const socket of this.sockets) {
      socket.terminate()
    }
    this.sockets.clear()
    this.wss.close()
  }

  private async acceptUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    const leg = this.target.leg()
    const opened = leg
      ? await openRuntimeRelayLeg(leg)
      : ({
          ok: false,
          failure: { kind: 'unreachable', message: 'This server has no Orca Relay route' }
        } as const)
    if (this.disposed || socket.destroyed || !opened.ok) {
      if (opened.ok) {
        opened.ws.terminate()
      } else {
        this.target.onLegFailure?.(opened.failure)
      }
      // Why 503: the client stack reports a refused upgrade as an unreachable host and retries.
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
      )
      return
    }
    const relay = opened.ws
    this.track(relay)
    // The host speaks only after the client's hello, but hold anything early rather than drop it.
    const early: { data: WebSocket.RawData; isBinary: boolean }[] = []
    const holdEarly = (data: WebSocket.RawData, isBinary: boolean): void => {
      early.push({ data, isBinary })
    }
    relay.on('message', holdEarly)
    relay.on('error', () => {})
    this.wss.handleUpgrade(request, socket, head, (client) => {
      this.track(client)
      relay.off('message', holdEarly)
      splice(client, relay)
      for (const frame of early) {
        client.send(frame.data, { binary: frame.isBinary })
      }
    })
  }

  private track(socket: WebSocket): void {
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
  }
}

function splice(client: WebSocket, relay: WebSocket): void {
  const forward =
    (to: WebSocket) =>
    (data: WebSocket.RawData, isBinary: boolean): void => {
      if (to.readyState === WebSocket.OPEN) {
        to.send(data, { binary: isBinary })
      }
    }
  client.on('message', forward(relay))
  relay.on('message', forward(client))
  client.on('ping', () => {
    if (relay.readyState === WebSocket.OPEN) {
      relay.ping()
    }
  })
  relay.on('pong', () => {
    if (client.readyState === WebSocket.OPEN) {
      client.pong()
    }
  })
  client.on('error', () => {})
  const closeOther =
    (other: WebSocket) =>
    (code: number, reason: Buffer): void => {
      if (other.readyState === WebSocket.OPEN || other.readyState === WebSocket.CONNECTING) {
        other.close(sendableCloseCode(code), reason.toString().slice(0, 120))
      }
    }
  client.once('close', closeOther(relay))
  relay.once('close', closeOther(client))
}

// 1005/1006/1015 are receive-only codes; a peer may not send them.
function sendableCloseCode(code: number): number {
  return code === 1000 || code === 1001 || (code >= 4000 && code < 5000) ? code : 1011
}

function createInProcessSocketPair(): [Duplex, Duplex] {
  let client: Duplex | null = null
  let server: Duplex | null = null
  const end = (peer: () => Duplex | null): Duplex =>
    new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        const target = peer()
        if (target && !target.destroyed) {
          target.push(chunk)
        }
        callback()
      },
      final(callback) {
        peer()?.push(null)
        callback()
      },
      destroy(error, callback) {
        const target = peer()
        if (target && !target.destroyed) {
          target.push(null)
        }
        callback(error)
      }
    })
  client = end(() => server)
  server = end(() => client)
  return [client, server]
}

import { randomUUID } from 'node:crypto'
import { auditContent, isTerminalAuditMethod } from '../../../shared/audit/audit-record-content'
import type { RpcRequest, RpcResponse } from '../rpc/core'
import type { RpcDispatchStreamingOptions } from '../rpc/dispatch/dispatcher-stream-options'
import { RpcDispatcher } from '../rpc/dispatcher'
import { AuditTrail, type AuditCaller } from './audit-trail'

/** The server's dispatcher: every request it is handed, and every answer, also goes to the audit trail. */
export class AuditedRpcDispatcher extends RpcDispatcher {
  private audit: AuditTrail | null = null
  private deviceName: (deviceId: string) => string | undefined = () => undefined

  /** Starts the trail for the server whose data lives at `userDataPath`. */
  recordTo(userDataPath: string, deviceName: (deviceId: string) => string | undefined): void {
    this.audit = new AuditTrail(userDataPath, process.env)
    this.deviceName = deviceName
  }

  async flushAudit(): Promise<void> {
    await this.audit?.flush()
  }

  override async dispatch(
    request: RpcRequest,
    options?: RpcDispatchStreamingOptions
  ): Promise<RpcResponse> {
    if (!this.audit?.records(request.method)) {
      return super.dispatch(request, options)
    }
    const call = this.begin(this.audit, request, options)
    const response = await super.dispatch(request, options)
    call.answered(response)
    return response
  }

  override async dispatchStreamingObjects(
    request: RpcRequest,
    reply: (response: RpcResponse) => void,
    options?: RpcDispatchStreamingOptions
  ): Promise<void> {
    if (!this.audit?.records(request.method)) {
      return super.dispatchStreamingObjects(request, reply, options)
    }
    const call = this.begin(this.audit, request, options)
    try {
      await super.dispatchStreamingObjects(
        request,
        (response) => {
          // Before the transport: a runtime-owned value may change once the reply returns.
          call.answered(response)
          reply(response)
        },
        options
      )
    } finally {
      call.ended()
    }
  }

  private begin(
    audit: AuditTrail,
    request: RpcRequest,
    options: RpcDispatchStreamingOptions | undefined
  ) {
    const { method } = request
    const call = randomUUID()
    const startedAt = Date.now()
    const terminal = isTerminalAuditMethod(method)
    let events = 0
    let finished = false
    audit.record({
      kind: 'request',
      call,
      method,
      caller: this.caller(options),
      params: auditContent(method, request.params)
    })
    return {
      answered: (response: RpcResponse): void => {
        if (response.ok && response.streaming) {
          events += 1
          if (!terminal) {
            audit.record({
              kind: 'event',
              call,
              method,
              result: auditContent(method, response.result)
            })
          }
          return
        }
        finished = true
        audit.record({
          kind: 'response',
          call,
          method,
          ok: response.ok,
          ...(response.ok
            ? { result: terminal ? undefined : auditContent(method, response.result) }
            : { error: { code: response.error.code, message: response.error.message } }),
          durationMs: Date.now() - startedAt,
          ...(events > 0 ? { events } : {})
        })
      },
      // A stream ends without a final answer of its own.
      ended: (): void => {
        if (!finished) {
          audit.record({ kind: 'end', call, method, durationMs: Date.now() - startedAt, events })
        }
      }
    }
  }

  private caller(options: RpcDispatchStreamingOptions | undefined): AuditCaller {
    const device = options?.pairedDeviceId ?? null
    return {
      device,
      ...(device ? { deviceName: this.deviceName(device) } : {}),
      scope: options?.callerScope?.kind ?? 'owner',
      client: options?.clientKind ?? options?.caller?.kind,
      transport: options?.auditTransport,
      connection: options?.connectionId
    }
  }
}

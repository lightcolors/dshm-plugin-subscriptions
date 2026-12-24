import { createHash } from 'node:crypto'
import { getGlobalDispatcher, WebSocket } from 'undici'
import type { Dispatcher } from 'undici'
import { isContextWindowExceededError, LlmError } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { subscriptionDispatcher } from '../http.js'
import { ResponsesStreamTranslator, retryAfterMsFromPayload } from '../translate/responses.js'
import type { ResponsesStreamEvent } from '../translate/responses.js'
import { completedPrefix, continuationBody } from './codex-continuation.js'
import type { CodexBody, Continuation } from './codex-continuation.js'
import type { CodexAttempt, CodexMetrics } from './codex-metrics.js'
import { withAbortSignal, type IdleWatchdog } from './common.js'
import { codexWindowReset, waitFromReset } from './rate-limit.js'

const MAX_CONNECTIONS = 8
const KEEP_ALIVE_MS = 60_000
const CONNECT_MS = 5_000
const MAX_PENDING_BYTES = 8 * 1024 * 1024

export type CodexTransport = 'sse' | 'websocket' | 'websocket-cached'
export type OpenCodexSocket = (url: string, headers: Record<string, string>, dispatcher: Dispatcher) => WebSocket

interface Connection {
  socket: WebSocket
  account: string | undefined
  identity: string
  dispatcher: Dispatcher
  invalidated: AbortController
  idle: NodeJS.Timeout | undefined // undefined while leased
  previous: Continuation | undefined
}

function opened(socket: WebSocket, signal: AbortSignal): Promise<boolean> {
  if (socket.readyState !== WebSocket.CONNECTING) return Promise.resolve(socket.readyState === WebSocket.OPEN)
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      socket.onopen = socket.onerror = socket.onclose = null
      signal.removeEventListener('abort', finish)
      resolve(socket.readyState === WebSocket.OPEN)
    }
    const timer = setTimeout(finish, CONNECT_MS)
    socket.onopen = socket.onerror = socket.onclose = finish
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}

type SocketEvent = ResponsesStreamEvent & {
  status?: number
  status_code?: number
  headers?: unknown
  response_id?: string
}

function parseFrame(data: string | ArrayBuffer): SocketEvent {
  try {
    const event = JSON.parse(typeof data === 'string' ? data : new TextDecoder('utf-8', { fatal: true }).decode(data))
    if (typeof event?.type === 'string' && event.type) {
      if (event.type === 'response.done' || event.type === 'response.completed') {
        const status = event.response?.status
        const output = event.response?.output
        if (output !== undefined && (!Array.isArray(output) || output.some(item => !item || typeof item.type !== 'string'))) {
          throw new Error('Invalid terminal output')
        }
        if (status === 'incomplete') event.type = 'response.incomplete'
        else if ((status && status !== 'completed') || event.response?.error) event.type = 'response.failed'
        else event.type = 'response.completed'
      }
      return event as SocketEvent
    }
  } catch { /* A parse exception may contain prompt data. */ }
  throw new LlmError('Malformed Codex WebSocket frame', 'MALFORMED_RESPONSE')
}

/** Preserve subscription cooldown semantics for HTTP-shaped socket errors. */
function checkStatus(event: SocketEvent): void {
  const http = event.status ?? event.status_code
  const error = event.error ?? event.response?.error ?? event
  if (http === 429 || error.code === 'usage_limit_reached' || error.code === 'rate_limit_exceeded') {
    const now = Date.now()
    const reset = codexWindowReset(event, now)
    const retry = retryAfterMsFromPayload(error.headers) ?? retryAfterMsFromPayload(event.headers)
    const deadline = reset ?? (retry === undefined ? undefined : now + retry)
    throw new LlmError('Codex WebSocket rate limited', 'RATE_LIMIT', {
      status: 429, ...deadline === undefined ? {} : { providerRetryAfterMs: waitFromReset(deadline, now) },
    })
  }
  if (http === 401 || http === 403) throw new LlmError('Codex WebSocket authorization failed', 'AUTH', { status: http })
  if (http === 400 && error.code !== 'context_window_exceeded'
    && !isContextWindowExceededError(`${error.code ?? ''} ${error.message ?? ''}`)) {
    throw new LlmError('Codex WebSocket rejected the request', 'HTTP_400', { status: http })
  }
}

/** Install all listeners before sending. Keep already queued events on a clean close. */
async function* frames(socket: WebSocket, payload: string, signal: AbortSignal, pulse: () => void, discard: () => void) {
  let ended = false
  let pending = 0
  const size = (data: string | ArrayBuffer) => 64 + (typeof data === 'string' ? data.length * 2 : data.byteLength)
  const queue = new ReadableStream<string | ArrayBuffer>({
    start(controller) {
      const end = () => { if (!ended) { ended = true; controller.close() } }
      socket.onclose = socket.onerror = end
      socket.onmessage = ({ data }) => {
        if (ended) return
        if ((typeof data !== 'string' && !(data instanceof ArrayBuffer)) || size(data) > (controller.desiredSize ?? 0)) {
          ended = true
          controller.error(new LlmError('Invalid or excessive Codex WebSocket data', 'MALFORMED_RESPONSE'))
          return
        }
        pulse()
        pending++
        controller.enqueue(data)
      }
    },
  }, { highWaterMark: MAX_PENDING_BYTES, size })
  const reader = queue.getReader()
  const abort = () => { ended = true; void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    socket.send(payload)
    while (true) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) throw new LlmError('Codex WebSocket closed before response.completed', 'STREAM_CLOSED')
      pending--
      yield parseFrame(value)
    }
  } finally {
    signal.removeEventListener('abort', abort)
    socket.onmessage = socket.onclose = socket.onerror = null
    reader.releaseLock()
    if (ended || pending) discard() // A close, error or trailing frame makes reuse unsafe.
  }
}

/** One owner per adapter. A live turn never shares its socket with another reader. */
export class CodexSockets {
  private readonly connections = new Map<string, Connection>()
  private readonly turns = new Map<AbortController, string | undefined>()
  private disposed = false

  constructor(
    private readonly cached: boolean,
    private readonly open: OpenCodexSocket = (url, headers, dispatcher) => new WebSocket(url, { headers, dispatcher }),
    private readonly metrics?: CodexMetrics,
  ) {}

  /** Cover async credential lookup, attachment resolution, route selection and SSE fallback too. */
  beginTurn(account: string | undefined, caller?: AbortSignal) {
    if (this.disposed) throw new LlmError('Codex adapter disposed', 'ABORTED')
    const controller = new AbortController()
    this.turns.set(controller, account)
    return {
      signal: caller ? AbortSignal.any([caller, controller.signal]) : controller.signal,
      stop: () => { this.turns.delete(controller) },
    }
  }

  private drop(key: string, entry: Connection): void {
    if (this.connections.get(key) !== entry) return
    this.connections.delete(key)
    clearTimeout(entry.idle)
    entry.previous = undefined
    entry.invalidated.abort(new LlmError('Codex connection invalidated', 'ABORTED'))
    entry.socket.onmessage = entry.socket.onclose = entry.socket.onerror = null
    try { entry.socket.close() } catch { /* already closed */ }
  }

  clear(account?: string, cause?: 'expired'): void {
    const matches = (owner?: string) => account === undefined || owner === undefined || owner === account
    for (const [controller, owner] of this.turns) {
      if (matches(owner)) {
        this.turns.delete(controller)
        controller.abort(cause === 'expired'
          ? new LlmError('Codex login expired or was revoked; log in again via Settings → Subscriptions', 'INVALID_CREDENTIAL')
          : new LlmError('Codex account changed', 'ABORTED'))
      }
    }
    for (const [key, entry] of this.connections) {
      if (matches(entry.account)) this.drop(key, entry)
    }
  }

  dispose(): void {
    this.disposed = true
    this.clear()
  }

  /** False permits the adapter to send the full request over SSE. Never fall
   * back after send unless the server explicitly rejected a stale prefix. */
  async *stream(url: string, account: string | undefined, headers: Record<string, string>,
    body: CodexBody, watchdog: IdleWatchdog): AsyncGenerator<StreamChunk, boolean> {
    const dispatcher = await withAbortSignal(() => subscriptionDispatcher(url), watchdog.signal) ?? getGlobalDispatcher()
    watchdog.signal.throwIfAborted()
    if (this.disposed) throw new LlmError('Codex adapter disposed', 'ABORTED')
    const key = JSON.stringify([account, headers['session-id'], body.prompt_cache_key, body.model, url])
    const identity = createHash('sha256').update(JSON.stringify(headers)).digest('hex')
    let entry = this.connections.get(key)
    if (entry) {
      if (!entry.idle) return false // concurrent generation: independent full SSE request
      if (entry.identity !== identity || entry.dispatcher !== dispatcher || entry.socket.readyState !== WebSocket.OPEN) {
        this.drop(key, entry)
        entry = undefined
      }
    }
    if (!entry) {
      if (this.connections.size >= MAX_CONNECTIONS) {
        const free = [...this.connections].find(([, connection]) => connection.idle)
        if (!free) return false
        this.drop(...free)
      }
      let socket: WebSocket
      try {
        socket = this.open(url.replace(/^https:/, 'wss:'), {
          ...headers, 'OpenAI-Beta': 'responses_websockets=2026-02-06', 'x-client-request-id': headers['session-id'],
        }, dispatcher)
      } catch { return false }
      socket.binaryType = 'arraybuffer'
      entry = { socket, account, dispatcher, identity, invalidated: new AbortController(), idle: undefined, previous: undefined }
      this.connections.set(key, entry)
    }
    const lease = entry
    const { socket } = lease
    clearTimeout(lease.idle)
    lease.idle = undefined
    const signal = AbortSignal.any([watchdog.signal, lease.invalidated.signal])
    // A suspended consumer may never resume its iterator after cancellation.
    const discard = () => this.drop(key, lease)
    watchdog.signal.addEventListener('abort', discard, { once: true })
    let reusable = false
    let attempt: CodexAttempt | undefined
    try {
      const ready = await opened(socket, signal)
      signal.throwIfAborted()
      if (!ready || socket.readyState !== WebSocket.OPEN) return false
      const request = continuationBody(body, lease.previous)
      lease.previous = undefined
      const translator = new ResponsesStreamTranslator()
      let first = true
      let responseId: string | undefined
      const payload = JSON.stringify({ type: 'response.create', ...request })
      const size = Buffer.byteLength(payload)
      attempt = this.metrics?.begin('websocket', size, request === body ? size
        : Buffer.byteLength(JSON.stringify({ type: 'response.create', ...body })), request !== body)
      for await (const event of frames(socket, payload, signal, watchdog.pulse, discard)) {
        signal.throwIfAborted()
        const id = event.response?.id ?? event.response_id
        if (id !== undefined) {
          if (typeof id !== 'string' || (responseId !== undefined && id !== responseId)) {
            throw new LlmError('Inconsistent Codex WebSocket response ID', 'MALFORMED_RESPONSE')
          }
          responseId = id
        }
        if (event.type === 'error' || event.type === 'response.failed') {
          if (first && request !== body
            && (event.error?.code ?? event.response?.error?.code ?? event.code) === 'previous_response_not_found') return false
          checkStatus(event)
        }
        first = false
        const chunks = translator.push(event)
        for (const chunk of chunks) {
          signal.throwIfAborted()
          if (chunk.type === 'usage') attempt?.usage(chunk.usage)
          if (chunk.type === 'finish' && chunk.reason.kind !== 'error') {
            reusable = true
            if (this.cached) lease.previous = completedPrefix(body, event.response)
          }
          yield chunk
        }
        if (translator.terminated) return true
      }
      throw new LlmError('Incomplete Codex WebSocket response', 'STREAM_CLOSED')
    } finally {
      attempt?.end(reusable)
      watchdog.signal.removeEventListener('abort', discard)
      if (reusable && !signal.aborted && socket.readyState === WebSocket.OPEN) {
        socket.onmessage = socket.onclose = socket.onerror = discard
        lease.idle = setTimeout(discard, KEEP_ALIVE_MS)
        lease.idle.unref()
      } else this.drop(key, lease)
    }
  }
}

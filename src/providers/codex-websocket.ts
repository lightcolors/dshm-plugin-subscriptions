import { createHash } from 'node:crypto'
import { getGlobalDispatcher, WebSocket } from 'undici'
import type { Dispatcher } from 'undici'
import { isContextWindowExceededError, LlmError } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { subscriptionDispatcher } from '../http.js'
import { ResponsesStreamTranslator } from '../translate/responses.js'
import type { ResponsesStreamEvent } from '../translate/responses.js'
import { completedPrefix, prepareContinuation } from './codex-continuation.js'
import type { CodexBody, Continuation } from './codex-continuation.js'
import type { CodexAttempt, CodexMetrics, CodexSocketState, SocketFallback } from './codex-metrics.js'
import { withAbortSignal, type IdleWatchdog } from './common.js'

const MAX_CONNECTIONS = 8
// Item count is a scheduling hint only; never sample or skip prefix validation.
const YIELD_PREFIX_ITEMS = 128
const KEEP_ALIVE_MS = 60_000
const RECOVERY_WINDOW_MS = 120_000
const PROTECTION_MS = 5 * 60_000
const CONNECT_MS = 5_000
const MAX_PENDING_BYTES = 8 * 1024 * 1024

export type CodexTransport = 'sse' | 'websocket' | 'websocket-cached'
export type OpenCodexSocket = (url: string, headers: Record<string, string>, dispatcher: Dispatcher) => WebSocket

// Timer callbacks can be delayed by suspension. Wall time includes sleep on
// platforms where the monotonic clock pauses; don't trust a reversed clock.
interface Stamp { wall: number; mono: number }
function stamp(): Stamp { return { wall: Date.now(), mono: performance.now() } }
function age(start: Stamp, now: Stamp): number {
  const wall = now.wall - start.wall
  return wall < 0 ? Infinity : Math.max(wall, Math.floor(now.mono - start.mono))
}

interface Connection {
  socket: WebSocket
  account: string | undefined
  identity: string
  dispatcher: Dispatcher
  invalidated: AbortController
  idle: { timer: NodeJS.Timeout; since: Stamp } | undefined // undefined while leased
  previous: Continuation | undefined
}

interface Recovery {
  account: string | undefined
  since: Stamp
  duration: number
  // A failed handshake already gets SSE in the same call. Only an ambiguous
  // post-send disconnect needs a bypass on the following call.
  mode: 'bypass-once' | 'watch' | 'protect'
}

// Unlike a socket, protection must not be lost on a clock rollback. Bound it
// by monotonic elapsed time while still counting sleep on the wall clock.
function remaining(hint: Recovery, now: Stamp): number {
  return hint.duration - Math.max(now.wall - hint.since.wall, Math.floor(now.mono - hint.since.mono))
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

type SocketEvent = ResponsesStreamEvent & { response_id?: string }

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

/** Handle socket-specific rejections. SSE and WS share rate limit and gateway classification. */
function checkStatus(event: SocketEvent): void {
  const http = event.status ?? event.status_code
  const error = event.error ?? event.response?.error ?? event
  if (error.code === 'usage_limit_reached' || error.code === 'rate_limit_exceeded') return
  if (http === 401 || http === 403) throw new LlmError('Codex WebSocket authorization failed', 'AUTH', { status: http })
  if (http === 400 && error.code !== 'context_window_exceeded'
    && !isContextWindowExceededError(`${error.code ?? ''} ${error.message ?? ''}`)) {
    throw new LlmError('Codex WebSocket rejected the request', 'HTTP_400', { status: http })
  }
}

interface FrameProgress { frames: number; sending?: boolean; closeCode?: number; transportError?: boolean; received?: Stamp }

/** Install all listeners before sending. Keep already queued events on a clean close. */
async function* frames(socket: WebSocket, payload: string, signal: AbortSignal, pulse: () => void, discard: () => void,
  progress: FrameProgress) {
  let ended = false
  let pending = 0
  const size = (data: string | ArrayBuffer) => 64 + (typeof data === 'string' ? data.length * 2 : data.byteLength)
  const queue = new ReadableStream<string | ArrayBuffer>({
    start(controller) {
      const end = () => { if (!ended) { ended = true; controller.close() } }
      // Never log a peer's close reason or error text: either can contain input.
      socket.onerror = () => { progress.transportError = true; end() }
      socket.onclose = event => {
        if (Number.isInteger(event?.code)) progress.closeCode = event.code
        end()
      }
      socket.onmessage = ({ data }) => {
        if (ended) return
        if ((typeof data !== 'string' && !(data instanceof ArrayBuffer)) || size(data) > (controller.desiredSize ?? 0)) {
          ended = true
          controller.error(new LlmError('Invalid or excessive Codex WebSocket data', 'MALFORMED_RESPONSE'))
          return
        }
        progress.received = stamp()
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
    try {
      progress.sending = true
      socket.send(payload)
    } catch {
      signal.throwIfAborted()
      // A send exception is not proof that the peer received nothing. A plain
      // TRANSPORT error would allow the account pool to resubmit the request.
      progress.transportError = true
      throw new LlmError('Codex WebSocket send failed (delivery unknown, frames=0)', 'STREAM_CLOSED')
    }
    while (true) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) {
        const cause = progress.transportError ? 'socket error' : 'socket close'
        const code = progress.closeCode === undefined ? '' : `, close=${progress.closeCode}`
        throw new LlmError(`Codex WebSocket closed before response.completed (${cause}${code}, frames=${progress.frames})`, 'STREAM_CLOSED')
      }
      pending--
      progress.frames++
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
  /** A send with uncertain outcome is never replayed. Only a subsequent call may use this hint. */
  private readonly recoveries = new Map<string, Recovery>()
  private readonly turns = new Map<AbortController, string | undefined>()
  private readonly prefixQueue = new Set<() => void>()
  private prefixTick: NodeJS.Immediate | undefined
  private disposed = false

  constructor(
    private readonly cached: boolean,
    private readonly open: OpenCodexSocket = (url, headers, dispatcher) => new WebSocket(url, { headers, dispatcher }),
    private readonly metrics?: CodexMetrics,
  ) {}

  /** Cover async credential lookup, attachment resolution, route selection and SSE fallback too. */
  beginTurn(account: string | undefined, caller?: AbortSignal, timeoutMs = Infinity) {
    if (this.disposed) throw new LlmError('Codex adapter disposed', 'ABORTED')
    const start = stamp()
    const controller = new AbortController()
    this.turns.set(controller, account)
    return {
      signal: caller ? AbortSignal.any([caller, controller.signal]) : controller.signal,
      // Only before the first send: no frame has reset the watchdog yet.
      // A delayed open callback can otherwise beat both timers on wake.
      checkInitialTimeout: () => {
        const now = stamp()
        if (Math.max(now.wall - start.wall, now.mono - start.mono) >= timeoutMs) {
          throw new LlmError('codex API stream idle timeout', 'TIMEOUT')
        }
      },
      stop: () => { this.turns.delete(controller) },
    }
  }

  // One leased continuation per event-loop turn, not one per response. A shared
  // tick matters: separate setImmediate calls would all run in the same phase.
  private schedulePrefix(): void {
    if (this.prefixTick || !this.prefixQueue.size) return
    this.prefixTick = setImmediate(() => {
      this.prefixTick = undefined
      this.prefixQueue.values().next().value?.()
      this.schedulePrefix()
    })
  }

  private waitForPrefix(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const resume = () => {
        signal.removeEventListener('abort', resume)
        this.prefixQueue.delete(resume)
        if (!this.prefixQueue.size && this.prefixTick) {
          clearImmediate(this.prefixTick)
          this.prefixTick = undefined
        }
        resolve()
      }
      this.prefixQueue.add(resume)
      signal.addEventListener('abort', resume, { once: true })
      this.schedulePrefix()
    })
  }

  private drop(key: string, entry: Connection): void {
    if (this.connections.get(key) !== entry) return
    this.connections.delete(key)
    clearTimeout(entry.idle?.timer)
    entry.idle = undefined
    entry.previous = undefined
    entry.invalidated.abort(new LlmError('Codex connection invalidated', 'ABORTED'))
    entry.socket.onopen = entry.socket.onmessage = entry.socket.onclose = entry.socket.onerror = null
    try { entry.socket.close() } catch { /* already closed */ }
  }

  private release(key: string, entry: Connection, since: Stamp): void {
    // Time spent draining queued frames or paused at yield is already idle.
    const remaining = KEEP_ALIVE_MS - age(since, stamp())
    if (remaining <= 0) return this.drop(key, entry)
    // Evict by last release, not by creation: a hot long-lived session may
    // have been the first socket opened. Do not retain the turn's callbacks.
    this.connections.delete(key)
    this.connections.set(key, entry)
    const discard = () => this.drop(key, entry)
    entry.socket.onmessage = entry.socket.onclose = entry.socket.onerror = discard
    const timer = setTimeout(() => {
      if (entry.idle?.timer === timer) discard()
    }, remaining)
    entry.idle = { timer, since }
    timer.unref()
  }

  clear(account?: string, cause?: 'expired'): void {
    const matches = (owner?: string) => account === undefined || owner === undefined || owner === account
    for (const [key, hint] of this.recoveries) if (matches(hint.account)) this.recoveries.delete(key)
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

  /** Read-only: neither disclose route keys nor consume a bypass or expired probe. */
  state(): CodexSocketState {
    const now = stamp()
    const state: CodexSocketState = { openSockets: 0, protectedRoutes: 0, bypassRoutes: 0 }
    for (const { socket } of this.connections.values()) {
      if (socket.readyState === WebSocket.OPEN) state.openSockets++
    }
    for (const hint of this.recoveries.values()) {
      const left = remaining(hint, now)
      if (left <= 0) continue
      if (hint.mode === 'protect') {
        const until = now.wall + left
        state.protectedRoutes++
        state.protectUntil = Math.min(state.protectUntil ?? until, until)
      } else if (hint.mode === 'bypass-once') state.bypassRoutes++
    }
    return state
  }

  private recordFailure(key: string, account: string | undefined, failure: 'handshake' | 'closed' | 'early-loss'): number {
    const now = stamp()
    const prior = this.recoveries.get(key)
    // An expired protection window allows a single real WS probe (the lease
    // already excludes concurrent readers). Another failure restarts protection.
    const repeated = prior !== undefined && (prior.mode === 'protect' || remaining(prior, now) > 0)
    // A single bypass can be spent by the next tool turn within seconds. Keep
    // the whole recovery window for a transport loss before the first frame.
    const protect = repeated || failure === 'early-loss'
    const duration = repeated ? PROTECTION_MS : RECOVERY_WINDOW_MS
    this.recoveries.delete(key)
    if (this.recoveries.size >= MAX_CONNECTIONS) this.recoveries.delete(this.recoveries.keys().next().value!)
    this.recoveries.set(key, {
      account,
      since: now, duration,
      mode: protect ? 'protect' : failure === 'handshake' ? 'watch' : 'bypass-once',
    })
    if (failure === 'handshake') this.metrics?.event('handshake')
    if (protect) this.metrics?.event('protect', { protectionSeconds: duration / 1000 })
    return protect ? duration / 1000 : 0
  }

  /** Only a specific fallback reason permits sending the full request over SSE. Never fall
   * back after send unless the server explicitly rejected a stale prefix. */
  async *stream(url: string, account: string | undefined, headers: Record<string, string>,
    body: CodexBody, watchdog: IdleWatchdog, checkInitialTimeout?: () => void,
    onTerminal?: () => void): AsyncGenerator<StreamChunk, true | SocketFallback> {
    const dispatcher = await withAbortSignal(() => subscriptionDispatcher(url), watchdog.signal) ?? getGlobalDispatcher()
    watchdog.signal.throwIfAborted()
    if (this.disposed) throw new LlmError('Codex adapter disposed', 'ABORTED')
    checkInitialTimeout?.()
    const key = JSON.stringify([account, headers['session-id'], body.prompt_cache_key, body.model, url])
    const now = stamp()
    // The first request after wake can run before any idle timers. Reap all
    // expired idle routes, never a leased reader, even on the SSE bypass path.
    for (const [id, peer] of this.connections) {
      if (peer.idle && age(peer.idle.since, now) >= KEEP_ALIVE_MS) this.drop(id, peer)
    }
    // Retain an expired breaker for a bounded probe window, not indefinitely
    // across a long inactive session. No timers or background requests.
    for (const [id, state] of this.recoveries) {
      const probeWindow = state.mode === 'protect' ? RECOVERY_WINDOW_MS : 0
      if (remaining(state, now) <= -probeWindow) this.recoveries.delete(id)
    }
    const hint = this.recoveries.get(key)
    if (hint && remaining(hint, now) > 0) {
      if (hint.mode === 'protect') {
        this.metrics?.event('protected')
        return 'protected'
      }
      if (hint.mode === 'bypass-once') {
        hint.mode = 'watch'
        this.metrics?.event('bypass')
        return 'bypass'
      }
    }
    const identity = createHash('sha256').update(JSON.stringify(headers)).digest('hex')
    let entry = this.connections.get(key)
    if (entry) {
      if (!entry.idle) {
        this.metrics?.event('busy')
        return 'busy' // concurrent generation: independent full SSE request
      }
      if (entry.identity !== identity || entry.dispatcher !== dispatcher || entry.socket.readyState !== WebSocket.OPEN) {
        this.drop(key, entry)
        entry = undefined
      }
    }
    const reused = entry !== undefined
    let handshake: ReturnType<CodexMetrics['startHandshake']> | undefined
    let connecting: Stamp | undefined
    if (!entry) {
      if (this.connections.size >= MAX_CONNECTIONS) {
        const free = [...this.connections].find(([, connection]) => connection.idle)
        if (!free) {
          this.metrics?.event('busy')
          return 'busy'
        }
        this.drop(...free)
      }
      let socket: WebSocket
      connecting = stamp()
      handshake = this.metrics?.startHandshake()
      try {
        socket = this.open(url.replace(/^https:/, 'wss:'), {
          ...headers, 'OpenAI-Beta': 'responses_websockets=2026-02-06', 'x-client-request-id': headers['session-id'],
        }, dispatcher)
      } catch {
        watchdog.signal.throwIfAborted()
        checkInitialTimeout?.()
        handshake?.(false)
        this.recordFailure(key, account, 'handshake')
        return 'handshake'
      }
      socket.binaryType = 'arraybuffer'
      entry = { socket, account, dispatcher, identity, invalidated: new AbortController(), idle: undefined, previous: undefined }
      this.connections.set(key, entry)
    }
    const lease = entry
    const { socket } = lease
    const idleSince = lease.idle?.since
    clearTimeout(lease.idle?.timer)
    lease.idle = undefined
    const signal = AbortSignal.any([watchdog.signal, lease.invalidated.signal])
    const discard = () => this.drop(key, lease)
    let reusable = false
    let output = false
    let incremental = false
    const progress: FrameProgress = { frames: 0 }
    let attempt: CodexAttempt | undefined
    // A suspended consumer may never resume its iterator after cancellation.
    // end() is idempotent, including a late return() or an already yielded finish.
    const abort = () => {
      attempt?.end(reusable)
      discard()
    }
    watchdog.signal.addEventListener('abort', abort, { once: true })
    try {
      const ready = !connecting || await opened(socket, signal)
      signal.throwIfAborted()
      checkInitialTimeout?.()
      if (!ready || socket.readyState !== WebSocket.OPEN || (connecting && age(connecting, stamp()) >= CONNECT_MS)) {
        handshake?.(false)
        this.recordFailure(key, account, 'handshake')
        return 'handshake'
      }
      const handshakeMs = handshake?.(true)
      if (idleSince && this.turns.size > 1 && lease.previous && lease.previous.length >= YIELD_PREFIX_ITEMS
        && body.input.length > lease.previous.length) {
        // Keep the idle peer's discard handlers until frames() takes ownership.
        // Stop/logout must never turn into an HTTP send. A lost or expired peer
        // is a pre-send fallback, not a failed attempt or a breaker strike.
        await this.waitForPrefix(signal)
        watchdog.signal.throwIfAborted()
        checkInitialTimeout?.()
        if (signal.aborted || socket.readyState !== WebSocket.OPEN || age(idleSince, stamp()) >= KEEP_ALIVE_MS) {
          return 'leaseLost'
        }
      }
      const { request, savedBytes, checked } = prepareContinuation(body, lease.previous)
      incremental = request !== body
      const miss = !this.cached ? 'disabled' : !lease.previous ? reused ? 'noPrefix' : 'cold'
        : body.input.length <= lease.previous.length ? 'notLonger' : checked ? 'mismatch' : 'unknown'
      lease.previous = undefined
      const translator = new ResponsesStreamTranslator()
      let first = true
      let responseId: string | undefined
      const payload = JSON.stringify({ type: 'response.create', ...request })
      const size = Buffer.byteLength(payload)
      attempt = this.metrics?.begin('websocket', size, size + savedBytes, incremental,
        { reused, ...incremental ? {} : { miss }, ...handshakeMs === undefined ? {} : { handshakeMs } })
      for await (const event of frames(socket, payload, signal, watchdog.pulse, discard, progress)) {
        signal.throwIfAborted()
        if (first) attempt?.firstEvent()
        const id = event.response?.id ?? event.response_id
        if (id !== undefined) {
          if (typeof id !== 'string' || (responseId !== undefined && id !== responseId)) {
            throw new LlmError('Inconsistent Codex WebSocket response ID', 'MALFORMED_RESPONSE')
          }
          responseId = id
        }
        if (event.type === 'error' || event.type === 'response.failed') {
          if (first && incremental
            && (event.error?.code ?? event.response?.error?.code ?? event.code) === 'previous_response_not_found') {
            this.metrics?.event('stale')
            return 'stale'
          }
          checkStatus(event)
        }
        first = false
        const chunks = translator.push(event)
        for (const chunk of chunks) {
          signal.throwIfAborted()
          attempt?.observe(chunk)
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') output = true
          if (chunk.type === 'usage') attempt?.usage(chunk.usage)
          if (chunk.type === 'finish') {
            onTerminal?.()
            attempt?.end(chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted')
          }
          if (chunk.type === 'finish' && chunk.reason.kind !== 'error') {
            if (hint?.mode === 'protect') this.metrics?.event('restored')
            this.recoveries.delete(key)
            reusable = true
            if (this.cached) lease.previous = completedPrefix(body, event.response, checked)
          }
          yield chunk
        }
        if (translator.terminated) return true
      }
      throw new LlmError('Incomplete Codex WebSocket response', 'STREAM_CLOSED')
    } catch (error) {
      // Even zero frames do not prove that a submitted request was rejected.
      // TIMEOUT is retryable by both the pool and the default host policy.
      if (progress.sending && watchdog.timedOut()) {
        this.metrics?.event('failure', { code: 'TIMEOUT', frames: progress.frames, partial: output })
        throw new LlmError(`Codex WebSocket idle timeout after send (frames=${progress.frames}, `
          + `${output ? 'partial output' : 'no output'}). Outcome unknown. Not replayed; check prior actions before retrying.`, 'STREAM_CLOSED')
      }
      // A user stop, idle timeout or logout must not poison the next turn.
      if (error instanceof LlmError && error.code === 'STREAM_CLOSED' && !watchdog.signal.aborted && !this.disposed) {
        const { frames, closeCode, transportError } = progress
        const earlyLoss = frames === 0 && (closeCode === 1006 || (closeCode === undefined && transportError))
        this.metrics?.event('closed', { frames, ...closeCode === undefined ? {} : { closeCode }, partial: output, incremental, reused })
        const seconds = this.recordFailure(key, account, earlyLoss ? 'early-loss' : 'closed')
        const next = seconds ? `SSE protection for this route: ${seconds}s.`
          : `Next call on this route within ${RECOVERY_WINDOW_MS / 1000}s uses SSE once.`
        throw new LlmError(`${error.message}; ${incremental ? 'incremental' : 'full'}, ${output ? 'partial output' : 'no output'}. `
          + `Not replayed; check prior actions before retrying. ${next}`, 'STREAM_CLOSED')
      }
      throw error
    } finally {
      attempt?.end(reusable)
      watchdog.signal.removeEventListener('abort', abort)
      if (reusable && progress.received && !signal.aborted && socket.readyState === WebSocket.OPEN) {
        this.release(key, lease, progress.received)
      } else this.drop(key, lease)
    }
  }
}

import { llmErrorFromFailure } from './common.js'
import { GOOGLE_AI_ULTRA_MODELS } from './google-ai-ultra-models.js'
import { GOOGLE_SIGN_IN_AGAIN } from './google-ai-ultra-oauth.js'

export const GOOGLE_ALLOWANCE_LIMIT_CODE = 'GOOGLE_AI_ULTRA_ALLOWANCE_LIMIT'
const KEY_LINK = 'https://aistudio.google.com/apikey'
const ALLOWANCE_THRESHOLD = 300

export function googleRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

const statusByCode: Record<string, number> = {
  invalid_request: 400, invalid_argument: 400, unauthenticated: 401, unauthorized: 401,
  payment_required: 402, permission_denied: 403, forbidden: 403, not_found: 404,
  too_many_requests: 429, resource_exhausted: 429, quota_limit_exceeded: 429,
  unavailable: 503, service_unavailable: 503, deadline_exceeded: 504, gateway_timeout: 504,
}
const rpcStatus: Record<number, number> = { 3: 400, 4: 504, 5: 404, 7: 403, 8: 429, 14: 503, 16: 401 }

function parseErrorBody(value: unknown) {
  if (typeof value === 'string') {
    const raw = value
    try {
      value = JSON.parse(raw) as unknown
    } catch {
      value = { message: raw }
      for (const event of raw.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, '')).join('\n').trim()
        if (!data || data === '[DONE]') continue
        try {
          value = JSON.parse(data) as unknown
          break
        } catch { /* Skip malformed frames. */ }
      }
    }
  }
  const envelope = googleRecord(Array.isArray(value) ? value[0] : value)
  const inner = googleRecord(envelope.error)
  return Object.keys(inner).length ? inner : envelope
}

function statusFrom(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return
  const numeric = Number(value)
  if (numeric >= 400 && numeric <= 599) return numeric
  return rpcStatus[numeric] ?? statusByCode[String(value).toLowerCase()]
}

function duration(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return
  const seconds = Number(typeof value === 'string' ? value.replace(/s$/, '') : value)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

function retryAfter(headers: Headers, now: number): number | undefined {
  const header = headers.get('retry-after')
  if (header === null) return
  const date = Date.parse(header)
  return duration(header) ?? (Number.isFinite(date) ? Math.max(0, (date - now) / 1000) : undefined)
}

type ErrorKind = 'model_unavailable' | 'allowance_limit' | 'rate_limited' | 'scope_missing'
  | 'client_or_api_disabled' | 'not_entitled' | 'region_unsupported' | 'stateless_required'
  | 'invalid_argument' | 'unauthorized' | 'not_found' | 'transient' | 'other'

export interface GoogleErrorDecision {
  kind: ErrorKind
  status: number
  code: string
  message: string
  retryable: boolean
  waitSeconds?: number | undefined
}

function unavailableMessage() {
  return 'This model or feature is unavailable on Google AI Ultra. Supported models: '
    + GOOGLE_AI_ULTRA_MODELS.map(model => model.name).join(', ') + `. You can also use a Gemini API key (${KEY_LINK}).`
}

// Even a BadRequest field path can contain user-defined schema keys. Only emit
// known wire fields and bounded numeric indices, never the raw message or path.
function invalidArgumentMessage(badRequest: Record<string, unknown> | undefined, message: string): string {
  const prefix = 'Google AI Ultra rejected the request (HTTP 400).'
  const violations = badRequest?.fieldViolations ?? badRequest?.field_violations
  if (Array.isArray(violations)) {
    for (const item of violations) {
      const field = googleRecord(item).field
      if (typeof field !== 'string') continue
      const wire = field.replace(/^request\./, '')
      const path = /^tools(?:\[\d{1,4}\])?(?:\.parameters)?(?=\.|\[|$)/.exec(wire)?.[0]
        ?? /^input(?:\[\d{1,4}\])?(?:\.content(?:\[\d{1,4}\])?)?(?=\.|\[|$)/.exec(wire)?.[0]
        ?? /^generation_config(?:\.(?:thinking_level|thinking_summaries|max_output_tokens|tool_choice|stop_sequences))?(?=\.|$)/.exec(wire)?.[0]
        ?? /^(?:model|system_instruction)$/.exec(wire)?.[0]
      if (path) return `${prefix} Invalid field: ${path}.`
    }
  }
  // Some Interactions responses have only a free-text error. Match specific
  // protocol terms; never interpolate arbitrary provider text into the UI.
  if (/\b(?:function_declarations|tool schema|json schema)\b|\btools\[\d+\]|\$ref\b/i.test(message)) {
    return `${prefix} Check the tool definitions and parameter schemas.`
  }
  if (/\b(?:thinking_level|thinking_summaries|thinking level)\b/i.test(message)) return `${prefix} Check the reasoning level and summaries.`
  if (/\b(?:image data|image format|invalid image|mime_type)\b/i.test(message)) return `${prefix} Check the input image data and media type.`
  return `${prefix} Check the model settings, tool schemas, and input.`
}

export function allowanceDecision(waitSeconds?: number): GoogleErrorDecision {
  let countdown = ''
  if (waitSeconds !== undefined) {
    const minutes = Math.ceil(waitSeconds / 60)
    const days = Math.floor(minutes / 1440)
    const hours = Math.floor(minutes / 60) % 24
    const remaining = hours > 0 ? `${hours}h` : ''
    const time = days > 0 ? [`${days}d`, remaining].filter(Boolean).join(' ')
      : [remaining, `${minutes % 60}m`].filter(Boolean).join(' ')
    countdown = ` It resets in ${time}.`
  }
  return {
    kind: 'allowance_limit', status: 429, code: GOOGLE_ALLOWANCE_LIMIT_CODE, retryable: false, waitSeconds,
    message: "You've reached your monthly Google AI Ultra allowance in third-party apps."
      + countdown + ` Use a Gemini API key (${KEY_LINK}) or wait for it to reset.`,
  }
}

export function classifyGoogleAiUltraError(
  httpStatus: number | undefined, value: unknown, headers = new Headers(), now = Date.now(),
): GoogleErrorDecision {
  const error = parseErrorBody(value)
  const status = httpStatus ?? statusFrom(error.code) ?? statusFrom(error.status) ?? 500
  const message = typeof error.message === 'string' ? error.message : ''
  const details = Array.isArray(error.details) ? error.details.map(googleRecord) : []
  const detail = (suffix: string) => details.find(item => String(item['@type']).split('/').at(-1) === 'google.rpc.' + suffix)
  const reason = detail('ErrorInfo')?.reason
  const violations = detail('QuotaFailure')?.violations
  const quotas = Array.isArray(violations) ? violations.map(googleRecord) : []
  const textWait = /\bretry\s+in\s+(\d+(?:\.\d+)?)s\b/i.exec(message)?.[1]
  const waits = [duration(detail('RetryInfo')?.retryDelay), retryAfter(headers, now), duration(textWait)]
    .filter((wait): wait is number => wait !== undefined)
  const wait = waits.length ? Math.max(...waits) : undefined
  const terminal = (kind: ErrorKind, msg: string, code = 'HTTP_' + status): GoogleErrorDecision =>
    ({ kind, status, code, message: msg, retryable: false })
  if (status === 429) {
    if (quotas.some(quota => duration(quota.quotaValue) === 0) || /\blimit:\s*0\b(?!\.)/i.test(message)
      || (wait === undefined && /please upgrade your tier/i.test(message))) {
      return terminal('model_unavailable', unavailableMessage(), 'GOOGLE_AI_ULTRA_MODEL_UNAVAILABLE')
    }
    if (quotas.some(quota => /month|per30days|week|perday/i.test(String(quota.quotaId)))
      || /reached (?:your monthly|today's) .*?(?:allowance|limit)|per[\s_-]*(?:month|day)\b/i.test(message)
      || [error.code, error.status, reason].some(code => String(code).toLowerCase() === 'quota_limit_exceeded')
      || (wait !== undefined && wait >= ALLOWANCE_THRESHOLD)) {
      return allowanceDecision(wait !== undefined && wait >= ALLOWANCE_THRESHOLD ? wait : undefined)
    }
    return { kind: 'rate_limited', status, code: 'RATE_LIMIT', message: 'Google AI Ultra request rate exceeded (HTTP 429).', retryable: true, waitSeconds: wait ?? 15 }
  }
  if (status === 401) return terminal('unauthorized', GOOGLE_SIGN_IN_AGAIN, 'AUTH')
  if (status === 403 && (reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' || /insufficient authentication scopes/i.test(message))) {
    return terminal('scope_missing', 'Google AI Ultra quota access was not granted. Sign in again in Settings → Subscriptions.', 'AUTH')
  }
  if (status === 403 && (reason === 'SERVICE_DISABLED' || /oauth client is not authorized/i.test(message))) {
    return terminal('client_or_api_disabled', 'Enable the Generative Language API for the configured Google OAuth client and check its approval for Google AI Ultra plan access.')
  }
  if (status === 402 || status === 403) {
    return terminal('not_entitled', `This Google account needs an active eligible Google AI Ultra plan (https://ai.dev/ultra). You can also use a Gemini API key (${KEY_LINK}).`, 'HTTP_402')
  }
  if (status === 400) {
    if (/location is not supported|not available in your current location/i.test(message)) return terminal('region_unsupported', 'Google AI Ultra is unavailable in this region. See https://ai.google.dev/gemini-api/docs/available-regions.')
    if (/stored interactions|previous_interaction_id/i.test(message)) return terminal('stateless_required', 'Google AI Ultra requires stateless Interactions requests.')
    if (/not supported for per-user quota|(?:isn't|aren't) supported for this request/i.test(message)) return terminal('model_unavailable', unavailableMessage())
    return terminal('invalid_argument', invalidArgumentMessage(detail('BadRequest'), message))
  }
  if (status === 404) return terminal('not_found', 'Google AI Ultra endpoint or model not found (HTTP 404). Check the base URL and model ID.')
  if (status === 502 || status === 503 || status === 504) {
    return {
      kind: 'transient', status, code: status === 504 ? 'TIMEOUT' : 'SERVER',
      message: `Google AI Ultra is temporarily unavailable (HTTP ${status}).`, retryable: true,
      ...wait === undefined ? {} : { waitSeconds: wait },
    }
  }
  // Upstream text can echo credentials or user content. Surface controlled copy only.
  return terminal('other', `Google AI Ultra request failed (HTTP ${status}).`)
}

export function googleAiUltraLlmError(decision: GoogleErrorDecision) {
  return llmErrorFromFailure({
    message: decision.message, code: decision.code, status: decision.status,
    ...(decision.waitSeconds === undefined ? {} : { providerRetryAfterMs: Math.ceil(decision.waitSeconds * 1000) }),
  })
}

export class GoogleAllowanceCooldowns {
  private readonly until = new Map<string, number>()

  record(account: string, decision: GoogleErrorDecision, now = Date.now()): void {
    if (decision.kind === 'allowance_limit' && decision.waitSeconds !== undefined && decision.waitSeconds >= ALLOWANCE_THRESHOLD) {
      const until = now + decision.waitSeconds * 1000
      this.until.set(account, Math.max(until, this.until.get(account) ?? 0))
    }
  }

  /** Unlike active(), a diagnostics read never prunes or rounds the deadline. */
  blockedUntil(account: string, now = Date.now()): number | undefined {
    const until = this.until.get(account)
    return until !== undefined && until > now ? until : undefined
  }

  active(account: string, now = Date.now()): GoogleErrorDecision | undefined {
    const until = this.until.get(account)
    if (until === undefined) return
    if (until > now) {
      const remaining = (until - now) / 1000
      return allowanceDecision(remaining >= ALLOWANCE_THRESHOLD ? remaining : undefined)
    }
    this.until.delete(account)
  }

  clear(account: string): void { this.until.delete(account) }
}

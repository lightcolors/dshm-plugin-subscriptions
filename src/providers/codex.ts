/**
 * ChatGPT/Codex subscription provider: OAuth against auth.openai.com with the
 * Codex CLI client id, and streaming against the ChatGPT backend Responses
 * endpoint.
 */

import { createHash, randomUUID } from 'node:crypto'
import * as zlib from 'node:zlib'
import { matchesWindow } from '../usage/window-length.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { CODEX_CONTEXT_WINDOW, CODEX_DEFAULT_MAX_TOKENS } from '../codex-budget-defaults.js'
import { attributionHeaders, errorChain, LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '../compat.js'
import type { CompatibleMessage as Message } from '../compat.js'
import { decodeJwtPayload } from '../auth/jwt.js'
import type { FlowSpec } from '../auth/oauth-flow.js'
import { accountKeyOf, type CodexSession } from '../auth/store.js'
import type { ProviderId } from '../auth/store.js'
import type { PoolAdapter } from './pool.js'
import { publicModelId } from './replay.js'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { remapToolImageLabels, resolveImages } from '../translate/resolved.js'
import { projectToolHistory, reconcileResponsesToolCalls, toolMessageCallId, UNKNOWN_TOOL_OUTCOME } from '../translate/history.js'
import { streamResponses, toResponsesInput, toResponsesTools } from '../translate/responses.js'
import type { ResponsesRequestInput } from '../translate/responses.js'
import {
  deterministicSessionId,
  effortDisplayName,
  httpLlmError,
  idleWatchdog,
  llmErrorFromFailure,
  mapFetchFailure,
  mergeReasoning,
  ModelCatalogCache,
  discoverAcrossAccounts,
  discoverOrRetryAuth,
  isDiscoveryAborted,
  isDiscoveryAuthFailure,
  isMissingOrInvalidCredential,
  oauthEndpointError,
  OAuthEndpointError,
  UsageNetworkError,
  withAbortSignal,
} from './common.js'
import { AccountTokenManager, DISCOVERY_TIMEOUT_MS, unionAccountCatalogs } from './accounts.js'
import type {
  CatalogPersistence,
  DiscoveredModel,
  FetchFn,
  ModelEntry,
  CreditBalance,
  ProviderUsage,
  UsageWindow,
} from './common.js'
import { proxiedFetch } from '../http.js'
import { CodexSockets } from './codex-websocket.js'
import type { CodexTransport, OpenCodexSocket } from './codex-websocket.js'
import type { CodexBody } from './codex-continuation.js'
import { compactRequest, readCompact, summaryUsage } from './codex-compact.js'
import type { CodexAttempt, CodexMetrics, CompactFlow, CompactReason, PlainReason, SseReason } from './codex-metrics.js'
import {
  DEFAULT_RATE_LIMIT_WAIT,
  DEFAULT_RETRY,
  codexWindowReset,
  jsonBody,
  subscriptionRetryPolicy,
} from './rate-limit.js'
import type { RateLimitResetReader, RateLimitWait } from './rate-limit.js'

export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const CODEX_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize'
export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token'
export const CODEX_API_URL = 'https://chatgpt.com/backend-api/codex/responses'
const CODEX_SCOPE = 'openid profile email offline_access api.connectors.read api.connectors.invoke'
const CODEX_CALLBACK_PATH = '/auth/callback'
/** Refresh when the access token has less than this much life left. */
export const CODEX_PREEMPT_MS = 5 * 60_000

/**
 * Reads the reset instant of the Codex window that rejected a request.
 *
 * Body only. The `x-codex-{primary,secondary}-reset-after-seconds` headers are
 * rollover snapshots the backend attaches to every response, one per window,
 * so they say nothing about which window refused: a burst 429 that would clear
 * in seconds still carries a primary rollover hours out, and reading it would
 * park the turn for those hours. They reach the operator through
 * `rateLimitDiagnostics` instead.
 */
export const codexRateLimitReset: RateLimitResetReader = (_response, body, now) =>
  codexWindowReset(jsonBody(body), now)

/** Default instruction when the request carries no system prompt. */
const DEFAULT_CODEX_INSTRUCTIONS = 'You are Codex, a coding agent based on GPT-5. '
  + 'Help the user with their software engineering tasks.'

/** Refresh-grant rejections that mean the login is gone for good. */
const PERMANENT_REFRESH_CODES = new Set([
  'refresh_token_expired',
  'refresh_token_reused',
  'refresh_token_invalidated',
  'invalid_grant',
])

const CODEX_EFFORTS = [
  { id: ReasoningEffortId('minimal'), name: 'Minimal' },
  { id: ReasoningEffortId('low'), name: 'Low' },
  { id: ReasoningEffortId('medium'), name: 'Medium' },
  { id: ReasoningEffortId('high'), name: 'High' },
  { id: ReasoningEffortId('xhigh'), name: 'Extra High' },
] as const
const CODEX_DEFAULT_EFFORT = ReasoningEffortId('high')
/** Every gpt-5.x codex model accepts image input. */
const CODEX_MODALITIES: readonly ('text' | 'image')[] = ['text', 'image']

/**
 * Fast tier (the codex CLI's "fast mode"): the Responses `service_tier` wire
 * value for priority processing, mirroring codex-rs
 * `ServiceTier::Fast.request_value()`. The legacy catalog spelling is the
 * `additional_speed_tiers` entry "fast".
 */
export const CODEX_FAST_SERVICE_TIER = 'priority'
const CODEX_FAST_SPEED_TIER = 'fast'
export const CODEX_ULTRAFAST_SERVICE_TIER = 'ultrafast'

export type CodexSpeedTier = 'standard' | 'fast' | 'ultrafast'
/** Preserve the original boolean contract: false = standard, true = priority. */
type CodexRequestSpeed = boolean | 'ultrafast'

/** Static codex flow facts for the OAuth flow engine. */
export const codexFlow: FlowSpec = {
  callbackPath: CODEX_CALLBACK_PATH,
  listen: { host: 'localhost', ports: [1455, 1457] },
  buildAuthorizeUrl({ redirectUri, state, pkce }) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: CODEX_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: CODEX_SCOPE,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      state,
      id_token_add_organizations: 'true',
      codex_cli_simplified_flow: 'true',
      originator: 'codex_cli_rs',
    })
    return `${CODEX_AUTHORIZE_URL}?${params.toString()}`
  },
}

/** Token endpoint response shape (subset). */
interface CodexTokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  id_token?: string
}

/** Pull `chatgpt_account_id` out of an id token payload. */
function accountIdOf(idToken: string | undefined): string {
  const payload = idToken === undefined ? undefined : decodeJwtPayload(idToken)
  const auth = payload?.['https://api.openai.com/auth']
  const accountId = typeof auth === 'object' && auth !== null
    ? (auth as Record<string, unknown>).chatgpt_account_id
    : undefined
  if (typeof accountId !== 'string' || accountId.length === 0) {
    throw new Error('codex login did not return a chatgpt account id; cannot use the subscription')
  }
  return accountId
}

/** User identity claims decoded from a codex id token. */
export interface CodexProfileClaims {
  emailAddress?: string
  planType?: string
}

/**
 * Decode the user-identity claims of a codex id token (pure, cheap — no
 * verification, same trust posture as {@link accountIdOf}). Claim paths
 * mirror codex-rs `login/src/token_data.rs`: the email is the top-level
 * `email` claim, falling back to `https://api.openai.com/profile`.email; the
 * plan is `https://api.openai.com/auth`.chatgpt_plan_type.
 * @param idToken - a stored or freshly issued id token, when present.
 * @returns whichever claims the token carried; empty when undecodable.
 */
export function codexProfileClaims(idToken: string | undefined): CodexProfileClaims {
  const payload = idToken === undefined ? undefined : decodeJwtPayload(idToken)
  if (payload === undefined) return {}
  const profile = payload['https://api.openai.com/profile']
  const profileEmail = typeof profile === 'object' && profile !== null
    ? (profile as Record<string, unknown>).email
    : undefined
  const email = payload.email ?? profileEmail
  const auth = payload['https://api.openai.com/auth']
  const plan = typeof auth === 'object' && auth !== null
    ? (auth as Record<string, unknown>).chatgpt_plan_type
    : undefined
  return {
    ...typeof email === 'string' && email.length > 0 ? { emailAddress: email } : {},
    ...typeof plan === 'string' && plan.length > 0 ? { planType: plan } : {},
  }
}

/** Build a session from a token response; expires_in wins, JWT exp is the fallback. */
function codexSession(tokens: CodexTokenResponse, fallback?: CodexSession): CodexSession {
  if (typeof tokens.access_token !== 'string' || tokens.access_token.length === 0) {
    throw new Error('codex token endpoint returned no access token')
  }
  const refreshToken = tokens.refresh_token ?? fallback?.refreshToken
  if (refreshToken === undefined) throw new Error('codex token endpoint returned no refresh token')
  let expiresAt: number | undefined
  if (typeof tokens.expires_in === 'number' && tokens.expires_in > 0) {
    expiresAt = Date.now() + tokens.expires_in * 1000
  } else {
    const exp = decodeJwtPayload(tokens.access_token)?.exp
    if (typeof exp === 'number' && exp > 0) expiresAt = exp * 1000
  }
  if (expiresAt === undefined) throw new Error('codex token endpoint returned no usable expiry')
  // Identity claims come from the freshest id token; a refresh that omits
  // one keeps the claims the stored session already had.
  const idToken = tokens.id_token ?? fallback?.idToken
  const claims = {
    ...fallback?.emailAddress === undefined ? {} : { emailAddress: fallback.emailAddress },
    ...fallback?.planType === undefined ? {} : { planType: fallback.planType },
    ...codexProfileClaims(tokens.id_token),
  }
  return {
    accessToken: tokens.access_token,
    refreshToken,
    expiresAt,
    accountId: tokens.id_token === undefined && fallback !== undefined
      ? fallback.accountId
      : accountIdOf(tokens.id_token),
    ...idToken === undefined ? {} : { idToken },
    ...claims,
  }
}

/**
 * Exchange an authorization code for a codex session (form-encoded grant).
 * @param code - the authorization code from the callback.
 * @param verifier - the PKCE verifier minted for the attempt.
 * @param redirectUri - the attempt's redirect URI.
 * @returns the session to store.
 */
export async function exchangeCodexCode(code: string, verifier: string, redirectUri: string): Promise<CodexSession> {
  const response = await proxiedFetch(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: CODEX_CLIENT_ID,
      code_verifier: verifier,
    }).toString(),
  })
  if (!response.ok) throw await oauthEndpointError(response, 'codex')
  return codexSession(await response.json() as CodexTokenResponse)
}

/**
 * Refresh a codex session (JSON grant — unlike the code exchange).
 * @param session - the stored session.
 * @returns the fresh session to store.
 */
export async function refreshCodex(session: CodexSession): Promise<CodexSession> {
  const response = await proxiedFetch(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: CODEX_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: session.refreshToken,
    }),
  })
  if (!response.ok) throw await oauthEndpointError(response, 'codex')
  return codexSession(await response.json() as CodexTokenResponse, session)
}

/**
 * Whether a codex refresh failure means the login is permanently gone.
 * @param error - the thrown refresh error.
 * @returns true when re-login is the only fix.
 */
export function isCodexPermanentRefreshError(error: unknown): boolean {
  return error instanceof OAuthEndpointError
    && error.oauthCode !== undefined
    && PERMANENT_REFRESH_CODES.has(error.oauthCode)
}

export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
export const CODEX_RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'

/** One banked reset credit returned by the private ChatGPT backend (subset). */
interface CodexResetCredit {
  id?: unknown
  reset_type?: unknown
  status?: unknown
  granted_at?: unknown
  expires_at?: unknown
}

function parseResetDate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : undefined
}

/** Read available banked resets. This endpoint is private and intentionally read-only. */
export async function fetchCodexResetCredits(
  session: CodexSession,
  fetchFn: FetchFn = proxiedFetch,
  signal?: AbortSignal,
): Promise<NonNullable<ProviderUsage['resetCredits']>> {
  const response = await fetchFn(CODEX_RESET_CREDITS_URL, {
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      'chatgpt-account-id': session.accountId,
      originator: 'Codex Desktop',
      'openai-beta': 'codex-1',
      accept: 'application/json',
      ...attributionHeaders(),
    },
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) throw await oauthEndpointError(response, 'codex reset credits')
  const payload = await response.json() as { credits?: unknown }
  if (!Array.isArray(payload?.credits)) throw new Error('codex reset credits: unexpected response (missing credits array)')
  return payload.credits.flatMap((value): NonNullable<ProviderUsage['resetCredits']> => {
    if (typeof value !== 'object' || value === null) return []
    const credit = value as CodexResetCredit
    if (credit.status !== 'available' || credit.reset_type !== 'codex_rate_limits') return []
    const grantedAt = parseResetDate(credit.granted_at)
    const expiresAt = parseResetDate(credit.expires_at)
    return [{ ...(typeof credit.id === 'string' && credit.id.trim().length > 0 ? { id: credit.id } : {}), ...(grantedAt === undefined ? {} : { grantedAt }), ...(expiresAt === undefined ? {} : { expiresAt }) }]
  })
}

/** Definite outcome returned by the Codex reset-credit consume endpoint. */
export type CodexResetConsumeOutcome = 'reset' | 'nothing_to_reset'

/** Spend one banked reset. The caller must already have confirmed the credit is still available. */
export async function consumeCodexResetCredit(
  session: CodexSession, creditId: string, requestId: string,
  fetchFn: FetchFn = proxiedFetch, signal?: AbortSignal,
): Promise<CodexResetConsumeOutcome> {
  const response = await fetchFn(CODEX_RESET_CREDITS_URL + '/consume', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + session.accessToken,
      'chatgpt-account-id': session.accountId,
      originator: 'Codex Desktop', 'openai-beta': 'codex-1',
      'content-type': 'application/json', accept: 'application/json',
      ...attributionHeaders(),
    },
    body: JSON.stringify({ redeem_request_id: requestId, credit_id: creditId }),
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) throw await oauthEndpointError(response, 'codex consume reset')
  const payload = await response.json() as { code?: unknown }
  if (payload?.code === 'reset') return 'reset'
  if (payload?.code === 'nothing_to_reset') return 'nothing_to_reset'
  throw new Error('Reset was not confirmed. Verify the account in Codex before retrying.')
}

/** One `rate_limit.*_window` object of the wham/usage payload (subset). */
interface CodexUsageWindow {
  used_percent?: number
  /** Window duration in seconds (18000 = 5 hours, 604800 = 7 days). */
  limit_window_seconds?: number
  /** Unix seconds at which the window resets. */
  reset_at?: number
  /** Seconds until the window resets (fallback when `reset_at` is absent). */
  reset_after_seconds?: number
}

/** Seconds of the canonical 5-hour session and 7-day weekly windows. */
const SESSION_WINDOW_SECONDS = 5 * 60 * 60
const WEEKLY_WINDOW_SECONDS = 7 * 24 * 60 * 60

/**
 * Classify a wham/usage window by its reported duration. The backend has been
 * observed to place the weekly lane in `primary_window` with no secondary
 * window, so slot position alone is unreliable; the caller's positional
 * fallback applies only when the duration is absent.
 */
function codexWindowKind(window: CodexUsageWindow, fallback: UsageWindow['kind']): UsageWindow['kind'] {
  const seconds = window.limit_window_seconds
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return fallback
  if (matchesWindow(seconds, SESSION_WINDOW_SECONDS)) return 'session'
  if (matchesWindow(seconds, WEEKLY_WINDOW_SECONDS)) return 'weekly'
  return 'other'
}

/** One `credits` object of the wham/usage payload (subset). */
interface CodexCreditBalance {
  has_credits?: unknown
  unlimited?: unknown
  balance?: unknown
  overage_limit_reached?: unknown
}

/** Keep a finite decimal balance; drop blanks and non-numeric values. */
function codexCreditBalanceString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && Number.isFinite(Number(trimmed)) ? trimmed : undefined
}

/**
 * Map the purchased-credit object from `wham/usage`. Undefined when the
 * backend omitted it, so a missing field is not reported as a zero balance.
 */
export function codexCreditBalance(value: unknown): CreditBalance | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const credits = value as CodexCreditBalance
  const balance = codexCreditBalanceString(credits.balance)
  const unlimited = credits.unlimited === true
  const hasCredits = typeof credits.has_credits === 'boolean'
    ? credits.has_credits
    : unlimited || (balance !== undefined && Number(balance) > 0)
  if (typeof credits.has_credits !== 'boolean' && !unlimited && balance === undefined && credits.overage_limit_reached !== true) {
    return undefined
  }
  return {
    hasCredits,
    unlimited,
    ...balance === undefined ? {} : { balance },
    ...credits.overage_limit_reached === true ? { overageLimitReached: true } : {},
  }
}

/** Map one wham/usage window into a {@link UsageWindow}; undefined when unusable. */
function codexUsageWindow(value: unknown, fallbackKind: UsageWindow['kind']): UsageWindow | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const window = value as CodexUsageWindow
  if (typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent)) return undefined
  let resetsAt: number | undefined
  if (typeof window.reset_at === 'number' && window.reset_at > 0) {
    resetsAt = window.reset_at * 1000
  } else if (typeof window.reset_after_seconds === 'number' && window.reset_after_seconds > 0) {
    resetsAt = Date.now() + window.reset_after_seconds * 1000
  }
  const durationMs = typeof window.limit_window_seconds === 'number' ? window.limit_window_seconds * 1000 : undefined
  return {
    ...(durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0 ? { durationMs } : {}),
    kind: codexWindowKind(window, fallbackKind),
    usedPercent: window.used_percent,
    ...resetsAt === undefined ? {} : { resetsAt },
  }
}

// Only expose known transport codes, never an address or raw proxy error.
const transientUsageCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
])

function usageNetworkFailure(error: unknown): UsageNetworkError | undefined {
  if (!(error instanceof TypeError)) return undefined
  if (error.cause === undefined && error.message === 'fetch failed') return new UsageNetworkError('fetch failed')
  const code = (error.cause as { code?: unknown } | null)?.code
  if (typeof code === 'string' && transientUsageCodes.has(code)) return new UsageNetworkError(`fetch failed (${code})`)
  return undefined
}

/** One retry inside the same shared poll and deadline, including a broken response stream. */
async function readCodexUsage(fetchFn: FetchFn, init: RequestInit): Promise<unknown> {
  const { signal } = init
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      const response = await fetchFn(CODEX_USAGE_URL, init)
      if (!response.ok) throw await oauthEndpointError(response, 'codex usage')
      return await response.json()
    } catch (error) {
      signal?.throwIfAborted()
      const failure = usageNetworkFailure(error)
      if (!failure) throw error
      if (attempt !== 0) throw failure
      await sleep(350, undefined, { signal: signal ?? undefined }).catch(reason => {
        signal?.throwIfAborted() // Preserve a timeout vs. explicit cancellation.
        throw reason
      })
    }
  }
}

/**
 * Fetch the codex subscription usage from the ChatGPT backend wham/usage
 * endpoint (the source of the codex CLI `/status` rate-limit lines). The
 * windows are classified by their reported duration (`limit_window_seconds`)
 * rather than by slot, since the backend has been observed to report the
 * weekly lane as `primary_window` without a secondary window; slot order is
 * kept only as a fallback when the duration is absent. The lookup itself
 * consumes no rate-limit budget.
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation from the RPC transport.
 * @returns the mapped usage snapshot.
 */
export async function fetchCodexUsage(
  session: CodexSession,
  fetchFn: FetchFn = proxiedFetch,
  signal?: AbortSignal,
): Promise<ProviderUsage> {
  const payload = await readCodexUsage(fetchFn, {
    headers: {
      'authorization': `Bearer ${session.accessToken}`,
      'chatgpt-account-id': session.accountId,
      'originator': 'codex_cli_rs',
      'accept': 'application/json',
      ...attributionHeaders(),
    },
    ...signal === undefined ? {} : { signal },
  }) as {
    plan_type?: string
    rate_limit?: { primary_window?: unknown; secondary_window?: unknown }
    credits?: unknown
  }
  const windows: UsageWindow[] = []
  const primary = codexUsageWindow(payload.rate_limit?.primary_window, 'session')
  const secondary = codexUsageWindow(payload.rate_limit?.secondary_window, 'weekly')
  if (primary !== undefined) windows.push(primary)
  if (secondary !== undefined) windows.push(secondary)
  const credits = codexCreditBalance(payload.credits)
  return {
    supported: true,
    windows,
    ...typeof payload.plan_type === 'string' && payload.plan_type.length > 0
      ? { plan: payload.plan_type }
      : {},
    ...credits === undefined ? {} : { credits },
  }
}

export const CODEX_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models'

/**
 * Client version sent on the /models catalog request. The backend gates the
 * visible model list by client version. Verified 2026-09-05: the same account
 * omitted GPT-6 Astra at 0.147.0 and listed it at stable CLI 0.153.4. This is
 * not an entitlement guarantee; the server remains authoritative.
 */
export const CODEX_CLIENT_VERSION = '0.153.4'

/** Validate an explicit catalog compatibility version before using it on the wire. */
export function codexClientVersion(value = CODEX_CLIENT_VERSION): string {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(value)) {
    throw new Error('codexClientVersion must be a version such as 0.153.4')
  }
  return value
}

/** The codex `/models` entry shape this plugin reads (subset of codex-rs `ModelInfo`). */
interface CodexWireModel {
  slug?: string
  display_name?: string
  description?: string | null
  context_window?: number | null
  max_context_window?: number | null
  supported_reasoning_levels?: { effort?: string; description?: string }[]
  default_reasoning_level?: string | null
  service_tiers?: { id?: string; name?: string; description?: string }[]
  additional_speed_tiers?: string[]
  visibility?: string
  priority?: number
}

/**
 * Whether a catalog entry advertises the fast tier. Mirrors codex-rs
 * `ModelPreset::supports_fast_mode`: a `service_tiers` id matching the fast
 * wire value, or the legacy `additional_speed_tiers` "fast" entry.
 */
function supportsFastTier(entry: CodexWireModel): boolean {
  return (entry.service_tiers ?? []).some(tier => tier?.id === CODEX_FAST_SERVICE_TIER)
    || (entry.additional_speed_tiers ?? []).includes(CODEX_FAST_SPEED_TIER)
}

/**
 * Fetch the live codex model catalog with the session's auth headers.
 * @param session - the stored session (used as-is; never refreshed here).
 * @param fetchFn - fetch implementation (injectable for tests).
 * @param signal - caller cancellation (pool-assembly timeout).
 * @param clientVersion - catalog compatibility version, not the plugin version.
 * @returns discovered models: hidden entries dropped, sorted by priority.
 */
export async function fetchCodexModels(
  session: CodexSession,
  fetchFn: FetchFn = proxiedFetch,
  signal?: AbortSignal,
  clientVersion = CODEX_CLIENT_VERSION,
): Promise<DiscoveredModel[]> {
  const version = codexClientVersion(clientVersion)
  const url = `${CODEX_MODELS_URL}?client_version=${encodeURIComponent(version)}`
  const response = await fetchFn(url, {
    headers: {
      'authorization': `Bearer ${session.accessToken}`,
      'chatgpt-account-id': session.accountId,
      'originator': 'codex_cli_rs',
      'accept': 'application/json',
      ...attributionHeaders(),
    },
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) throw await oauthEndpointError(response, 'codex models')
  const payload = await response.json() as { models?: CodexWireModel[] }
  if (!Array.isArray(payload.models)) throw new Error('codex models endpoint returned no models array')
  const discovered: DiscoveredModel[] = []
  for (const entry of payload.models) {
    if (typeof entry.slug !== 'string' || entry.slug.length === 0) continue
    // codex-rs ModelVisibility: only "list" is picker-visible; hide/none are
    // dropped, and an absent or unknown value is included (in doubt, include).
    if (entry.visibility === 'hide' || entry.visibility === 'none') continue
    // "ultra" is a Codex-client mode (max reasoning + automatic sub-agent
    // delegation), not a wire value: the Responses API rejects it with HTTP 400.
    const efforts = (entry.supported_reasoning_levels ?? [])
      .filter(level => typeof level.effort === 'string' && level.effort.length > 0 && level.effort !== 'ultra')
      .map(level => ({
        id: ReasoningEffortId(level.effort as string),
        name: effortDisplayName(level.effort as string),
        ...level.description === undefined ? {} : { description: level.description },
      }))
    const defaultEffort = typeof entry.default_reasoning_level === 'string'
        && entry.default_reasoning_level.length > 0
        && efforts.some(effort => effort.id === ReasoningEffortId(entry.default_reasoning_level as string))
      ? ReasoningEffortId(entry.default_reasoning_level)
      : undefined
    const model: DiscoveredModel = {
      id: entry.slug,
      name: typeof entry.display_name === 'string' && entry.display_name.length > 0
        ? entry.display_name
        : entry.slug,
      ...typeof entry.description === 'string' && entry.description.length > 0
        ? { description: entry.description }
        : {},
      ...typeof entry.context_window === 'number' && entry.context_window > 0
        ? { contextWindow: entry.context_window }
        : {},
      ...Number.isSafeInteger(entry.max_context_window) && entry.max_context_window! > 0
        ? { maxContextWindow: entry.max_context_window! }
        : {},
      ...typeof entry.priority === 'number' ? { priority: entry.priority } : {},
      ...efforts.length > 0
        ? { reasoning: { efforts, ...defaultEffort === undefined ? {} : { defaultEffort } } }
        : {},
      ...supportsFastTier(entry) ? { fastTier: true } : {},
      // Keep a negative observation distinct from pre-Ultrafast disk snapshots.
      ultrafastTier: entry.service_tiers?.some(tier => tier?.id === CODEX_ULTRAFAST_SERVICE_TIER) ?? false,
    }
    discovered.push(model)
  }
  discovered.sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER))
  // An empty catalog from a 200 response means the backend gated us out (e.g.
  // client_version too old): surface it as a discovery failure so the adapter
  // falls back to the static catalog instead of vanishing from the picker.
  if (discovered.length === 0) {
    throw new Error(`codex models endpoint returned an empty catalog (client_version ${version})`)
  }
  return discovered
}

/** Constructor dependencies for {@link CodexAdapter}. */
export interface CodexAdapterOptions {
  /** Only Responses POST bodies are eligible; never compress catalog or token requests. */
  requestZstd?: boolean
  transport?: CodexTransport
  nativeCompact?: boolean
  metrics?: CodexMetrics
  /** Optional transport factory for offline protocol tests. */
  openSocket?: OpenCodexSocket
  /** Catalog compatibility version; defaults to the verified stable CLI version. */
  clientVersion?: string
  /** Automatic lookup used only when no explicit compatibility version is set. */
  resolveClientVersion?: () => Promise<string>
  models: readonly ModelEntry[]
  streamIdleTimeoutMs: number
  tokens: AccountTokenManager<CodexSession>
  /** Late-bound pool facade (wired after adapter construction); pools list under their first member's provider. */
  pool?: () => PoolAdapter | undefined
  /** Whether to fetch the live catalog when logged in (false when config `models` overrides). */
  discovery: boolean
  /** Warning sink for discovery failures that fall back to the static catalog. */
  onWarn?: (message: string) => void
  /** Fetch implementation for discovery (defaults to global fetch). */
  fetchFn?: FetchFn
  /** Resolve the attachment service per request; absent means image requests fail loudly. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** Durable catalog store seeding capability metadata across restarts. */
  catalogStore?: CatalogPersistence
  onCatalogChanged?: () => void
  /** Durable store for one NON-default account's catalog (the default's lives in `catalogStore`). */
  accountCatalogStore?: (account: string) => CatalogPersistence
  /** Per-account catalog bound for the picker union (defaults to {@link DISCOVERY_TIMEOUT_MS}). */
  discoveryTimeoutMs?: number
  /** How long this route may hold a turn open waiting for a rate-limit window; defaults to waiting on, six-hour ceiling. */
  rateLimit?: RateLimitWait
  /**
   * Per-model default reasoning effort override (the Settings page's picker).
   * Returns the user-configured default for one model, or undefined to follow
   * the provider's own default.
   */
  defaultEffortOf?: (model: string) => string | undefined
  contextWindowOf?: (model: string) => number | undefined
  defaultContextWindow?: () => number | undefined
  defaultMaxTokens?: () => number | undefined
  /**
   * Per-request speed lookup. Absence means standard routing. An ultrafast
   * selection still requires the final account's own catalog to opt in.
   */
  speedFor?: (sessionId: string | undefined, model: string, account?: string, route?: string) => Promise<CodexRequestSpeed> | CodexRequestSpeed
}

const CODEX_CALL_ID_MAX_LENGTH = 64
const CODEX_CALL_ID_PREFIX = 'call_'

/**
 * Bound tool-call ids at the Codex wire boundary without changing the shared
 * Responses translation used by Grok. Short ids stay verbatim. Oversized ids
 * become deterministic hashes, and every id already present in this request
 * is reserved first so a generated id cannot collide with a legitimate short
 * one (or another oversized id).
 */
function normalizeCodexCallIds(input: ResponsesRequestInput['input']): ResponsesRequestInput['input'] {
  const mapping = new Map<string, string>()
  const used = new Set<string>()
  const callId = (item: Record<string, unknown>): string | undefined =>
    (item.type === 'function_call' || item.type === 'function_call_output') && typeof item.call_id === 'string'
      ? item.call_id
      : undefined

  for (const item of input) {
    const id = callId(item)
    if (id !== undefined && id.length <= CODEX_CALL_ID_MAX_LENGTH) {
      mapping.set(id, id)
      used.add(id)
    }
  }

  for (const item of input) {
    const id = callId(item)
    if (id === undefined || mapping.has(id)) continue
    let attempt = 0
    let normalized: string
    do {
      const hash = createHash('sha256')
      if (attempt > 0) hash.update(String(attempt)).update('\0')
      const digest = hash.update(id).digest('hex')
      normalized = `${CODEX_CALL_ID_PREFIX}${digest.slice(0, CODEX_CALL_ID_MAX_LENGTH - CODEX_CALL_ID_PREFIX.length)}`
      attempt += 1
    } while (used.has(normalized))
    mapping.set(id, normalized)
    used.add(normalized)
  }

  const wireId = (id: string) => mapping.get(id) ?? id
  return input.map((item) => {
    const id = callId(item)
    if (id === undefined) return remapToolImageLabels(item, wireId)
    const normalized = wireId(id)
    return normalized === id ? item : { ...item, call_id: normalized }
  })
}

/** Text marking a repaired tool output as an unknown outcome; the model must verify before retrying. */
export const CODEX_UNKNOWN_TOOL_OUTCOME = UNKNOWN_TOOL_OUTCOME

export { reconcileResponsesToolCalls }

/**
 * Match the Codex CLI's subscription request: `persistent` stays in the picker
 * but sends `disabled` as the wire effort. Older saved `ultra` selections
 * still send `max` even though discovery no longer lists that client mode.
 */
export function codexWireEffort(effort: string): string {
  if (effort === 'persistent') return 'disabled'
  return effort === 'ultra' ? 'max' : effort
}

/**
 * The Responses request body for one generation. Fast maps to priority;
 * ultrafast has its own wire id. Never send an explicit standard tier.
 */
export function codexRequestBody(
  options: GenerateOptions,
  resolved: ResponsesRequestInput,
  speed: CodexRequestSpeed,
): CodexBody {
  return {
    model: options.model,
    instructions: resolved.instructions ?? DEFAULT_CODEX_INSTRUCTIONS,
    input: reconcileResponsesToolCalls(normalizeCodexCallIds(resolved.input)),
    // Omit tool controls for tool-less requests, matching the other adapters.
    // This is request-shape consistency, not a claim that Codex rejects the
    // controls when no tools are supplied.
    ...options.tools !== undefined && options.tools.length > 0
      ? { tools: toResponsesTools(options.tools, { strict: false }), tool_choice: 'auto', parallel_tool_calls: true }
      : {},
    ...options.reasoningEffort !== undefined
      ? { reasoning: { effort: codexWireEffort(String(options.reasoningEffort)), summary: 'auto' } }
      : {},
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
    ...options.sessionId !== undefined ? { prompt_cache_key: String(options.sessionId) } : {},
    ...speed === true ? { service_tier: CODEX_FAST_SERVICE_TIER }
      : speed === 'ultrafast' ? { service_tier: CODEX_ULTRAFAST_SERVICE_TIER } : {},
  }
}

/** Adapt the current harness's first-class tool messages at the Codex boundary. */
export function projectCodexMessages(messages: readonly Message[]): Message[] {
  return messages.map((message) => {
    if (String(message.role) !== 'tool') return message
    const callId = toolMessageCallId(message)
    if (!callId.trim()) throw new LlmError('Codex tool result has no call id', 'INVALID_REQUEST')
    return {
      ...message.id === undefined ? {} : { id: message.id },
      role: 'user',
      source: { kind: 'tool', callId: ToolCallId(callId) },
      content: [{
        type: 'tool-result',
        toolCallId: ToolCallId(callId),
        content: [...message.content],
        ...message.isError === undefined ? {} : { isError: message.isError },
      }],
    }
  })
}

/** Compression is optional on older or vendor-built Node runtimes. */
async function compressCodexRequest(json: string, bytes: number): Promise<Uint8Array<ArrayBuffer> | PlainReason> {
  if (typeof zlib.zstdCompress !== 'function') return 'unavailable'
  if (bytes < 16 * 1024) return 'small'
  try {
    const compressed = await new Promise<Buffer>((resolve, reject) => {
      zlib.zstdCompress(json, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } },
        (err, result) => err ? reject(err) : resolve(result))
    })
    return compressed.byteLength < bytes ? new Uint8Array(compressed) : 'noGain'
  } catch {
    // No network I/O has occurred. Send the original JSON instead.
    return 'compressionError'
  }
}

/** Fetch wraps connection failures in TypeError. Never infer delivery from error text. */
function failedToConnect(error: unknown): boolean {
  const cause = error instanceof TypeError && error.cause !== undefined ? error.cause : error
  if (!cause || typeof cause !== 'object' || !('code' in cause)) return false
  return cause.code === 'ENOTFOUND' || cause.code === 'EAI_AGAIN' || cause.code === 'ECONNREFUSED'
    || cause.code === 'UND_ERR_CONNECT_TIMEOUT' || ('syscall' in cause && cause.syscall === 'connect')
}

/** Deliberately retain only the failing stage, not the private request or response. */
class CompactTransportError extends Error {
  constructor(readonly stage: 'send' | 'read') { super(stage) }
}

function compactFailure(error: unknown, stage: 'send' | 'read', signal: AbortSignal): never {
  signal.throwIfAborted()
  if (error instanceof LlmError && (error.code !== 'TRANSPORT' || error.failure.status !== undefined
    || error.failure.providerRetryAfterMs !== undefined)) throw error
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error
  throw new CompactTransportError(stage)
}

/** Codex wire adapter: one instance serves the `codex` provider route. */
export class CodexAdapter extends LlmAdapter {
  private readonly catalog: ModelCatalogCache
  private readonly sockets: CodexSockets
  /** In-memory catalogs for non-default accounts (the persisted cache is the default's). */
  private readonly accountCatalogs = new Map<string, ModelCatalogCache>()
  private accountCatalogsInvalidated = false
  private readonly invalidatedAccounts = new Set<string>()
  /** Account whose snapshot currently lives in {@link catalog}; cleared on default change. */
  private catalogOwner: string | undefined

  constructor(private readonly options: CodexAdapterOptions) {
    super()
    codexClientVersion(options.clientVersion)
    // The turn registry also covers the two HTTP calls of a native checkpoint.
    this.sockets = new CodexSockets(options.transport === 'websocket-cached', options.openSocket, options.metrics)
    this.catalog = new ModelCatalogCache(options.catalogStore, undefined, options.onCatalogChanged)
  }

  clearConnections(account?: string, cause?: 'expired'): void { this.sockets.clear(account, cause) }
  diagnostics() {
    return this.options.metrics?.diagnostics(this.options.transport ?? 'sse', this.options.requestZstd === true,
      this.options.nativeCompact === true, this.sockets.state())
  }
  dispose(): void { this.sockets.dispose() }

  /** Discovery fetcher: resolves the session through the refresh-aware path. */
  private async fetchCatalog(account?: string, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const version = this.options.clientVersion ?? await this.options.resolveClientVersion?.()
    signal?.throwIfAborted()
    return fetchCodexModels(await this.options.tokens.session(account), this.options.fetchFn, signal, version)
  }

  /** Drop cached catalogs after login/logout so the next list does not reuse a stale plan. */
  clearAccountCatalog(account?: string): void {
    if (account === undefined) { this.accountCatalogsInvalidated = true; this.invalidatedAccounts.clear() }
    else this.invalidatedAccounts.add(account)
    // invalidate() also drops the persisted snapshot, so a logged-out account
    // cannot resurface its models from disk.
    if (account === undefined) {
      for (const cache of this.accountCatalogs.values()) cache.invalidate()
      this.accountCatalogs.clear()
    } else {
      this.accountCatalogs.get(account)?.invalidate()
      this.accountCatalogs.delete(account)
    }
    if (account === undefined || this.catalogOwner === account || this.catalogOwner === undefined) {
      this.catalogOwner = undefined
      this.catalog.invalidate()
    }
  }

  /** Default and secondary accounts each seed their own persisted catalog. */
  private async catalogFor(account?: string): Promise<ModelCatalogCache> {
    const defaultKey = await this.options.tokens.defaultAccount()
    const key = account ?? defaultKey
    if (key === undefined || key === defaultKey) {
      if (this.catalogOwner !== undefined && this.catalogOwner !== defaultKey) {
        this.catalog.invalidate()
      }
      this.catalogOwner = defaultKey
      return this.catalog
    }
    let cache = this.accountCatalogs.get(key)
    if (cache === undefined) {
      cache = new ModelCatalogCache(this.options.accountCatalogStore?.(key), undefined, this.options.onCatalogChanged)
      const invalidated = this.invalidatedAccounts.delete(key)
      if (this.accountCatalogsInvalidated || invalidated) cache.invalidate()
      this.accountCatalogs.set(key, cache)
    }
    return cache
  }

  /** Picker rows for discovered entries (the wire id doubles as the route id). */
  private listed(provider: string, models: readonly DiscoveredModel[]): LlmModelInfo[] {
    return models.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      ...model.description === undefined ? {} : { description: model.description },
      inputModalities: CODEX_MODALITIES,
      ...model.priority === undefined ? {} : { priority: model.priority },
    } as LlmModelInfo))
  }

  /**
   * The last catalog one account successfully listed, without any network.
   * Routing asks for this when live discovery times out: an account that
   * listed a model minutes ago is still a better answer than "no models".
   */
  async lastKnownOwnModels(provider: string, account: string): Promise<readonly LlmModelInfo[] | undefined> {
    if (!this.options.discovery || !await this.options.tokens.hasSession(account)) return undefined
    const known = (await this.catalogFor(account)).lastKnown()
    return known === undefined ? undefined : this.listed(provider, known)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'ChatGPT (Codex)' }
  }

  override providerRetryPolicy(provider: string) {
    return subscriptionRetryPolicy(
      DEFAULT_RETRY,
      this.options.rateLimit ?? DEFAULT_RATE_LIMIT_WAIT,
      `codex: provider "${provider}" retryPolicy`,
    )
  }

  private staticModels(provider: string): LlmModelInfo[] {
    return this.options.models.map(model => ({
      provider,
      id: model.id,
      name: model.name ?? model.id,
      inputModalities: model.inputModalities ?? CODEX_MODALITIES,
    }))
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const own = await this.listOwnModels(provider, undefined, undefined, true)
    const pool = this.options.pool?.()
    if (pool === undefined) return own
    const extra = await pool.modelsForProvider(provider as ProviderId)
    const seen = new Set(own.map(model => model.id))
    // Account pools reuse the catalog row; only configured tiers are extra.
    return [...own, ...extra.filter(model => !seen.has(model.id))]
  }

  /** The provider's own catalog: union of every account, or one account when named. */
  async listOwnModels(provider: string, account?: string, signal?: AbortSignal, preferCached = false): Promise<readonly LlmModelInfo[]> {
    if (account === undefined) {
      const accounts = (await this.options.tokens.list()).map(entry => entry.key)
      if (accounts.length === 0) return []
      return unionAccountCatalogs(
        accounts,
        (key, accountSignal) => this.listOwnModels(provider, key, accountSignal, preferCached),
        { timeoutMs: this.options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS, ...signal === undefined ? {} : { signal } },
      )
    }
    if (!await this.options.tokens.hasSession(account)) {
      return []
    }
    if (!this.options.discovery) return this.staticModels(provider)
    const catalog = await this.catalogFor(account)
    try {
      // The fetcher runs only on a cache miss, and resolves the session
      // through the refresh-aware path so an expired access token renews here
      // instead of failing discovery into the static fallback.
      const discovered = await catalog.get(() => discoverOrRetryAuth(
        force => this.options.tokens.session(account, force),
        catalog,
        () => this.fetchCatalog(account, signal),
      ), preferCached)
      return this.listed(provider, discovered)
    } catch (error: unknown) {
      // A cancelled discovery must not fall back to the static catalog — the
      // caller (pool assembly) treats abort as "this account sits out".
      if (isDiscoveryAborted(error, signal)) throw error
      // A permanent refresh failure deletes the stored session: the provider
      // is logged out, so hide it instead of showing a stale static catalog.
      if (isMissingOrInvalidCredential(error)) return []
      // The backend rejected the token again right after a forced refresh:
      // the login is revoked server-side. Listing the built-in catalog here
      // would route requests to a dead account and show phantom models.
      if (isDiscoveryAuthFailure(error)) {
        const who = (await this.options.tokens.peek(account))?.emailAddress ?? account ?? 'default account'
        this.options.onWarn?.(
          `codex rejected the login of ${who}; hiding its models until it logs in again (${errorChain(error)})`,
        )
        return []
      }
      // A transient failure (network, 5xx, timeout) must not demote a
      // working account to the built-in catalog, which lags the backend by
      // generations: the last successful discovery is the truthful answer.
      const known = catalog.lastKnown()
      if (known !== undefined) {
        this.options.onWarn?.(
          `codex model discovery failed; using the last discovered catalog (${errorChain(error)})`,
        )
        return this.listed(provider, known)
      }
      this.options.onWarn?.(
        `codex model discovery failed; using the built-in catalog (${errorChain(error)})`,
      )
      return this.staticModels(provider)
    }
  }

  /**
   * The discovered entry for one model. Resolved through the cache's
   * stale-while-revalidate path so capability metadata stays stable across a
   * long conversation: a discovered-only effort (one missing from the static
   * CODEX_EFFORTS list) selected by the user must not vanish — and fail the
   * call — just because the TTL lapsed mid-turn.
   */
  private async discovered(model: string, account?: string): Promise<DiscoveredModel | undefined> {
    if (!this.options.discovery) return undefined
    const accounts = account === undefined
      ? (await this.options.tokens.list()).map(entry => entry.key)
      : [account]
    return discoverAcrossAccounts(accounts, async account => {
      const catalog = await this.catalogFor(account)
      const models = await catalog.resolve(() => this.fetchCatalog(account))
      return models?.find(entry => entry.id === model)
    })
  }

  /** Whether the discovered catalog advertises a fast tier for this model. */
  async supportsFastTier(model: string, account?: string): Promise<boolean> {
    return (await this.discovered(model, account))?.fastTier === true
  }

  /** Read only the named account's catalog. No static or other-account fallback. */
  async speedCatalog(account: string): Promise<readonly DiscoveredModel[]> {
    return (await this.speedSnapshot(account))?.models ?? []
  }

  async speedSnapshot(account: string) {
    if (!this.options.discovery) return undefined
    try {
      const catalog = await this.catalogFor(account)
      const models = await catalog.resolve(() => this.fetchCatalog(account))
      if (!models) return undefined
      const at = catalog.fetchedAt(models)
      return at === undefined ? undefined : { models, at }
    } catch {
      return undefined
    }
  }

  /** The model settings editor uses the union of Fast-capable models. */
  async fastCapableModels(): Promise<string[]> {
    if (!this.options.discovery) return []
    const seen = new Set<string>()
    for (const { key } of await this.options.tokens.list()) {
      for (const model of await this.speedCatalog(key)) {
        if (model.fastTier) seen.add(model.id)
      }
    }
    return [...seen]
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const pool = this.options.pool?.()
    if (pool !== undefined && await pool.owns(provider as ProviderId, model)) {
      return pool.resolveModel(provider, model)
    }
    return this.resolveOwnModel(provider, model)
  }

  /** Capability resolution of the provider's own models (the pool resolves members here). */
  async resolveOwnModel(provider: string, model: string, account?: string): Promise<LlmResolvedModelInfo> {
    // Discovered metadata (when discovery is on) wins over the static entry;
    // the static entry wins over the built-in defaults. A configured default
    // effort merges over both.
    const discovered = await this.discovered(model, account)
    const configured = this.options.models.find(entry => entry.id === model)
    // `extendable` only while falling back to the built-in list: that one is
    // known to trail the backend, so a configured level it omits still has to
    // be selectable. A discovered catalog is the truth about what the model
    // accepts, and a stale override must not be forced onto every request.
    const reasoning = mergeReasoning(
      this.options.defaultEffortOf?.(model),
      discovered?.reasoning ?? { efforts: CODEX_EFFORTS, defaultEffort: CODEX_DEFAULT_EFFORT },
      { extendable: discovered?.reasoning === undefined },
    )
    return {
      provider,
      id: model,
      name: discovered?.name ?? configured?.name ?? model,
      ...discovered?.description === undefined ? {} : { description: discovered.description },
      inputModalities: configured?.inputModalities ?? CODEX_MODALITIES,
      context: { contextWindow: await this.contextWindowFor(model, account) },
      defaultMaxTokens: configured?.maxTokens ?? this.options.defaultMaxTokens?.() ?? CODEX_DEFAULT_MAX_TOKENS,
      ...(reasoning === undefined ? {} : { reasoning }),
    }
  }

  /** Account-specific bounds; absent maximum conservatively keeps the advertised default. */
  async contextLimits(model: string, account?: string): Promise<{ default: number; max: number }> {
    const discovered = await this.discovered(model, account)
    const configured = this.options.models.find(entry => entry.id === model)
    const fallback = discovered?.contextWindow ?? configured?.contextWindow ?? CODEX_CONTEXT_WINDOW
    return { default: fallback, max: discovered?.maxContextWindow ?? fallback }
  }

  private async contextWindowFor(model: string, account?: string): Promise<number> {
    const limits = await this.contextLimits(model, account)
    const requested = this.options.contextWindowOf?.(model)
      ?? this.options.defaultContextWindow?.()
      ?? limits.default
    return Math.min(requested, limits.max)
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const pool = this.options.pool?.()
    if (pool !== undefined && await pool.owns(options.provider as ProviderId, options.model)) {
      yield* pool.stream(options)
      return
    }
    yield* this.streamCore(options)
  }

  /** Pool seam: stream through one specific account instead of the default. */
  streamAccount(options: GenerateOptions, account: string): AsyncIterable<StreamChunk> {
    return this.streamCore(options, account)
  }

  private async *streamCore(options: GenerateOptions, account?: string): AsyncIterable<StreamChunk> {
    const websocket = this.options.transport === 'websocket' || this.options.transport === 'websocket-cached'
    const turn = this.sockets.beginTurn(account, options.signal, this.options.streamIdleTimeoutMs)
    const watchdog = idleWatchdog(turn.signal, this.options.streamIdleTimeoutMs)
    let attempt: CodexAttempt | undefined
    let compaction: CompactFlow | undefined
    let finished = false
    const markFinished = () => { finished = true }
    const abortTurn = () => {
      if (!finished && options.signal?.aborted && !watchdog.timedOut()) this.options.metrics?.event('cancelled')
      // A paused SSE reader may never enter finally. The socket path owns its own attempt.
      attempt?.end(false)
      compaction?.end(false)
      turn.stop()
    }
    watchdog.signal.addEventListener('abort', abortTurn, { once: true })
    let privateInput = false
    let onSocket = false
    let sseStage: 'headers' | 'body' | undefined
    let partial = false
    let phase = 'compact'
    try {
      const { signal } = watchdog
      signal.throwIfAborted()
      account ??= await withAbortSignal(() => this.options.tokens.defaultAccount(), signal)
      let session = await withAbortSignal(() => this.options.tokens.session(account), signal)
      signal.throwIfAborted()
      const modalities = this.options.models.find(entry => entry.id === options.model)?.inputModalities ?? CODEX_MODALITIES
      const history = projectCodexMessages(options.messages)
      const speed = this.options.speedFor
      let tier = speed !== undefined && await withAbortSignal(
        async () => speed(options.sessionId, options.model, account, publicModelId(options)), signal)
      // Recheck the actual member, including failover. Never translate a missing
      // Ultrafast capability into another billable tier or speed up auxiliary work.
      if (tier === 'ultrafast') {
        const catalog = account && options.purpose === undefined
          ? await withAbortSignal(() => this.speedCatalog(account!), signal) : []
        if (!catalog.some(entry => entry.id === options.model && entry.ultrafastTier === true)) tier = false
      }
      const last = history.at(-1)
      const directive = this.options.nativeCompact === true && options.purpose === 'compaction'
        && last?.role === 'user' && last.source?.kind !== 'tool' && last.toolCallId === undefined && last.tool_call_id === undefined
        && last.content.length === 1 && last.content[0].type === 'text'
        ? last.content[0].text : undefined
      // Flush deferred tool images before the directive, never after it.
      const messages = await resolveImages(projectToolHistory(directive ? history.slice(0, -1) : history),
        this.options.resolveAttachments?.(), signal, undefined, undefined, !modalities.includes('image'))
      const resolved = toResponsesInput(messages, options.system)
      if (directive) resolved.input.push(...toResponsesInput(history.slice(-1)).input)
      const body = codexRequestBody(options, resolved, tier)
      const requestId = deterministicSessionId(options.sessionId)
      const headersFor = (credentials: CodexSession) => ({
        'authorization': `Bearer ${credentials.accessToken}`,
        'chatgpt-account-id': credentials.accountId,
        'originator': 'codex_cli_rs',
        'session-id': requestId,
        ...attributionHeaders(),
      })
      signal.throwIfAborted()
      // Keep the decision local to this turn. A concurrent request can advance the event log.
      let sseReason: SseReason
      if (options.purpose === 'compaction') sseReason = 'summary'
      else if (options.purpose !== undefined) sseReason = 'auxiliary'
      else if (!websocket) sseReason = 'configured'
      else if (!options.sessionId) sseReason = 'noSession'
      else {
        onSocket = true
        const served = yield* this.sockets.stream(CODEX_API_URL, account, headersFor(session), body, watchdog, turn.checkInitialTimeout, markFinished)
        if (served === true) return
        sseReason = served
        onSocket = false
        signal.throwIfAborted()
      }
      const discard = async (response: Response) => {
        attempt?.end(false)
        await response.body?.cancel().catch(() => {})
        signal.throwIfAborted()
      }
      let refreshed = false
      const post = async (kind: 'sse' | 'compact', json: string, baseline = Buffer.byteLength(json)) => {
        signal.throwIfAborted()
        const send = (encoding: Uint8Array<ArrayBuffer> | PlainReason) => {
          signal.throwIfAborted()
          const compressed = typeof encoding === 'string' ? undefined : encoding
          attempt = this.options.metrics?.begin(kind, compressed?.byteLength ?? baseline, baseline, false,
            kind === 'compact' ? undefined : typeof encoding === 'string' ? { sseReason, plainReason: encoding } : { sseReason, zstd: true })
          return proxiedFetch(CODEX_API_URL, {
            method: 'POST', body: compressed ?? json, signal,
            headers: {
              ...headersFor(session), 'content-type': 'application/json',
              accept: 'text/event-stream',
              ...kind === 'compact' ? { 'x-codex-beta-features': 'remote_compaction_v2' } : {},
              ...compressed ? { 'content-encoding': 'zstd' } : {},
            },
          }).catch((error: unknown) => {
            // Only the optional preflight can fail open, never a token refresh.
            if (kind !== 'compact') {
              // A failed fetch alone does not say whether the POST reached the
              // server. Only a definite connection setup failure permits retry.
              if (!failedToConnect(error)) sseStage = 'headers'
              throw error
            }
            return compactFailure(error, 'send', signal)
          })
        }
        const encoding = kind !== 'sse' || this.options.requestZstd !== true ? 'disabled'
          : refreshed ? 'refresh' : await compressCodexRequest(json, baseline)
        let response = await send(encoding)
        if (typeof encoding !== 'string' && response.status === 415) {
          this.options.metrics?.event('zstdRejected', { status: 415 })
          await discard(response)
          response = await send('rejected')
        }
        if (response.status === 401 && !refreshed) {
          await discard(response)
          this.options.metrics?.event('refresh', { status: 401 })
          const next = await withAbortSignal(() => this.options.tokens.session(account, true), signal)
          signal.throwIfAborted()
          // A shared workspace can contain more than one ChatGPT user.
          if (next.accountId !== session.accountId || (privateInput && accountKeyOf('codex', next) !== accountKeyOf('codex', session))) {
            throw new LlmError('Codex account changed during refresh', 'ABORTED')
          }
          session = next
          refreshed = true
          response = await send('refresh')
        }
        if (kind === 'sse' && response.ok) sseStage = 'body'
        signal.throwIfAborted()
        watchdog.pulse()
        return response
      }
      const failure = (response: Response) => httpLlmError(response, 'codex API', {
        rateLimitReset: codexRateLimitReset,
        ...privateInput || !this.options.onWarn ? {} : { onWarn: this.options.onWarn },
      })
      let summary = body
      let extra: TokenUsage | undefined
      const fallback = (code: CompactReason, reason: string, status?: number) => {
        signal.throwIfAborted()
        compaction?.fallback(code, status)
        try { this.options.onWarn?.(`Codex Compact unavailable (${reason}); using the original checkpoint request`) }
        catch { /* a diagnostic sink must not prevent the ordinary summary */ }
      }
      const compact = directive && compactRequest(body, directive)
      if (compact) {
        privateInput = true
        compaction = this.options.metrics?.beginCompaction(compact.fullBytes)
        try {
          const result = await post('compact', compact.json, compact.bytes)
          if (result.ok) {
            const parsed = await readCompact(result, body, watchdog)
              .catch((error: unknown) => compactFailure(error, 'read', signal))
            signal.throwIfAborted()
            extra = parsed?.usage
            if (extra) attempt?.usage(extra)
            if (parsed?.input) summary = { ...body, input: parsed.input }
            attempt?.end(summary !== body)
            if (summary === body) fallback('invalid', 'invalid or truncated stream')
          } else if ([400, 404, 405, 415, 422, 501].includes(result.status)) {
            await discard(result)
            fallback('preflightHttp', `HTTP ${result.status}`, result.status)
          } else throw await failure(result)
        } catch (error: unknown) {
          if (!(error instanceof CompactTransportError)) throw error
          attempt?.end(false)
          fallback(error.stage, `TRANSPORT: ${error.stage}`)
        }
      }
      phase = summary === body ? 'summary' : 'compacted summary'
      const summaryJson = JSON.stringify(summary)
      const summaryBytes = Buffer.byteLength(summaryJson)
      let response = await post('sse', summaryJson, summaryBytes)
      if (summary !== body && (response.status === 400 || response.status === 422)) {
        // A definitive pre-stream rejection permits exactly one ordinary summary.
        await discard(response)
        fallback('summaryHttp', `summary HTTP ${response.status}`, response.status)
        phase = 'summary'
        response = await post('sse', JSON.stringify(body))
      }
      if (!response.ok) throw await failure(response)
      if (response.body === null) {
        throw new LlmError('codex API returned no response body', 'STREAM_CLOSED')
      }
      let summaryHasText = false
      // Count parsed SSE data events, not HTTP headers, comments or raw bytes.
      const observeEvent = attempt?.firstEvent
      for await (const chunk of streamResponses(response.body, watchdog.pulse, observeEvent ? event => {
        observeEvent()
        return event
      } : undefined)) {
        signal.throwIfAborted()
        attempt?.observe(chunk)
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') partial = true
        if (compaction && !summaryHasText && chunk.type === 'text-delta' && chunk.text.trim()) summaryHasText = true
        if (chunk.type === 'usage') {
          attempt?.usage(chunk.usage)
          yield extra ? { type: 'usage', usage: summaryUsage(extra, chunk.usage) } : chunk
          extra = undefined
          continue
        }
        if (chunk.type === 'finish') {
          markFinished()
          const success = chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted'
          attempt?.end(success)
          compaction?.end(chunk.reason.kind === 'stop' && summaryHasText, summaryBytes)
          if (extra) yield { type: 'usage', usage: extra }
        }
        yield chunk
      }
    } catch (error: unknown) {
      // Credential removal fires before the token manager rejects. Keep this
      // distinct from user cancellation so the pool may try another account.
      const reason = turn.signal.reason
      if (!options.signal?.aborted && reason instanceof LlmError && reason.code === 'INVALID_CREDENTIAL') throw reason
      // Preserve the socket's non-retryable classification even when the local
      // idle watchdog was the cause. It already recorded the timeout or close.
      if (onSocket && error instanceof LlmError && error.code === 'STREAM_CLOSED') throw error
      const failure = mapFetchFailure('codex API', error, watchdog, turn.signal)
      if (sseStage && (failure.code === 'STREAM_CLOSED' || failure.code === 'MALFORMED_RESPONSE'
        || watchdog.timedOut() || (failure.code === 'TRANSPORT' && failure.failure.status === undefined
          && failure.failure.providerRetryAfterMs === undefined))) {
        // Do not include the SSE payload, raw exception or private summary in the error.
        const malformed = failure.code === 'MALFORMED_RESPONSE'
        const detail = malformed ? 'malformed response' : watchdog.timedOut() ? 'idle timeout' : 'connection interrupted'
        const stage = sseStage === 'headers' ? 'before response headers' : partial ? 'partial output' : 'no output'
        this.options.metrics?.event('failure', { code: failure.code, partial })
        throw new LlmError(`Codex SSE ${detail} (${privateInput ? `${phase}, ` : ''}${stage}). `
          + 'Outcome unknown. Not replayed; check prior actions before retrying.', malformed ? 'MALFORMED_RESPONSE' : 'STREAM_CLOSED')
      }
      if (failure.code !== 'ABORTED') {
        const status = failure.failure.status
        this.options.metrics?.event('failure', { code: failure.code, ...status === undefined ? {} : { status } })
      }
      if (!privateInput) throw failure
      // Error bodies and parse exceptions may echo private compaction items.
      const { status, providerRetryAfterMs } = failure.failure
      throw llmErrorFromFailure({ message: `Codex checkpoint failed (${failure.code}, ${phase})`, code: failure.code,
        ...status === undefined ? {} : { status },
        ...providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs },
      })
    } finally {
      attempt?.end(false)
      compaction?.end(false)
      watchdog.signal.removeEventListener('abort', abortTurn)
      watchdog.stop()
      turn.stop()
    }
  }
}

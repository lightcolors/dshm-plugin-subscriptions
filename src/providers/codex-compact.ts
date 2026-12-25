import { LlmError, type TokenUsage } from '@deepseek-ai/dsh-llm'
import { mapResponsesUsage, responsesFailure, retryAfterMsFromPayload, type ResponsesStreamEvent } from '../translate/responses.js'
import { parseSse } from '../translate/sse.js'
import type { CodexBody } from './codex-continuation.js'
import { validCodexUsage } from './codex-metrics.js'
import type { IdleWatchdog } from './common.js'

/** Codex V2 uses the normal Responses stream. Replace only the host's final
 * summary directive with a trigger; never mutate the full fallback input. */
export function compactRequest(body: CodexBody, directive: string) {
  const last = body.input.at(-1)
  if (!directive.trim() || body.input.length < 2 || last?.type !== 'message' || last.role !== 'user'
    || !Array.isArray(last.content) || last.content.length !== 1
    || last.content[0]?.type !== 'input_text' || last.content[0]?.text !== directive) return
  const trigger = { type: 'compaction_trigger' }
  const json = JSON.stringify({ ...body, input: [...body.input.slice(0, -1), trigger] })
  // Only the final item differs. Avoid serializing the entire long history again for diagnostics.
  const bytes = Buffer.byteLength(json)
  const fullBytes = bytes - Buffer.byteLength(JSON.stringify(trigger)) + Buffer.byteLength(JSON.stringify(last))
  return { json, bytes, fullBytes }
}

/** Invalid or unexpected output is never interpreted as a checkpoint. In
 * particular, a remote message cannot add instructions, roles or tool calls. */
function compactInput(body: CodexBody, output: unknown): CodexBody['input'] | undefined {
  if (!Array.isArray(output) || !output.length) return
  let opaque = false
  const input: CodexBody['input'] = []
  let cursor = 0
  for (const item of output) {
    if (!item || (item.status !== undefined && item.status !== 'completed')) return
    if (item.type === 'compaction' || item.type === 'compaction_summary') {
      if (opaque || typeof item.encrypted_content !== 'string' || !item.encrypted_content.trim()
        || (item.id != null && typeof item.id !== 'string')) return
      input.push({ type: 'compaction', ...item.id ? { id: item.id } : {}, encrypted_content: item.encrypted_content })
      opaque = true
      continue
    }
    // The API may echo original user messages alongside the opaque item.
    // Replay local originals, not extra remote fields or unknown content.
    if (item.type !== 'message' || item.role !== 'user' || !Array.isArray(item.content)) return
    const content = item.content.map((part: unknown) => {
      const p = part as Record<string, unknown> | null
      if (p?.type === 'input_text' && typeof p.text === 'string') return { type: p.type, text: p.text }
      if (p?.type === 'input_image' && typeof p.image_url === 'string') return { type: p.type, image_url: p.image_url }
      return null
    })
    if (content.includes(null)) return
    const expected = JSON.stringify(content)
    let original
    while (cursor < body.input.length - 1) {
      const candidate = body.input[cursor++]
      if (candidate.type === 'message' && candidate.role === 'user' && JSON.stringify(candidate.content) === expected) {
        original = candidate
        break
      }
    }
    if (!original) return
    input.push(original)
  }
  if (!opaque) return
  input.push(body.input.at(-1)!)
  return input
}

/** A done item is provisional until response.completed. Some servers omit
 * output from that final frame, others repeat it; never replay it twice. */
export async function readCompact(response: Response, body: CodexBody, watchdog: IdleWatchdog) {
  if (!response.body) return
  const items: ResponsesStreamEvent['item'][] = []
  let responseId: string | undefined
  let inconsistent = false
  for await (const frame of parseSse(response.body, watchdog.pulse, 8 * 1024 * 1024)) {
    watchdog.signal.throwIfAborted()
    let event: ResponsesStreamEvent & { response_id?: string }
    try { event = JSON.parse(frame.data) } catch { return }
    if (typeof event?.type !== 'string') return
    if (event.type === 'error' || event.type === 'response.failed' || event.type === 'response.incomplete') {
      // Preserve upstream errors and backoff; never emit text, calls or private items.
      const failure = event.response?.error ?? event.error
      const code = failure?.code ?? event.code ?? event.response?.incomplete_details?.reason
      if (code === 'rate_limit_exceeded' || code === 'rate_limit_error') {
        const delay = retryAfterMsFromPayload(failure?.headers)
        throw new LlmError('Codex Compact rate limited', 'RATE_LIMIT', delay ? { providerRetryAfterMs: delay } : {})
      }
      throw responsesFailure(code, failure?.message ?? event.message, failure?.headers)
    }
    // IDs may be omitted. A conflict invalidates provisional data, but keep
    // reading so a terminal provider error still takes priority over fallback.
    for (const id of [event.response_id, event.response?.id]) {
      if (id === undefined) continue
      if (typeof id !== 'string' || !id || (responseId !== undefined && responseId !== id)) inconsistent = true
      else responseId = id
    }
    if (event.type === 'response.output_item.done' && !inconsistent) items.push(event.item)
    if (event.type !== 'response.completed') continue
    const payload = event.response
    if (inconsistent || !payload || typeof payload !== 'object' || Array.isArray(payload)
      || payload.error || (payload.status !== undefined && payload.status !== 'completed')) return
    const raw = payload.usage
    const usage = raw && Number.isSafeInteger(raw.input_tokens) && Number.isSafeInteger(raw.output_tokens)
      ? mapResponsesUsage(raw) : undefined
    // Only an omitted output permits using item.done as the sole source.
    const input = compactInput(body, payload.output === undefined ? items : payload.output)
    const consistent = !items.length || payload.output === undefined
      || JSON.stringify(input) === JSON.stringify(compactInput(body, items))
    return { input: consistent ? input : undefined, usage: usage && validCodexUsage(usage) ? usage : undefined }
  }
}

/** The host saves just one usage chunk for a summary. Preserve both calls. */
export function summaryUsage(first: TokenUsage, second: TokenUsage): TokenUsage {
  const sum = (key: keyof TokenUsage) => (first[key] ?? 0) + (second[key] ?? 0)
  return {
    inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'),
    ...first.cacheReadTokens === undefined && second.cacheReadTokens === undefined ? {} : { cacheReadTokens: sum('cacheReadTokens') },
    ...first.reasoningTokens === undefined && second.reasoningTokens === undefined ? {} : { reasoningTokens: sum('reasoningTokens') },
  }
}

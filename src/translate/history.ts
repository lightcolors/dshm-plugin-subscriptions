import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { TranslatableBlock, TranslatableMessage } from './resolved.js'
import type { ResponsesRequestInput } from './responses.js'

export type ReplayTarget = Pick<GenerateOptions, 'provider' | 'model'>

/** A call id or a matching model name alone does not identify the route that produced a turn. */
export function sameModel(message: TranslatableMessage, target: ReplayTarget): boolean {
  const source = message.source
  return message.role === 'assistant' && source?.kind === 'model'
    && source.provider === target.provider && source.model === target.model
}

/** The same correlation must be used for the result, its name and any out-of-band images. */
export function toolMessageCallId(message: TranslatableMessage): string {
  const id = message.toolCallId ?? message.tool_call_id
    ?? (message.source?.kind === 'tool' ? message.source.callId : undefined)
  if (typeof id !== 'string') throw new LlmError('tool result has no call id', 'INVALID_REQUEST')
  return id
}

export const UNKNOWN_TOOL_OUTCOME = 'The tool call has no recorded result. Its outcome is unknown; verify external state before retrying any operation that may have side effects.'

/** A subagent notice may describe an unfinished call. It is not an assistant tool request. */
export function describeCall(block: Extract<TranslatableBlock, { type: 'tool-call' }>): string {
  return `[tool call ${block.name}: ${block.arguments}]`
}

/**
 * Project a complete request, not a history fragment. A tool batch ends at
 * the next assistant turn: never let a later model's reused id answer it.
 * Keep the first matching result (including images and error flag), group
 * results before spliced context and mark missing outcomes as unknown.
 * Never edit assistant content: replay metadata is indexed by block.
 */
export function projectToolHistory(messages: readonly TranslatableMessage[]): TranslatableMessage[] {
  const out: TranslatableMessage[] = []
  const pending = new Set<string>()
  const deferred: TranslatableMessage[] = []
  const flush = (): void => {
    for (const toolCallId of pending) {
      out.push({ role: 'tool', toolCallId, isError: true, content: [{ type: 'text', text: UNKNOWN_TOOL_OUTCOME }] })
    }
    pending.clear()
    for (const message of deferred) out.push(message)
    deferred.length = 0
  }
  const answer = (message: TranslatableMessage): void => {
    const id = toolMessageCallId(message)
    if (pending.delete(id)) out.push(message)
  }
  for (const message of messages) {
    if (message.role === 'assistant') {
      flush()
      out.push(message)
      for (const block of message.content) if (block.type === 'tool-call') pending.add(block.id)
    } else if (message.role === 'tool') {
      answer(message)
    } else if (message.role === 'user' && message.content.some(block => block.type === 'tool-result')) {
      for (const block of message.content) {
        if (block.type !== 'tool-result') continue
        answer({ role: 'tool', toolCallId: block.toolCallId, content: block.content, ...block.isError ? { isError: true } : {} })
      }
      const content = message.content.filter(block => block.type !== 'tool-result')
      if (content.length) deferred.push({ role: 'user', content })
    } else if (message.role === 'user' && (message.toolCallId !== undefined || message.tool_call_id !== undefined)) {
      answer({ ...message, role: 'tool' })
    } else {
      deferred.push(message)
    }
  }
  flush()
  return out
}

/**
 * Reconcile one Responses input's tool-call pairing after id normalization:
 * every `function_call` gets an output and every `function_call_output`
 * matches a call. Missing outputs become error-style outputs whose text marks
 * the outcome unknown; orphan and duplicate outputs are dropped. Reused ids
 * get deterministic request-local aliases. The request is local repair only:
 * the durable history stays authoritative and unchanged.
 * @param input - normalized Responses input items.
 * @returns the same array when already balanced, otherwise a repaired array.
 */
export function reconcileResponsesToolCalls(input: ResponsesRequestInput['input']): ResponsesRequestInput['input'] {
  const used = new Set(input.flatMap(item => typeof item.call_id === 'string' ? [item.call_id] : []))
  const seen = new Set<string>()
  const pending = new Map<string, string>()
  const missing = new Set<string>()
  const balanced: ResponsesRequestInput['input'] = []
  let collision = 0
  for (const item of input) {
    const id = item.call_id
    if (item.type === 'function_call_output') {
      const actual = typeof id === 'string' ? pending.get(id) : undefined
      if (actual !== undefined) {
        pending.delete(String(id))
        missing.delete(actual)
        balanced.push(actual === id ? item : { ...item, call_id: actual })
      }
      continue
    }
    if (item.type === 'function_call' && typeof id === 'string') {
      let actual = id
      if (seen.has(id)) {
        do { actual = `call_imported_${++collision}` } while (used.has(actual))
        used.add(actual)
      }
      seen.add(id)
      pending.set(id, actual)
      missing.add(actual)
      balanced.push(actual === id ? item : { ...item, call_id: actual })
    } else balanced.push(item)
  }
  if (!missing.size) return balanced.length === input.length && !collision ? input : balanced
  return balanced.flatMap(item => {
    if (item.type === 'function_call' && typeof item.call_id === 'string' && missing.has(item.call_id)) {
      return [item, { type: 'function_call_output', call_id: item.call_id, output: UNKNOWN_TOOL_OUTCOME }]
    }
    return [item]
  })
}

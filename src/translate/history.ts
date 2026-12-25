import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { ToolCallId, type CompatibleMessage } from '../compat.js'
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
 * Never move assistant blocks: replay metadata is indexed by block. Before
 * image resolution this also prevents reading attachments on discarded results.
 */
export function projectToolHistory(messages: readonly CompatibleMessage[]): CompatibleMessage[]
export function projectToolHistory(messages: readonly TranslatableMessage[]): TranslatableMessage[]
export function projectToolHistory(messages: readonly TranslatableMessage[]): TranslatableMessage[] {
  const out: TranslatableMessage[] = []
  const reserved = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) if (block.type === 'tool-call') reserved.add(block.id)
  }
  const seen = new Set<string>()
  let sequence = 0
  const pending = new Map<string, string>()
  const deferred: TranslatableMessage[] = []
  const unknown = (toolCallId: string): void => {
    out.push({ role: 'tool', toolCallId, isError: true, content: [{ type: 'text', text: UNKNOWN_TOOL_OUTCOME }] })
  }
  const flush = (): void => {
    for (const id of pending.values()) unknown(id)
    pending.clear()
    for (const message of deferred) out.push(message)
    deferred.length = 0
  }
  const answer = (message: TranslatableMessage): void => {
    const id = toolMessageCallId(message)
    const actual = pending.get(id)
    if (actual === undefined) return
    pending.delete(id)
    if (id === actual) out.push(message)
    else {
      const { tool_call_id: _legacy, ...rest } = message
      out.push({ ...rest, toolCallId: actual,
        ...message.source?.kind === 'tool' ? { source: { ...message.source, callId: ToolCallId(actual) } } : {},
      })
    }
  }
  for (const message of messages) {
    if (message.role === 'assistant') {
      flush()
      const ambiguous = new Set<string>()
      let changed = false
      const content = message.content.map(block => {
        if (block.type !== 'tool-call') return block
        const id = block.id
        if (pending.has(id)) ambiguous.add(id)
        if (!seen.has(id)) {
          seen.add(id)
          pending.set(id, id)
          return block
        }
        let alias: string
        do { alias = `call_imported_${++sequence}` } while (reserved.has(alias))
        pending.set(id, alias)
        changed = true
        return { ...block, id: ToolCallId(alias) }
      })
      out.push(changed ? { ...message, content } : message)
      // Parallel operations sharing an id cannot be identified by arrival order.
      if (ambiguous.size) {
        for (const [index, block] of message.content.entries()) {
          const projected = content[index]
          if (block.type === 'tool-call' && ambiguous.has(block.id) && projected.type === 'tool-call') {
            pending.delete(block.id)
            unknown(projected.id)
          }
        }
      }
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

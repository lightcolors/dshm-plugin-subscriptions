import { createHash } from 'node:crypto'
import type { ResponsesRequestInput, ResponsesStreamEvent } from '../translate/responses.js'

export type CodexBody = Record<string, unknown> & Pick<ResponsesRequestInput, 'input'>

/** Connection-local only. Do not retain prompts, attachments or tool arguments. */
export interface Continuation {
  id: string
  length: number
  digest: string
}

function fingerprint({ input: _input, ...settings }: CodexBody, prefix: CodexBody['input']): string {
  const hash = createHash('sha256').update(JSON.stringify(settings))
  for (const item of prefix) hash.update('\n').update(JSON.stringify(item))
  return hash.digest('hex')
}

/** Match the same input shapes as toResponsesInput, not the server's output IDs. */
export function completedPrefix(body: CodexBody, response: ResponsesStreamEvent['response']): Continuation | undefined {
  if (!response || typeof response.id !== 'string' || !response.id || response.id.length > 512
    || response.error || (response.status && response.status !== 'completed') || !Array.isArray(response.output)) return
  const prefix = body.input.slice()
  for (const item of response.output) {
    if (!item || (item.status && item.status !== 'completed')) return
    // Codex never replays reasoning as plaintext. It remains on this connection.
    if (item.type === 'reasoning') continue
    if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content) && item.content.length) {
      const content = []
      for (const part of item.content) {
        if (part?.type !== 'output_text' || typeof part.text !== 'string') return
        content.push({ type: 'output_text', text: part.text })
      }
      prefix.push({ type: 'message', role: 'assistant', content })
    } else if (item.type === 'function_call' && typeof item.call_id === 'string' && item.call_id
      && typeof item.name === 'string' && item.name && typeof item.arguments === 'string') {
      prefix.push({ type: 'function_call', call_id: item.call_id, name: item.name, arguments: item.arguments })
    } else return // No lossless history representation; next turn must send the full body.
  }
  if (prefix.length === body.input.length) return
  return { id: response.id, length: prefix.length, digest: fingerprint(body, prefix) }
}

export function continuationBody(body: CodexBody, previous?: Continuation): CodexBody {
  if (!previous || body.input.length <= previous.length
    || fingerprint(body, body.input.slice(0, previous.length)) !== previous.digest) return body
  return { ...body, previous_response_id: previous.id, input: body.input.slice(previous.length) }
}
